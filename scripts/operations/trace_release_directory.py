"""Read-only trace of one missing production release directory."""

from datetime import datetime, timezone
import gzip
import hashlib
import itertools
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import time


RUN = '47780536589-1'
DATA = Path('/data')
PARENT = DATA / 'kingturf-erp/.release-image-recovery'
TARGET = PARENT / RUN
START = '2026-12-13T02:36:00+00:00'
END = '2026-12-13T03:16:30+00:00'
START_SECONDS = datetime.fromisoformat(START).timestamp()
END_SECONDS = datetime.fromisoformat(END).timestamp()
ORIGINALS = {
    130535363: ('release_tar', '5651b0ecf945bace9098549a35cf55b391129e5447c035b8f70a1b46c9a348a3'),
    130574393: ('github_zip', '111086d254be92d3a695469a436db26c03da77106d9ed131e8780e8ff5f496bc'),
}
BASES = ('/data', '/tmp', '/var/tmp', '/var/backups', '/backup', '/backups', '/srv', '/mnt', '/media')
CONTENT_ROOTS = (PARENT, DATA / 'kingturf-erp-backups')
ARCHIVE_NAMES = ('bundle.tar.gz', 'recovery-bundle.tar.gz', 'approved-application-image-bundle.zip')
PRUNED = ('/data/docker', '/data/containerd', '/var/lib/docker', '/var/lib/containerd')
EXCLUDED_NAMES = ('.git', '.cache', 'node_modules', 'lost+found')
AUDIT_LINE = re.compile(r'\btype=([A-Z_]+).*?audit\((\d+(?:\.\d+)?):(\d+)\)')
AUDIT_ID = re.compile(r'audit\((\d+(?:\.\d+)?:\d+)\)')
FIELD = re.compile(r'\b([a-z_][a-z0-9_]*)=(?:"([^"\r\n]*)"|([^\s]+))')
AUDIT_FIELDS = {'name', 'cwd', 'nametype', 'mode', 'a2', 'arch', 'syscall', 'success', 'auid', 'uid', 'euid',
                'ses', 'pid', 'ppid', 'comm', 'exe'}
COMMANDS = {'rm', 'rmdir', 'mv', 'rsync', 'cp', 'tar', 'bash', 'sh', 'dash', 'python3', 'python',
            'find', 'sudo', 'sshd', 'docker', 'systemd-tmpfiles', 'restic', 'borg', 'rclone'}
OPERATIONS = {
    'c000003e': {82: 'rename', 264: 'renameat', 316: 'renameat2', 84: 'rmdir', 87: 'unlink', 263: 'unlinkat'},
    'c00000b7': {38: 'renameat', 276: 'renameat2', 35: 'unlinkat'},
}


def utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat(timespec='milliseconds')


def command(args, timeout=12):
    try:
        return subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None


def decoded(value):
    if len(value) >= 4 and len(value) % 2 == 0 and re.fullmatch('[0-9A-F]+', value):
        try:
            return bytes.fromhex(value).decode()
        except UnicodeError:
            pass
    return value


def fields(line):
    result = {}
    for match in FIELD.finditer(line):
        key, quoted, raw = match.groups()
        if key not in AUDIT_FIELDS:
            continue
        if quoted is not None:
            result[key] = quoted
        else:
            result[key] = decoded(raw) if key in ('name', 'cwd', 'comm', 'exe', 'tty') else raw
    return result


def in_content_scope(path):
    return any(root in path.parents for root in CONTENT_ROOTS)


def safe_location(path):
    if in_content_scope(path):
        return {'path': str(path)}
    return {'outside_project_archive_scope': True, 'path_sha256': hashlib.sha256(os.fsencode(path)).hexdigest()}


