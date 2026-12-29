"""Read-only project inventory and disk thresholds."""

import concurrent.futures
import json
import os
import subprocess
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from common import git, git_text, worktrees
from scan import Scanner, mountpoints

GIB = 1024**3
THRESHOLDS = {
    "project_gib": (60, 90), "tmp_gib": (20, 35), "worktree_gib": (1, 3),
    "windows_free_gib": (50, 20), "worktrees": (30, 60),
}
PRESENCE = (
    "node_modules", "node_modules/.vite", "apps/web/node_modules/.vite",
    "apps/web/dist", "apps/api/dist", ".test-results", ".local-acceptance",
    "coverage", "test-results", "playwright-report", "blob-report",
)


def allocated(path):
    values = os.statvfs(path)
    return {
        "total": values.f_blocks * values.f_frsize,
        "available": values.f_bavail * values.f_frsize,
        "used": (values.f_blocks - values.f_bfree) * values.f_frsize,
    }


def windows_space():
    with Path("/proc/self/mountinfo").open() as stream:
        for line in stream:
            path, _, details = line.partition(" - ")
            if path.split()[4] == "/mnt/c" and (
                "drvfs" in details or details.split()[0] == "drvfs"
            ):
                try:
                    return {"source": "WSL Windows C: mount (statvfs)", **allocated("/mnt/c")}
                except OSError:
                    return {"unknown": "Cannot read Windows C: mount capacity"}
    return {"unknown": "Windows C: is not exposed through the WSL drive mount"}


def docker_metadata():
    output = {}
    queries = {
        "containers": ("container", "ls", "-a", "--format", "{{.Image}}\t{{.Status}}"),
        "compose_containers": ("container", "ls", "-a", "--filter",
                               "label=com.docker.compose.project", "--format", "{{.Status}}"),
        "volumes": ("volume", "ls", "-q"),
        "compose_volumes": ("volume", "ls", "-q", "--filter", "label=com.docker.compose.project"),
        "images": ("image", "ls", "-q"),
    }
    try:
        for key, args in queries.items():
            result = subprocess.run(
                ["docker", "--host", "unix:///var/run/docker.sock", *args],
                check=True, capture_output=True, text=True, timeout=6,
            )
            output[key] = len(set(result.stdout.splitlines())) if key == "images" else len(
                result.stdout.splitlines()
            )
            if key == "containers":
                containers = [line.split("\t", 1) for line in result.stdout.splitlines()]
                output["running"] = sum(len(item) == 2 and item[1].startswith("Up ") for item in containers)
                output["postgres_image_containers"] = sum(
                    "postgres" in item[0].lower() for item in containers
                )
        totals = subprocess.run(
            ["docker", "--host", "unix:///var/run/docker.sock", "system", "df", "--format", "{{json .}}"],
            check=True, capture_output=True, text=True, timeout=30,
        )
        output["space"] = [json.loads(line) for line in totals.stdout.splitlines() if line]
    except (OSError, subprocess.SubprocessError):
        output["unknown"] = "Local Docker socket/CLI unavailable or timed out"
    return output


def local_process_paths(include_fds=False):
    """Metadata only. Opaque processes are reported separately."""
    targets, opaque = [], 0
    for process in Path("/proc").iterdir():
        if not process.name.isdecimal() or process.name == str(os.getpid()):
            continue
        try:
            paths = [process / "cwd", process / "root", process / "exe"]
            if include_fds:
                paths.extend((process / "fd").iterdir())
            for path in paths:
                try:
                    dst = os.readlink(path).removesuffix(" (deleted)")
                except FileNotFoundError:
                    continue
                if dst.startswith("/"):
                    targets.append(dst)
        except (FileNotFoundError, ProcessLookupError):
            continue
        except PermissionError:
            try:
                if process.stat().st_uid == os.getuid():
                    opaque += 1
            except (FileNotFoundError, ProcessLookupError):
                continue
    return targets, opaque


def location(main, path):
    if path == main:
        return "main"
    if path.is_relative_to(main / "tmp"):
        return "tmp-direct" if path.parent == main / "tmp" else "tmp-nested"
    return "internal-other" if path.is_relative_to(main) else "external"


