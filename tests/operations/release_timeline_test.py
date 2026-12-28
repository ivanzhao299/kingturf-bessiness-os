"""Unit tests for best-effort application release timeline (no Docker required)."""
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


def load_release():
    path = Path(__file__).resolve().parents[2] / 'scripts/application_release.py'
    spec = importlib.util.spec_from_file_location('timeline_test_release', path)
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {'oci_image_transport': types.ModuleType('oci_image_transport')}):
        spec.loader.exec_module(module)
    return module


release = load_release()


class TimelineTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.bundle = Path(self.temp.name)
        self.path = self.bundle / 'release-timeline.jsonl'

    def records(self):
        return [json.loads(line) for line in self.path.read_text().splitlines()]

    def test_fixed_fields_and_utc(self):
        release.timeline(self.bundle, 'backup_begin', service='private', started_at='private')
        release.timeline(self.bundle, 'not-an-event')
        rows = self.records()
        self.assertEqual(len(rows), 1)
        self.assertEqual(set(rows[0]), {'schema_version', 'event', 'at'})
        self.assertEqual(rows[0]['schema_version'], 1)
        self.assertTrue(rows[0]['at'].endswith('+00:00'))
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_only_valid_runtime_fields_are_written(self):
        release.timeline(self.bundle, 'container_healthy', service='api',
                         started_at='2026-12-23T12:30:40.123456789Z',
                         healthy_at='secret')
        release.timeline(self.bundle, 'container_healthy', service='web',
                         started_at='0001-01-01T00:00:00Z',
                         healthy_at='2026-02-31T12:30:40Z')
        first, second = self.records()
        self.assertEqual(first['started_at'], '2026-12-23T12:30:40.123456789Z')
        self.assertNotIn('healthy_at', first)
        self.assertNotIn('started_at', second)
        self.assertNotIn('healthy_at', second)

    def test_inspect_uses_verified_ids_and_filters_output(self):
        runtime = {'images': {s: {'container_id': c * 64} for s, c in [('api', 'a'), ('web', 'b')]}}
        result = types.SimpleNamespace(returncode=0, stdout=(
            b'2026-12-23T12:30:40Z healthy private "2026-12-23T12:30:45Z"'))
        with patch.object(release.subprocess, 'run', return_value=result) as run:
            release.timeline_runtime(self.bundle, runtime)
        self.assertEqual(run.call_count, 2)
        self.assertEqual([r['service'] for r in self.records()], ['api', 'web'])
        self.assertNotIn('private diagnostic', self.path.read_text())
        self.assertEqual(self.records()[0]['healthy_at'], '2026-12-23T12:30:45Z')

    def test_failures_are_nonfatal_and_do_not_follow_symlinks(self):
        with patch.object(release.os, 'open', side_effect=OSError('private')):
            release.timeline(self.bundle, 'operation_failed')
        with patch.object(release.subprocess, 'run', side_effect=OSError('private')):
            release.timeline_runtime(self.bundle, {'images': {'api': {'container_id': 'a' * 64}}})
        target = self.bundle / 'target'
        target.write_text('unchanged')
        self.path.symlink_to(target)
        release.timeline(self.bundle, 'operation_failed')
        self.assertEqual(target.read_text(), 'unchanged')

    def test_untrusted_container_id_is_never_inspected(self):
        with patch.object(release.subprocess, 'run') as run:
            release.timeline_runtime(self.bundle, {'images': {
                'api': {'container_id': '--private'}, 'web': {'container_id': ''}}})
        run.assert_not_called()
        self.assertFalse(self.path.exists())


if __name__ == '__main__':
    unittest.main()
