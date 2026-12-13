"""Inspect scheduler and SSH activity around a fixed production observation."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import stat
import subprocess
from zoneinfo import ZoneInfo


EVENT_FROM = '2026-12-13T02:43:00+00:00'
EVENT_TO = '2026-12-13T02:47:00+00:00'
SSH_FROM = '2026-12-13T02:36:00+00:00'
SSH_TO = '2026-12-13T03:16:30+00:00'
RUN = '47780536589-1'
ROOT = '/data/kingturf-erp/.release-image-recovery'
CRON = re.compile(r'^\(([a-zA-Z0-9_.-]{1,32})\) CMD \((.*)\)$')
SSH = re.compile(r'^Accepted (publickey|password|keyboard-interactive(?:/pam)?) for ([a-zA-Z0-9_.-]{1,32}) from ')
SUDO = re.compile(r'^\s*([a-zA-Z0-9_.-]{1,32})\s+?:')
SYSTEMD_UNIT = re.compile(r'[a-zA-Z0-9_.@-]{1,90}\.(?:service|timer|scope)')
LOG_TIMESTAMP = r'(\d{4}-\d{2}-\d{2}T\S+|[A-Z][a-z]{2}\s+\d{1,2}\s+\d\d:\d\d:\d\d)'
MONTHS = {name: index for index, name in enumerate('Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(), 1)}
KNOWN_COMMANDS = {'bash', 'sh', 'python', 'python3', 'find', 'rm', 'mv', 'rmdir', 'rsync', 'tar',
                  'flock', 'run-parts', 'docker', 'systemd-tmpfiles', 'restic', 'borg', 'rclone', 'logrotate'}


def fmt(moment):
    return moment.astimezone(timezone.utc).isoformat(timespec='milliseconds')


def command(args):
    try:
        return subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, check=False, timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        return None


def journal(start, end, selectors, pattern=None):
    def expression(value):
        return value.replace('T', ' ').replace('+00:00', ' UTC')
    options = ['--grep', pattern] if pattern else []
    result = command(['journalctl', '--utc', '--no-pager', '--output=json',
                      '--output-fields=MESSAGE,_COMM,UNIT,OBJECT_SYSTEMD_UNIT,SYSLOG_IDENTIFIER',
                      '--since', expression(start), '--until', expression(end), *options, *selectors])
    if result is None or result.returncode not in (0, 1) or (result.returncode and result.stderr.strip()):
        return 'unavailable', []
    rows = []
    for raw in result.stdout.splitlines():
        try:
            item = json.loads(raw)
            moment = datetime.fromtimestamp(int(item['__REALTIME_TIMESTAMP']) / 10**6, timezone.utc)
        except (ValueError, TypeError, KeyError, OverflowError, OSError):
            continue
        if datetime.fromisoformat(start) <= moment <= datetime.fromisoformat(end):
            rows.append((moment, item))
    return ('visible_records' if rows else 'no_matching_visible_records'), rows


def family(command_line):
    word = re.match(r'\s*([/a-zA-Z0-9_.-]+)(?:\s|$)', command_line)
    name = Path(word[1]).name if word else ''
    return name if name in KNOWN_COMMANDS else 'other'


def scope(text):
    return {'mentions_exact_old_run': RUN in text, 'mentions_release_directory': ROOT in text}


def cron_event(at, message, source):
    match = CRON.fullmatch(message.strip())
    if match is None:
        return None
    actor, args = match.groups()
    return {'at_utc': fmt(at), 'actor': actor, 'command_family': family(args), 'source': source, **scope(args)}


def ssh_event(at, message, source):
    match = SSH.match(message)
    if match is None:
        return None
    return {'at_utc': fmt(at), 'method': match[1], 'actor': match[2], 'source': source}


def unit_event(at, item):
    message = item.get('MESSAGE')
    unit = item.get('UNIT') or item.get('OBJECT_SYSTEMD_UNIT')
    if not isinstance(message, str) or not isinstance(unit, str) or not SYSTEMD_UNIT.fullmatch(unit):
        return None
    action = re.match(r'^(Starting|Started|Finished|Stopping|Stopped|Failed)\b', message)
    if action is None:
        return None
    return {'at_utc': fmt(at), 'unit': unit, 'action': action[1], **scope(message)}


def parse_log_timestamp(stamp, window_start, host_timezone):
    if re.match(r'^\d{4}-', stamp):
        instant = datetime.fromisoformat(stamp)
        return instant if instant.tzinfo else instant.replace(tzinfo=host_timezone)
    mon, date, clock = stamp.split()
    hour, minute, second = map(int, clock.split(':'))
    return datetime(window_start.astimezone(host_timezone).year, MONTHS[mon], int(date),
                    hour, minute, second, tzinfo=host_timezone)


def tail_logs(paths, pattern, reader, start, end):
    low, high = datetime.fromisoformat(start), datetime.fromisoformat(end)
    coverage = {'visible_files': 0, 'unavailable': 0, 'truncated_files': 0, 'unparsed_relevant_time': 0}
    records = []
    try:
        with Path('/etc/localtime').open('rb') as source:
            host_timezone = ZoneInfo.from_file(source)
    except (OSError, ValueError):
        coverage['host_timezone_unavailable'] = True
        return coverage, records
    for path in paths:
        try:
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode):
                continue
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
                if info.st_size > 4 * 1024**2:
                    coverage['truncated_files'] += 1
                    stream.seek(-4 * 1024**2, os.SEEK_END)
                    stream.readline()
                data = stream.read(4 * 1024**2)
        except FileNotFoundError:
            continue
        except OSError:
            coverage['unavailable'] += 1
            continue
        coverage['visible_files'] += 1
        for line in data.decode(errors='replace').splitlines():
            match = pattern.match(line)
            if match is None:
                continue
            stamp, message = match.groups()
            try:
                at = parse_log_timestamp(stamp, low, host_timezone)
            except (KeyError, ValueError):
                coverage['unparsed_relevant_time'] += 1
                continue
            if low <= at <= high:
                item = reader(at, message, 'syslog_file')
                if item:
                    records.append(item)
    return coverage, records[:100]


def main():
    cron_status, cron_rows = journal(EVENT_FROM, EVENT_TO, ['_COMM=cron', '+', 'SYSLOG_IDENTIFIER=CRON', '+', 'SYSLOG_IDENTIFIER=cron'])
    units_status, unit_rows = journal(EVENT_FROM, EVENT_TO, ['_PID=1'], '^(Starting|Started|Finished|Stopping|Stopped|Failed)')
    ssh_status, ssh_rows = journal(SSH_FROM, SSH_TO, ['_COMM=sshd', '+', '_COMM=sshd-session', '+', 'SYSLOG_IDENTIFIER=sshd'], '^Accepted ')
    sudo_status, sudo_rows = journal(EVENT_FROM, EVENT_TO, ['_COMM=sudo', '+', 'SYSLOG_IDENTIFIER=sudo'], 'COMMAND=')
    cron = [match for at, item in cron_rows if isinstance(item.get('MESSAGE'), str)
            and (match := cron_event(at, item['MESSAGE'], 'system_journal'))]
    ssh = [match for at, item in ssh_rows if isinstance(item.get('MESSAGE'), str)
           and (match := ssh_event(at, item['MESSAGE'], 'system_journal'))]
    systemd = [match for at, item in unit_rows if (match := unit_event(at, item))]
    sudo = []
    for at, item in sudo_rows:
        message = item.get('MESSAGE')
        if isinstance(message, str) and 'COMMAND=' in message:
            actor = SUDO.match(message)
            sudo.append({'at_utc': fmt(at), 'actor': actor[1] if actor else None,
                         'command_family': family(message.partition('COMMAND=')[2]), **scope(message)})
    if not cron:
        backup_cron, cron_files = tail_logs([Path('/var/log') / name for name in ('syslog', 'syslog.1', 'cron.log', 'cron.log.1')],
            re.compile(r'^'+LOG_TIMESTAMP+r'\s+\S+\s+(?:CRON|cron)(?:\[\d+\])?:\s*(.*)$'), cron_event, EVENT_FROM, EVENT_TO)
    else:
        backup_cron, cron_files = None, []
    if not ssh:
        backup_ssh, ssh_files = tail_logs([Path('/var/log') / name for name in ('auth.log','auth.log.1','secure','secure.1')],
            re.compile(r'^'+LOG_TIMESTAMP+r'\s+\S+\s+(?:sshd|sshd-session)(?:\[\d+\])?:\s*(.*)$'), ssh_event, SSH_FROM, SSH_TO)
    else:
        backup_ssh, ssh_files = None, []
    complete_fallback = all(report is None or (report['visible_files'] > 0 and not any(
        report.get(key) for key in ('unavailable', 'truncated_files', 'unparsed_relevant_time', 'host_timezone_unavailable')))
        for report in (backup_cron, backup_ssh))
    status = ('collected' if complete_fallback and
              all(value != 'unavailable' for value in (cron_status, units_status, ssh_status, sudo_status)) else 'partial')
    return {'status': status, 'inspected_at_utc': fmt(datetime.now(timezone.utc)), 'scheduler_window_utc': [EVENT_FROM, EVENT_TO],
            'ssh_window_utc': [SSH_FROM, SSH_TO], 'cron': {'journal': cron_status, 'events': (cron + cron_files)[:100], 'fallback': backup_cron},
            'systemd': {'journal': units_status, 'events': systemd[:100]},
            'sudo': {'journal': sudo_status, 'events': sudo[:100]},
            'accepted_ssh': {'journal': ssh_status, 'events': (ssh + ssh_files)[:100], 'fallback': backup_ssh},
            'activity_only': True}


if __name__ == '__main__':
    print(json.dumps(main(), indent=2))
