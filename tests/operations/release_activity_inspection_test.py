from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
from pathlib import Path
import unittest
import tempfile
import re
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location('release_activity', Path(__file__).resolve().parents[2] / 'scripts/operations/inspect_release_activity.py')
activity = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(activity)
AT = datetime(2026, 12, 13, 2, 45, tzinfo=timezone.utc)


class ReleaseActivityInspectionTest(unittest.TestCase):
    def test_cron_reports_actor_and_scope_without_raw_command(self):
        row = activity.cron_event(AT, f' (root) CMD (/usr/bin/find {activity.ROOT}/{activity.RUN} --token=fixture) ', 'fixture')
        self.assertEqual(row['actor'], 'root')
        self.assertEqual(row['command_family'], 'find')
        self.assertTrue(row['mentions_exact_old_run'])
        self.assertNotIn('--token', repr(row))

    def test_ssh_keeps_identity_and_time_but_excludes_address_and_key(self):
        row = activity.ssh_event(AT, 'Accepted publickey for fixture from 192.0.2.8 port 12 ssh2: SHA256:fixture', 'fixture')
        self.assertEqual(row['actor'], 'fixture')
        self.assertEqual(row['method'], 'publickey')
        self.assertNotIn('192.0.2.8', repr(row))
        self.assertNotIn('SHA256', repr(row))

    def test_units_are_matched_by_structured_name_and_action(self):
        row = activity.unit_event(AT, {'UNIT': 'backup.timer', 'MESSAGE': 'Started backup timer with fixture metadata.'})
        self.assertEqual(row['unit'], 'backup.timer')
        self.assertEqual(row['action'], 'Started')
        self.assertNotIn('fixture', repr(row))
        self.assertIsNone(activity.unit_event(AT, {'UNIT': 'misleading raw value', 'MESSAGE': 'Started a unit'}))

    def test_legacy_syslog_uses_host_timezone(self):
        host = timezone(timedelta(hours=8))
        self.assertEqual(activity.parse_log_timestamp('Dec 13 10:45:00', AT, host), AT)
        with tempfile.TemporaryDirectory() as temp:
            file = Path(temp) / 'syslog'
            file.write_text('Dec 13 02:45:00 test CRON[42]: (root) CMD (/usr/bin/find target)\n')
            pattern = re.compile(r'^'+activity.LOG_TIMESTAMP+r'\s+\S+\s+CRON\[\d+\]:\s*(.*)$')
            with patch.object(activity, 'ZoneInfo') as zone:
                zone.from_file.return_value = timezone.utc
                coverage, rows = activity.tail_logs([file], pattern, activity.cron_event,
                                                    activity.EVENT_FROM, activity.EVENT_TO)
        self.assertEqual(coverage['unparsed_relevant_time'], 0)
        self.assertEqual(rows[0]['at_utc'], activity.fmt(AT))

    def test_receipt_requires_completed_action_for_the_exact_run(self):
        run = activity.RUN
        self.assertEqual(activity.receipt_outcome(f'removed {activity.ROOT}/{run}'), 'reported_removed')
        self.assertEqual(activity.receipt_outcome(f'moved old recovery directory {run}'), 'reported_moved')
        self.assertEqual(activity.receipt_outcome(f'would remove {run}'), 'reference_without_completed_operation')
        self.assertEqual(activity.receipt_outcome(f'failed to remove {run}'), 'reference_without_completed_operation')
        self.assertEqual(activity.receipt_outcome(f'not removed directory {run}'), 'reference_without_completed_operation')
        self.assertEqual(activity.receipt_outcome(f'already deleted old directory {run}'), 'reference_without_completed_operation')
        self.assertEqual(activity.receipt_outcome(f'kept {run}; removed 48208278664-1'), 'reference_without_completed_operation')
        self.assertEqual(activity.receipt_outcome(f'{{"removed":["{run}"],"kept":["48208278664-1"]}}'), 'reported_removed')

    def test_matched_receipt_evidence_keeps_only_fixed_tokens_and_the_hash(self):
        raw = f'retention: kept 48208278664-1; pruned={activity.RUN}, to=/hidden/example bearer=LOREM1234'
        observed = activity.matched_receipt_evidence(raw)
        self.assertEqual(observed['message_sha256'], hashlib.sha256(raw.encode()).hexdigest())
        self.assertEqual(observed['grammar'][:11], ['retention', ':', 'kept', 'another_run', ';', 'pruned', '=',
                                                   'observed_run', ',', 'to', '='])
        for sensitive in ('48208278664-1', activity.RUN, 'hidden', 'example', 'bearer', 'LOREM1234'):
            self.assertNotIn(sensitive, repr(observed))
        self.assertEqual(activity.matched_receipt_evidence('x' * 2049)['grammar'], [])
