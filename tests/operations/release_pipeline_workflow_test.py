import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
RELEASE = ROOT / '.github/workflows/release.yml'
ROLLBACK = ROOT / '.github/workflows/release-rollback.yml'
LEGACY_CHANNELS = (
    'release-images.yml',
    'recover-application-images.yml',
    'apply-migrations.yml',
    'ops-maintenance.yml',
)


class ReleasePipelineContract(unittest.TestCase):
    def test_public_web_bytes_are_bound_to_the_current_approved_image_and_receipt(self):
        text = RELEASE.read_text()
        self.assertLess(
            text.index('oci_image_transport.py import'),
            text.index('verify_release_web_static.py collect'),
        )
        self.assertLess(
            text.index('Transfer and recover application only'),
            text.index('verify_release_web_static.py verify'),
        )
        for binding in (
            'steps.web_static_manifest.outputs.sha256',
            'needs.verify.outputs.web_static_manifest_sha256',
            'sha256sum public-web-static.json > public-web-static.sha256',
            "web_evidence_path.with_suffix('.sha256').read_bytes()",
            'web_evidence.get(\'manifestSha256\')==web_manifest_sha256',
            "'publicWebStaticSha256':web_evidence_sha256",
        ):
            self.assertIn(binding, text)
        self.assertNotIn('WEB_STATIC_EVIDENCE_SHA256', text)
        self.assertNotIn('web_static_evidence_sha256', text)

    def test_release_yml_job_chain_and_internal_digest_passing(self):
        text = RELEASE.read_text()
        for contract in (
            'workflow_dispatch:',
            'commit_sha:',
            'github.workflow_sha',
            'node scripts/validate_release.mjs',
            'pnpm ci:local',
            'needs: [validate, build]',
            'needs: [validate, build, verify, m4-viewport, m4-report, account-self-service-report]',
            'needs: [validate, build, verify, m4-report, account-self-service-report, deploy]',
            'needs.build.outputs.api_digest',
            'needs.build.outputs.web_digest',
            'recovery_material_transport.py candidate-digests',
            'recovery_material_transport.py legacy-prefix-sha',
            'echo "api_digest=$api"',
            'echo "web_digest=$web"',
            'packages: read',
            'prepare_release_bundle.sh" "$RELEASE_SHA" "$API_DIGEST" "$WEB_DIGEST"',
            'smoke_release_images.sh',
            'rehearse_0082_migration_prefix.sh',
            'rehearse_runtime_alerts.sh',
            'bind_candidate_rehearsals.py',
            'oci_image_transport.py import',
            'release_orchestrator.py plan',
            '--approved-suffixes',
            '--expected-before',
            '--expected-after',
            'environment: production',
            'group: kingturf-erp-production',
            'cancel-in-progress: false',
            'production_known_hosts',
            'persist-credentials: false',
            'recover_application_images.sh',
            'verify_public_https.py',
            'retention-days: 90',
            'retention-days: 30',
            "jsonb_agg(jsonb_build_object('name',name,'checksum',checksum)",
        ):
            self.assertIn(contract, text)
        # D1 kills the manual stitching seam: no human digest/run-id dispatch
        # inputs and no references to them (the bundle's internal images_run_id
        # binding is this run's own id, not a human input).
        for absent in ('images_run_id: ${{', 'Previously approved GHCR'):
            self.assertNotIn(absent, text)
        # Build is inlined: the pipeline never references the legacy build workflow.
        self.assertNotIn('release-images.yml', text)
        # Exactly one production lock acquisition point (the locked deploy job
        # carries the conditional migrate inline) — the Wave2 migration-to-deploy
        # seam must not reopen between two separately locked jobs.
        self.assertEqual(text.count('group: kingturf-erp-production'), 1)

    def test_rollback_yml_is_application_only_with_self_resolved_digests(self):
        text = ROLLBACK.read_text()
        for contract in (
            'workflow_dispatch:',
            'commit_sha:',
            'github.workflow_sha',
            'node scripts/validate_release.mjs',
            'imagetools inspect --raw',
            'prepare_release_bundle.sh',
            'smoke_release_images.sh',
            'recover_application_images.sh',
            'environment: production',
            'group: kingturf-erp-production',
            'cancel-in-progress: false',
            'production_known_hosts',
            'persist-credentials: false',
            'verify_public_https.py',
            'needs: [validate, restore]',
        ):
            self.assertIn(contract, text)
        # Rollback never migrates production or re-runs full CI:
        # its target is a historical, already-verified candidate and the rollback
        # path must stay fast; preflight fail-closed guards schema compatibility.
        for absent in ('apply_migrations.py', 'release_orchestrator.py', 'pnpm ci:local'):
            self.assertNotIn(absent, text)

    def test_rollback_smoke_initializes_only_the_disposable_database(self):
        import yaml

        workflow = yaml.safe_load(ROLLBACK.read_text())
        restore = workflow['jobs']['restore']
        service = restore.get('services', {}).get('postgres')
        self.assertIsNotNone(service)
        self.assertEqual(service['ports'], ['127.0.0.1:5432:5432'])
        self.assertIn('pg_isready', service['options'])
        db = service['env']
        self.assertEqual(db['POSTGRES_DB'], 'kingturf_test')
        steps = restore['steps']
        smoke, = [s for s in steps if 'smoke_release_images.sh' in s.get('run', '')]
        self.assertIn('oci_image_transport.py import', steps[steps.index(smoke) - 1]['run'])
        self.assertEqual(smoke['env']['DATABASE_URL'],
                         f"postgresql://{db['POSTGRES_USER']}:{db['POSTGRES_PASSWORD']}"
                         "@127.0.0.1:5432/kingturf_test")
        self.assertEqual(ROLLBACK.read_text().count('DATABASE_URL:'), 1)
        self.assertNotIn('services', workflow['jobs']['deploy'])
        self.assertIn('bash .release-control/scripts/smoke_release_images.sh', smoke['run'])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle = root / 'recovery-bundle'
            bundle.mkdir()
            (bundle / 'transport.json').write_text(json.dumps({
                'images': {'api': {'local_ref': 'approved-api'}}
            }))
            control = root / '.release-control/scripts'
            control.mkdir(parents=True)
            (control / 'smoke_release_images.sh').write_text('echo smoke\n')
            docker = root / 'docker'
            docker.write_text(
                '#!/bin/bash\nset -eu\n'
                '[[ "$*" == "run --rm --pull never --network host -e NODE_ENV=test '
                '-e DATABASE_URL --entrypoint node approved-api --experimental-transform-types '
                'packages/database/src/cli.ts ${!#}" ]] || exit 10\n'
                'echo "${!#}"\nif [[ "${!#}" == "$FAIL" ]]; then exit 11; fi\n'
            )
            docker.chmod(0o700)
            for fail, expected in (('guard-test-target', ['guard-test-target']),
                                   ('migrate', ['guard-test-target', 'migrate']),
                                   ('', ['guard-test-target', 'migrate', 'smoke'])):
                with self.subTest(fail=fail):
                    result = subprocess.run(
                        ['bash', '-c', smoke['run']], cwd=root, text=True, capture_output=True,
                        env={**smoke['env'], 'RUNNER_TEMP': tmp, 'FAIL': fail,
                             'PATH': tmp + os.pathsep + os.environ['PATH']},
                    )
                    self.assertEqual(result.returncode, 11 if fail else 0, result.stderr)
                    self.assertEqual(result.stdout.splitlines(), expected)

    def test_legacy_channels_remain_for_emergency_and_maintenance_use(self):
        for name in LEGACY_CHANNELS:
            self.assertTrue((ROOT / '.github/workflows' / name).is_file(), name)

    def test_workflow_yaml_parses_with_expected_job_graph_and_incident_input(self):
        import yaml

        release = yaml.safe_load(RELEASE.read_text())
        self.assertEqual(
            list(release['jobs'].keys()),
            ['validate', 'build', 'verify', 'm4-viewport', 'm4-report', 'account-self-service-report', 'deploy', 'post'],
        )
        self.assertEqual(release['jobs']['build']['needs'], 'validate')
        self.assertEqual(release['jobs']['verify']['needs'], ['validate', 'build'])
        self.assertEqual(release['jobs']['m4-viewport']['needs'], ['validate', 'build'])
        self.assertEqual(release['jobs']['m4-report']['needs'], ['validate', 'build', 'verify', 'm4-viewport'])
        self.assertEqual(
            release['jobs']['deploy']['needs'],
            ['validate', 'build', 'verify', 'm4-viewport', 'm4-report', 'account-self-service-report'],
        )
        self.assertEqual(
            release['jobs']['post']['needs'],
            ['validate', 'build', 'verify', 'm4-report', 'account-self-service-report', 'deploy'],
        )
        account = release['jobs']['account-self-service-report']
        self.assertEqual(account['needs'], ['validate', 'build', 'verify', 'm4-viewport'])
        self.assertNotIn('environment', account)
        self.assertIn('account-report-binding.mjs aggregate', RELEASE.read_text())
        deploy_steps = release['jobs']['deploy']['steps']
        reverify = next(i for i, step in enumerate(deploy_steps) if 'account-report-binding.mjs verify' in step.get('run', ''))
        ssh_index = next(i for i, step in enumerate(deploy_steps) if step.get('uses', '').startswith('webfactory/ssh-agent@'))
        self.assertLess(reverify, ssh_index)
        on_release = release[True]  # YAML 1.1 parses the bare `on:` key as boolean True
        inputs = on_release['workflow_dispatch']['inputs']
        self.assertEqual(list(inputs), ['commit_sha', 'verify_only', 'resume_stopped_run'])
        self.assertEqual(inputs['verify_only']['type'], 'boolean')
        self.assertFalse(inputs['verify_only']['default'])
        self.assertEqual(release['jobs']['deploy']['if'], '${{ !inputs.verify_only }}')
        self.assertTrue(inputs['commit_sha']['required'])
        self.assertFalse(inputs['resume_stopped_run']['required'])
        deploy = release['jobs']['deploy']
        self.assertEqual(deploy['env']['RESUME_STOPPED_RUN'], '${{ inputs.resume_stopped_run }}')
        apply = next(step for step in deploy['steps'] if step.get('name') == 'Apply approved migrations (fail-closed, no retry)')
        self.assertIn('test "$RESUME_STOPPED_RUN" = 47033201619-1', apply['run'])
        self.assertIn('--resume-stopped-run 47033201619-1', apply['run'])

    def test_resume_uses_approved_report_images_and_checks_the_binding_twice(self):
        import yaml

        jobs = yaml.safe_load(RELEASE.read_text())['jobs']
        build = jobs['build']
        self.assertEqual(build['permissions']['packages'], 'read')
        self.assertFalse(any('build-push-action' in step.get('uses', '') for step in build['steps']))
        digest_step = next(step for step in build['steps'] if step.get('id') == 'digests')
        self.assertIn('recovery_material_transport.py candidate-digests', digest_step['run'])
        self.assertIn('imagetools inspect --raw "$repo@$digest"', digest_step['run'])
        for job in ('verify', 'deploy'):
            step = next(step for step in jobs[job]['steps']
                        if 'bind_candidate_rehearsals.py' in step.get('run', ''))
            self.assertIn('--require-recovery-candidate-digests', step['run'])
            self.assertIn('if [[ -z "$RESUME_STOPPED_RUN" ]]; then live_prefix+=(--require-live-prefix); fi',
                          step['run'])

    def test_release_uses_only_trusted_control_checkouts_and_verified_candidate_materialization(self):
        import yaml

        release = yaml.safe_load(RELEASE.read_text())
        checkouts = [
            step
            for job in release['jobs'].values()
            for step in job.get('steps', [])
            if step.get('uses', '').startswith('actions/checkout@')
        ]
        self.assertTrue(checkouts)
        for checkout in checkouts:
            ref = checkout.get('with', {}).get('ref')
            self.assertEqual(ref, '${{ github.workflow_sha }}')
            self.assertNotIn('inputs.commit_sha', ref)
            self.assertNotIn('needs.validate.outputs.commit_sha', ref)
        self.assertIn('scripts/materialize_release_candidate.py', RELEASE.read_text())
        self.assertIn('trusted main history', RELEASE.read_text())
        materializer = (ROOT / 'scripts/materialize_release_candidate.py').read_text()
        self.assertIn('"worktree", "add", "--detach"', materializer)
        self.assertIn('merge-base", "--is-ancestor"', materializer)

    def test_emergency_workflows_only_checkout_fixed_control_and_isolate_candidate(self):
        import yaml

        for path, job in ((ROOT / '.github/workflows/recover-application-images.yml', 'verify'),
                          (ROLLBACK, 'restore')):
            with self.subTest(workflow=path.name):
                jobs = yaml.safe_load(path.read_text())['jobs']
                for data in jobs.values():
                    for step in data['steps']:
                        action = step.get('uses', '')
                        options = step.get('with', {})
                        if action.startswith('actions/checkout@'):
                            self.assertEqual(options['ref'], '${{ github.workflow_sha }}')
                            self.assertIs(options['persist-credentials'], False)
                        if action.startswith('actions/setup-node@'):
                            self.assertIs(options.get('package-manager-cache'), False)
                            self.assertNotIn('cache', options)
                        if action.startswith('pnpm/action-setup@'):
                            self.assertIs(options.get('cache', False), False)
                        self.assertFalse(action.startswith('actions/cache'))
                steps = jobs[job]['steps']
                self.assertEqual(steps[0]['with']['fetch-depth'], 0)
                self.assertEqual(jobs[job]['env']['RELEASE_CONTROL_SHA'],
                                 '${{ needs.validate.outputs.control_sha }}')
                self.assertEqual(steps[1]['run'],
                                 'python3 -I scripts/materialize_release_candidate.py '
                                 '--candidate-sha "$RELEASE_SHA" --control-sha "$RELEASE_CONTROL_SHA" '
                                 '--output "$RUNNER_TEMP/release-candidate"')
                prepare = next(s for s in steps if s.get('name') == 'Prepare original approved OCI bytes')
                candidate = '${{ runner.temp }}/release-candidate'
                self.assertEqual(prepare['working-directory'], candidate)
                self.assertIn('bash "$GITHUB_WORKSPACE/.release-control/scripts/prepare_release_bundle.sh"',
                              prepare['run'])
                fixed = next(s for s in steps if s.get('with', {}).get('path') == '.release-control')
                self.assertLess(steps.index(fixed), steps.index(prepare))
                if job == 'verify':
                    ci = next(s for s in steps if s.get('run') == 'pnpm ci:local')
                    self.assertEqual(ci['working-directory'], candidate)
                    self.assertLess(steps.index(ci), steps.index(fixed))

    def test_candidate_migration_manifest_uses_B_cwd_and_fixed_C_prepare_script(self):
        import yaml

        release = yaml.safe_load(RELEASE.read_text())
        verify = release['jobs']['verify']
        prepare = next(
            step for step in verify['steps']
            if step.get('name') == 'Prepare original approved OCI bytes'
        )
        self.assertEqual(prepare['working-directory'], '${{ runner.temp }}/release-candidate')
        self.assertIn(
            'bash "$GITHUB_WORKSPACE/.release-control/scripts/prepare_release_bundle.sh"',
            prepare['run'],
        )
        self.assertNotIn('bash .release-control/scripts/prepare_release_bundle.sh', prepare['run'])

        rollback = yaml.safe_load(ROLLBACK.read_text())
        self.assertEqual(list(rollback['jobs'].keys()), ['validate', 'restore', 'deploy'])
        self.assertEqual(rollback['jobs']['restore']['needs'], 'validate')
        self.assertEqual(rollback['jobs']['deploy']['needs'], ['validate', 'restore'])
        on_rollback = rollback[True]
        self.assertEqual(list(on_rollback['workflow_dispatch']['inputs'].keys()), ['commit_sha'])

    def test_deploy_job_keeps_conditional_migrate_inline_before_the_deploy_steps(self):
        text = RELEASE.read_text()
        deploy = text.split('  deploy:', 1)[1].split('\n  post:', 1)[0]
        self.assertIn("release_orchestrator.py plan", deploy)
        # CLI argv order is fixed by release_orchestrator.py main:
        # build_plan(args[1], args[2], registry) -> plan <migrations_dir> <release_sha> <registry>.
        plan_line = next(line for line in deploy.splitlines() if 'release_orchestrator.py plan' in line)
        self.assertLess(plan_line.index('.candidate/packages/database/migrations'), plan_line.index('$RELEASE_SHA'))
        self.assertLess(plan_line.index('$RELEASE_SHA'), plan_line.index('registry.json'))
        plan_pos = deploy.index('release_orchestrator.py plan')
        apply_pos = deploy.index("python3 '$STAGED/apply_migrations.py'")
        transfer_pos = deploy.index('Transfer and recover application only')
        # The gated apply runs only when the read-only plan found pending work,
        # and always precedes the application switch inside the same lock.
        self.assertIn("if: steps.plan.outputs.has_pending == 'true'", deploy)
        self.assertLess(plan_pos, apply_pos)
        self.assertLess(apply_pos, transfer_pos)
        # The pinned control bundle still carries the application release gate.
        self.assertIn('for script in oci_image_transport application_release production_preflight', deploy)
        # The post summary is rendered with printf: an unquoted heredoc would treat
        # the markdown backticks around digest values as command substitution
        # (observed on the first release.yml run: 'sha: command not found').
        post = text.split('\n  post:', 1)[1]
        self.assertIn("printf '## Release deployed: `%s`\\n' \"$RELEASE_SHA\"", post)
        self.assertNotIn('<<EOF', post)

    def test_candidate_rehearsals_are_in_verify_and_fail_closed_before_deploy(self):
        import yaml

        release = yaml.safe_load(RELEASE.read_text())
        verify = release['jobs']['verify']
        self.assertEqual(verify['needs'], ['validate', 'build'])
        step_names = [step.get('name', '') for step in verify['steps']]
        migration = step_names.index('Rehearse the approved live prefix through the exact candidate migration CLI')
        runtime = step_names.index('Rehearse database-down alerts and isolated recovery on the exact candidate API image')
        binding = step_names.index('Bind migration, runtime, and compatible R evidence to this B/R/C candidate run')
        upload = step_names.index('Retain sanitized candidate migration and runtime recovery evidence')
        recover_material = step_names.index('Prepare explicitly approved compatible recovery material')
        self.assertLess(migration, runtime)
        self.assertLess(runtime, binding)
        self.assertLess(binding, upload)
        self.assertLess(recover_material, binding)
        recovery_step = verify['steps'][recover_material]
        self.assertIn('python3 -I .release-control/scripts/recovery_material_transport.py prepare', recovery_step['run'])
        self.assertIn('--source-root "$RUNNER_TEMP/release-candidate" --candidate-sha "$RELEASE_SHA"', recovery_step['run'])
        self.assertLess(binding, upload)
        self.assertIn('verify', release['jobs']['deploy']['needs'])
        self.assertIn('m4-report', release['jobs']['deploy']['needs'])
        binding_step = verify['steps'][binding]
        self.assertIn('--control-sha "$CONTROL_SHA"', binding_step['run'])
        self.assertIn('--run-id "$GITHUB_RUN_ID"', binding_step['run'])
        self.assertIn('--api-digest "$API_DIGEST"', binding_step['run'])
        self.assertIn('--web-digest "$WEB_DIGEST"', binding_step['run'])
        self.assertIn('--recovery-dir "$RUNNER_TEMP/recovery-bundle/compatible-recovery"', binding_step['run'])
        self.assertEqual(verify['timeout-minutes'], 60)
        deploy = release['jobs']['deploy']
        deploy_names = [step.get('name', '') for step in deploy['steps']]
        candidate_download = deploy_names.index('Download this run\'s candidate migration and runtime rehearsal evidence')
        candidate_reverify = deploy_names.index('Reverify migration prefix and runtime recovery bindings before production access')
        production_read = deploy_names.index('Read production migration registry (read-only)')
        self.assertLess(candidate_download, candidate_reverify)
        self.assertLess(candidate_reverify, production_read)
        self.assertIn('candidate-rehearsals-${{ needs.validate.outputs.commit_sha }}-${{ github.run_id }}',
                      deploy['steps'][candidate_download]['with']['name'])
        self.assertIn('--recovery-dir "$RUNNER_TEMP/approved-bundle/extracted/compatible-recovery"',
                      deploy['steps'][candidate_reverify]['run'])

        verify_outputs = release['jobs']['verify']['outputs']
        self.assertIn('steps.bind_candidate.outputs.report_sha256', verify_outputs['candidate_rehearsal_sha256'])
        post = release['jobs']['post']
        self.assertIn('verify', post['needs'])
        self.assertEqual(sum('candidate-rehearsals-${{ needs.validate.outputs.commit_sha }}-${{ github.run_id }}'
                             in step.get('with', {}).get('name', '') for step in post['steps']), 1)
        post_run = '\n'.join(step.get('run', '') for step in post['steps'])
        self.assertIn('candidateRehearsalSha256', post_run)
        post_env = '\n'.join(str(step.get('env', {})) for step in post['steps'])
        self.assertIn('CANDIDATE_REHEARSAL_SHA256', post_env)

    def test_production_plan_stops_before_writes_for_unapproved_live_state(self):
        import yaml

        deploy = yaml.safe_load(RELEASE.read_text())['jobs']['deploy']
        steps = deploy['steps']
        names = [step.get('name', '') for step in steps]
        version_read = names.index('Read the running production version (read-only)')
        plan = names.index('Plan (read-only) against the candidate manifest')
        self.assertEqual(deploy['concurrency']['group'], 'kingturf-erp-production')
        self.assertLess(names.index('Read production migration registry (read-only)'), version_read)
        self.assertLess(version_read, plan)
        self.assertLess(plan, names.index('Stage control and candidate migrations on the host'))
        self.assertLess(plan, names.index('Transfer and recover application only'))
        self.assertEqual(steps[version_read]['if'], "inputs.resume_stopped_run == ''")
        self.assertIn('/data/kingturf-erp/.release-sha', steps[version_read]['run'])
        self.assertIn('http://127.0.0.1:4332/version', steps[version_read]['run'])

        source_sha = '1' * 40
        drift_sha = '2' * 40
        registered = {'name': '0001_first.sql', 'checksum': 'a' * 64}
        with tempfile.TemporaryDirectory() as temporary:
            scratch = Path(temporary)
            approved = scratch / 'approved-bundle/extracted/compatible-recovery'
            rehearsal = scratch / 'verified-candidate-rehearsals/migration'
            approved.mkdir(parents=True)
            rehearsal.mkdir(parents=True)
            (scratch / 'plan.json').write_text(json.dumps({
                'classification': 'FULLY_MATCHED', 'pending': [], 'manifest': [registered],
            }))
            (rehearsal / 'source-manifest.json').write_text(json.dumps({
                'prefix': [{'path': registered['name'], 'sha256': registered['checksum']}],
            }))
            plan_checks = steps[plan]['run'].split("<<'PYTHON' >> \"$GITHUB_OUTPUT\"\n")[1].split('\nPYTHON')[0]
            for marker, version, registry, suffix, failure in (
                (source_sha, source_sha, [registered], [], ''),
                (drift_sha, source_sha, [registered], [], 'version or marker differs'),
                (source_sha, drift_sha, [registered], [], 'version or marker differs'),
                (source_sha, source_sha, [], [], 'registered production prefix differs'),
                (source_sha, source_sha, [registered], ['0002_next.sql'], 'production suffix differs'),
            ):
                with self.subTest(failure=failure, marker=marker):
                    (scratch / 'registry.json').write_text(json.dumps(registry))
                    (scratch / 'production-version.txt').write_text(marker + '\n' + json.dumps({'sha': version}))
                    (approved / 'migration-recovery-approval.json').write_text(json.dumps({
                        'approved_suffix': suffix, 'compatible_recovery': {'legacy_business_sha': source_sha},
                    }))
                    result = subprocess.run(
                        ['python3', '-c', plan_checks],
                        env=dict(os.environ, RUNNER_TEMP=temporary, RESUME_STOPPED_RUN=''),
                        capture_output=True, text=True,
                    )
                    if failure:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(failure, result.stderr)
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertIn('has_pending=false', result.stdout)
                        self.assertIn(f'verified_legacy_version={source_sha}', result.stdout)

    def test_release_jobs_do_not_restore_or_write_shared_package_manager_caches(self):
        release_text = RELEASE.read_text()
        self.assertNotRegex(release_text, r'(?m)^\s*cache:\s*pnpm\s*$')
        self.assertNotIn('actions/cache@', release_text)
        # Routine CI may retain its isolated branch-scoped package cache; release
        # jobs must not consume or populate that mutable cross-workflow state.
        ci_text = (ROOT / '.github/workflows/ci.yml').read_text()
        self.assertIn('cache: pnpm', ci_text)
        self.assertIn('actions/upload-artifact@v4', release_text)
        self.assertIn('actions/download-artifact@v4', release_text)
        self.assertIn('mvp-m4-report-${{ needs.validate.outputs.commit_sha }}-${{ github.run_id }}', release_text)


if __name__ == '__main__':
    unittest.main()
