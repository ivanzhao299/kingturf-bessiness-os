"""Single metadata walk of the project. Never opens scanned file contents."""

import os
import re
import stat
import time
from collections import Counter, defaultdict
from pathlib import Path

from common import directory, identity

INDEPENDENT = {
    "kingturf-crm-local", "kingturf-coord", "kt-13a-old72", "kt-ghcr-recovery",
    "production-release-end-to-end",
}
CACHE_CATEGORIES = {"dependencies", "vite", "web-build", "api-build", "test", "coverage", "ts-cache"}
TEST = {".test-results", "test-results", "playwright-report", "blob-report", ".playwright",
        ".playwright-artifacts"}
PROTECTED = {"git", "acceptance", "evidence", "release-recovery", "database-backup", "configuration"}


def mountpoints():
    with Path("/proc/self/mountinfo").open() as stream:
        return {
            re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), line.split()[4])
            for line in stream
        }


def classified(path, tree, previous):
    name = path.name.lower()
    if name in {".git", ".kingturf-maintenance"}:
        return "git"
    if previous in PROTECTED:
        return previous
    if name == ".local-acceptance":
        return "acceptance"
    if name == "evidence":
        return "evidence"
    if ("release" in name or "rollback" in name or "recovery" in name or "ghcr" in name):
        return "release-recovery"
    if name in {"pgdata", "pg_data", "postgres-data", "backups", "volumes"} or name.endswith(
        (".dump", ".dump.gz", ".sql.gz", ".bak", ".sqlite", ".sqlite3", ".db")
    ):
        return "database-backup"
    if name.startswith(".env") or name.endswith((".key", ".pem", ".crt", ".pfx")):
        return "configuration"
    if name == ".vite" and path.parent.name == "node_modules":
        return "vite"
    if name == "node_modules":
        return "dependencies"
    if tree is not None and path == tree / "apps/web/dist":
        return "web-build"
    if tree is not None and path == tree / "apps/api/dist":
        return "api-build"
    if name in TEST:
        return "test"
    if name == "coverage":
        return "coverage"
    if name.endswith(".tsbuildinfo"):
        return "ts-cache"
    if name.endswith((".log", ".log.1")) or name == "logs":
        return "log"
    if name.endswith((".tar", ".tar.gz", ".tgz", ".zip", ".zst", ".7z")) and previous != "dependencies":
        return "archive"
    if name in {"dist", "build", ".cache", "output", "artifacts", "out"} and previous == "other":
        return "other-output"
    return previous


class Scanner:
    def __init__(self, main, trees, deep, seconds):
        self.main = main
        self.trees = trees
        self.deep = deep
        self.deadline = time.monotonic() + seconds
        self.mounts = mountpoints()
        self.root_device = main.stat().st_dev
        self.seen_links = set()
        self.errors = Counter()
        self.categories = defaultdict(Counter)
        self.by_tree = defaultdict(Counter)
        self.tmp = Counter()
        self.count = 0

    def account(self, info, path, tree, category):
        if not stat.S_ISDIR(info.st_mode) and info.st_nlink > 1:
            inode = tuple(identity(info))
            if inode in self.seen_links:
                self.errors["duplicate_hardlinks"] += 1
                return
            self.seen_links.add(inode)
        data = {"allocated": info.st_blocks * 512, "logical": info.st_size, "entries": 1}
        if tree is not None:
            self.by_tree[str(tree)].update(data)
        self.categories[category].update(data)
        if path.is_relative_to(self.main / "tmp"):
            self.tmp.update(data)
        if category in CACHE_CATEGORIES and stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            self.categories[category]["unshared_regular_bytes"] += data["allocated"]

    def entry(self, parent, name, path, tree, category):
        if path == self.main / "tmp":
            tree = None
        if path in self.trees:
            tree, category = path, "other"
        try:
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if info.st_dev != self.root_device or str(path) in self.mounts:
                self.errors["mount_boundary"] += 1
                return
            if stat.S_ISDIR(info.st_mode):
                with directory(name, parent=parent, same_mount=True) as fd:
                    if identity(os.fstat(fd)) != identity(info):
                        self.errors["changed_during_scan"] += 1
                        return
                    self.walk(fd, info, path, tree, category)
            else:
                self.account(info, path, tree, classified(path, tree, category))
        except (OSError, ValueError) as error:
            self.errors[f"entry_{getattr(error, 'errno', None)}"] += 1

    def walk(self, fd, info, path, tree, previous):
        category = classified(path, tree, previous)
        if path.name in INDEPENDENT and path not in self.trees:
            self.errors["independent_scope"] += 1
            return
        if path not in self.trees and category != "git":
            try:
                os.stat(".git", dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                self.errors["independent_scope"] += 1
                return
        self.account(info, path, tree, category)
        if not self.deep and category in (CACHE_CATEGORIES | PROTECTED | {"other-output"}):
            self.errors["quick_skip"] += 1
            return
        with os.scandir(fd) as entries:
            for entry in entries:
                self.count += 1
                if self.count % 256 == 0 and time.monotonic() >= self.deadline:
                    self.errors["deadline"] = 1
                if self.errors["deadline"]:
                    return
                self.entry(fd, entry.name, path / entry.name, tree, category)

    def run(self):
        with directory(self.main) as fd:
            self.walk(fd, os.fstat(fd), self.main, self.main, "other")
        return {
            "categories": dict(self.categories),
            "by_worktree": dict(self.by_tree),
            "tmp": dict(self.tmp),
            "observations": dict(self.errors),
            "partial": any(key != "duplicate_hardlinks" for key in self.errors),
            "entries_seen": self.count,
        }
