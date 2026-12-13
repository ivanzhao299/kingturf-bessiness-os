import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[2] / 'scripts/operations/trace_release_directory.py'
SPEC = importlib.util.spec_from_file_location('release_trace', SCRIPT)
trace = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(trace)


class ReleaseTraceTest(unittest.TestCase):
    def test_rename_audit_binds_success_source_actor_and_destination(self):
        start = str(trace.START_SECONDS + 10)
        header = f'msg=audit({start}:23)'
        stream = [
            f'type=PATH {header} name="/data/backups/renamed" nametype=CREATE',
            f'type=PATH {header} name="{trace.RUN}" mode=040700 nametype=DELETE',
            f'type=CWD {header} cwd="{trace.PARENT}"',
            f'type=SYSCALL {header} arch=c000003e syscall=316 success=yes auid=1001 uid=0 pid=12 comm="mv"',
        ]
        rows, _ = trace.audited_operations(stream)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['syscall'], 'renameat2')
        self.assertEqual(rows[0]['auid'], 1001)
        self.assertTrue(rows[0]['exact_target_path'])
        self.assertEqual(rows[0]['evidence'], 'observed_successful_rename')
        self.assertTrue(rows[0]['destination']['outside_project_archive_scope'])
        self.assertNotIn('/data/backups/renamed', str(rows[0]))

    def test_does_not_treat_a_child_unlink_as_directory_removed(self):
        header = f'msg=audit({trace.START_SECONDS + 1}:24)'
        rows, _ = trace.audited_operations([
            f'type=PATH {header} name="{trace.TARGET}/api/index.json" nametype=DELETE',
            f'type=SYSCALL {header} arch=c000003e syscall=263 success=yes auid=1001 uid=0',
        ])
        self.assertEqual(rows[0]['syscall'], 'unlinkat')
        self.assertFalse(rows[0]['exact_target_path'])

    def test_directory_removal_requires_directory_syscall_flag(self):
        header = f'msg=audit({trace.START_SECONDS + 1}:26)'
        path = f'type=PATH {header} name="{trace.TARGET}" nametype=DELETE'
        for flags, summary in (('0', 'inconclusive'), ('200', 'observed_successful_removal')):
            with self.subTest(flags=flags):
                rows, _ = trace.audited_operations([
                    path, f'type=SYSCALL {header} arch=c000003e syscall=263 success=yes a2={flags}'])
                self.assertEqual(rows[0]['evidence'], summary)

    def test_renamed_run_copy_is_verified_in_the_project_archive_root(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            moved = root / 'renamed-run'
            moved.mkdir()
            original = moved / 'bundle.tar.gz'
            payload = b'synthetic archive identity for this test'
            original.write_bytes(payload)
            (root / 'same-size').write_bytes(b'x' * len(payload))
            with (patch.object(trace, 'BASES', (temp,)), patch.object(trace, 'CONTENT_ROOTS', (root,)),
                  patch.object(trace, 'PARENT', root),
                  patch.object(trace, 'ORIGINALS', {len(payload): ('test', hashlib.sha256(payload).hexdigest())})):
                report = trace.search()
        self.assertEqual([item['path'] for item in report['original_byte_matches']], [str(original)])
        self.assertEqual(report['run_name_matches'], [])

    def test_unowned_copy_is_not_opened_and_failed_rename_is_inconclusive(self):
        header = f'msg=audit({trace.START_SECONDS + 1}:25)'
        rows, _ = trace.audited_operations([
            f'type=PATH {header} name="{trace.TARGET}" nametype=DELETE',
            f'type=PATH {header} name="/private/destination" nametype=CREATE',
            f'type=SYSCALL {header} arch=c000003e syscall=316 success=no auid=1001 uid=0',
        ])
        self.assertEqual(rows[0]['evidence'], 'inconclusive')
        self.assertNotIn('destination', rows[0])
        with patch.object(Path, 'lstat', side_effect=AssertionError('must not inspect unowned content')):
            self.assertIsNone(trace.verify_copy(Path('/unowned/bundle.tar.gz')))

    def test_sudo_actor_records_exclude_raw_command_parameters(self):
        row = trace.sudo_target(f'fixture : TTY=pts/0 ; COMMAND=/bin/mv {trace.TARGET} /private/destination',
                                trace.START_SECONDS, 'system_journal')
        self.assertEqual(row['command_family'], 'mv')
        self.assertEqual(row['sudo_actor'], 'fixture')
        self.assertNotIn('/private', str(row))
