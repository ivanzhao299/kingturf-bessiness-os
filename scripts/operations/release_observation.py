"""Collect bounded release diagnostics and validate them again on the runner."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import stat
import sys

ACCESS = Path('/var/log/nginx/erp.kingturf.cn.access.log')
LIMIT = 2 * 1024 * 1024
LINE = re.compile(rb'^[^\r\n\[]+\[([^\]]{26})\] "[^"]*" ([1-5][0-9]{2}) ')


def read_tail(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('expected regular file')
        start = max(0, info.st_size - limit)
        stream.seek(start)
        data = stream.read(limit)
        return (data.partition(b'\n')[2] if start else data), bool(start)


def ingress(path, start, end):
    data, partial = read_tail(path, LIMIT)
    codes = {}
    prior_seen = False
    for line in data.splitlines(keepends=True):
        match = LINE.match(line)
        if not match or not line.endswith(b'\n'):
            partial = True
            continue
        try:
            at = datetime.strptime(match[1].decode('ascii'), '%d/%b/%Y:%H:%M:%S %z')
        except ValueError:
            partial = True
            continue
        prior_seen |= at < start
        if start <= at < end:
            code = match[2].decode('ascii')
            codes[code] = codes.get(code, 0) + 1
    return {'state': 'partial' if partial or not prior_seen else 'sampled', 'codes': codes,
            'from_utc': start.isoformat(), 'until_utc': end.isoformat()}


def collect(bundle):
    # Host-side. Only the private timeline and bounded access-log aggregates leave the host.
    raw, truncated = read_tail(bundle / 'release-timeline.jsonl', 65536)
    events = []
    for line in raw.splitlines():
        try:
            events.append(json.loads(line))
        except ValueError:
            truncated = True
    summary = {'state': 'unavailable'}
    try:
        start = datetime.fromisoformat(events[0]['at']).replace(microsecond=0)
        end = datetime.now(timezone.utc).replace(microsecond=0)
        summary = ingress(ACCESS, start, end)
    except (OSError, IndexError, TypeError, KeyError, ValueError):
        pass
    return {'events': events, 'partial': truncated, 'ingress': summary}


def utc(value):
    try:
        return (isinstance(value, str) and value.endswith('+00:00')
                and datetime.fromisoformat(value).isoformat() == value)
    except ValueError:
        return False


def clean_ingress(row):
    if (isinstance(row, dict) and set(row) == {'state', 'codes', 'from_utc', 'until_utc'}
            and row['state'] in ('partial', 'sampled') and isinstance(row['codes'], dict)
            and utc(row['from_utc']) and utc(row['until_utc']) and row['from_utc'] <= row['until_utc']
            and all(re.fullmatch(r'[1-5][0-9]{2}', key) and type(n) is int and 0 <= n <= LIMIT
                    for key, n in row['codes'].items())):
        return row
    return {'state': 'unavailable'}


def export(raw, results, probe_status):
    # Runner-side. Only the checked-out fixed control defines allowed events.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from application_release import TIMELINE_EVENTS, timeline_timestamp
    sys.path.pop(0)
    events = []
    summary = {'state': 'unavailable'}
    partial = True
    try:
        data = json.loads(raw)
        partial = data['partial'] is not False
        for row in data['events']:
            if (not isinstance(row, dict) or not isinstance(row.get('event'), str)
                    or row['event'] not in TIMELINE_EVENTS or not utc(row.get('at'))):
                partial = True
                continue
            keys = {'schema_version', 'event', 'at'}
            if row['event'] == 'container_healthy':
                if row.get('service') not in ('api', 'web'):
                    partial = True
                    continue
                keys.add('service')
                for field in ('started_at', 'healthy_at'):
                    if field not in row:
                        partial = True
                    elif timeline_timestamp(row[field]):
                        keys.add(field)
            if set(row) == keys and type(row['schema_version']) is int and row['schema_version'] == 1:
                events.append(row)
            else:
                partial = True
        summary = clean_ingress(data['ingress'])
    except (KeyError, ValueError, TypeError, RecursionError):
        partial = True
    if any(e['event'] == 'deployment_complete' for e in events):
        required = {'stop_api_begin', 'stop_api_complete', 'drain_complete', 'backup_begin',
                    'backup_complete', 'restore_begin', 'restore_verified', 'switch_begin',
                    'switch_requested', 'loopback_verified', 'public_verified'}
        partial |= not required.issubset({e['event'] for e in events})
        partial |= {e.get('service') for e in events if e['event'] == 'container_healthy'} != {'api', 'web'}
    if probe_status not in ('recorded', 'partial', 'unavailable'):
        probe_status = 'unavailable'
    state = 'unavailable' if not events else ('partial' if partial else 'recorded')
    with (results / 'release-timeline.jsonl').open('x') as stream:
        for event in events:
            print(json.dumps(event, sort_keys=True), file=stream)
    with (results / 'observation.json').open('x') as stream:
        json.dump({'timeline': state, 'ingress': summary, 'probe': probe_status}, stream)


if __name__ == '__main__':
    os.umask(0o077)
    if sys.argv[1] == 'collect':
        print(json.dumps(collect(Path(sys.argv[2]))))
    elif sys.argv[1] == 'export':
        export(sys.stdin.buffer.read(131072), Path(sys.argv[2]), sys.argv[3])
