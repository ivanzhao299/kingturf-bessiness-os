"""Repo-local task state, allocated resource provenance and evidence retention."""

import fcntl
import hashlib
import os
import stat
import time
import uuid
from contextlib import ExitStack, contextmanager
from pathlib import Path

from common import (
    FILE, OWNED, STATE, UID, atomic, directory, git, identity, mount_id, read_record, require, valid_id, worktrees,
)

from protected import protected_name

STATES = {
    "active": {"testing", "pending_acceptance", "completed", "failed", "interrupted", "retained"},
    "testing": {"active", "pending_acceptance", "completed", "failed", "interrupted", "retained"},
    "pending_acceptance": {"testing", "completed", "failed", "interrupted", "retained"},
    "failed": {"testing", "retained"},
    "interrupted": {"testing", "retained"},
    "retained": {"testing"},
    "completed": {"retained"},
    "reclaimed": set(),
}
SLOTS = {
    "vite": ".vite", "dependencies": "node_modules", "web-build": "web-dist",
    "api-build": "api-dist", "coverage": "coverage", "test-output": "test-output", "ts-cache": "ts-cache",
}
WRITABLE = {"active", "testing"}


def load(state_fd):
    try:
        data = read_record(state_fd, "tasks.json")
    except FileNotFoundError:
        return {"version": 1, "tasks": {}}
    require(data.get("version") == 1 and isinstance(data.get("tasks"), dict), "Unknown registry format")
    return data


@contextmanager
def registry(main, write=False):
    with directory(main) as main_fd:
        with directory("tmp", parent=main_fd, create=write, same_mount=True) as tmp_fd:
            info = os.fstat(tmp_fd)
            require(info.st_uid == UID and not info.st_mode & 0o022, "Unsafe project tmp directory")
            with directory(STATE, parent=tmp_fd, create=write, private=True, same_mount=True) as fd:
                if write:
                    # Keep the lock on the unchanged directory inode across atomic file replacement.
                    fcntl.flock(fd, fcntl.LOCK_EX)
                yield fd, load(fd)


def save(fd, data):
    atomic(fd, "tasks.json", data)


def current_tree(main, tree):
    require(tree.is_relative_to(main) and tree.resolve(strict=True) == tree, "External or moved worktree")
    entries = worktrees(main)
    matches = [item for item in entries if item["worktree"] == str(tree)]
    require(len(matches) == 1, "Current path is not a registered worktree")
    require("locked" not in matches[0] and "prunable" not in matches[0], "Worktree is locked or prunable")
    return entries


def create(data, main, tree, task_id, owner):
    valid_id(task_id)
    valid_id(owner)
    current_tree(main, tree)
    require(task_id not in data["tasks"], "Task ID already exists")
    now = time.time()
    task = {
        "id": task_id, "session": owner, "worktree": str(tree), "worktree_identity": identity(tree.stat()),
        "state": "active", "created": now, "updated": now, "resources": {}, "evidence": [], "notes": [],
    }
    data["tasks"][task_id] = task
    return task


def owned_task(data, tree, task_id, owner):
    task = data["tasks"].get(valid_id(task_id))
    require(task is not None and task["session"] == valid_id(owner), "Task ownership mismatch")
    require(task["worktree"] == str(tree) and task["worktree_identity"] == identity(tree.stat()),
            "Task is bound to a different worktree identity")
    return task


def transition(tree, task, destination, accepted):
    require(destination in STATES[task["state"]], "Invalid task state transition")
    require(destination != "completed" or accepted, "Explicit acceptance is required")
    require(not any(item["state"] == "quarantined" for item in task["resources"].values()),
            "Unresolved cleanup journal")
    for resource in task["resources"].values():
        if resource["state"] == "allocated":
            with resource_slot(tree, task, resource) as slot:
                lock_resource(slot)
    task["state"] = destination
    task["updated"] = time.time()


@contextmanager
def task_area(tree, task, make=False):
    with directory(tree) as tree_fd:
        require(identity(os.fstat(tree_fd)) == task["worktree_identity"], "Worktree identity changed")
        with directory(OWNED, parent=tree_fd, create=make, private=True, same_mount=True) as owned_fd:
            # Create a fresh random directory, never adopt a pre-existing payload.
            if make and "area" not in task:
                candidate = uuid.uuid4().hex
                os.mkdir(candidate, 0o700, dir_fd=owned_fd)
                with directory(candidate, parent=owned_fd, private=True, same_mount=True) as task_fd:
                    task["area"] = {"name": candidate, "identity": identity(os.fstat(task_fd))}
            area = task["area"]
            with directory(valid_id(area["name"]), parent=owned_fd, private=True, same_mount=True) as task_fd:
                require(identity(os.fstat(task_fd)) == area["identity"], "Task directory identity changed")
                yield task_fd


def relative_resource(task, resource):
    return f"{OWNED}/{valid_id(task['area']['name'])}/{valid_id(resource['id'])}/{SLOTS[resource['kind']]}"