def audited_operations(lines):
    events = {}
    oldest = newest = None
    for line in lines:
        header = AUDIT_LINE.search(line)
        if not header:
            continue
        kind, timestamp, serial = header.groups()
        when = float(timestamp)
        oldest = when if oldest is None else min(oldest, when)
        newest = when if newest is None else max(newest, when)
        if kind not in ('SYSCALL', 'PATH', 'CWD') or not START_SECONDS <= when <= END_SECONDS:
            continue
        events.setdefault((when, serial), []).append((kind, fields(line)))
    outcomes = []
    for (when, serial), records in sorted(events.items()):
        cwd = next((x.get('cwd') for kind, x in records if kind == 'CWD'), None)
        paths = []
        for kind, record in records:
            original = record.get('name')
            if kind != 'PATH' or not original or original == '(null)':
                continue
            path = Path(original)
            if not path.is_absolute() and cwd and Path(cwd).is_absolute():
                path = Path(cwd) / path
            file_mode = record.get('mode', '')
            is_directory = bool(re.fullmatch(r'[0-7]{1,8}', file_mode) and stat.S_ISDIR(int(file_mode, 8)))
            paths.append((Path(os.path.normpath(path)), record.get('nametype'), is_directory))
        if not any(path == TARGET or TARGET in path.parents for path, _, _ in paths):
            continue
        syscall = next((x for kind, x in records if kind == 'SYSCALL'), {})
        number = syscall.get('syscall', '')
        operation = OPERATIONS.get(syscall.get('arch', ''), {}).get(int(number), 'other') if number.isdecimal() else 'unknown'
        row = {'at_utc': utc(when), 'audit_serial': serial, 'syscall': operation,
               'success': syscall.get('success') if syscall.get('success') in ('yes', 'no') else None,
               'exact_target_path': any(path == TARGET and mode != 'PARENT' for path, mode, _ in paths),
               'target_path_roles': sorted({mode for path, mode, _ in paths if path == TARGET and mode in ('CREATE','DELETE','NORMAL','PARENT')})}
        for key in ('auid', 'uid', 'euid', 'ses', 'pid', 'ppid'):
            value = syscall.get(key, '')
            if value.isdecimal():
                row[key] = int(value)
        for key in ('comm', 'exe'):
            value = Path(syscall.get(key, '')).name
            if value:
                row[key] = value if value in COMMANDS else 'other'
        destinations = {path for path, mode, _ in paths if mode == 'CREATE' and path.is_absolute() and path != TARGET}
        directory_source = any(path == TARGET and mode == 'DELETE' and is_directory for path, mode, is_directory in paths)
        a2 = syscall.get('a2', '')
        directory_removal_call = operation == 'rmdir' or (operation == 'unlinkat'
            and re.fullmatch(r'[a-fA-F0-9]{1,16}', a2) and int(a2, 16) & 0x200 != 0)
        if (row['success'] == 'yes' and operation.startswith('rename') and directory_source and len(destinations) == 1):
            row['evidence'] = 'observed_successful_rename'
            row['destination'] = safe_location(destinations.pop())
        elif (row['success'] == 'yes' and directory_removal_call
              and row['exact_target_path'] and 'DELETE' in row['target_path_roles']):
            row['evidence'] = 'observed_successful_removal'
        else:
            row['evidence'] = 'inconclusive'
        outcomes.append(row)
    return outcomes, {'earliest_utc': utc(oldest) if oldest is not None else None,
                      'latest_utc': utc(newest) if newest is not None else None}


def log_lines(paths, coverage, keep, budget=96 * 1024**2):
    for path in paths:
        try:
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode):
                coverage['skipped'] += 1
                continue
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
                coverage['readable'] += 1
                stream = gzip.GzipFile(fileobj=file) if path.suffix == '.gz' else file
                for raw in stream:
                    budget -= len(raw)
                    if budget < 0:
                        coverage['limit_reached'] = True
                        return
                    if keep(raw):
                        yield raw.decode(errors='replace')
        except FileNotFoundError:
            continue
        except (OSError, EOFError):
            coverage['unreadable'] += 1


