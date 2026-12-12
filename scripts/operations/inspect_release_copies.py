"""Read-only inventory of production release OCI extraction copies."""

import datetime
import hashlib
import json
import os
import re
import stat
import subprocess
import tarfile
from pathlib import Path, PurePosixPath


DATA = Path('/data')
ROOT = DATA / 'kingturf-erp'
RECOVERY = ROOT / '.release-image-recovery'
PROJECT = 'kingturf-erp-production'
RUN = re.compile(r'[1-9][0-9]{1,19}-[1-9][0-9]{0,5}')
SHA = re.compile(r'[0-9a-f]{40}')
DIGEST = re.compile(r'sha256:[0-9a-f]{64}')
SERVICES = ('api', 'web')
MAX_ARCHIVE_BYTES = 4 * 1024**3
MAX_MEMBERS = 10000
MAX_JSON_BYTES = 4 * 1024**2


class Incomplete(Exception):
    pass


def command(args):
    try:
        result = subprocess.run(args, encoding='utf-8', stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, check=False, timeout=15)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        raise Incomplete('host_observation_unavailable') from None
    if result.returncode:
        raise Incomplete('host_observation_unavailable')
    return result.stdout


def ordinary(path, device, mode=stat.S_ISREG):
    info = path.lstat()
    if not mode(info.st_mode) or info.st_dev != device or path.resolve(strict=True) != path:
        raise Incomplete('unexpected_filesystem_entry')
    return info


def unchanged(before, after):
    return ((before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns)
            == (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns))


def open_read(path, device):
    before = ordinary(path, device)
    stream = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb')
    if not unchanged(before, os.fstat(stream.fileno())):
        stream.close()
        raise Incomplete('file_changed')
    return before, stream


def read_small(path, device):
    before, stream = open_read(path, device)
    with stream:
        if before.st_size > MAX_JSON_BYTES:
            raise Incomplete('metadata_too_large')
        content = stream.read(MAX_JSON_BYTES + 1)
        if len(content) != before.st_size or not unchanged(before, os.fstat(stream.fileno())):
            raise Incomplete('file_changed')
    return content


def document(path, device):
    try:
        value = json.loads(read_small(path, device))
    except (ValueError, UnicodeError):
        raise Incomplete('metadata_invalid') from None
    if not isinstance(value, dict):
        raise Incomplete('metadata_invalid')
    return value


def optional_document(path, device):
    try:
        return document(path, device)
    except FileNotFoundError:
        return {}


def safe(value, pattern):
    return value if isinstance(value, str) and pattern.fullmatch(value) else None


def fingerprint(path, device, limit=MAX_ARCHIVE_BYTES):
    before, stream = open_read(path, device)
    with stream:
        if before.st_size > limit:
            raise Incomplete('file_limit_exceeded')
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        if not unchanged(before, os.fstat(stream.fileno())):
            raise Incomplete('file_changed')
    return before, digest


def tree(root, device):
    todo = [root]
    entries = {}
    directories = {}
    allocated = 0
    while todo:
        path = todo.pop()
        info = ordinary(path, device, lambda mode: stat.S_ISDIR(mode) or stat.S_ISREG(mode))
        key = path.relative_to(root.parent).as_posix()
        if stat.S_ISDIR(info.st_mode):
            directories[path] = info
            children = list(path.iterdir())
            if len(children) + len(entries) + len(todo) >= MAX_MEMBERS:
                raise Incomplete('entry_limit_exceeded')
            todo.extend(children)
            entries[key] = None
        else:
            info, digest = fingerprint(path, device)
            if info.st_nlink != 1:
                raise Incomplete('shared_inode')
            entries[key] = (info.st_size, digest)
        allocated += info.st_blocks * 512
    if any(not unchanged(info, ordinary(path, device, stat.S_ISDIR)) for path, info in directories.items()):
        raise Incomplete('directory_changed')
    return entries, allocated


