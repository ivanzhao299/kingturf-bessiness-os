from hashlib import sha256
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

import yaml


RELEASE = Path(__file__).resolve().parents[2] / '.github/workflows/release.yml'


class ReleaseReceiptWorkflowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        jobs = yaml.safe_load(RELEASE.read_text())['jobs']
        cls.deploy_step = next(step for step in jobs['deploy']['steps']
                               if step.get('name') == 'Verify public application bytes against the approved Web image')
        cls.receipt_step = next(step for step in jobs['post']['steps']
                               if step.get('name', '').startswith('Write the release receipt'))

    def setUp(self):
        self.scratch = Path(self.enterContext(TemporaryDirectory()))
        self.candidate = {'commitSha': 'a' * 40, 'runId': '123',
                          'apiDigest': 'sha256:' + '7' * 64, 'webDigest': 'sha256:' + '8' * 64}
        control_sha, recovery_sha = 'b' * 40, 'c' * 40
        report_candidate = dict(self.candidate, manifestSha256='1' * 64)
        web_binding = {key: self.candidate[key] for key in ('commitSha', 'runId', 'webDigest')}
        web_binding['controlSha'] = control_sha
        m4_hash = self.write_json('verified-m4/journey-evidence.json', {
            'candidate': report_candidate, 'suiteId': 'mvp-full', 'journeys': [{}] * 14,
        })
        self.write_json('verified-m4/m4-release-binding.json', {
            **self.candidate, 'schemaVersion': 1, 'controlSha': control_sha,
            'reportSha256': m4_hash, 'journeyViewports': 14,
        })
        j04 = b'fixture J04 index\n'
        (self.scratch / 'verified-m4/j04-evidence.sha256').write_bytes(j04)
        account_hash = self.write_json('verified-account/journey-evidence.json', {
            'candidate': report_candidate, 'suiteId': 'account-self-service', 'journeys': [{}] * 10,
        })
        account_binding_hash = self.write_json('verified-account/account-release-binding.json', {
            **report_candidate, 'suiteId': 'account-self-service', 'controlSha': control_sha,
            'reportSha256': account_hash, 'runAttempt': 1, 'viewportBindings': [{}, {}],
        })
        rehearsal_hash = self.write_json('verified-candidate-rehearsals/release-binding.json', {
            'verdict': 'PASS', 'kind': 'isolated_release_candidate_rehearsals_v1',
            'controlSha': control_sha, 'candidateSha': self.candidate['commitSha'],
            'workflowRunId': self.candidate['runId'], 'apiDigest': self.candidate['apiDigest'],
            'webDigest': self.candidate['webDigest'], 'recovery': {'releaseSha': recovery_sha},
            'migrationPrefix': {'startMigrationCount': 105}, 'runtime': {'productionAccessed': False},
        })
        manifest_hash = self.write_json('verified-candidate-rehearsals/web-static-manifest.json', {
            'schemaVersion': 1, 'candidate': web_binding,
            'files': [{'path': 'index.html'}, {'path': 'assets/index.js'}],
        })
        self.web_report = {'schemaVersion': 1, 'candidate': web_binding, 'host': 'erp.kingturf.cn',
                           'manifestSha256': manifest_hash, 'matchedPaths': ['/', '/index.html', '/assets/index.js']}
        self.env = {
            'RUNNER_TEMP': str(self.scratch), 'GITHUB_RUN_ID': self.candidate['runId'],
            'RELEASE_SHA': self.candidate['commitSha'], 'RELEASE_CONTROL_SHA': control_sha,
            'API_DIGEST': self.candidate['apiDigest'], 'WEB_DIGEST': self.candidate['webDigest'],
            'MVP_JOURNEY_RUN_ID': self.candidate['runId'], 'MVP_JOURNEY_RUN_ATTEMPT': '1',
            'M4_REPORT_SHA256': m4_hash, 'ACCOUNT_REPORT_SHA256': account_hash,
            'ACCOUNT_BINDING_SHA256': account_binding_hash, 'ACCOUNT_JOURNEY_COUNT': '10',
            'CANDIDATE_REHEARSAL_SHA256': rehearsal_hash, 'J04_SHA256': sha256(j04).hexdigest(),
            'CANDIDATE_RECOVERY_SHA': recovery_sha, 'MIGRATION_SUMMARY': 'skipped (fixture)',
            'WEB_STATIC_MANIFEST_SHA256': manifest_hash,
        }
        self.evidence = self.scratch / 'evidence/public-web-static.json'
        self.sidecar = self.evidence.with_suffix('.sha256')
        self.receipt = self.evidence.with_name('release-receipt.json')

    def write_json(self, name, contents):
        path = self.scratch / name
        path.parent.mkdir(parents=True, exist_ok=True)
        data = (json.dumps(contents, sort_keys=True) + '\n').encode()
        path.write_bytes(data)
        return sha256(data).hexdigest()

    def transfer_web_evidence(self):
        self.write_json('verified-web.json', self.web_report)
        # Only the network probe is substituted. Packaging and the receipt are the executable workflow steps.
        script = 'python3() { test "$#" = 6 && cp "$RUNNER_TEMP/verified-web.json" "$6"; }\n'
        result = self.run_step(script + self.deploy_step['run'])
        self.assertEqual(result.returncode, 0, result.stderr)
        with ZipFile(self.scratch / 'application-recovery-evidence.zip', 'w') as archive:
            for name in (self.evidence.name, self.sidecar.name):
                archive.write(self.scratch / 'approved-bundle/results' / name, name)
        with ZipFile(self.scratch / 'application-recovery-evidence.zip') as archive:
            archive.extractall(self.evidence.parent)

    def run_step(self, script):
        return subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', script], cwd=self.scratch,
                              env=self.env, text=True, capture_output=True, timeout=10)

    def test_receipt_is_generated_from_packaged_evidence_without_a_digest_output(self):
        self.transfer_web_evidence()
        result = self.run_step(self.receipt_step['run'])
        self.assertEqual(result.returncode, 0, result.stderr)
        receipt = json.loads(self.receipt.read_bytes())
        self.assertEqual(receipt['publicWebStaticSha256'], sha256(self.evidence.read_bytes()).hexdigest())
        self.assertEqual(receipt['publicWebMatchedPaths'], 3)
        self.assertEqual(receipt['workflowRunId'], self.candidate['runId'])

    def test_missing_or_modified_web_proof_blocks_receipt(self):
        for change, expected in (
            ('missing sidecar', 'FileNotFoundError'),
            ('modified sidecar', 'Public Web evidence hash or sidecar mismatch'),
            ('modified evidence', 'Public Web evidence hash or sidecar mismatch'),
            ('different run with matching sidecar', 'Public Web evidence identity mismatch'),
            ('missing path with matching sidecar', 'Public Web evidence incomplete'),
        ):
            with self.subTest(change=change):
                self.transfer_web_evidence()
                if change == 'missing sidecar':
                    self.sidecar.unlink()
                elif change == 'modified sidecar':
                    self.sidecar.write_text(f'{"0" * 64}  {self.evidence.name}\n')
                elif change == 'modified evidence':
                    self.evidence.write_bytes(self.evidence.read_bytes() + b' ')
                else:
                    report = json.loads(self.evidence.read_bytes())
                    if change == 'different run with matching sidecar':
                        report['candidate']['runId'] = '999'
                    else:
                        report['matchedPaths'].pop()
                    digest = self.write_json('evidence/public-web-static.json', report)
                    self.sidecar.write_text(f'{digest}  {self.evidence.name}\n')
                result = self.run_step(self.receipt_step['run'])
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(expected, result.stderr)
                self.assertFalse(self.receipt.exists())
