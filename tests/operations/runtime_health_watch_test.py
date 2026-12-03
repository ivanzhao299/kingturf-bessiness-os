import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('runtime_health_watch', ROOT/'scripts/operations/runtime_health_watch.py')
watch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watch)


class RuntimeHealthWatchTest(unittest.TestCase):
    def args(self, state):
        return type('Args', (), {
            'scope': 'isolated', 'run_id': 'test-run-123',
            'api_container': 'kt-m4-test-run-123-api',
            'db_container': 'kt-m4-test-run-123-db',
            'base_url': 'http://127.0.0.1:32100', 'expected_sha': 'a'*40,
            'state_file': state, 'window_seconds': 60, 'minimum_requests': 1,
            'max_5xx_rate': .05, 'max_p95_ms': 1500,
            'max_pending': 100, 'max_pending_age_seconds': 300,
            'max_dead_letter': 0,
        })()

    def test_p95_uses_nearest_rank_and_empty_window_is_none(self):
        self.assertEqual(watch.percentile95([12, 1, 5, 7, 9]), 12)
        self.assertIsNone(watch.percentile95([]))

    def test_isolated_scope_requires_pair_owned_by_same_run_and_correct_roles(self):
        labels = {
            'kt-m4-test-run-123-api': {
                'com.kingturf.scope': watch.ISOLATED_SCOPE,
                'com.kingturf.run-id': 'test-run-123',
                'com.kingturf.container-role': 'api',
            },
            'kt-m4-test-run-123-db': {
                'com.kingturf.scope': watch.ISOLATED_SCOPE,
                'com.kingturf.run-id': 'test-run-123',
                'com.kingturf.container-role': 'postgres',
            },
        }
        with mock.patch.object(watch, 'container_metadata', side_effect=labels.__getitem__):
            watch.validate_scope('isolated', 'test-run-123', *tuple(labels))
            labels['kt-m4-test-run-123-db']['com.kingturf.run-id'] = 'other-run'
            with self.assertRaisesRegex(RuntimeError, 'not_owned'):
                watch.validate_scope('isolated', 'test-run-123', *tuple(labels))

    def test_public_probe_targets_are_forbidden(self):
        with self.assertRaisesRegex(RuntimeError, 'loopback'):
            watch.probe('https://example.invalid', 'a'*40)
        with self.assertRaisesRegex(RuntimeError, 'loopback'):
            watch.probe('http://127.0.0.1:80?token=bad', 'a'*40)

    def test_request_log_parser_keeps_only_status_and_duration(self):
        lines = [
            '2026-12-02T00:00:00Z {"event":"http.request.completed","statusCode":503,"durationMs":42,"correlationId":"private"}',
            '{"event":"http.request.failed","pathname":"/secret/path","statusCode":500}',
            '{not-json',
        ]
        with mock.patch.object(watch, 'docker', return_value='\n'.join(lines)):
            self.assertEqual(watch.request_samples('kt-m4-test-run-123-api', 30), [
                {'status': 503, 'duration_ms': 42.0},
            ])

    def test_trigger_then_recovery_is_persisted_without_business_payload(self):
        with tempfile.TemporaryDirectory(prefix='runtime-watch-test-') as temporary:
            state = Path(temporary)/'state.json'
            args = self.args(state)
            with mock.patch.object(watch, 'validate_scope'), \
                 mock.patch.object(watch, 'request_samples', return_value=[{'status': 503, 'duration_ms': 1600.0}]), \
                 mock.patch.object(watch, 'probe', return_value={
                     'health': {'status': 200, 'ok': True},
                     'ready': {'status': 503, 'ok': False},
                     'version': {'status': 200, 'ok': True},
                 }), \
                 mock.patch.object(watch, 'queue_snapshot', return_value={
                     'pending': 0, 'processing': 0, 'dead_letter': 0, 'oldest_pending_seconds': 0,
                 }):
                failed = watch.observe(args)
            self.assertEqual(failed['active_alerts'], [
                'api_5xx_rate_high', 'api_p95_latency_high', 'readiness_or_version_failed',
            ])
            self.assertTrue(all(item['transition'] == 'TRIGGERED' for item in failed['transitions']))
            self.assertNotIn('private', state.read_text())
            with mock.patch.object(watch, 'validate_scope'), \
                 mock.patch.object(watch, 'request_samples', return_value=[{'status': 200, 'duration_ms': 4.0}]), \
                 mock.patch.object(watch, 'probe', return_value={
                     'health': {'status': 200, 'ok': True},
                     'ready': {'status': 200, 'ok': True},
                     'version': {'status': 200, 'ok': True},
                 }), \
                 mock.patch.object(watch, 'queue_snapshot', return_value={
                     'pending': 0, 'processing': 0, 'dead_letter': 0, 'oldest_pending_seconds': 0,
                 }):
                recovered = watch.observe(args)
            self.assertEqual(recovered['active_alerts'], [])
            self.assertEqual({item['transition'] for item in recovered['transitions']}, {'RECOVERED'})
            self.assertEqual(state.stat().st_mode & 0o777, 0o600)

    def test_queue_backlog_and_unavailable_database_are_not_reported_as_zero(self):
        with tempfile.TemporaryDirectory(prefix='runtime-watch-queue-') as temporary:
            args = self.args(Path(temporary)/'state.json')
            with mock.patch.object(watch, 'validate_scope'), \
                 mock.patch.object(watch, 'request_samples', return_value=[]), \
                 mock.patch.object(watch, 'probe', return_value={
                     'health': {'status': 200, 'ok': True},
                     'ready': {'status': 200, 'ok': True},
                     'version': {'status': 200, 'ok': True},
                 }), \
                 mock.patch.object(watch, 'queue_snapshot', return_value={
                     'pending': 101, 'processing': 2, 'dead_letter': 1, 'oldest_pending_seconds': 301,
                 }):
                sample = watch.observe(args)
            self.assertIn('event_queue_backlog', sample['active_alerts'])
            self.assertIn('event_queue_dead_letter', sample['active_alerts'])
            with mock.patch.object(watch, 'docker', side_effect=RuntimeError('docker_read_failed')):
                self.assertIsNone(watch.queue_snapshot(args.db_container))


if __name__ == '__main__':
    unittest.main()
