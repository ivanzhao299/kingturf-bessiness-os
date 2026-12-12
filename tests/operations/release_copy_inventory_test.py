import importlib.util
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[2] / 'scripts/operations/inspect_release_copies.py'
SPEC = importlib.util.spec_from_file_location('release_copies', SCRIPT)
inventory = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(inventory)


class ReleaseCopyInventoryTest(unittest.TestCase):
    def make_run(self, root):
        release = root / '1234567890-1'
        release.mkdir()
        for service in inventory.SERVICES:
            image = release / service
            image.mkdir()
            (image / 'index.json').write_bytes(b'fixture')
        identity = {'release_sha': 'a' * 40,
                    'images': {name: {'digest': 'sha256:' + 'b' * 64} for name in inventory.SERVICES}}
        (release / 'release.json').write_text(json.dumps(identity))
        with tarfile.open(release / 'bundle.tar.gz', 'w:gz') as archive:
            for name in ('release.json', *inventory.SERVICES):
                archive.add(release / name, arcname='./' + name)
        return release

    def test_matching_copy_reports_allocated_blocks_and_safe_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = self.make_run(root)
            output = inventory.inspect_run(run, root.stat().st_dev)
        self.assertEqual(output['status'], 'compared')
        self.assertEqual(len(output['retained_archive']['sha256']), 64)
        self.assertTrue(all(copy['archive_identical'] and copy['allocated_bytes'] > 0
                            for copy in output['copies']))

    def test_extra_content_or_hardlink_is_not_a_removable_duplicate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = self.make_run(root)
            (run / 'api/extra').write_bytes(b'not in the archive')
            (root / 'alias').hardlink_to(run / 'web/index.json')
            output = inventory.inspect_run(run, root.stat().st_dev)
        self.assertTrue(all(not copy['archive_identical'] for copy in output['copies']))
        self.assertNotIn('not in the archive', str(output))

    def test_changed_approval_cannot_be_bound_to_the_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = self.make_run(root)
            approval = json.loads((run / 'release.json').read_bytes())
            approval['release_sha'] = 'c' * 40
            (run / 'release.json').write_text(json.dumps(approval))
            output = inventory.inspect_run(run, root.stat().st_dev)
        self.assertEqual(output['reason'], 'archive_release_identity_mismatch')
        self.assertFalse(output['copies'])

    def test_incident_state_is_protected_without_reading_the_private_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = self.make_run(root)
            (run / 'forward-before.json').write_bytes(b'private bytes, not JSON')
            output = inventory.inspect_run(run, root.stat().st_dev)
        self.assertEqual(output['status'], 'compared')
        self.assertTrue(output['recovery_specific_state'])
        self.assertNotIn('private bytes', str(output))

    def test_direct_copy_reference_is_detected_without_emitting_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            receipt = root / 'before.json'
            receipt.write_text('{"relative": "1234567890-1/api/index.json", "secret_like": "only fixture"}')
            with patch.object(inventory, 'ROOT', root):
                refs, complete = inventory.reference_index([receipt], root.stat().st_dev,
                                                            {'1234567890-1', '1234567890-2'})
        self.assertTrue(complete)
        self.assertEqual(refs, {'1234567890-1': ['before.json'], '1234567890-2': []})