def tar_copies(path, device):
    before, stream = open_read(path, device)
    entries = {}
    release_hash = None
    expanded = 0
    with stream, tarfile.open(fileobj=stream, mode='r|gz') as archive:
        for index, member in enumerate(archive):
            expanded += member.size
            name = PurePosixPath(member.name)
            if (index >= MAX_MEMBERS or expanded >= MAX_ARCHIVE_BYTES or name.is_absolute()
                    or '..' in name.parts or not (member.isfile() or member.isdir())):
                raise Incomplete('archive_layout_invalid')
            if not name.parts or (name.parts[0] not in SERVICES and name.as_posix() != 'release.json'):
                continue
            key = name.as_posix()
            if key in entries or (key == 'release.json' and release_hash is not None):
                raise Incomplete('archive_duplicate_entry')
            if key == 'release.json' and not member.isfile():
                raise Incomplete('archive_layout_invalid')
            if member.isdir():
                entries[key] = None
                continue
            with archive.extractfile(member) as content:
                digest = hashlib.sha256()
                while chunk := content.read(1024 * 1024):
                    digest.update(chunk)
            if key == 'release.json':
                release_hash = digest.hexdigest()
            else:
                entries[key] = (member.size, digest.hexdigest())
        if not unchanged(before, os.fstat(stream.fileno())):
            raise Incomplete('file_changed')
    return before, entries, release_hash


def inspect_run(path, device):
    result = {'run': path.name, 'copies': [], 'literal_metadata_path_references': [], 'status': 'incomplete'}
    try:
        approval = document(path / 'release.json', device)
        result['release_sha'] = safe(approval.get('release_sha'), SHA)
        images = approval.get('images')
        if not isinstance(images, dict) or set(images) != set(SERVICES):
            raise Incomplete('release_identity_unavailable')
        result['image_digests'] = {service: safe(images[service].get('digest'), DIGEST)
                                   for service in SERVICES if isinstance(images[service], dict)}
        if (not result['release_sha'] or set(result['image_digests']) != set(SERVICES)
                or not all(result['image_digests'].values())):
            raise Incomplete('release_identity_unavailable')
        state = optional_document(path / 'application-state.json', device)
        phase = state.get('phase')
        result['phase'] = safe(phase, re.compile(r'[A-Z_]{1,50}'))
        deploy = optional_document(path / 'deployment.json', device)
        result['host_deployment_pass'] = deploy.get('deployment') == 'PASS' and deploy.get('sha') == result['release_sha']
        result['recovery_snapshot_present'] = os.path.lexists(path / 'before.json')
        # Incident snapshots are presence checks only. Previous-release evidence
        # comes from the matching run's exported precheck receipt.
        result['recovery_specific_state'] = any(os.path.lexists(path / name) for name in
            ('compatible-target', 'compatible-target.json', 'forward-source.json',
             'forward-preparation.json', 'forward-before.json'))
        archive = path / 'bundle.tar.gz'
        info, archive_digest = fingerprint(archive, device)
        checked, entries, release_hash = tar_copies(archive, device)
        if not unchanged(info, checked) or fingerprint(path / 'release.json', device, MAX_JSON_BYTES)[1] != release_hash:
            raise Incomplete('archive_release_identity_mismatch')
        result['retained_archive'] = {'path': str(archive), 'sha256': archive_digest, 'size_bytes': info.st_size}
        for service in SERVICES:
            copy = path / service
            try:
                extracted, allocated = tree(copy, device)
                expected = {name: info for name, info in entries.items()
                            if name == service or name.startswith(service + '/')}
                matches = extracted == expected and any(info is not None for info in expected.values())
                result['copies'].append({'path': str(copy), 'allocated_bytes': allocated,
                                         'archive_identical': matches})
            except (OSError, Incomplete, RuntimeError):
                result['copies'].append({'path': str(copy), 'archive_identical': False})
        result['status'] = 'compared'
    except Incomplete as exc:
        result['reason'] = str(exc)
    except (OSError, ValueError, EOFError, TypeError, tarfile.TarError, RuntimeError):
        result['reason'] = 'missing_unreadable_or_invalid'
    return result


def reference_index(paths, device, runs):
    found = {run: [] for run in runs}
    complete = True
    # Only literal paths in the scoped metadata are observable here. Recovery
    # controls also construct these paths dynamically from the run directory.
    pattern = re.compile(rb'(?<![0-9-])([1-9][0-9]{1,19}-[1-9][0-9]{0,5})/(?:api|web)(?:["/\\\s]|$)')
    for path in paths:
        try:
            raw = read_small(path, device)
        except FileNotFoundError:
            continue
        except (Incomplete, OSError, RuntimeError):
            complete = False
            continue
        for run in {value.decode('ascii') for value in pattern.findall(raw)} & found.keys():
            found[run].append(str(path.relative_to(ROOT)))
    return found, complete


