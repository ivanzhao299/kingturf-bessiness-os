#!/usr/bin/env python3
"""Read-only application health/latency/5xx/event-backlog sampler.

The tool reads the API's existing payload-free structured logs, loopback health
probes, and fixed PostgreSQL backlog counts. It never reads container env, dumps
log lines, or performs application/database writes. Alerts are transitions in a
0600 local state file; no external alert provider is configured by this tool.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import urlopen


PRODUCTION_PROJECT = 'kingturf-erp-production'
ISOLATED_SCOPE = 'kingturf-m4-rehearsal'
QUEUE_SQL = """WITH states AS (
 SELECT state::text AS state, count(*)::bigint AS count, min(available_at) AS oldest
 FROM event_consumer_deliveries GROUP BY state
 UNION ALL
 SELECT 'PENDING', count(*)::bigint, min(o.created_at)
 FROM domain_event_outbox o
 WHERE NOT EXISTS (SELECT 1 FROM event_consumer_deliveries d
                   WHERE d.event_id=o.id AND d.tenant_id=o.tenant_id)
 HAVING count(*) > 0
), grouped AS (
 SELECT state, sum(count)::bigint AS count, min(oldest) AS oldest FROM states GROUP BY state
)
SELECT json_build_object(
 'pending', coalesce((SELECT count FROM grouped WHERE state='PENDING'),0),
 'processing', coalesce((SELECT count FROM grouped WHERE state='PROCESSING'),0),
 'dead_letter', coalesce((SELECT count FROM grouped WHERE state='DEAD_LETTER'),0),
 'oldest_pending_seconds', coalesce((SELECT greatest(0,floor(extract(epoch FROM (now()-oldest))))::bigint
                                      FROM grouped WHERE state='PENDING'),0)
)::text;"""


def docker(args: list[str], *, timeout: int = 30) -> str:
    try:
        result = subprocess.run(['docker', *args], capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError('docker_read_failed') from error
    if result.returncode != 0:
        raise RuntimeError('docker_read_failed')
    return result.stdout.strip()


def container_metadata(name: str) -> dict:
    raw = docker(['inspect', '--format', '{{json .Config.Labels}}', name])
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise RuntimeError('container_labels_unavailable')
    return value


def validate_scope(scope: str, run_id: str, api_name: str, db_name: str) -> None:
    if scope == 'isolated':
        if not re.fullmatch(r'[a-z0-9-]{6,48}', run_id):
            raise RuntimeError('invalid_isolated_run_id')
        prefix = f'kt-m4-{run_id}-'
        if not api_name.startswith(prefix) or not db_name.startswith(prefix):
            raise RuntimeError('container_name_outside_isolated_run')
        for name, role in ((api_name, 'api'), (db_name, 'postgres')):
            labels = container_metadata(name)
            if (labels.get('com.kingturf.scope') != ISOLATED_SCOPE
                    or labels.get('com.kingturf.run-id') != run_id
                    or labels.get('com.kingturf.container-role') != role):
                raise RuntimeError('container_not_owned_by_isolated_run')
        return

    if scope == 'production-read-only':
        if (api_name, db_name) != (
            f'{PRODUCTION_PROJECT}-api-1', f'{PRODUCTION_PROJECT}-postgres-1'
        ):
            raise RuntimeError('production_container_identity_mismatch')
        api_labels, db_labels = container_metadata(api_name), container_metadata(db_name)
        for labels, service in ((api_labels, 'api'), (db_labels, 'postgres')):
            if labels.get('com.docker.compose.project') != PRODUCTION_PROJECT or labels.get('com.docker.compose.service') != service:
                raise RuntimeError('production_compose_identity_mismatch')
        return
    raise RuntimeError('unknown_scope')


def percentile95(values: list[float]) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[max(0, math.ceil(len(ordered) * 0.95) - 1)]


def request_samples(api_name: str, seconds: int) -> list[dict]:
    raw = docker(['logs', '--since', f'{seconds}s', api_name], timeout=45)
    rows = []
    for line in raw.splitlines():
        # Docker's optional timestamp prefix is intentionally discarded.
        start = line.find('{')
        if start < 0:
            continue
        try:
            value = json.loads(line[start:])
        except (ValueError, TypeError):
            continue
        if value.get('event') != 'http.request.completed':
            continue
        status, duration = value.get('statusCode'), value.get('durationMs')
        if type(status) is int and status in range(100, 600) and type(duration) in (int, float) and math.isfinite(duration) and duration >= 0:
            rows.append({'status': status, 'duration_ms': float(duration)})
    return rows


def probe(url: str, expected_sha: str, timeout: float = 2.0) -> dict:
    parts = urlsplit(url)
    if parts.scheme != 'http' or parts.hostname not in ('127.0.0.1', 'localhost', '::1') or parts.username or parts.password or parts.query or parts.fragment:
        raise RuntimeError('probe_base_must_be_plain_loopback_http')
    checks = {}
    for path in ('health', 'ready', 'version'):
        status, body = None, None
        try:
            with urlopen(url.rstrip('/') + '/' + path, timeout=timeout) as response:
                status = response.status
                body = json.loads(response.read(32_768))
        except HTTPError as error:
            status = error.code
            try:
                body = json.loads(error.read(32_768))
            except Exception:
                body = None
        except (URLError, TimeoutError, OSError, ValueError):
            pass
        checks[path] = {'status': status, 'ok': status == 200}
        if path in ('health', 'ready') and isinstance(body, dict):
            expected = 'ok' if path == 'health' else 'ready'
            checks[path]['ok'] = status == 200 and body.get('status') == expected
        if path == 'version':
            checks[path]['ok'] = status == 200 and isinstance(body, dict) and body.get('sha') == expected_sha
    return checks


def queue_snapshot(db_name: str) -> dict | None:
    command = "exec psql -X -qAt --no-psqlrc -v ON_ERROR_STOP=1 --username=\"$POSTGRES_USER\" --dbname=\"$POSTGRES_DB\" -c '" + QUEUE_SQL.replace("'", "'\\''") + "'"
    try:
        value = json.loads(docker(['exec', db_name, 'sh', '-lc', command], timeout=20))
    except (RuntimeError, ValueError, TypeError):
        return None
    required = {'pending', 'processing', 'dead_letter', 'oldest_pending_seconds'}
    if not isinstance(value, dict) or set(value) != required or any(type(value[key]) is not int or value[key] < 0 for key in required):
        return None
    return value


def read_state(path: Path, run_id: str) -> list[str]:
    if not path.exists():
        return []
    if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077:
        raise RuntimeError('state_file_must_be_private_regular_file')
    value = json.loads(path.read_text())
    if value.get('run_id') != run_id or not isinstance(value.get('active_alerts'), list):
        raise RuntimeError('state_file_run_binding_mismatch')
    return sorted(set(item for item in value['active_alerts'] if isinstance(item, str)))


def write_state(path: Path, run_id: str, active: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    payload = json.dumps({'run_id': run_id, 'active_alerts': sorted(active), 'updated_at_utc': datetime.now(timezone.utc).isoformat()}, sort_keys=True).encode()
    fd, temporary = tempfile.mkstemp(prefix='.runtime-watch-', dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(payload)
        os.replace(temporary, path)
        os.chmod(path, 0o600)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def observe(args) -> dict:
    validate_scope(args.scope, args.run_id, args.api_container, args.db_container)
    requests = request_samples(args.api_container, args.window_seconds)
    statuses = [row['status'] for row in requests]
    durations = [row['duration_ms'] for row in requests]
    count_5xx = sum(status >= 500 for status in statuses)
    rate_5xx = count_5xx / len(statuses) if statuses else 0.0
    p95 = percentile95(durations)
    probes = probe(args.base_url, args.expected_sha)
    queues = queue_snapshot(args.db_container)
    alerts: list[str] = []
    if not probes['health']['ok'] or not probes['ready']['ok'] or not probes['version']['ok']:
        alerts.append('readiness_or_version_failed')
    if len(requests) >= args.minimum_requests and rate_5xx >= args.max_5xx_rate:
        alerts.append('api_5xx_rate_high')
    if p95 is not None and p95 > args.max_p95_ms:
        alerts.append('api_p95_latency_high')
    if queues is None:
        alerts.append('event_queue_unavailable')
    else:
        if queues['pending'] > args.max_pending or queues['oldest_pending_seconds'] > args.max_pending_age_seconds:
            alerts.append('event_queue_backlog')
        if queues['dead_letter'] > args.max_dead_letter:
            alerts.append('event_queue_dead_letter')

    prior = read_state(args.state_file, args.run_id)
    transitions = []
    for code in sorted(set(prior) | set(alerts)):
        if code not in prior:
            transitions.append({'alert': code, 'transition': 'TRIGGERED'})
        elif code not in alerts:
            transitions.append({'alert': code, 'transition': 'RECOVERED'})
    write_state(args.state_file, args.run_id, alerts)
    return {
        'kind': 'runtime_health_sample_v1',
        'scope': args.scope,
        'run_id': args.run_id,
        'sampled_at_utc': datetime.now(timezone.utc).isoformat(),
        'window_seconds': args.window_seconds,
        'release_sha_expected': args.expected_sha,
        'http': {'requests': len(requests), 'responses_5xx': count_5xx, 'rate_5xx': rate_5xx, 'p95_ms': p95},
        'probes': probes,
        'event_queue': queues,
        'active_alerts': sorted(alerts),
        'transitions': transitions,
    }


def arguments(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('sample',))
    parser.add_argument('--scope', choices=('isolated', 'production-read-only'), required=True)
    parser.add_argument('--run-id', required=True)
    parser.add_argument('--api-container', required=True)
    parser.add_argument('--db-container', required=True)
    parser.add_argument('--base-url', required=True)
    parser.add_argument('--expected-sha', required=True)
    parser.add_argument('--state-file', type=Path, required=True)
    parser.add_argument('--window-seconds', type=int, default=300)
    parser.add_argument('--minimum-requests', type=int, default=20)
    parser.add_argument('--max-5xx-rate', type=float, default=0.05)
    parser.add_argument('--max-p95-ms', type=float, default=1500)
    parser.add_argument('--max-pending', type=int, default=100)
    parser.add_argument('--max-pending-age-seconds', type=int, default=300)
    parser.add_argument('--max-dead-letter', type=int, default=0)
    args = parser.parse_args(argv)
    if args.window_seconds < 1 or args.minimum_requests < 1 or args.max_5xx_rate < 0 or args.max_5xx_rate > 1 or args.max_p95_ms < 0 or min(args.max_pending, args.max_pending_age_seconds, args.max_dead_letter) < 0:
        parser.error('threshold and window arguments must be non-negative and window/minimum request counts positive')
    if not re.fullmatch(r'[a-f0-9]{40}', args.expected_sha):
        parser.error('--expected-sha must be a full lowercase commit SHA')
    return args


def main(argv=None) -> int:
    try:
        report = observe(arguments(argv))
    except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as error:
        print(json.dumps({'kind': 'runtime_health_sample_v1', 'verdict': 'FAIL', 'reason': str(error)}, sort_keys=True), file=sys.stderr)
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
