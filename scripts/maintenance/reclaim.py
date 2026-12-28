"""Plan and execute cleanup confined to tool-allocated resources."""

import hashlib
import json
import os
import stat
import time
from pathlib import Path

from audit import local_process_paths
from common import directory, identity, require
from protected import check_artifact
from registry import SLOTS, current_tree, lock_resource, relative_resource, require_ignored, resource_slot, save
from scan import mountpoints

TTL = 900
QUARANTINE = ".quarantine"
VITE_SUFFIXES = (".js", ".mjs", ".cjs", ".map", ".css", ".json", ".ts", ".wasm")


def check_name(name, kind, is_file):
    check_artifact(name)
    lower = name.lower()
    if is_file and kind == "vite":
        require(lower.endswith(VITE_SUFFIXES), f"Unrecognized Vite generated file: {name}")
    if is_file and kind == "ts-cache":
        require(lower.endswith(".tsbuildinfo"), f"Unrecognized TypeScript cache: {name}")


def fingerprint(info):
    return [*identity(info), info.st_mode, info.st_uid, info.st_nlink, info.st_size,
            info.st_blocks, info.st_mtime_ns, info.st_ctime_ns]


def inspect_entry(fd, name, path, kind, mounts):
    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    is_file = stat.S_ISREG(info.st_mode)
    require(str(path) not in mounts and info.st_dev == os.fstat(fd).st_dev, "Mount boundary")
    require(is_file or stat.S_ISDIR(info.st_mode), f"Symlink or special file: {name}")
    require(info.st_uid == os.getuid(), f"Unexpected file owner: {name}")
    if is_file:
        require(info.st_nlink == 1, f"Hardlinked or shared file: {name}")
    check_name(name, kind, is_file)
    return info


def inventory(fd, path, kind):
    entries = []
    mounts = mountpoints()

    def visit(parent, full_path, prefix):
        for name in sorted(os.listdir(parent)):
            contents = prefix + name
            info = inspect_entry(parent, name, full_path / name, kind, mounts)
            if kind == "dependencies" and not prefix:
                require(stat.S_ISDIR(info.st_mode), f"Unexpected top-level dependency file: {name}")
            require(len(entries) < 100_000, "Resource exceeds single-plan entry bound")
            entries.append((contents, fingerprint(info)))
            if stat.S_ISDIR(info.st_mode):
                with directory(name, parent=parent, same_mount=True) as child:
                    require(fingerprint(os.fstat(child)) == fingerprint(info), "Directory changed during scan")
                    visit(child, full_path / name, contents + "/")

    visit(fd, path, "")
    return entries


