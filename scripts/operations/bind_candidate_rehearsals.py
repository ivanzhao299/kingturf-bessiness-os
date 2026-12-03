#!/usr/bin/env python3
"""Validate and bind isolated migration/runtime rehearsals to one release candidate."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import sys


SHA = re.compile(r'[a-f0-9]{40}')
DIGEST = re.compile(r'sha256:[a-f0-9]{64}')
MIGRATION_FILES = (
    'source-manifest.json', 'source-binding.json', 'image-manifest.json',
    'prefix-status.json', 'prefix-result.json', 'candidate-status.json',
    'candidate-result.json', 'receipt.json',
)
RUNTIME_FILES = (
    'runtime-binding.json', 'image-source-binding.json', 'database-pool-failure.json',
    'baseline.json', 'outage.json', 'service-recovered.json',
    'queue-and-latency-triggered.json', 'queue-and-latency-recovered.json',
)


def read_json(path: Path) -> dict:
    value = json.loads(path.read_bytes())
    if not isinstance(value, dict):
        raise ValueError('evidence_file_must_contain_object')
    return value


def digest(path: Path) -> str:
    return 'sha256:' + hashlib.sha256(path.read_bytes()).hexdigest()


def bind(args: argparse.Namespace) -> dict:
    if not SHA.fullmatch(args.candidate_sha) or not SHA.fullmatch(args.control_sha):
        raise ValueError('candidate_and_control_must_be_full_git_shas')
    if not args.run_id.isdigit() or not DIGEST.fullmatch(args.api_digest) or not DIGEST.fullmatch(args.web_digest):
        raise ValueError('run_id_or_oci_digest_invalid')
    if not DIGEST.fullmatch(args.api_image_id) or not SHA.fullmatch(args.prefix_sha):
        raise ValueError('api_image_id_or_prefix_sha_invalid')

    root = args.evidence_dir
    recovery = args.recovery_dir
    api_image = root / 'api-image.json'
    migration = root / 'migration'
    runtime = root / 'runtime'
    if root.is_symlink() or migration.is_symlink() or runtime.is_symlink() or recovery.is_symlink():
        raise ValueError('evidence_directories_must_not_be_symlinks')
    required = [api_image] + [migration / name for name in MIGRATION_FILES] + [runtime / name for name in RUNTIME_FILES]
    if any(not path.is_file() or path.is_symlink() for path in required):
        raise ValueError('required_sanitized_rehearsal_evidence_missing')

    api_image_report = read_json(api_image)
    if (api_image_report.get('api_image_id') != args.api_image_id
            or not isinstance(api_image_report.get('api_image_ref'), str)
            or not api_image_report['api_image_ref'].endswith('@' + args.api_digest)):
        raise ValueError('api_image_reference_is_not_bound_to_approved_digest')
    source_manifest = read_json(migration / 'source-manifest.json')
    source_binding = read_json(migration / 'source-binding.json')
    image_manifest = read_json(migration / 'image-manifest.json')
    prefix_status = json.loads((migration / 'prefix-status.json').read_bytes())
    candidate_status = json.loads((migration / 'candidate-status.json').read_bytes())
    prefix_receipt = read_json(migration / 'receipt.json')
    prefix_result = read_json(migration / 'prefix-result.json')
    candidate_result = read_json(migration / 'candidate-result.json')
    if (prefix_receipt.get('verdict') != 'PASS'
            or prefix_receipt.get('candidate_sha') != args.candidate_sha
            or prefix_receipt.get('prefix_sha') != args.prefix_sha
            or prefix_receipt.get('prefix') != 'FULLY_MATCHED'
            or prefix_receipt.get('candidate') != 'FULLY_MATCHED'
            or prefix_receipt.get('production_accessed') is not False
            or prefix_receipt.get('image_id') != args.api_image_id
            or source_manifest.get('prefix_sha') != args.prefix_sha
            or source_manifest.get('candidate_sha') != args.candidate_sha
            or not isinstance(source_manifest.get('prefix'), list)
            or not source_manifest['prefix']
            or source_binding.get('verdict') != 'PASS'
            or source_binding.get('candidate_sha') != args.candidate_sha
            or source_binding.get('image_id') != args.api_image_id
            or image_manifest.get('candidate_sha') != args.candidate_sha
            or source_manifest.get('candidate') != image_manifest.get('image_migrations')
            or prefix_result.get('verdict') != 'FULLY_MATCHED'
            or prefix_result.get('migration_count') != len(source_manifest['prefix'])
            or prefix_result.get('last_migration') != source_manifest['prefix'][-1].get('path')
            or not isinstance(prefix_status, list)
            or len(prefix_status) != len(source_manifest['prefix'])
            or {row.get('state') for row in prefix_status} != {'applied'}
            or candidate_result.get('verdict') != 'FULLY_MATCHED'
            or candidate_result.get('migration_count', 0) < len(source_manifest['prefix'])
            or not isinstance(candidate_result.get('last_migration'), str)
            or len(candidate_status) != candidate_result.get('migration_count')
            or {row.get('state') for row in candidate_status} != {'applied'}):
        raise ValueError('migration_prefix_or_candidate_rehearsal_binding_failed')
    candidate_names = [item.get('path') for item in source_manifest['candidate']]
    prefix_names = [item.get('path') for item in source_manifest['prefix']]
    if (len(candidate_names) != candidate_result['migration_count']
            or candidate_names[-1] != candidate_result['last_migration']
            or sorted(row.get('name') for row in prefix_status) != sorted(prefix_names)
            or sorted(row.get('name') for row in candidate_status) != sorted(candidate_names)):
        raise ValueError('migration_status_does_not_match_bound_source_manifest')

    recovery_names = (
        'migration-recovery-approval.json', 'compatible_recovery.json', 'transport-source.json',
    )
    recovery_files = [recovery / name for name in recovery_names]
    if any(not path.is_file() or path.is_symlink() for path in recovery_files):
        raise ValueError('approved_compatible_recovery_material_missing')
    recovery_approval = read_json(recovery / 'migration-recovery-approval.json')
    recovery_descriptor = read_json(recovery / 'compatible_recovery.json')
    recovery_source = read_json(recovery / 'transport-source.json')
    recovery_binding = recovery_approval.get('compatible_recovery', {})
    recovery_report_name = recovery_descriptor.get('report_file')
    if (not isinstance(recovery_report_name, str)
            or Path(recovery_report_name).is_absolute()
            or '..' in Path(recovery_report_name).parts):
        raise ValueError('compatible_recovery_report_path_invalid')
    recovery_report_path = recovery / recovery_report_name
    if not recovery_report_path.is_file() or recovery_report_path.is_symlink():
        raise ValueError('compatible_recovery_report_missing')
    recovery_report = read_json(recovery_report_path)
    legacy_sha = recovery_binding.get('legacy_business_sha')
    recovery_sha = recovery_binding.get('recovery_release_sha')
    report_binding = {name: value for name, value in recovery_binding.items() if name != 'report_sha256'}
    if (recovery_approval.get('release_sha') != args.candidate_sha
            or recovery_approval.get('image_compatibility_mode') != 'compatible_recovery'
            or not isinstance(legacy_sha, str) or not SHA.fullmatch(legacy_sha)
            or not isinstance(recovery_sha, str) or not SHA.fullmatch(recovery_sha)
            or recovery_sha in (legacy_sha, args.candidate_sha)
            or not SHA.fullmatch(str(recovery_binding.get('recovery_main_sha', '')))
            or not DIGEST.fullmatch(str(recovery_binding.get('api_digest', '')))
            or not DIGEST.fullmatch(str(recovery_binding.get('web_digest', '')))
            or (recovery_binding.get('api_digest') == args.api_digest
                and recovery_binding.get('web_digest') == args.web_digest)
            or recovery_descriptor.get('kind') != 'compatible_application_recovery_v1'
            or recovery_source.get('artifact_name') != 'compatible-recovery-material-' + recovery_sha
            or recovery_source.get('kind') != 'compatible_recovery_transport_source_v1'
            or not SHA.fullmatch(str(recovery_source.get('export_control_sha', '')))
            or recovery_report.get('kind') != 'compatible_application_recovery_drill_v1'
            or recovery_report.get('isolated') is not True
            or recovery_report.get('candidate_release_sha') != args.candidate_sha
            or recovery_report.get('bindings') != report_binding
            or digest(recovery_report_path) != 'sha256:' + str(recovery_binding.get('report_sha256', ''))):
        raise ValueError('compatible_recovery_R_is_not_bound_to_candidate_B')
    if args.require_recovery_candidate_digests and recovery_report.get('candidate_publication') != {
            'api_digest': args.api_digest, 'web_digest': args.web_digest}:
        raise ValueError('compatible_recovery_report_candidate_image_digest_mismatch')

    if getattr(args, 'require_live_prefix', False):
        approved_prefix = recovery_report.get('legacy_prefix', {})
        expected_registry = [
            {'name': row['path'], 'checksum': row['sha256']} for row in source_manifest['prefix']
        ]
        if (legacy_sha != args.prefix_sha or approved_prefix.get('release_sha') != legacy_sha
                or [{'name': row.get('name'), 'checksum': row.get('checksum')}
                    for row in approved_prefix.get('registry', [])] != expected_registry):
            raise ValueError('approved_recovery_prefix_does_not_match_migration_rehearsal')

    runtime_binding = read_json(runtime / 'runtime-binding.json')
    source_binding = read_json(runtime / 'image-source-binding.json')
    pool_failure = read_json(runtime / 'database-pool-failure.json')
    if (runtime_binding.get('kind') != 'isolated_runtime_binding_v1'
            or runtime_binding.get('candidate_sha') != args.candidate_sha
            or runtime_binding.get('image_id') != args.api_image_id
            or runtime_binding.get('source_binding') != 'verified-git-source'
            or runtime_binding.get('production_accessed') is not False
            or source_binding.get('verdict') != 'PASS'
            or source_binding.get('candidate_sha') != args.candidate_sha
            or source_binding.get('image_id') != args.api_image_id
            or source_binding.get('source_file_count', 0) < 1
            or pool_failure.get('idle_client_error_events', 0) < 1):
        raise ValueError('runtime_image_or_database_outage_binding_failed')

    samples = {path.stem: read_json(path) for path in (runtime / name for name in RUNTIME_FILES[3:])}
    expected_samples = {
        'baseline', 'outage', 'service-recovered',
        'queue-and-latency-triggered', 'queue-and-latency-recovered',
    }
    if set(samples) != expected_samples:
        raise ValueError('runtime_alert_sample_set_invalid')
    outage = samples['outage']
    if not {'readiness_or_version_failed', 'api_5xx_rate_high', 'event_queue_unavailable'}.issubset(set(outage.get('active_alerts', []))):
        raise ValueError('database_outage_alerts_not_observed')
    recovered = samples['service-recovered']
    transitions = {(item.get('alert'), item.get('transition')) for item in recovered.get('transitions', [])}
    if not {('readiness_or_version_failed', 'RECOVERED'), ('api_5xx_rate_high', 'RECOVERED'), ('event_queue_unavailable', 'RECOVERED')}.issubset(transitions):
        raise ValueError('database_outage_recovery_not_observed')
    if not {'event_queue_backlog', 'api_p95_latency_high'}.issubset(set(samples['queue-and-latency-triggered'].get('active_alerts', []))):
        raise ValueError('runtime_backlog_alerts_not_observed')
    cleared = {(item.get('alert'), item.get('transition')) for item in samples['queue-and-latency-recovered'].get('transitions', [])}
    if not {('event_queue_backlog', 'RECOVERED'), ('api_p95_latency_high', 'RECOVERED')}.issubset(cleared):
        raise ValueError('runtime_backlog_recovery_not_observed')

    evidence = {str(path.relative_to(root)): digest(path) for path in required}
    for path in recovery_files + [recovery_report_path]:
        evidence['recovery/' + str(path.relative_to(recovery))] = digest(path)
    return {
        'schemaVersion': 1,
        'kind': 'isolated_release_candidate_rehearsals_v1',
        'verdict': 'PASS',
        'controlSha': args.control_sha,
        'candidateSha': args.candidate_sha,
        'workflowRunId': args.run_id,
        'apiDigest': args.api_digest,
        'webDigest': args.web_digest,
        'apiImageId': args.api_image_id,
        'recovery': {
            'releaseSha': recovery_sha,
            'legacyBusinessSha': legacy_sha,
            'mainSha': recovery_binding['recovery_main_sha'],
            'controlSha': recovery_source['export_control_sha'],
            'apiDigest': recovery_binding['api_digest'],
            'webDigest': recovery_binding['web_digest'],
            'reportSha256': recovery_binding['report_sha256'],
            'artifactName': recovery_source['artifact_name'],
            'workflowRunId': recovery_source['run_id'],
        },
        'migrationPrefix': {
            'sourceSha': args.prefix_sha,
            'startMigrationCount': prefix_result['migration_count'],
            'candidateMigrationCount': candidate_result['migration_count'],
            'candidateLastMigration': candidate_result['last_migration'],
        },
        'runtime': {
            'productionAccessed': False,
            'databaseDownAlertedAndRecovered': True,
            'queueAndLatencyAlertedAndRecovered': True,
        },
        'evidenceSha256': evidence,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--evidence-dir', type=Path, required=True)
    parser.add_argument('--recovery-dir', type=Path, required=True)
    parser.add_argument('--candidate-sha', required=True)
    parser.add_argument('--control-sha', required=True)
    parser.add_argument('--run-id', required=True)
    parser.add_argument('--api-digest', required=True)
    parser.add_argument('--web-digest', required=True)
    parser.add_argument('--api-image-id', required=True)
    parser.add_argument('--prefix-sha', required=True)
    parser.add_argument('--require-live-prefix', action='store_true')
    parser.add_argument('--require-recovery-candidate-digests', action='store_true')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        report = bind(args)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, sort_keys=True, indent=2) + '\n')
        print('candidate migration-prefix and runtime recovery evidence bound: PASS')
        return 0
    except (OSError, ValueError, KeyError, TypeError, AttributeError, json.JSONDecodeError) as error:
        print(f'candidate_rehearsal_binding_failed: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
