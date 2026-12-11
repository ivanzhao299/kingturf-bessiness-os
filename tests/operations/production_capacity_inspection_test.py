import importlib.util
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
        mount_tree = '{"filesystems":[{"target":"/data"}]}'
        usage = shutil._ntuple_diskusage(capacity.MIN_FREE * 2, capacity.MIN_FREE, 256)
        with (patch.object(capacity, 'output', side_effect=['/data ext4', mount_tree]),
              patch.object(Path, 'is_symlink', return_value=False),
              patch.object(Path, 'stat'), patch.object(shutil, 'disk_usage', return_value=usage),
              patch.object(capacity, 'allocated'), patch.object(capacity, 'docker_storage'),
              patch.object(capacity, 'backup_plan')):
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