def digest_json(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def resource_version(fd, path, kind):
    root = fingerprint(os.fstat(fd))
    entries = inventory(fd, path, kind)
    require(fingerprint(os.fstat(fd)) == root, "Resource changed during scan")
    return root, entries, digest_json([root, entries])


def pid_namespace():
    return identity(os.stat("/proc/self/ns/pid"))


def producer_exited(session):
    """Check the dedicated producer session, independent of unrelated UID activity."""
    for process in Path("/proc").iterdir():
        if not process.name.isdecimal():
            continue
        try:
            if os.getsid(int(process.name)) == session:
                # Zombies cannot use filesystem resources.
                process_stat = (process / "stat").read_text()
                if process_stat.rsplit(")", 1)[1].split()[0] != "Z":
                    raise ValueError("A process remains in the task producer session")
        except (FileNotFoundError, ProcessLookupError):
            continue


def targeted_use(path):
    prefix = str(path)
    targets, opaque = local_process_paths(include_fds=True)
    require(not any(item == prefix or item.startswith(prefix + "/") for item in targets),
            "A visible process is using this resource")
    return opaque


def guard(main, tree, data, task, resource):
    rows = current_tree(main, tree)
    require(task["state"] == "completed", f"Task state {task['state']} must remain retained")
    require(resource["state"] == "allocated", f"Resource state {resource['state']} requires review")
    require(not any(note["type"] in {"container", "service", "database", "port"} for note in task["notes"]),
            "Task has external execution resources that require separate review")
    path = tree / relative_resource(task, resource)
    for row in rows:
        other = Path(row["worktree"])
        if other == tree or not other.is_relative_to(tree):
            continue
        require(not path.is_relative_to(other) and not other.is_relative_to(path.parent),
                "Target overlaps a nested registered worktree")
    for other in data["tasks"].values():
        require(other["id"] == task["id"] or other["worktree"] != str(tree)
                or other["state"] not in {"active", "testing", "pending_acceptance"},
                "Another registered task is active in this worktree")
    require_ignored(tree, str(path.parent.relative_to(tree)))
    return path


def snapshot(slot, task, resource, path, expires):
    with directory(path.name, parent=slot, private=True, same_mount=True) as fd:
        root = os.fstat(fd)
        require(identity(root) == resource["identity"], "Allocated resource identity changed")
        root_info, entries, version = resource_version(fd, path, resource["kind"])
        require(resource.get("producer_version") == version,
                "No matching successful foreground producer receipt")
    manifest = {
        "task": task["id"], "owner": task["session"], "resource": resource["id"],
        "task_updated": task["updated"], "kind": resource["kind"], "path": str(path),
        "expires": expires, "root": root_info, "entries": entries,
        "allocated_bytes": root.st_blocks * 512 + sum(info[5] * 512 for _, info in entries),
    }
    digest = digest_json(manifest)
    return manifest, digest


def prune(fd, full_path, expected, kind, prefix=""):
    mounts = mountpoints()
    for name in sorted(os.listdir(fd)):
        relative = prefix + name
        info = inspect_entry(fd, name, full_path / name, kind, mounts)
        require(fingerprint(info) == expected.get(relative), f"Entry changed: {relative}")
        if stat.S_ISDIR(info.st_mode):
            with directory(name, parent=fd, same_mount=True) as child:
                require(fingerprint(os.fstat(child)) == fingerprint(info), "Directory replaced")
                prune(child, full_path / name, expected, kind, relative + "/")
            require(identity(os.stat(name, dir_fd=fd, follow_symlinks=False)) == identity(info),
                    "Directory replaced before removal")
            os.rmdir(name, dir_fd=fd)
        else:
            require(fingerprint(os.stat(name, dir_fd=fd, follow_symlinks=False)) == expected[relative],
                    f"Entry replaced before removal: {relative}")
            os.unlink(name, dir_fd=fd)
    os.fsync(fd)


def remove_quarantined(slot, path, resource, manifest):
    with directory(QUARANTINE, parent=slot, private=True, same_mount=True) as private:
        name = SLOTS[resource["kind"]]
        os.rename(name, name, src_dir_fd=slot, dst_dir_fd=private)
        os.fsync(slot)
        os.fsync(private)
        moved = path.parent / QUARANTINE / name
        targeted_use(moved)
        with directory(name, parent=private, private=True, same_mount=True) as target:
            require(fingerprint(os.fstat(target))[:-1] == manifest["root"][:-1],
                    "Quarantined root identity changed")
            require(inventory(target, moved, resource["kind"]) == manifest["entries"],
                    "Quarantined contents changed")
            prune(target, moved, dict(manifest["entries"]), resource["kind"])
            require(identity(os.stat(name, dir_fd=private, follow_symlinks=False)) == resource["identity"],
                    "Quarantined root changed before removal")
            os.rmdir(name, dir_fd=private)
            os.fsync(private)
        require(not os.listdir(private), "Quarantine changed during cleanup")
    os.rmdir(QUARANTINE, dir_fd=slot)
    os.fsync(slot)
    require(not os.listdir(slot), "Slot changed during cleanup")


def apply_cleanup(fd, state_fd, data, task, resource, path, manifest, digest):
    resource["state"] = "quarantined"
    task["updated"] = time.time()
    resource["reclaim"] = {"started": task["updated"], "digest": digest,
                           "allocated_before": manifest["allocated_bytes"]}
    save(state_fd, data)
    os.mkdir(QUARANTINE, 0o700, dir_fd=fd)
    remove_quarantined(fd, path, resource, manifest)
    task["updated"] = time.time()
    resource["reclaim"].update({"finished": task["updated"], "allocated_after": 0})
    resource["state"] = "reclaimed"
    if all(item["state"] == "reclaimed" for item in task["resources"].values()):
        task["state"] = "reclaimed"
    save(state_fd, data)


def cleanup(main, tree, state_fd, data, task, resource_id, expires=None, approval=None):
    resource = task["resources"].get(resource_id)
    require(resource is not None, "Resource is not allocated to this task")
    if resource["state"] == "reclaimed":
        return {"state": "already_reclaimed", "record": resource["reclaim"]}
    path = guard(main, tree, data, task, resource)
    now = time.time()
    expires = expires if expires is not None else int(now) + TTL
    require(now < expires <= now + TTL, "Cleanup plan expired or outside the allowed validity window")
    with resource_slot(tree, task, resource) as fd:
        lock_resource(fd)
        require(os.listdir(fd) == [path.name], "Unexpected slot contents")
        opaque = targeted_use(path)
        session = resource.get("producer_session")
        require(isinstance(session, int) and session > 1, "No matching successful foreground producer receipt")
        require(resource.get("producer_pid_namespace") == pid_namespace(),
                "Producer PID namespace unavailable; use its persistent WSL process environment")
        producer_exited(session)
        manifest, digest = snapshot(fd, task, resource, path, expires)
        if approval is None:
            return {"state": "preview", "plan": digest, "opaque_process_views": opaque, **manifest}
        require(approval == digest and time.time() < expires, "Cleanup plan changed or expired")
        guard(main, tree, data, task, resource)
        targeted_use(path)
        producer_exited(session)
        require(time.time() < expires, "Cleanup plan expired")
        apply_cleanup(fd, state_fd, data, task, resource, path, manifest, digest)
    return {"state": "reclaimed", "record": resource["reclaim"]}
