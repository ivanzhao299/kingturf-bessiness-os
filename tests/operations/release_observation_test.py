"""Check the artifact boundary and the runner EXIT trap without SSH or production I/O."""
from datetime import datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / 'scripts/operations/release_observation.py'
spec = importlib.util.spec_from_file_location('observer', SCRIPT)
obs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(obs)
STAMP = datetime(2026, 12, 28, 5, 10, tzinfo=timezone.utc)
EVENT = {'schema_version': 1, 'event': 'backup_begin', 'at': STAMP.isoformat()}


class ObservationTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_only_in_window_status_counts_leave_the_host(self):
        access = self.root / 'access'
        access.write_text(''.join(
            f'127.0.0.1 - - [28/Dec/2026:13:{minute:02}:00 +0800] "GET /private HTTP/1.1" {code} 1\n'
            for minute, code in [(9, 500), (10, 502), (10, 200), (11, 504)]))
        sample = obs.ingress(access, STAMP, STAMP + timedelta(minutes=1))
        self.assertEqual(sample['codes'], {'502': 1, '200': 1})
        self.assertEqual(sample['state'], 'sampled')
        self.assertNotIn('private', json.dumps(sample))
        access.write_text('a - - [28/Dec/2026:13:10:00 +0800] "GET / HTTP/1.1" 200 1\n')
        self.assertEqual(obs.ingress(access, STAMP, STAMP + timedelta(minutes=1))['state'], 'partial')
        access.write_text('unrecognized private format')
        self.assertEqual(obs.ingress(access, STAMP, STAMP)['state'], 'partial')

    def test_denied_log_and_corrupt_tail_do_not_erase_prior_events(self):
        (self.root / 'release-timeline.jsonl').write_text(json.dumps(EVENT) + '\n{"private"')
        with patch.object(obs, 'ingress', side_effect=PermissionError):
            result = obs.collect(self.root)
        self.assertEqual(result, {'events': [EVENT], 'partial': True, 'ingress': {'state': 'unavailable'}})

    def test_runner_rejects_unapproved_fields_values_and_partial_input(self):
        raw = {'events': [EVENT, dict(EVENT, private='private'), dict(EVENT, event='private'),
                          dict(EVENT, at='private'), dict(EVENT, event='container_healthy',
                                                          service='api', started_at='private')],
               'partial': False, 'ingress': {'state': 'sampled', 'codes': {'private': 1},
                                              'from_utc': STAMP.isoformat(), 'until_utc': STAMP.isoformat()}}
        obs.export(json.dumps(raw), self.root, 'recorded')
        self.assertEqual(json.loads((self.root / 'release-timeline.jsonl').read_text()), EVENT)
        self.assertEqual(json.loads((self.root / 'observation.json').read_text()),
                         {'timeline': 'partial', 'ingress': {'state': 'unavailable'}, 'probe': 'recorded'})

    def test_missing_health_time_preserves_verified_start(self):
        event = dict(EVENT, event='container_healthy', service='web', started_at='2026-12-28T05:10:01Z')
        obs.export(json.dumps({'events': [event], 'partial': False, 'ingress': {}}), self.root, 'partial')
        self.assertEqual(json.loads((self.root / 'release-timeline.jsonl').read_text()), event)
        self.assertEqual(json.loads((self.root / 'observation.json').read_text())['timeline'], 'partial')

    def test_probe_early_exit_preserves_samples_and_exit_status(self):
        shell = (ROOT / 'scripts/recover_application_images.sh').read_text()
        fragment = shell[shell.index('observer=scripts/'):shell.index('trap finish_observation EXIT') +
                                                        len('trap finish_observation EXIT')]
        results = self.root / 'results'
        results.mkdir()
        (results / 'precheck.jsonl').write_text(json.dumps({'previous_sha': 'a' * 40}))
        program = """
set -euo pipefail
artifact=$1
RELEASE_SHA=$2
PROD_SSH_USER=unused PROD_SSH_HOST=unused remote=unused
ssh_args=()
timeout() { cat >/dev/null; echo "$DATA"; }
python3() {
  if [[ "$1" = scripts/operations/release_probe.py ]]; then
    [[ "$4" = --previous-sha && "$5" = "$OLD_SHA" ]] || return 17
    echo '{}' > "$7"
    return 31
  fi
  command python3 "$@"
}
""" + fragment + '\nwait "$probe_pid" || true\nexit 23'
        run = subprocess.run(['bash', '-c', program, 'test', str(self.root), 'b' * 40],
                             env={'OLD_SHA': 'a' * 40, 'DATA': json.dumps({
                                 'events': [EVENT], 'partial': False, 'ingress': {'state': 'unavailable'}})},
                             cwd=ROOT, capture_output=True, timeout=10)
        self.assertEqual(run.returncode, 23)
        self.assertEqual(json.loads((results / 'observation.json').read_text())['probe'], 'partial')
        self.assertEqual(json.loads((results / 'release-timeline.jsonl').read_text()), EVENT)

    def test_exit_trap_preserves_success_and_failure_when_telemetry_fails(self):
        shell = (ROOT / 'scripts/recover_application_images.sh').read_text()
        fragment = shell[shell.index('observer=scripts/'):shell.index('trap finish_observation EXIT') +
                                                        len('trap finish_observation EXIT')]
        for status in (0, 23):
            with self.subTest(status=status):
                results = self.root / str(status) / 'results'
                results.mkdir(parents=True)
                (results / 'precheck.jsonl').write_text(json.dumps({'previous_sha': 'a' * 40}))
                # No network-capable sampler or SSH process is launched.
                program = """
set -euo pipefail
artifact=$1
RELEASE_SHA=$2
PROD_SSH_USER=unused PROD_SSH_HOST=unused remote=unused
ssh_args=()
timeout() { return 124; }
python3() {
  if [[ "$1" = scripts/operations/release_probe.py ]]; then return 31; fi
  command python3 "$@"
}
""" + fragment + '\nwait "$probe_pid" || true\nexit "$3"'
                run = subprocess.run(['bash', '-c', program, 'test', str(results.parent), 'b' * 40,
                                      str(status)], cwd=ROOT, capture_output=True, timeout=10)
                self.assertEqual(run.returncode, status)
                self.assertEqual(json.loads((results / 'observation.json').read_text()),
                                 {'timeline': 'unavailable', 'ingress': {'state': 'unavailable'},
                                  'probe': 'unavailable'})