def status(tree):
    raw = git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching",
              cwd=tree, timeout=10).stdout.split(b"\x00")
    counters = Counter()
    it = iter(raw)
    for entry in it:
        if not entry:
            continue
        code = entry[:2]
        if b"R" in code or b"C" in code:
            next(it, None)
        counters["untracked" if code == b"??" else "ignored" if code == b"!!" else "tracked"] += 1
    return dict(counters)


def git_details(main, row, ref_head):
    try:
        tree = Path(row["path"])
        if tree.resolve(strict=True) != tree or git_text("rev-parse", "--show-toplevel", cwd=tree) != str(tree):
            raise ValueError("Worktree path changed")
        row["status"] = status(tree)
        if ref_head and row["head"]:
            row["unique_vs_ref"] = int(git_text("rev-list", "--count", f"{ref_head}..{row['head']}", cwd=main))
    except (OSError, ValueError, subprocess.SubprocessError):
        row["git_partial"] = True
    return row


def describe_worktrees(main, reference, details):
    reference_result = git("rev-parse", "--verify", reference, cwd=main, allowed=(0, 128))
    ref_head = os.fsdecode(reference_result.stdout).strip() or None
    rows = []
    for entry in worktrees(main):
        tree = Path(entry["worktree"])
        scope = location(main, tree)
        present = {}
        if scope != "external" and tree.is_dir() and tree.resolve() == tree:
            for name in PRESENCE:
                item = tree / name
                present[name] = item.exists() and item.resolve() == item
        rows.append({
            "path": str(tree), "head": entry.get("HEAD"), "branch": entry.get("branch"),
            "location": scope, "locked": "locked" in entry, "prunable": "prunable" in entry,
            "exists": tree.is_dir(), "presence": present,
        })
    scope_paths = sorted((r["path"] for r in rows), key=len, reverse=True)
    seen = set()
    for target in local_process_paths()[0]:
        for root in scope_paths:
            if target == root or target.startswith(root + "/"):
                seen.add(root)
                break
    for row in rows:
        row["process_use"] = "observed" if row["path"] in seen else "unconfirmed"
    if details:
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as workers:
            rows = list(workers.map(lambda row: git_details(main, row, ref_head), rows))
    return rows, ref_head


def tmp_worktree_ancestors(main, rows):
    """Use Git's registered paths, including missing worktrees."""
    tmp = main / "tmp"
    groups = {}
    for row in rows:
        tree = Path(row["path"])
        if tree.is_relative_to(tmp):
            for parent in (tree, *tree.parents):
                if not parent.is_relative_to(tmp):
                    break
                groups.setdefault(str(parent), []).append(str(tree))
    return dict(sorted(groups.items()))


def alerts(report, thresholds):
    found = []
    project = report.get("scan", {})
    metrics = [("worktrees", len(report["worktrees"]), 1, False, "worktrees")]
    if project:
        metrics += [
            ("project_gib", sum(item["allocated"] for item in project["categories"].values()),
             GIB, False, "project"),
            ("tmp_gib", project["tmp"].get("allocated", 0), GIB, False, "tmp"),
        ]
        metrics.extend(("worktree_gib", item["allocated"], GIB, False, tree)
                       for tree, item in project["by_worktree"].items())
    if "available" in report["windows"]:
        metrics.append(("windows_free_gib", report["windows"]["available"], GIB, True, "Windows C:"))
    for key, value, unit, low, label in metrics:
        warning, critical = thresholds[key]
        amount = value / unit
        if (amount < warning if low else amount > warning):
            severe = amount < critical if low else amount > critical
            found.append({"scope": label, "severity": "critical" if severe else "warning", "value": amount})
    return found