def journal_query(pattern, selectors):
    return command(['journalctl', '--utc', '--no-pager', '--output=json',
                    '--since', START.replace('T', ' ').replace('+00:00', ' UTC'),
                    '--until', END.replace('T', ' ').replace('+00:00', ' UTC'),
                    '--grep', pattern, *selectors], timeout=20)


def audit_journal():
    targeted = journal_query(RUN, ['_TRANSPORT=audit'])
    if targeted is None or targeted.returncode:
        return None, []
    serials = sorted(set(AUDIT_ID.findall(targeted.stdout.decode(errors='replace'))))
    if not serials:
        return True, []
    result = journal_query('audit\\((' + '|'.join(re.escape(s) for s in serials[:30]) + ')\\)', ['_TRANSPORT=audit'])
    if result is None or result.returncode:
        return None, []
    lines = []
    audit_number = {'1300': 'SYSCALL', '1302': 'PATH', '1307': 'CWD'}
    for raw in result.stdout.splitlines():
        try:
            record = json.loads(raw)
            message = record['MESSAGE']
        except (ValueError, KeyError, TypeError):
            continue
        if not isinstance(message, str):
            continue
        existing = AUDIT_LINE.search(message)
        name = existing[1] if existing else record.get('AUDIT_TYPE_NAME', record.get('_AUDIT_TYPE_NAME'))
        name = str(name).removeprefix('AUDIT_') if name else audit_number.get(str(record.get('_AUDIT_TYPE')))
        if name in ('SYSCALL', 'PATH', 'CWD'):
            lines.append(message if existing else 'type=' + name + ' ' + message)
    return len(serials) <= 30, lines


def audit():
    coverage = dict(readable=0, unreadable=0, skipped=0, limit_reached=False)
    paths = [Path('/var/log/audit/audit.log')]
    try:
        paths.extend(sorted((p for p in paths[0].parent.iterdir()
                            if re.fullmatch(r'audit\.log\.\d+(?:\.gz)?', p.name)),
                           key=lambda path: int(path.name.split('.')[2]))[:15])
    except FileNotFoundError:
        pass
    except OSError:
        coverage['unreadable'] += 1
    journal_readable, journal_events = audit_journal()
    file_events = log_lines(paths, coverage,
        lambda raw: raw.startswith((b'type=SYSCALL ', b'type=PATH ', b'type=CWD ')))
    matches, span = audited_operations(itertools.chain(file_events, journal_events))
    status = command(['auditctl', '-s'])
    rules = command(['auditctl', '-l'])
    metrics = {}
    if status is not None and status.returncode == 0:
        metrics = {key: int(value) for key, value in re.findall(rb'(?m)^(enabled|lost|backlog)\s+(\d+)$', status.stdout)}
        metrics = {key.decode(): value for key, value in metrics.items()}
    return {'log_coverage': coverage, 'observed_event_span': span, 'matching_events': matches[:100],
            'targeted_kernel_journal_readable': journal_readable,
            'matching_event_limit_reached': len(matches) > 100, 'current_status': metrics,
            'current_rules_readable': bool(rules is not None and rules.returncode == 0),
            'current_rules_mention_release_root': bool(rules is not None and rules.returncode == 0
                and (str(PARENT).encode() in rules.stdout or b'/data/kingturf-erp' in rules.stdout))}


def sudo_target(message, timestamp, source):
    if RUN not in message or 'COMMAND=' not in message:
        return None
    executable = re.match(r'\s*([/a-zA-Z0-9_.-]+)(?:\s|$)', message.partition('COMMAND=')[2])
    leading = Path(executable[1]).name if executable else ''
    operation = leading if leading in COMMANDS else 'other'
    person = re.search(r'^\s*([a-zA-Z0-9_.-]{1,40})\s*:', message)
    return {'at_utc': utc(timestamp), 'source': source,
            'sudo_actor': person.group(1) if person else None, 'command_family': operation,
            'exact_target_literal': str(TARGET) in message}


