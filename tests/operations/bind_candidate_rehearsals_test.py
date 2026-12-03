import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    'bind_candidate_rehearsals', ROOT / 'scripts/operations/bind_candidate_rehearsals.py'
)
binding = importlib.util.module_from_spec(spec)
spec.loader.exec_module(binding)


class CandidateRehearsalBindingTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='candidate-rehearsal-binding-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        migration = self.root / 'migration'
        runtime = self.root / 'runtime'
        recovery = self.root / 'recovery'
        migration.mkdir()
        runtime.mkdir()
        recovery.mkdir()
        self.candidate = 'a' * 40
        self.control = 'b' * 40
        self.legacy = '7' * 40
        self.prefix = 'c' * 40
        self.image_id = 'sha256:' + 'd' * 64
        self.args = argparse.Namespace(
            evidence_dir=self.root,
            recovery_dir=recovery,
            candidate_sha=self.candidate,
            control_sha=self.control,
            run_id='123456789',
            api_digest='sha256:' + '1' * 64,
            web_digest='sha256:' + '2' * 64,
            api_image_id=self.image_id,
            prefix_sha=self.prefix,
            require_recovery_candidate_digests=False,
            output=self.root / 'release-binding.json',
        )
        self.write('api-image.json', {
            'api_image_id': self.image_id,
            'api_image_ref': '127.0.0.1:15432/kingturf-erp-api@' + self.args.api_digest,
        })
        prefix = [
            {'path': f'{index:04d}_migration.sql', 'sha256': '0' * 64}
            for index in range(1, 83)
        ]
        prefix[-1]['path'] = '0082_tenant_setting_publish_receipt.sql'
        candidate = prefix + [
            {'path': f'{index:04d}_migration.sql', 'sha256': '1' * 64}
            for index in range(83, 96)
        ] + [{'path': '0096_posted_shipment_quality_reinspection.sql', 'sha256': '2' * 64}]
        self.write('migration/source-manifest.json', {
            'prefix_sha': self.prefix, 'candidate_sha': self.candidate,
            'prefix': prefix, 'candidate': candidate,
        })
        self.write('migration/source-binding.json', {
            'verdict': 'PASS', 'candidate_sha': self.candidate, 'image_id': self.image_id,
        })
        self.write('migration/image-manifest.json', {
            'candidate_sha': self.candidate, 'image_migrations': candidate,
        })
        self.write('migration/prefix-status.json', [
            {'name': row['path'], 'state': 'applied'} for row in prefix
        ])
        self.write('migration/candidate-status.json', [
            {'name': row['path'], 'state': 'applied'} for row in candidate
        ])
        self.write('migration/receipt.json', {
            'verdict': 'PASS', 'candidate_sha': self.candidate, 'prefix_sha': self.prefix,
            'prefix': 'FULLY_MATCHED', 'candidate': 'FULLY_MATCHED',
            'production_accessed': False, 'image_id': self.image_id,
        })
        self.write('migration/prefix-result.json', {
            'verdict': 'FULLY_MATCHED', 'migration_count': 82,
            'last_migration': '0082_tenant_setting_publish_receipt.sql',
        })
        self.write('migration/candidate-result.json', {
            'verdict': 'FULLY_MATCHED', 'migration_count': 96,
            'last_migration': '0096_posted_shipment_quality_reinspection.sql',
        })
        self.write('runtime/runtime-binding.json', {
            'kind': 'isolated_runtime_binding_v1', 'candidate_sha': self.candidate,
            'image_id': self.image_id, 'source_binding': 'verified-git-source',
            'production_accessed': False,
        })
        self.write('runtime/image-source-binding.json', {
            'verdict': 'PASS', 'candidate_sha': self.candidate,
            'image_id': self.image_id, 'source_file_count': 386,
        })
        self.write('runtime/database-pool-failure.json', {'idle_client_error_events': 1, 'codes': ['57P01']})
        self.write('runtime/baseline.json', {'active_alerts': []})
        self.write('runtime/outage.json', {
            'active_alerts': [
                'readiness_or_version_failed', 'api_5xx_rate_high', 'event_queue_unavailable',
            ],
        })
        self.write('runtime/service-recovered.json', {'transitions': [
            {'alert': alert, 'transition': 'RECOVERED'} for alert in (
                'readiness_or_version_failed', 'api_5xx_rate_high', 'event_queue_unavailable',
            )
        ]})
        self.write('runtime/queue-and-latency-triggered.json', {
            'active_alerts': ['event_queue_backlog', 'api_p95_latency_high'],
        })
        self.write('runtime/queue-and-latency-recovered.json', {'transitions': [
            {'alert': alert, 'transition': 'RECOVERED'} for alert in (
                'event_queue_backlog', 'api_p95_latency_high',
            )
        ]})
        recovery_sha = 'f' * 40
        recovery_main_sha = '9' * 40
        recovery_binding = {
            'legacy_business_sha': self.legacy,
            'recovery_release_sha': recovery_sha,
            'recovery_main_sha': recovery_main_sha,
            'api_digest': 'sha256:' + '3' * 64,
            'web_digest': 'sha256:' + '4' * 64,
            'target_manifest_sha256': '5' * 64,
            'recovery_bundle_sha256': '6' * 64,
        }
        self.recovery_approval = {
            'release_sha': self.candidate,
            'image_compatibility_mode': 'compatible_recovery',
            'compatible_recovery': recovery_binding,
        }
        self.recovery_report = {
            'kind': 'compatible_application_recovery_drill_v1',
            'isolated': True,
            'candidate_release_sha': self.candidate,
            'bindings': recovery_binding,
        }
        self.write_recovery(self.recovery_approval, self.recovery_report)
        self.write('recovery/compatible_recovery.json', {
            'kind': 'compatible_application_recovery_v1', 'report_file': 'report.json',
        })
        self.write('recovery/transport-source.json', {
            'kind': 'compatible_recovery_transport_source_v1',
            'artifact_name': 'compatible-recovery-material-' + recovery_sha,
            'export_control_sha': '8' * 40,
            'run_id': 987654,
        })

    def write(self, relative, value):
        (self.root / relative).write_text(json.dumps(value) + '\n')

    def write_recovery(self, approval, report):
        self.write('recovery/report.json', report)
        report_bytes = (self.root / 'recovery/report.json').read_bytes()
        self.write('recovery/migration-recovery-approval.json', {
            **approval,
            'compatible_recovery': {
                **approval['compatible_recovery'],
                'report_sha256': hashlib.sha256(report_bytes).hexdigest(),
            },
        })

    def test_binds_exact_candidate_control_run_oci_and_successful_isolated_evidence(self):
        report = binding.bind(self.args)
        self.assertEqual(report['verdict'], 'PASS')
        self.assertEqual(report['candidateSha'], self.candidate)
        self.assertEqual(report['controlSha'], self.control)
        self.assertEqual(report['workflowRunId'], '123456789')
        self.assertEqual(report['apiDigest'], self.args.api_digest)
        self.assertEqual(report['webDigest'], self.args.web_digest)
        self.assertEqual(report['recovery']['legacyBusinessSha'], self.legacy)
        self.assertEqual(report['recovery']['releaseSha'], 'f' * 40)
        self.assertEqual(report['recovery']['controlSha'], '8' * 40)
        self.assertEqual(report['recovery']['mainSha'], '9' * 40)
        self.assertEqual(report['migrationPrefix']['candidateMigrationCount'], 96)
        self.assertTrue(report['runtime']['databaseDownAlertedAndRecovered'])
        self.assertGreater(len(report['evidenceSha256']), 1)

    def test_live_prefix_is_bound_to_approved_registry(self):
        self.args.prefix_sha = self.legacy
        self.args.require_live_prefix = True
        paths = ('migration/source-manifest.json', 'migration/receipt.json')
        for name in paths:
            report = json.loads((self.root / name).read_bytes())
            self.write(name, dict(report, prefix_sha=self.legacy))
        source = json.loads((self.root / paths[0]).read_bytes())
        prefix = {'release_sha': self.legacy, 'registry': [
            {'name': row['path'], 'checksum': row['sha256']} for row in source['prefix']
        ]}
        self.write_recovery(self.recovery_approval, dict(self.recovery_report, legacy_prefix=prefix))
        self.assertEqual(binding.bind(self.args)['verdict'], 'PASS')
        prefix['registry'][0]['checksum'] = 'e' * 64
        self.write_recovery(self.recovery_approval, dict(self.recovery_report, legacy_prefix=prefix))
        with self.assertRaisesRegex(ValueError, 'approved_recovery_prefix'):
            binding.bind(self.args)

    def test_stopped_resume_reuses_both_exact_images_from_recovery_report(self):
        self.args.require_recovery_candidate_digests = True
        with self.assertRaisesRegex(ValueError, 'candidate_image_digest_mismatch'):
            binding.bind(self.args)
        publication = {'api_digest': self.args.api_digest, 'web_digest': self.args.web_digest}
        self.write_recovery(self.recovery_approval, dict(self.recovery_report, candidate_publication=publication))
        self.assertEqual(binding.bind(self.args)['verdict'], 'PASS')
        for image in ('api_digest', 'web_digest'):
            substituted = dict(publication, **{image: 'sha256:' + '0' * 64})
            self.write_recovery(self.recovery_approval, dict(self.recovery_report, candidate_publication=substituted))
            with self.assertRaisesRegex(ValueError, 'candidate_image_digest_mismatch'):
                binding.bind(self.args)

    def test_rejects_wrong_candidate_or_legacy_in_otherwise_bound_reports(self):
        correct = self.recovery_approval['compatible_recovery']
        for name, approval_overrides, report_overrides in (
            ('approval names another B', {'release_sha': 'e' * 40}, {}),
            ('successful drill names another B', {}, {'candidate_release_sha': 'e' * 40}),
            ('successful drill used a different L', {}, {
                'bindings': {**correct, 'legacy_business_sha': 'e' * 40},
            }),
            ('L is not a commit SHA', {
                'compatible_recovery': {**correct, 'legacy_business_sha': 'main'},
            }, {'bindings': {**correct, 'legacy_business_sha': 'main'}}),
            ('L is the recovery application', {
                'compatible_recovery': {**correct, 'legacy_business_sha': 'f' * 40},
            }, {'bindings': {**correct, 'legacy_business_sha': 'f' * 40}}),
        ):
            with self.subTest(name=name):
                self.write_recovery(
                    {**self.recovery_approval, **approval_overrides},
                    {**self.recovery_report, **report_overrides},
                )
                with self.assertRaisesRegex(ValueError, 'compatible_recovery_R_is_not_bound_to_candidate_B'):
                    binding.bind(self.args)

    def test_rejects_wrong_candidate_prefix_image_and_failed_recovery(self):
        cases = (
            ('candidate SHA', lambda: setattr(self.args, 'candidate_sha', 'e' * 40)),
            ('prefix receipt', lambda: self.write('migration/receipt.json', {
                'verdict': 'PASS', 'candidate_sha': self.candidate, 'prefix_sha': 'f' * 40,
                'prefix': 'FULLY_MATCHED', 'candidate': 'FULLY_MATCHED',
                'production_accessed': False, 'image_id': self.image_id,
            })),
            ('image source', lambda: self.write('runtime/image-source-binding.json', {
                'verdict': 'PASS', 'candidate_sha': self.candidate,
                'image_id': 'sha256:' + 'e' * 64, 'source_file_count': 386,
            })),
            ('runtime recovery', lambda: self.write('runtime/service-recovered.json', {'transitions': []})),
            ('incompatible R selection', lambda: self.write('recovery/migration-recovery-approval.json', {
                'release_sha': self.candidate,
                'image_compatibility_mode': 'compatible_recovery',
                'compatible_recovery': {
                    'legacy_business_sha': self.candidate,
                    'recovery_release_sha': self.candidate,
                    'recovery_main_sha': '9' * 40,
                    'api_digest': 'sha256:' + '3' * 64,
                    'web_digest': 'sha256:' + '4' * 64,
                    'report_sha256': '0' * 64,
                },
            })),
            ('identical B and R OCI pair', lambda: self.write('recovery/migration-recovery-approval.json', {
                'release_sha': self.candidate,
                'image_compatibility_mode': 'compatible_recovery',
                'compatible_recovery': {
                    'legacy_business_sha': self.candidate,
                    'recovery_release_sha': 'f' * 40,
                    'recovery_main_sha': '9' * 40,
                    'api_digest': self.args.api_digest,
                    'web_digest': self.args.web_digest,
                    'report_sha256': '0' * 64,
                },
            })),
        )
        for name, mutate in cases:
            with self.subTest(name=name):
                self.setUp()
                mutate()
                with self.assertRaises(ValueError):
                    binding.bind(self.args)
                # Each subcase rebuilds its own temporary evidence tree.
                self.tearDown()
                self.setUp()

    def test_rejects_missing_evidence_or_wrong_run_and_digests(self):
        original_run = self.args.run_id
        self.args.run_id = 'not-a-run'
        with self.assertRaisesRegex(ValueError, 'run_id_or_oci_digest_invalid'):
            binding.bind(self.args)
        self.args.run_id = original_run
        self.args.api_digest = 'latest'
        with self.assertRaisesRegex(ValueError, 'run_id_or_oci_digest_invalid'):
            binding.bind(self.args)
        self.args.api_digest = 'sha256:' + '1' * 64
        (self.root / 'runtime/outage.json').unlink()
        with self.assertRaisesRegex(ValueError, 'evidence_missing'):
            binding.bind(self.args)


if __name__ == '__main__':
    unittest.main()