def require_ignored(tree, relative):
    require(not git("ls-files", "-z", "--", relative, cwd=tree).stdout, "Tracked Git content")
    require(git("check-ignore", "-q", "--", relative, cwd=tree, allowed=(0, 1)).returncode == 0,
            "Task resource must be Git-ignored")


def allocate(main, tree, task, kind):
    current_tree(main, tree)
    require(task["state"] in WRITABLE, "Task is not in a writable state")
    require_ignored(tree, f"{OWNED}/")
    resource_id = uuid.uuid4().hex
    with task_area(tree, task, make=True) as fd:
        os.mkdir(resource_id, 0o700, dir_fd=fd)
        with directory(resource_id, parent=fd, private=True, same_mount=True) as slot:
            leaf = SLOTS[kind]
            os.mkdir(leaf, 0o700, dir_fd=slot)
            with directory(leaf, parent=slot, private=True, same_mount=True) as payload:
                record = {
                    "id": resource_id, "kind": kind, "created": time.time(), "state": "allocated",
                    "slot_identity": identity(os.fstat(slot)), "identity": identity(os.fstat(payload)),
                }
    task["resources"][resource_id] = record
    task["updated"] = time.time()
    return {"resource": record, "path": str(tree / relative_resource(task, record))}


@contextmanager
def resource_slot(tree, task, resource):
    with task_area(tree, task) as fd:
        with directory(valid_id(resource["id"]), parent=fd, private=True, same_mount=True) as slot:
            require(identity(os.fstat(slot)) == resource["slot_identity"], "Resource slot changed")
            yield slot


def lock_resource(slot):
    try:
        fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as error:
        raise ValueError("Resource has an active producer or cleanup") from error


def evidence_bytes(tree, source):
    path = Path(source)
    require(not path.is_absolute() and path.parts and ".." not in path.parts
            and not {OWNED, STATE}.intersection(path.parts), "Expected a worktree-relative evidence path")
    # Evidence may be an acceptance artifact. Deny configuration and secrets by name without opening them.
    for name in path.parts:
        require(not protected_name(name, evidence=True), f"Protected evidence source: {name}")
    with ExitStack() as dirs:
        parent = dirs.enter_context(directory(tree))
        for part in path.parts[:-1]:
            parent = dirs.enter_context(directory(part, parent=parent, same_mount=True))
        with os.fdopen(os.open(path.name, FILE, dir_fd=parent), "rb") as stream:
            info = os.fstat(stream.fileno())
            require(mount_id(stream.fileno()) == mount_id(parent), "Evidence crosses a mount boundary")
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == UID
                    and info.st_size <= 64 * 1024**2, "Unsupported or shared evidence file")
            payload = stream.read(64 * 1024**2 + 1)
            end = os.fstat(stream.fileno())
            require(len(payload) == info.st_size and end.st_mtime_ns == info.st_mtime_ns
                    and end.st_ctime_ns == info.st_ctime_ns, "Evidence changed during copy")
    return payload


def archive(state_fd, source, tree, task):
    require(task["state"] in {*WRITABLE, "pending_acceptance", "completed", "failed", "interrupted", "retained"},
            "Cannot archive evidence in this task state")
    payload = evidence_bytes(tree, source)
    with directory("evidence", parent=state_fd, create=True, private=True, same_mount=True) as fd:
        archive_name = uuid.uuid4().hex
        with os.fdopen(os.open(archive_name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=fd),
                       "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.fsync(fd)
    record = {"source": str(Path(source)), "archive": archive_name, "bytes": len(payload),
              "sha256": hashlib.sha256(payload).hexdigest(), "recorded": time.time()}
    task["evidence"].append(record)
    task["updated"] = time.time()
    return record


def register_note(tree, task, resource_type, relative):
    require(task["state"] in WRITABLE, "Task is not in a writable state")
    target = tree / relative
    require(target != tree and target.is_relative_to(tree) and ".." not in target.parts
            and target.resolve(strict=True) == target, "Expected a canonical task path inside the worktree")
    require(not {".git", OWNED, STATE}.intersection(target.relative_to(tree).parts),
            "Use the dedicated namespace commands for managed resources")
    record = {"type": resource_type, "path": str(target.relative_to(tree)),
              "identity": identity(target.stat()), "recorded": time.time(), "policy": "retain"}
    task["notes"].append(record)
    task["updated"] = time.time()
    return record


def register_object(tree, task, kind, locator):
    require(task["state"] in WRITABLE, "Task is not in a writable state")
    if kind == "port":
        require(locator.isascii() and locator.isdecimal() and 1 <= int(locator) <= 65535,
                "Expected a local port number")
    else:
        valid_id(locator)
    record = {"type": kind, "locator": locator, "worktree": str(tree),
              "recorded": time.time(), "policy": "retain"}
    task["notes"].append(record)
    task["updated"] = time.time()
    return record
