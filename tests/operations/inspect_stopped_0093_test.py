import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    'inspect_stopped_0093', ROOT / 'scripts/operations/inspect_stopped_0093.py')
inspection = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inspection)


class RecoveryInspectionTest(unittest.TestCase):
    def test_expected_prefix_matches_the_retained_history(self):
        migrations = sorted((ROOT / 'packages/database/migrations').glob('[0-9][0-9][0-9][0-9]_*.sql'))
        rows = [{'name': path.name, 'checksum': hashlib.sha256(path.read_bytes()).hexdigest()}
                for path in migrations[:92]]
        receipt = inspection.checked_registry(rows)
        self.assertEqual(receipt['last'], '0092_shipment_return_receipts.sql')
        self.assertFalse(receipt['0093_registered'])
        with self.assertRaisesRegex(RuntimeError, 'already registered'):
            inspection.checked_registry([*rows, {'name': '0093_commission_accounting_periods.sql'}])
        rows[0]['checksum'] = '0' * 64
        with self.assertRaisesRegex(RuntimeError, 'names or checksums differ'):
            inspection.checked_registry(rows)

    def test_original_joint_backup_hashes_both_files_without_rewriting_them(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            backup_root = root / '.release-backups'
            backup_root.mkdir()
            evidence = root / '.release-migration-evidence'
            evidence.mkdir()
            backup = {'restore_rehearsal': 'PASS'}
            for key, name in (('database_dump', 'wave2-20261203T043523Z.dump'),
                              ('attachments_archive', 'attachments-20261203T043523Z.tar.gz')):
                payload = key.encode()
                (backup_root / name).write_bytes(payload)
                backup[key] = {'file': name, 'sha256': hashlib.sha256(payload).hexdigest()}
            (evidence / 'backup_restore.json').write_text(json.dumps(backup))
            with patch.object(inspection, 'EXPECTED_DUMP', backup['database_dump']['sha256']):
                checked = inspection.checked_backup(root)
                self.assertEqual(checked['attachments_archive'], backup['attachments_archive'])
                (backup_root / backup['attachments_archive']['file']).write_bytes(b'changed')
                with self.assertRaisesRegex(RuntimeError, 'file checksum differs'):
                    inspection.checked_backup(root)
