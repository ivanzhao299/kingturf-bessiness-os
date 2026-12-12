import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[2] / 'scripts/operations/inspect_production_capacity.py'
SPEC = importlib.util.spec_from_file_location('production_capacity', SCRIPT)
capacity = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(capacity)


class ProductionCapacityInspectionTest(unittest.TestCase):
    @patch.object(capacity, 'allocated')
    @patch.object(capacity, 'output', return_value='/ ext4')
    def test_root_fallback_is_not_inspected(self, _output, allocated):
        self.assertEqual(capacity.inspect()['status'], 'mount_unverified')
        allocated.assert_not_called()

    def test_below_floor_still_returns_capacity(self):
        mount_tree = '{"filesystems":[{"target":"/data","id":1,"maj:min":"8:1"}]}'
        usage = shutil._ntuple_diskusage(capacity.MIN_FREE * 2, capacity.MIN_FREE, 256)
        with (patch.object(capacity, 'output', side_effect=['/data ext4', mount_tree]),
              patch.object(Path, 'is_symlink', return_value=False),
              patch.object(Path, 'stat'), patch.object(shutil, 'disk_usage', return_value=usage),
              patch.object(capacity, 'allocated'), patch.object(capacity, 'docker_storage'),
              patch.object(capacity, 'backup_plan'), patch.object(capacity, 'filesystem_usage')):
            result = capacity.inspect()
        self.assertEqual(result['status'], 'collected')
        self.assertEqual(result['disk']['release_floor_shortfall_bytes'], capacity.MIN_FREE - 256)

    def test_path_checks_reject_links_and_nested_mounts(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            alias = folder / 'alias'
            alias.symlink_to(folder)
            self.assertEqual(capacity.path_status(alias, folder.stat().st_dev)[0], 'outside_scope')
        with patch.object(capacity, 'du') as du:
            result = capacity.allocated(capacity.PERSISTENT, 1, [capacity.ATTACHMENTS])
        self.assertEqual(result['status'], 'nested_mount')
        du.assert_not_called()

    def test_du_error_is_a_lower_bound(self):
        result = subprocess.CompletedProcess([], 1, '1024\t/private/path\0')
        with patch.object(capacity, 'read_command', return_value=result):
            self.assertEqual(capacity.du(capacity.DATA), ('lower_bound', 1024))

    def test_docker_excludes_nested_mounts_but_measures_their_layer_sources(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            overlay = root / 'overlay2'
            mount = overlay / 'merged\\[a]'
            near_match = overlay / 'merged\\a'
            other = root / 'private-directory'
            for path in (mount, near_match, other):
                path.mkdir(parents=True)
            (overlay / 'source-layer').write_bytes(b'x' * 65536)
            (mount / 'exclude-me').write_bytes(b'y' * 262144)
            (near_match / 'keep-me').write_bytes(b'y' * 65536)
            (other / 'keep-private').write_bytes(b'z' * 4096)
            mounts = {capacity.DATA: {(1, '8:1')}, mount: {(2, '8:1')}}
            with patch.object(capacity, 'mount_snapshot', return_value=mounts):
                usage = capacity.docker_usage(root, root.stat().st_dev, mounts)
        self.assertEqual(usage['status'], 'measured')
        self.assertEqual(usage['excluded_mounts'], 1)
        self.assertGreaterEqual(usage['subdirectories_bytes']['overlay2'], 131072)
        self.assertLess(usage['allocated_bytes'], 262144)
        self.assertNotIn('private-directory', usage['subdirectories_bytes'])

    def test_docker_discards_sizes_after_mounts_change(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            mount = root / 'merged'
            before = {capacity.DATA: {(1, '8:1')}, mount: {(2, '8:1')}}
            after = {capacity.DATA: {(1, '8:1')}, mount: {(3, '0:9')}}
            with patch.object(capacity, 'mount_snapshot', return_value=after):
                result = capacity.docker_usage(root, root.stat().st_dev, before)
        self.assertEqual(result, {'status': 'mount_changed'})

    def test_filesystem_aggregates_unknown_files_without_reporting_their_names(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            containerd = root / 'containerd'
            containerd.mkdir()
            (containerd / 'layer').write_bytes(b'x' * 65536)
            (root / 'private-file').write_bytes(b'z' * 16384)
            mounts = {root: {(1, '8:1')}}
            with (patch.object(capacity, 'DATA', root),
                  patch.object(capacity, 'mount_snapshot', return_value=mounts)):
                report = capacity.filesystem_usage(root.stat().st_dev, mounts, 65536)
        self.assertEqual(report['status'], 'measured')
        self.assertGreaterEqual(report['known_entries_bytes']['containerd'], 65536)
        self.assertGreaterEqual(report['largest_other_entries'][0]['allocated_bytes'], 16384)
        self.assertEqual(report['largest_other_entries'][0]['kind'], 'file')
        self.assertNotIn('private-file', str(report))

    def test_deleted_open_files_are_counted_once_per_inode(self):
        with tempfile.TemporaryDirectory() as temp, tempfile.TemporaryFile(dir=temp) as unlinked:
            unlinked.write(b'x' * 4096)
            unlinked.flush()
            allocated = os.fstat(unlinked.fileno()).st_blocks * 512
            for pid in ('1', '2'):
                folder = Path(temp) / pid / 'fd'
                folder.mkdir(parents=True)
                (folder / '0').symlink_to(f'/proc/self/fd/{unlinked.fileno()}')
            report = capacity.deleted_open_usage(Path(temp).stat().st_dev, Path(temp))
        self.assertEqual(report, {'status': 'lower_bound', 'allocated_bytes': allocated, 'files': 1})

    def test_missing_current_inputs_do_not_turn_historical_sizes_into_capacity(self):
        with (patch.object(capacity, 'attachment_tar', return_value={'status': 'unavailable'}),
              patch.object(capacity, 'database_bytes', return_value=1000),
              patch.object(capacity, 'observed_backup_sizes', return_value={'largest_bytes': 3000})):
            result = capacity.backup_plan(1, [])
        self.assertIsNone(result['joint_backup_planning_bytes'])

    def test_history_reports_complete_triplets_without_names(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            for suffix in ('.dump', '.attachments.tar', '.config.tar'):
                (directory / ('application-111-2' + suffix)).write_bytes(b'test')
            (directory / 'application-222-1.dump').write_bytes(b'x' * 99)
            with patch.object(capacity, 'RELEASE_BACKUPS', directory):
                observed = capacity.observed_backup_sizes(directory.stat().st_dev, [])
        self.assertEqual(observed, {'status': 'measured', 'file_sets': 1, 'latest_bytes': 12,
                                    'largest_bytes': 12})