def audit(main, reference, mode, seconds, details, thresholds):
    started = datetime.now(timezone.utc).isoformat()
    rows, ref_head = describe_worktrees(main, reference, details)
    states = {}
    try:
        from registry import registry

        with registry(main) as (_, data):
            for task in data["tasks"].values():
                states.setdefault(task["worktree"], Counter())[task["state"]] += 1
        task_view = "project registry only"
    except FileNotFoundError:
        task_view = "project registry not initialized"
    except (OSError, ValueError):
        task_view = "project registry unavailable"
    for row in rows:
        row["registered_tasks"] = states.get(row["path"], {})
    mounts = mountpoints()
    report = {
        "started": started, "mode": mode, "reference": reference, "reference_head": ref_head,
        "root": str(main), "worktrees": rows, "linux": allocated(main), "linux_tmp": allocated("/tmp"),
        "windows": windows_space(), "task_view": task_view, "docker": docker_metadata() if details and mode != "worktrees" else {"omitted": mode},
        "tmp_worktree_ancestors": tmp_worktree_ancestors(main, rows),
        "worktree_mount_boundaries": [
            row["path"] for row in rows if row["path"] in mounts and row["path"] != str(main)
        ],
    }
    if mode != "worktrees":
        internal = {Path(row["path"]) for row in rows if row["location"] != "external"}
        report["scan"] = Scanner(main, internal, mode == "deep", seconds).run()
    report["alerts"] = alerts(report, thresholds)
    report["finished"] = datetime.now(timezone.utc).isoformat()
    return report


def gib(value):
    return f"{value / GIB:.2f} GiB"


def markdown(report):
    def label(path):
        tree = Path(path)
        base = Path(report["root"])
        return str(tree.relative_to(base)) if tree.is_relative_to(base) else path

    rows = report["worktrees"]
    distribution = Counter(row["location"] for row in rows)
    lines = ["# KingTurf maintenance inventory", "", f"Scan {report['mode']} at {report['started']}",
             f"Worktrees {len(rows)} ({dict(distribution)})",
             f"Comparison ref {report['reference']} ({report['reference_head'] or 'unavailable'})"]
    for key in ("linux", "linux_tmp", "windows"):
        item = report[key]
        lines.append(f"- {key}: " + (gib(item["available"]) if "available" in item else item["unknown"]))
    lines.append(f"- Docker metadata: {report['docker']}")
    scan = report.get("scan")
    if scan:
        categories = scan["categories"]
        lines.extend(["", "## Space", "", f"Project {gib(sum(v['allocated'] for v in categories.values()))}",
                      f"tmp {gib(scan['tmp'].get('allocated', 0))}",
                      f"Partial scope {scan['partial']}. Observations {scan['observations']}", "",
                      "| Category | Allocated | Logical | Exclusive-link cache estimate |",
                      "| --- | --- | --- | --- |"])
        for name, data in sorted(categories.items(), key=lambda pair: -pair[1]["allocated"]):
            lines.append(f"| {name} | {gib(data['allocated'])} | {gib(data['logical'])} | "
                         f"{gib(data.get('unshared_regular_bytes', 0))} |")
        top = sorted(scan["by_worktree"].items(), key=lambda pair: -pair[1]["allocated"])[:20]
        lines.extend(["", "## Largest measured worktrees", ""])
        lines.extend(f"- {gib(item['allocated'])} {label(path)}" for path, item in top)
    lines.extend(["", "## Worktrees", "",
                  "| Path | Branch | HEAD | Location | Unique | Status | Lock / prune | Process use |",
                  "| --- | --- | --- | --- | --- | --- | --- | --- |"])
    for row in rows:
        lines.append(f"| {label(row['path'])} | {row['branch'] or 'detached'} | {row['head']} | "
                     f"{row['location']} | {row.get('unique_vs_ref', '?')} | {row.get('status', '?')} | "
                     f"{row['locked']} / {row['prunable']} | {row['process_use']} |")
    tmp = Path(report["root"]) / "tmp"
    lines.extend(["", "## tmp paths containing registered worktrees", ""])
    for path, trees in report["tmp_worktree_ancestors"].items():
        if Path(path) == tmp or Path(path).parent == tmp:
            lines.append(f"- {label(path)}: {len(trees)} registered (including missing paths)")
    lines.extend(["", "## Alerts", ""])
    lines.extend(f"- {item['severity']} {label(item['scope'])} {item['value']:.2f}"
                 for item in report["alerts"])
    return "\n".join(lines)
