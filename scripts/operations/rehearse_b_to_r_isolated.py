#!/usr/bin/env python3
"""Preparatory real-container B->R API rehearsal on a tmpfs PostgreSQL database.

This emits isolated_b_to_r_rehearsal_v1 only. It is never compatible recovery
approval/report material and has no production, registry, push, or deploy path.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
PG_IMAGE = 'postgres:17.7-alpine3.23'


def command(args, *, input=None, check=True):
    result = subprocess.run(args, input=input, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
    if check and result.returncode:
        raise RuntimeError('isolated rehearsal command failed: ' + Path(args[0]).name)
    return result


def git_manifest(sha: str) -> dict[str, str]:
    names = command(['git', '-C', str(ROOT), 'ls-tree', '-r', '--name-only', sha, 'packages/database/migrations']).stdout.decode().splitlines()
    return {name.removeprefix('packages/database/migrations/'): hashlib.sha256(command(['git', '-C', str(ROOT), 'show', f'{sha}:{name}']).stdout).hexdigest() for name in names if name.endswith('.sql')}


def request(base: str, path: str, *, method='GET', body=None, headers=None):
    data = None if body is None else json.dumps(body, separators=(',', ':')).encode()
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={'content-type': 'application/json', **(headers or {})})
    try:
        response = urllib.request.urlopen(req, timeout=8)
    except urllib.error.HTTPError as error:
        response = error
    return response.status, response.read()


def wait_ready(base: str, sha: str):
    for _ in range(90):
        try:
            for path in ('/health', '/ready', '/version'):
                status, raw = request(base, path)
                if status != 200:
                    raise RuntimeError('probe not ready')
                if path == '/version' and sha not in raw.decode():
                    raise RuntimeError('version does not match release SHA')
            return
        except (OSError, RuntimeError, TimeoutError):
            time.sleep(1)
    raise RuntimeError('isolated API did not become ready')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('b_image', help='immutable local sha256:<image-id> for failed candidate B')
    parser.add_argument('b_sha')
    parser.add_argument('r_image', help='immutable local sha256:<image-id> for distinct recovery candidate R')
    parser.add_argument('r_sha')
    parser.add_argument('output', type=Path, help='new output directory under project tmp/')
    args = parser.parse_args()
    for value in (args.b_sha, args.r_sha):
        if not re.fullmatch(r'[a-f0-9]{40}', value):
            raise SystemExit('B and R require full Git SHAs')
        command(['git', '-C', str(ROOT), 'cat-file', '-e', value + '^{commit}'])
    if args.b_sha == args.r_sha or args.b_image == args.r_image:
        raise SystemExit('B and R must use distinct source SHAs and API image IDs')
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', args.b_image) or not re.fullmatch(r'sha256:[a-f0-9]{64}', args.r_image):
        raise SystemExit('API images must be immutable local image IDs')
    out = args.output.resolve()
    if ROOT / 'tmp' not in out.parents or out.exists():
        raise SystemExit('output must be a new directory under project tmp/')
    out.mkdir(mode=0o700, parents=True)
    b_manifest, r_manifest = git_manifest(args.b_sha), git_manifest(args.r_sha)
    if not b_manifest or b_manifest != r_manifest or len(b_manifest) < 83:
        raise SystemExit('B and R must have the same complete committed migration manifest')

    for image, sha, path in ((args.b_image, args.b_sha, out / '.b-source.json'),
                             (args.r_image, args.r_sha, out / '.r-source.json')):
        command(['python3', str(ROOT / 'scripts/operations/verify_api_image_source.py'), image, sha], check=True)
        path.write_text('verified\n')

    run_id = secrets.token_hex(6)
    names = {key: f'kt-b2r-{run_id}-{key}' for key in ('network', 'db', 'b', 'r')}
    password, session_secret = secrets.token_urlsafe(32), secrets.token_hex(32)
    database = f'ktb2r_{run_id}'
    database_url = f'postgresql://ktb2r:{password}@{names["db"]}:5432/{database}'
    port_sock = socket.socket()
    port_sock.bind(('127.0.0.1', 0))
    port = port_sock.getsockname()[1]
    port_sock.close()
    base = f'http://127.0.0.1:{port}'
    env_fd, env_path = tempfile.mkstemp(prefix='.b2r-env-', dir=out)
    os.fchmod(env_fd, 0o600)
    with os.fdopen(env_fd, 'w') as env_file:
        env_file.write('\n'.join((
            f'DATABASE_URL={database_url}', 'NODE_ENV=test', 'API_HOST=0.0.0.0', 'API_PORT=3000',
            f'SESSION_SECRET={session_secret}', 'SESSION_TTL_SECONDS=3600', 'TOKEN_LOGIN_ENABLED=true',
            'PASSWORD_SALT_BYTES=16', 'PASSWORD_KEY_LENGTH=32', 'PASSWORD_SCRYPT_COST=16384',
            'PASSWORD_SCRYPT_BLOCK_SIZE=8', 'PASSWORD_SCRYPT_PARALLELIZATION=1',
            'ATTACHMENT_STORAGE_ADAPTER=local', 'ATTACHMENT_LOCAL_DIRECTORY=/tmp/kt-b2r-attachments',
        )) + '\n')
    pg_env_fd, pg_env_path = tempfile.mkstemp(prefix='.b2r-pg-', dir=out)
    os.fchmod(pg_env_fd, 0o600)
    with os.fdopen(pg_env_fd, 'w') as env_file:
        env_file.write(f'POSTGRES_DB={database}\nPOSTGRES_USER=ktb2r\nPOSTGRES_PASSWORD={password}\n')
    created: list[str] = []
    try:
        subnet = command(['python3', str(ROOT / 'scripts/operations/private_docker_subnet.py')]).stdout.decode().strip()
        command(['docker', 'network', 'create', '--subnet', subnet,
                 '--label', 'com.kingturf.scope=kingturf-b2r-rehearsal', names['network']])
        created.append(names['network'])
        command(['docker', 'run', '-d', '--name', names['db'], '--network', names['network'],
                 '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,size=1g', '--env-file', pg_env_path,
                 '--health-cmd', 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
                 '--health-interval', '1s', '--health-timeout', '2s', '--health-retries', '30', PG_IMAGE])
        created.append(names['db'])
        for _ in range(90):
            if command(['docker', 'inspect', '-f', '{{.State.Health.Status}}', names['db']], check=False).stdout.strip() == b'healthy':
                break
            time.sleep(1)
        else:
            raise RuntimeError('isolated PostgreSQL did not become healthy')

        registry_sql = "SELECT coalesce(json_agg(json_build_object('name',name,'checksum',checksum,'applied_at',applied_at) ORDER BY name)::text,'[]') FROM schema_migrations"

        def registry_snapshot():
            return command(['docker', 'exec', names['db'], 'psql', '-X', '-qAt', '--no-psqlrc',
                            '-v', 'ON_ERROR_STOP=1', '-U', 'ktb2r', '-d', database,
                            '-c', registry_sql]).stdout.strip()

        def migrate(image):
            command(['docker', 'run', '--rm', '--network', names['network'], '--env-file', env_path,
                     '--entrypoint', 'node', image, '--experimental-transform-types',
                     'packages/database/src/cli.ts', 'migrate'])

        def start_api(name, image, sha, publish=False, *, write_fence='disabled', api_port='3000'):
            args_run = ['docker', 'run', '-d', '--name', name, '--network', names['network'],
                        '--env-file', env_path, '-e', f'KINGTURF_RELEASE_SHA={sha}',
                        '-e', f'KINGTURF_WRITE_FENCE={write_fence}', '-e', f'API_PORT={api_port}']
            if publish:
                args_run.extend(['--publish', f'127.0.0.1:{port}:3000'])
            args_run.append(image)
            command(args_run)
            created.append(name)

        def wait_exit(name):
            for _ in range(30):
                state = command(['docker', 'inspect', '-f', '{{.State.Status}}', name], check=False).stdout.strip()
                if state == b'exited':
                    code = command(['docker', 'inspect', '-f', '{{.State.ExitCode}}', name]).stdout.strip()
                    return int(code)
                if state in (b'dead', b'removing'):
                    raise RuntimeError('failure-injection container entered an unexpected state')
                time.sleep(0.2)
            raise RuntimeError('injected failed candidate did not exit within the bounded wait')

        def expect_unavailable():
            try:
                status, _ = request(base, '/health')
            except (OSError, urllib.error.URLError, TimeoutError):
                return None
            # A stale local port proxy may briefly return an HTTP error after
            # Docker removes the stopped container. Treat only an actual healthy
            # endpoint as a false failover signal; keep any observed status.
            if status == 200:
                raise RuntimeError('host loopback unexpectedly reached a healthy API during the outage')
            return status

        migrate(args.b_image)
        start_api(names['b'], args.b_image, args.b_sha, True)
        wait_ready(base, args.b_sha)
        before = registry_snapshot()

        seed_js = r'''import { randomUUID,randomBytes } from 'node:crypto';
import { Database } from './packages/database/src/index.ts';
import { PasswordHasher } from './apps/api/src/security.ts';
const db=new Database(process.env.DATABASE_URL), id=()=>randomUUID();
const company=id(),team=id(),employee=id(),identity=id(),role=id();
const login='b2r-'+randomBytes(10).toString('hex'),password=randomBytes(24).toString('base64url');
const hash=await new PasswordHasher({saltBytes:16,keyLength:32,cost:16384,blockSize:8,parallelization:1}).hash(password);
await db.query("INSERT INTO organizations(id,owner_organization_id,code,name,organization_type) VALUES($1,$1,$2,'Isolated B2R tenant','COMPANY')",[company,id()]);
await db.query("INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$2,$2,$3,'Isolated B2R team','TEAM')",[team,company,id()]);
await db.query('INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$4,$5,$6)',[employee,company,team,id(),'Isolated B2R operator',employee+'@example.test']);
await db.query('INSERT INTO identities(id,employee_id,login_name) VALUES($1,$2,$3)',[identity,employee,login]);
await db.query("INSERT INTO password_credentials(identity_id,algorithm,password_hash) VALUES($1,'scrypt',$2)",[identity,hash]);
await db.query('INSERT INTO organization_memberships(organization_id,employee_id) VALUES($1,$2)',[company,employee]);
await db.query("INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,$3,'Isolated B2R role')",[role,company,id()]);
await db.query('INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$2)',[employee,role]);
await db.query("INSERT INTO role_permission_grants(role_id,permission_id,data_scopes) SELECT $1,id,ARRAY['COMPANY']::data_scope[] FROM permissions WHERE capability IN ('tenant-setting:manage','tenant-setting:read')",[role]);
await db.close(); console.log(JSON.stringify({login,password}));'''
        seed_raw = command(['docker', 'exec', '-i', names['b'], 'node', '--experimental-transform-types', '--input-type=module', '-'], input=seed_js.encode()).stdout
        credentials = json.loads(seed_raw)
        login_status, login_raw = request(base, '/api/v1/auth/token-login', method='POST', body={'login': credentials['login'], 'password': credentials['password']})
        if login_status != 200:
            raise RuntimeError('isolated synthetic authentication failed')
        token = json.loads(login_raw)['token']
        auth = {'authorization': 'Bearer ' + token}
        idem_draft = 'b2r-draft-' + secrets.token_hex(8)
        setting_value = 'isolated-' + secrets.token_hex(6)
        draft = {'key': 'ux.loginNoticeText', 'value': setting_value}
        write_status, write_receipt = request(base, '/api/v1/tenant-settings', method='PUT', body=draft,
                                              headers={**auth, 'idempotency-key': idem_draft})
        if write_status != 201:
            raise RuntimeError('B authorized idempotent write failed')

        # A deliberate candidate stop models the failed B switch. The database
        # remains running and is not recreated, so R must reuse this exact schema.
        command(['docker', 'kill', names['b']])
        command(['docker', 'rm', names['b']])
        created.remove(names['b'])
        outage_probe_after_b_stop = expect_unavailable()

        # Exercise a real API startup rejection with a deliberately invalid
        # configuration value. The candidate image is unchanged; the failure is
        # isolated to this disposable container and never reaches the database.
        failed_name = names['b'] + '-failed-start'
        start_api(failed_name, args.b_image, args.b_sha, False, api_port='0')
        failed_exit_code = wait_exit(failed_name)
        if failed_exit_code == 0:
            raise RuntimeError('invalid API_PORT unexpectedly started the failed candidate')
        command(['docker', 'rm', failed_name])
        created.remove(failed_name)
        outage_probe_after_b_failure = expect_unavailable()

        migrate(args.r_image)
        # R is exposed only on loopback and begins behind the same application
        # write fence used by the release recovery path.
        start_api(names['r'], args.r_image, args.r_sha, True, write_fence='enabled')
        wait_ready(base, args.r_sha)
        fenced_status, _ = request(base, '/api/v1/tenant-settings', method='PUT', body=draft,
                                    headers={**auth, 'idempotency-key': idem_draft})
        if fenced_status != 503:
            raise RuntimeError('R write fence did not reject a mutating request')

        # Recreate only the API container with the exact image and database;
        # flipping the environment models the controlled unfence after R passed
        # health, readiness, and exact-version checks.
        command(['docker', 'kill', names['r']])
        command(['docker', 'rm', names['r']])
        created.remove(names['r'])
        start_api(names['r'], args.r_image, args.r_sha, True, write_fence='disabled')
        wait_ready(base, args.r_sha)
        replay_status, replay_receipt = request(base, '/api/v1/tenant-settings', method='PUT', body=draft,
                                                headers={**auth, 'idempotency-key': idem_draft})
        if replay_status != 201 or replay_receipt != write_receipt:
            raise RuntimeError('R did not replay B write with the same receipt')
        publish_body = {'key': 'ux.loginNoticeText', 'expectedVersion': 1}
        publish_key = 'b2r-publish-' + secrets.token_hex(8)
        publish_status, publish_receipt = request(base, '/api/v1/tenant-settings/publish', method='POST', body=publish_body,
                                                  headers={**auth, 'idempotency-key': publish_key})
        replay_publish_status, replay_publish = request(base, '/api/v1/tenant-settings/publish', method='POST', body=publish_body,
                                                        headers={**auth, 'idempotency-key': publish_key})
        if publish_status != 200 or replay_publish_status != 200 or replay_publish != publish_receipt:
            raise RuntimeError('R publish idempotent replay failed')
        read_status, read_raw = request(base, '/api/v1/tenant-settings', headers=auth)
        if read_status != 200:
            raise RuntimeError('R authorized read failed')
        item = next((row for row in json.loads(read_raw).get('items', []) if row.get('key') == 'ux.loginNoticeText'), None)
        if not item or item.get('publishedVersion') != 1 or len(item.get('history', [])) != 1:
            raise RuntimeError('R read did not observe one published version')
        after = registry_snapshot()
        if before != after:
            raise RuntimeError('migration registry changed during B/R switch')
        report = {'kind': 'isolated_b_to_r_rehearsal_v1', 'formal_recovery_proof': False,
                  'production_accessed': False, 'B': {'release_sha': args.b_sha, 'image_id': args.b_image},
                  'R': {'release_sha': args.r_sha, 'image_id': args.r_image},
                  'migration_count': len(b_manifest),
                  'migration_manifest_sha256': hashlib.sha256(json.dumps(b_manifest, sort_keys=True).encode()).hexdigest(),
                  'registry_sha256': hashlib.sha256(before).hexdigest(), 'registry_unchanged': True,
                  'steps': ['B_ready', 'B_authorized_write', 'B_stopped', 'B_startup_failure_exit_nonzero',
                            'outage_unavailable', 'R_same_database_ready_fenced', 'R_write_rejected_503',
                            'R_write_fence_disabled',
                            'R_idempotent_write_replay', 'R_idempotent_publish_replay', 'R_authorized_read'],
                  'candidate_failure_exit_code': failed_exit_code,
                  'outage_probe_after_b_stop_status': outage_probe_after_b_stop,
                  'outage_probe_after_b_failure_status': outage_probe_after_b_failure,
                  'fenced_write_status': fenced_status,
                  'write_status': write_status, 'write_replay_status': replay_status,
                  'write_receipt_equal': True, 'publish_status': publish_status,
                  'publish_replay_status': replay_publish_status, 'publish_receipt_equal': True,
                  'authorized_read_status': read_status, 'single_published_version': True,
                  'payloads_and_credentials_retained': False}
        target = out / 'isolated-b-to-r-rehearsal.json'
        target.write_text(json.dumps(report, sort_keys=True, indent=2) + '\n')
        target.chmod(0o600)
        print(json.dumps({'verdict': 'PASS', 'kind': report['kind'], 'formal_recovery_proof': False,
                          'B_sha': args.b_sha, 'R_sha': args.r_sha, 'migration_count': len(b_manifest),
                          'report': str(target)}))
    finally:
        for path in (Path(env_path), Path(pg_env_path)):
            path.unlink(missing_ok=True)
        for name in reversed(created):
            command(['docker', 'rm', '-f', name], check=False)
        command(['docker', 'network', 'rm', names['network']], check=False)


if __name__ == '__main__':
    main()