def journal():
    result = journal_query(f'{RUN}|^Accepted (publickey|password|keyboard-interactive)',
        ['_COMM=sudo', '+', 'SYSLOG_IDENTIFIER=sudo', '+', '_COMM=sshd', '+', '_COMM=sshd-session'])
    sudo_matches = []
    auth_matches = []
    ssh_accepted = 0
    journal_rows = 0
    if result is not None and result.returncode == 0:
        for raw in result.stdout.splitlines():
            try:
                record = json.loads(raw)
                message = record['MESSAGE']
                at = int(record['__REALTIME_TIMESTAMP']) / 10**6
            except (KeyError, TypeError, ValueError):
                continue
            if not isinstance(message, str) or not START_SECONDS <= at <= END_SECONDS:
                continue
            journal_rows += 1
            if record.get('_COMM') == 'sudo' or record.get('SYSLOG_IDENTIFIER') == 'sudo':
                match = sudo_target(message, at, 'system_journal')
                if match:
                    sudo_matches.append(match)
            elif message.startswith(('Accepted publickey', 'Accepted password', 'Accepted keyboard-interactive')):
                ssh_accepted += 1
    coverage = dict(readable=0, unreadable=0, skipped=0, limit_reached=False)
    names = [Path('/var/log') / (stem + suffix) for stem in ('auth.log','secure') for suffix in ('','.1','.2.gz')]
    for line in log_lines(names, coverage, lambda line: RUN.encode() in line and b'sudo' in line, budget=24*1024**2):
        match = re.match(r'^(\S+)\s+\S+\s+sudo(?:\[\d+\])?:\s*(.*)$', line)
        if not match:
            continue
        try:
            instant = datetime.fromisoformat(match.group(1))
        except ValueError:
            continue
        if instant.tzinfo and START_SECONDS <= instant.timestamp() <= END_SECONDS:
            evidence = sudo_target(match.group(2), instant.timestamp(), 'authentication_log')
            if evidence:
                auth_matches.append(evidence)
    return {'journal_query_succeeded': bool(result is not None and result.returncode == 0), 'visible_rows': journal_rows,
            'accepted_ssh_messages': ssh_accepted, 'auth_files': coverage,
            'targeted_sudo_records': (sudo_matches + auth_matches)[:100]}


