"""Report fixed production capacity metrics without creating any host files."""

import datetime
import glob
import json
import os
import re
import shutil
import stat
import subprocess
import time
from pathlib import Path


DATA = Path('/data')
RELEASE = DATA / 'kingturf-erp'
PERSISTENT = DATA / 'kingturf-erp-data'
ATTACHMENTS = PERSISTENT / 'attachments'
RELEASE_BACKUPS = RELEASE / '.release-backups'
MIN_FREE = 5 * 1024**3  # Same available-byte floor as production_preflight.py.


def read_command(arguments, *, sql=None, timeout=15):
    try:
        return subprocess.run(
            arguments, input=sql or '', stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, errors='surrogateescape', timeout=timeout, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None


def output(arguments, **kwargs):
    result = read_command(arguments, **kwargs)
    return result.stdout.strip() if result and result.returncode == 0 else None


def path_status(path, device, kind=stat.S_ISDIR):
    try:
        info = path.lstat()
        if not kind(info.st_mode) or path.resolve(strict=True) != path or info.st_dev != device:
            return 'outside_scope', None
        return 'measured', info
    except FileNotFoundError:
        return 'absent', None
    except (OSError, RuntimeError):
        return 'unavailable', None


def du(path, flags=()):
    result = read_command(['nice', '-n', '10', 'du', '-xs', '--null', *flags, '--', str(path)])
    if result is None:
        return 'unavailable', None
    value = result.stdout.partition('\t')[0]
    if not re.fullmatch(r'[0-9]+', value):
        return 'unavailable', None
    return ('measured' if result.returncode == 0 else 'lower_bound'), int(value)


def touches_nested_mount(path, mounts):
    return any(mount != DATA and (mount == path or mount in path.parents or path in mount.parents)
               for mount in mounts)


def mount_snapshot():
    tree = output(['findmnt', '-Jl', '-R', '-M', str(DATA), '-o', 'TARGET,ID,MAJ:MIN'])
    targets = {}
    try:
        for entry in json.loads(tree or '{}')['filesystems']:
            path = Path(entry['target'])
            device = entry['maj:min']
            mount_id = int(entry['id'])
            if not path.is_absolute() or not re.fullmatch(r'[0-9]+:[0-9]+', device):
                return {}
            targets.setdefault(path, set()).add((mount_id, device))
    except (ValueError, TypeError, KeyError):
        return {}
    return targets


def allocated(path, device, mounts):
    if touches_nested_mount(path, mounts):
        return {'status': 'nested_mount', 'allocated_bytes': None}
    status, _ = path_status(path, device)
    size = None
    if status == 'measured':
        status, size = du(path, ('--block-size=1',))
    return {'status': status, 'allocated_bytes': size}


def attachment_tar(device, mounts):
    status, _ = path_status(ATTACHMENTS, device)
    if status != 'measured':
        return {'status': status}
    if touches_nested_mount(ATTACHMENTS, mounts):
        return {'status': 'nested_mount'}
    size_status, size = du(ATTACHMENTS, ('--apparent-size', '--count-links', '--block-size=1'))
    entries_status, entries = du(ATTACHMENTS, ('--inodes', '--count-links'))
    if size_status != 'measured' or entries_status != 'measured':
        return {'status': 'unavailable'}
    # Allow per-entry tar headers, PAX records and padding, plus the final tar record.
    return {'status': 'measured', 'apparent_bytes': size, 'entries': entries,
            'tar_planning_bytes': size + entries * 8192 + 10240}


def database_bytes():
    value = output([
        'docker', 'exec', '-i', 'kingturf-erp-production-postgres-1', 'sh', '-c',
        'exec psql -X -qAt -v ON_ERROR_STOP=1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"',
    ], sql="BEGIN READ ONLY; SET LOCAL statement_timeout = '5s'; "
           'SELECT pg_database_size(current_database()); COMMIT;\n', timeout=10)
    return int(value) if value and re.fullmatch(r'[1-9][0-9]*', value) else None


def observed_backup_sizes(device, mounts):
    if touches_nested_mount(RELEASE_BACKUPS, mounts):
        return {'status': 'nested_mount'}
    status, _ = path_status(RELEASE_BACKUPS, device)
    if status != 'measured':
        return {'status': status}
    sets = []
    try:
        for path in RELEASE_BACKUPS.iterdir():
            if not re.fullmatch(r'application-[0-9]+-[0-9]+\.dump', path.name):
                continue
            members = [path_status(path.with_suffix(ext), device, stat.S_ISREG)[1]
                       for ext in ('.dump', '.attachments.tar', '.config.tar')]
            if all(m and m.st_size > 0 for m in members):
                sets.append((max(m.st_mtime_ns for m in members), sum(m.st_size for m in members)))
    except OSError:
        return {'status': 'unavailable'}
    if not sets:
        return {'status': 'no_complete_file_set'}
    return {'status': 'measured', 'file_sets': len(sets), 'latest_bytes': max(sets)[1],
            'largest_bytes': max(size for _, size in sets)}


def backup_plan(device, mounts):
    attachments = attachment_tar(device, mounts)
    database = database_bytes()
    observed = observed_backup_sizes(device, mounts)
    configuration = [path_status(RELEASE / name, device, stat.S_ISREG)[1]
                     for name in ('.env.production', 'infra/docker/compose.production.yaml')]
    estimate = None
    if database is not None and attachments['status'] == 'measured' and all(configuration):
        # Logical DB size is a planning proxy for the custom-format dump.
        current = database + attachments['tar_planning_bytes']
        current += sum(info.st_size for info in configuration) + 2 * 8192 + 10240
        estimate = max(current, observed.get('largest_bytes', 0))
    return {'postgres_database_bytes': database, 'attachments': attachments,
            'existing_application_backup_sizes': observed, 'joint_backup_planning_bytes': estimate}


def scanned_usage(root, device, mounts, *, include_files=False):
    status, _ = path_status(root, device)
    if status != 'measured':
        return {'status': status}, {}
    if any(mount != DATA and (mount == root or mount in root.parents) for mount in mounts):
        return {'status': 'nested_mount'}, {}
    nested = sorted({mount for mount in mounts if root in mount.parents})
    # Exclude even same-device bind targets to count storage at its source.
    excludes = ['--exclude=' + glob.escape(str(mount)) for mount in nested]
    flags = ['--all'] if include_files else []
    result = read_command(
        ['nice', '-n', '10', 'du', '-x', '--max-depth=1', '--block-size=1', '--null',
         *flags, *excludes, '--', str(root)], timeout=65,
    )
    if result is None:
        return {'status': 'unavailable'}, {}
    current = mount_snapshot()
    before_scope = {path: ids for path, ids in mounts.items() if path == DATA or root in path.parents}
    after_scope = {path: ids for path, ids in current.items()
                   if path == DATA or path == root or root in path.parents}
    if (DATA not in current or before_scope != after_scope
            or path_status(root, device)[0] != 'measured'):
        return {'status': 'mount_changed'}, {}
    sizes = {}
    for record in result.stdout.split('\0'):
        size, _, path = record.partition('\t')
        if re.fullmatch(r'[0-9]+', size):
            sizes[path] = int(size)
    total = sizes.get(str(root))
    if total is None:
        return {'status': 'unavailable'}, {}
    report = {'status': 'measured' if result.returncode == 0 else 'lower_bound',
              'allocated_bytes': total, 'excluded_mounts': len(nested)}
    return report, sizes


def docker_usage(root, device, mounts):
    report, sizes = scanned_usage(root, device, mounts)
    categories = ('overlay2', 'containers', 'volumes', 'image', 'buildkit', 'containerd')
    if sizes:
        report['subdirectories_bytes'] = {name: sizes[str(root / name)] for name in categories
                                           if str(root / name) in sizes}
    return report


def deleted_open_usage(device, processes=Path('/proc')):
    files = {}
    incomplete = False
    deadline = time.monotonic() + 10
    try:
        for process in processes.iterdir():
            if not process.name.isascii() or not process.name.isdecimal():
                continue
            if time.monotonic() >= deadline:
                incomplete = True
                break
            try:
                with os.scandir(process / 'fd') as descriptors:
                    for descriptor in descriptors:
                        if time.monotonic() >= deadline:
                            incomplete = True
                            break
                        try:
                            info = descriptor.stat()
                        except FileNotFoundError:
                            continue
                        except OSError:
                            incomplete = True
                            continue
                        if info.st_dev == device and info.st_nlink == 0 and stat.S_ISREG(info.st_mode):
                            files[info.st_ino] = info.st_blocks * 512
            except FileNotFoundError:
                continue
            except OSError:
                incomplete = True
    except OSError:
        return {'status': 'unavailable'}
    return {'status': 'lower_bound' if incomplete else 'measured',
            'allocated_bytes': sum(files.values()), 'files': len(files)}


def filesystem_usage(device, mounts, used_bytes):
    report, sizes = scanned_usage(DATA, device, mounts, include_files=True)
    if not sizes:
        return report
    known = ('docker', 'containerd', 'kingturf-erp', 'kingturf-erp-data', 'kingturf-erp-backups',
             'kingturf-site', 'backups', 'logs', 'registry', 'lost+found')
    known_sizes = {}
    other_sizes = []
    for value, size in sizes.items():
        path = Path(value)
        if path.parent != DATA:
            continue
        if path.name in known:
            known_sizes[path.name] = size
            continue
        try:
            mode = path.lstat().st_mode
            kind = 'directory' if stat.S_ISDIR(mode) else 'file' if stat.S_ISREG(mode) else 'other'
        except OSError:
            kind = 'unavailable'
        other_sizes.append((size, kind))
    difference = used_bytes - report['allocated_bytes']
    report.update({'known_entries_bytes': known_sizes,
                   'other_entries_total_bytes': sum(size for size, _ in other_sizes),
                   'largest_other_entries': [{'allocated_bytes': size, 'kind': kind}
                                             for size, kind in sorted(other_sizes, reverse=True)[:5]],
                   'disk_used_minus_tree_bytes': difference})
    if difference >= 1024**3:
        report['unlinked_open_files'] = deleted_open_usage(device)
    return report


def docker_storage(device, mounts):
    value = output(['docker', 'info', '--format', '{{.DockerRootDir}}'], timeout=10)
    if not value or not Path(value).is_absolute():
        return {'status': 'unavailable'}
    try:
        root = Path(value).resolve(strict=True)
        on_data = root.stat().st_dev == device
    except OSError:
        return {'status': 'unavailable'}
    result = {'status': 'measured', 'shares_data_filesystem': on_data}
    if on_data and root == DATA / 'docker':
        result['conventional_data_root_usage'] = docker_usage(root, device, mounts)
    return result


def inspect():
    timestamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')
    mount = (output(['findmnt', '-nr', '-T', str(DATA), '-o', 'TARGET,FSTYPE']) or '').split()
    report = {'schema': 1, 'collected_at_utc': timestamp, 'mountpoint': str(DATA)}
    if (len(mount) != 2 or mount[0] != str(DATA) or DATA.is_symlink()
            or not re.fullmatch(r'[a-zA-Z0-9_.-]+', mount[1])):
        return {**report, 'status': 'mount_unverified'}
    mounts = mount_snapshot()
    if DATA not in mounts:
        return {**report, 'status': 'mount_unverified'}
    device = DATA.stat().st_dev
    usage = shutil.disk_usage(DATA)
    paths = {
        'erp_persistent_data': PERSISTENT, 'erp_deploy_tree': RELEASE,
        'erp_regular_backups': DATA / 'kingturf-erp-backups',
        'postgres': PERSISTENT / 'postgres', 'attachments': ATTACHMENTS,
        'release_backups': RELEASE_BACKUPS, 'image_recovery_staging': RELEASE / '.release-image-recovery',
    }
    return {**report, 'status': 'collected', 'filesystem': mount[1],
            'disk': {'total_bytes': usage.total, 'used_bytes': usage.used,
                     'available_bytes': usage.free,
                     'unavailable_reserved_bytes': usage.total - usage.used - usage.free,
                     'release_min_available_bytes': MIN_FREE,
                     'release_floor_shortfall_bytes': max(0, MIN_FREE - usage.free)},
            'usage': {label: allocated(path, device, mounts) for label, path in paths.items()},
            'docker': docker_storage(device, mounts),
            'backup': backup_plan(device, mounts),
            'filesystem_usage': filesystem_usage(device, mounts, usage.used)}


if __name__ == '__main__':
    try:
        report = inspect()
    except OSError:
        report = {'schema': 1, 'status': 'inspection_unavailable'}
    print(json.dumps(report, indent=2))
