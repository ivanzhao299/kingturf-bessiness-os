"""Linux/WSL primitives adapted from the accepted maintenance reference."""

import json
import os
import re
import stat
import subprocess
import uuid
from contextlib import contextmanager
from pathlib import Path

STATE = ".kingturf-maintenance"
OWNED = ".kingturf-maintenance-owned"
UID = os.getuid()
IDENTIFIER = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}")
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
MAX_RECORD = 8 * 1024 * 1024


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def git(*args, cwd=None, allowed=(0,), timeout=20):
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    proc = subprocess.run(
        ["git", "--no-optional-locks", "-c", "core.fsmonitor=false", *args],
        cwd=cwd, env=env, capture_output=True, timeout=timeout, check=False,
    )
    require(proc.returncode in allowed, f"Git {args[0]} failed ({proc.returncode})")
    return proc


def git_text(*args, cwd=None):
    return os.fsdecode(git(*args, cwd=cwd).stdout).rstrip("\n")


def context(cwd=None):
    tree = Path(git_text("rev-parse", "--show-toplevel", cwd=cwd))
    common = Path(git_text("rev-parse", "--path-format=absolute", "--git-common-dir", cwd=tree))
    main = common.parent
    require(common.name == ".git" and common.resolve(strict=True) == common
            and git_text("rev-parse", "--show-toplevel", cwd=main) == str(main),
            "Expected a canonical repository with its own .git directory")
    return main, tree


def worktrees(main):
    fields = os.fsdecode(git("worktree", "list", "--porcelain", "-z", cwd=main).stdout)
    return [
        {key: value for key, _, value in (field.partition(" ") for field in record.split("\0"))}
        for record in fields.strip("\0").split("\0\0") if record
    ]


def identity(info):
    return [info.st_dev, info.st_ino]


def mount_id(fd):
    for line in Path(f"/proc/self/fdinfo/{fd}").read_text().splitlines():
        if line.startswith("mnt_id:"):
            return int(line.split()[1])
    raise ValueError("Cannot establish mount identity")


@contextmanager
def directory(path, *, parent=None, create=False, private=False, same_mount=False):
    if parent is not None:
        require(path not in ("", ".", "..") and "/" not in path, "Invalid path component")
    if create:
        try:
            os.mkdir(path, 0o700, dir_fd=parent)
        except FileExistsError:
            pass
    fd = os.open(path, DIRECTORY, dir_fd=parent)
    try:
        if private:
            info = os.fstat(fd)
            require(info.st_uid == UID and not info.st_mode & 0o077, "Unsafe private directory")
        if same_mount:
            require(parent is not None and mount_id(fd) == mount_id(parent), "Mount boundary")
        yield fd
    finally:
        os.close(fd)


def read_record(parent, name):
    with os.fdopen(os.open(name, FILE, dir_fd=parent), encoding="utf-8") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == UID and info.st_nlink == 1
                and not info.st_mode & 0o077 and info.st_size <= MAX_RECORD, "Unsafe state file")
        return json.load(stream)


def atomic(parent, name, data):
    payload = (json.dumps(data, ensure_ascii=True, allow_nan=False) + "\n").encode()
    require(len(payload) <= MAX_RECORD, "Maintenance registry capacity exceeded")
    temp = ".write-" + uuid.uuid4().hex
    try:
        with os.fdopen(os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=parent),
                       "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, name, src_dir_fd=parent, dst_dir_fd=parent)
        os.fsync(parent)
    finally:
        try:
            os.unlink(temp, dir_fd=parent)
        except FileNotFoundError:
            pass


def valid_id(value):
    require(isinstance(value, str) and IDENTIFIER.fullmatch(value), "Invalid task or session ID")
    return value
