"""Read-only inspection of the stopped 2026-12-03 KingTurf release."""

import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path('/data/kingturf-erp')
STOPPED_RELEASE = '62cf92b160661b1608a1abf2856f7db88c4b4fac'
LEGACY_RELEASE = '69d811509beae7d01bd7dc6a3d8dd0bbfa66476b'
STOPPED_RUN = '47033201619-1'
STOPPED_MIGRATION = '0093_commission_accounting_periods.sql'
EXPECTED_PREFIX = '613b56172074c89ffc6e3d15079f1bd2c00f9c9330567449612fcdf77955b937'
EXPECTED_DUMP = 'e7a7b10afc46d4e6dbc0eae673fb666282e3009e13a48d76713813e3952faf51'
REGISTRY_SQL = (
    "BEGIN READ ONLY; SET LOCAL statement_timeout='5s'; "
    "SELECT coalesce(jsonb_agg(jsonb_build_object('name',name,'checksum',checksum) "
    "ORDER BY name),'[]'::jsonb) FROM schema_migrations; COMMIT;"
)


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def canonical_hash(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def ordinary_file(root, relative):
    path = root / relative
    for entry in (path, *path.parents):
        require(not entry.is_symlink(), 'incident evidence path contains a symlink')
    require(path.is_file(), 'required incident evidence file is missing')
    return path


def checked_registry(rows):
    require(isinstance(rows, list), 'production migration registry is malformed')
    require(not any(row['name'].startswith('0093_') for row in rows), '0093 is already registered')
    require(len(rows) == 92, f'production registry has {len(rows)} migrations, expected 92')
    require(canonical_hash(rows) == EXPECTED_PREFIX, 'production prefix names or checksums differ from the 0092 release manifest')
    return {'count': len(rows), 'last': rows[-1]['name'], 'sha256': EXPECTED_PREFIX, '0093_registered': False}


def checked_backup(root):
    source = ordinary_file(root, '.release-migration-evidence/backup_restore.json')
    backup = json.loads(source.read_bytes())
    require(backup['restore_rehearsal'] == 'PASS', 'original isolated restore evidence is missing')
    expected = {
        'database_dump': ('wave2-20261203T043523Z.dump', EXPECTED_DUMP),
        'attachments_archive': ('attachments-20261203T043523Z.tar.gz', backup['attachments_archive']['sha256']),
    }
    verified = {}
    for kind, (name, expected_digest) in expected.items():
        material = backup[kind]
        require(material['file'] == name and material['sha256'] == expected_digest,
                'recorded original backup identity differs')
        path = ordinary_file(root, '.release-backups/' + name)
        with path.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        require(digest == expected_digest, 'original backup file checksum differs')
        verified[kind] = {'file': name, 'sha256': digest}
    return verified


def docker(*args, stdin=None):
    result = subprocess.run(['docker', *args], input=stdin, capture_output=True, text=True, timeout=30)
    require(result.returncode == 0, 'required read-only Docker inspection failed')
    return result.stdout.strip()


def main():
    rows = json.loads(docker(
        'exec', '-i', 'kingturf-erp-production-postgres-1', 'sh', '-c',
        'exec psql -X -qAt -v ON_ERROR_STOP=1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"',
        stdin=REGISTRY_SQL))
    registry = checked_registry(rows)
    checkpoint = json.loads(ordinary_file(ROOT, '.release-migration-state/orchestration-state.json').read_bytes())
    require(checkpoint['release_sha'] == STOPPED_RELEASE and checkpoint['verdict'] == 'STOPPED'
            and checkpoint['stop_stage'] == 'apply:' + STOPPED_MIGRATION, 'production checkpoint differs from the stopped incident')
    marker = ordinary_file(ROOT, '.release-sha').read_text().strip()
    require(marker == LEGACY_RELEASE, 'production release marker differs from the stopped source')
    fence = json.loads(ordinary_file(ROOT, '.release-migration-evidence/write_fence.json').read_bytes())
    require(fence['api_release_sha'] == marker and fence['method'] == 'controlled_old_api_shutdown'
            and fence['api_service_state'] == 'stopped', 'recorded write fence differs from the stopped incident')
    status = docker('inspect', '--format',
                    '{{.State.Status}} {{.State.Restarting}}'
                    '{{range .Config.Env}}{{if eq . "KINGTURF_WRITE_FENCE=enabled"}} enabled{{end}}'
                    '{{if eq . "KINGTURF_RELEASE_SHA=' + LEGACY_RELEASE + '"}} legacy{{end}}{{end}}',
                    'kingturf-erp-production-api-1')
    require(status.split()[:2] == ['exited', 'false'], 'old production API is not stopped')
    require(sorted(status.split()[2:]) == ['enabled', 'legacy'],
            'stopped production API does not have the original release and enabled write fence')
    print(json.dumps({'verdict': 'PASS', 'source_run': STOPPED_RUN, 'registry': registry,
                      'legacy_release': marker, 'api_state': 'exited', 'write_fence': 'enabled',
                      'joint_backup': checked_backup(ROOT)}, sort_keys=True))


if __name__ == '__main__':
    main()