def host_state(device):
    marker = safe(read_small(ROOT / '.release-sha', device).decode().strip(), SHA)
    compat = document(ROOT / '.release-migration-evidence/image_compatibility.json', device)
    compatibility_sha = safe(compat.get('images_built_at'), SHA)
    containers = command(['docker', 'container', 'ls', '-aq', '--filter',
                          'label=com.docker.compose.project=' + PROJECT]).splitlines()
    if not marker or compatibility_sha != marker or not containers or len(containers) > 30:
        raise Incomplete('runtime_binding_unavailable')
    if not all(re.fullmatch(r'[0-9a-f]{12,64}', container) for container in containers):
        raise Incomplete('runtime_binding_unavailable')
    views = command(['docker', 'inspect', '--format',
                     '{{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{.Image}} {{.Config.Image}}',
                     *containers]).splitlines()
    digests = set()
    running = set()
    for row in views:
        fields = row.split()
        if len(fields) != 4:
            raise Incomplete('runtime_binding_unavailable')
        service, state, image, ref = fields
        if service not in SERVICES:
            continue
        if state == 'running':
            running.add(service)
        digests.update(value for value in (image, ref.rpartition('@')[2]) if safe(value, DIGEST))
    if running != set(SERVICES) or not digests:
        raise Incomplete('runtime_binding_unavailable')
    return {'current_release_sha': marker, 'existing_project_image_digests': sorted(digests)}


def inspect():
    timestamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')
    if command(['findmnt', '-nr', '-T', str(DATA), '-o', 'TARGET,FSTYPE']).split() != ['/data', 'ext4']:
        raise Incomplete('mount_unverified')
    device = DATA.stat().st_dev
    ordinary(RECOVERY, device, stat.S_ISDIR)

    def mounts():
        return command(['findmnt', '-Jl', '-R', '-M', str(DATA), '-o', 'TARGET,ID,MAJ:MIN'])
    mounted = mounts()
    # Refuse a subtree spanning a nested mount, including same-device bind mounts.
    nested = json.loads(mounted)['filesystems']
    if not any(entry['target'] == str(DATA) for entry in nested):
        raise Incomplete('mount_unverified')
    for entry in nested:
        target = Path(entry['target'])
        if target != DATA and (target == ROOT or ROOT in target.parents):
            raise Incomplete('nested_release_mount')
    state = host_state(device)
    dirs = sorted(path for path in RECOVERY.iterdir() if RUN.fullmatch(path.name))
    if len(dirs) > 100:
        raise Incomplete('run_limit_exceeded')
    rows = [inspect_run(path, device) for path in dirs]
    scoped = [ROOT / '.release-migration-evidence' / name for name in
              ('compatible_recovery.json', 'migration-recovery-approval.json', 'transport-source.json',
               'image_compatibility.json')]
    for path in dirs:
        scoped.extend(path / name for name in ('release.json', 'application-state.json', 'deployment.json'))
    refs, references_complete = reference_index(scoped, device, {row['run'] for row in rows})
    for row in rows:
        row['literal_metadata_path_references'] = refs[row['run']]
    if state != host_state(device) or mounted != mounts() or dirs != sorted(
            path for path in RECOVERY.iterdir() if RUN.fullmatch(path.name)):
        raise Incomplete('host_state_changed')
    uncompared = sum(row['status'] != 'compared' for row in rows)
    return {'status': 'collected' if references_complete and not uncompared else 'partial',
            'collected_at_utc': timestamp, 'host': state,
            'literal_metadata_scan_readable': references_complete,
            'uncompared_run_count': uncompared, 'runs': rows}


if __name__ == '__main__':
    try:
        report = inspect()
    except Incomplete as exc:
        report = {'status': 'incomplete', 'reason': str(exc)}
    except (OSError, ValueError, TypeError, KeyError, RuntimeError):
        report = {'status': 'incomplete', 'reason': 'observation_unavailable'}
    print(json.dumps(report, indent=2))