def metadata(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return {'present': False}
    except OSError:
        return {'present': None}
    return {'present': True, 'inode': info.st_ino, 'device': info.st_dev, 'bytes': info.st_size,
            'is_directory': stat.S_ISDIR(info.st_mode), 'is_symlink': stat.S_ISLNK(info.st_mode),
            'mtime_utc': utc(info.st_mtime), 'ctime_utc': utc(info.st_ctime)}


def verify_copy(path):
    named_archive = path.name in ARCHIVE_NAMES
    run_bound = RUN in path.parts[:-1] or path.name in (f'recovery-bundle-{RUN}.tar.gz', f'approved-application-image-bundle-{RUN}.zip')
    if not in_content_scope(path) or not (named_archive or run_bound and path.suffix in ('.gz', '.zip')):
        return None
    if PARENT not in path.parents and not run_bound:
        return None
    info = path.lstat()
    identity = ORIGINALS.get(info.st_size)
    if not identity or not stat.S_ISREG(info.st_mode) or path.resolve(strict=True) != path:
        return None
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        actual = os.fstat(stream.fileno())
        if (actual.st_ino, actual.st_dev, actual.st_size) != (info.st_ino, info.st_dev, info.st_size):
            return None
        digest = hashlib.file_digest(stream,'sha256').hexdigest()
        if os.fstat(stream.fileno()).st_ctime_ns != info.st_ctime_ns or digest != identity[1]:
            return None
    return {'path': str(path), 'kind': identity[0], 'bytes': info.st_size, 'sha256': digest,
            'inode': info.st_ino, 'mtime_utc': utc(info.st_mtime), 'ctime_utc': utc(info.st_ctime)}


def search():
    results = []
    copies = {}
    named = []
    pruned = [argument for path in PRUNED for argument in ('-path', path, '-o')]
    pruned.extend(argument for name in EXCLUDED_NAMES for argument in ('-name', name, '-o'))
    sizes = [argument for size in ORIGINALS for argument in ('-size', f'{size}c', '-o')]
    deadline = time.monotonic() + 160
    for value in BASES:
        base = Path(value)
        info = metadata(base)
        item = {'root': value}
        results.append(item)
        remaining = deadline - time.monotonic()
        if remaining <= 1:
            item['status'] = 'overall_scan_budget_exhausted'
            continue
        if info.get('present') is not True or not info.get('is_directory') or info.get('is_symlink'):
            item['status'] = 'unavailable' if info.get('present') is None else 'absent_or_not_directory'
            continue
        scan = command(['nice','-n','10','find','-P',value,'-xdev','(',*pruned[:-1],')','-prune','-o',
                        '(', '-name', f'*{RUN}*', '-o', '(', '-type', 'f', '(', *sizes[:-1], ')', ')', ')', '-print0'], timeout=min(24, remaining))
        if scan is None:
            item['status'] = 'unavailable_or_timeout'
            continue
        item['status'] = 'measured' if scan.returncode == 0 else 'partial'
        hits = [Path(os.fsdecode(raw)) for raw in scan.stdout.split(b'\0') if raw]
        item['metadata_hits'] = len(hits)
        if len(hits) > 250:
            item['status'] = 'candidate_limit_reached'
        for path in hits[:250]:
            if not str(path).isprintable() or len(str(path)) > 512:
                continue
            if RUN in path.name:
                named.append({**safe_location(path), **metadata(path)})
            try:
                copy = verify_copy(path)
            except (OSError, RuntimeError):
                item['status'] = 'partial'
                continue
            if copy is not None:
                copies[str(path)] = copy
    return {'scope': results, 'pruned_roots': PRUNED, 'pruned_names': EXCLUDED_NAMES,
            'same_filesystem_per_root': True, 'archive_content_roots': [str(root) for root in CONTENT_ROOTS],
            'original_byte_matches': list(copies.values()), 'run_name_matches': named}


def main():
    verified = command(['findmnt','-nr','-T',str(DATA),'-o','TARGET,FSTYPE,MAJ:MIN'])
    if verified is None or verified.returncode or verified.stdout.split()[:2] != [b'/data', b'ext4']:
        return {'status': 'mount_unverified'}
    result = {'status': 'collected', 'run_directory': str(TARGET), 'inspected_at_utc': datetime.now(timezone.utc).isoformat(),
              'window_utc': [START, END], 'target': metadata(TARGET), 'parent': metadata(PARENT),
              'existing_audit': audit(), 'privileged_command_and_ssh_records': journal(), 'copy_search': search()}
    evidence = {entry['evidence'] for entry in result['existing_audit']['matching_events']} - {'inconclusive'}
    result['directory_change_evidence'] = sorted(evidence) if evidence else ['inconclusive']
    coverage = result['existing_audit']['log_coverage']
    span = result['existing_audit']['observed_event_span']
    audit_covers_window = (span['earliest_utc'] and span['latest_utc'] and
        datetime.fromisoformat(span['earliest_utc']).timestamp() <= START_SECONDS and
        datetime.fromisoformat(span['latest_utc']).timestamp() >= END_SECONDS)
    if (not audit_covers_window or coverage['unreadable'] or coverage['limit_reached']
            or not evidence or any(entry['status'] not in ('measured', 'absent_or_not_directory')
                                   for entry in result['copy_search']['scope'])):
        result['status'] = 'partial'
    second = command(['findmnt','-nr','-T',str(DATA),'-o','TARGET,FSTYPE,MAJ:MIN'])
    if second is None or second.returncode or second.stdout != verified.stdout or result['target'] != metadata(TARGET):
        result['status'] = 'changed_during_collection'
    return result


if __name__ == '__main__':
    try:
        result = main()
    except (OSError, RuntimeError, ValueError):
        result = {'status': 'observation_incomplete'}
    print(json.dumps(result, indent=2))
