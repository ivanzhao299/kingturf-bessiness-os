"""Read-only closeout from the retained worktree or the task worktree."""

import os
import subprocess
from pathlib import Path

from audit import git_details, local_process_paths
from common import STATE, git, identity, require, valid_id, worktrees
from reclaim import cleanup
from registry import registry, relative_resource
from scan import mountpoints


def inspect_worktree(main, current, tree, task, reference, entries, other_tasks):
    entry = next((item for item in entries if item["worktree"] == str(tree)), {})
    ref_head = os.fsdecode(git("rev-parse", "--verify", "--end-of-options", f"{reference}^{{commit}}",
                              cwd=main, allowed=(0, 128)).stdout).strip()
    result = {"path": str(tree), "head": entry.get("HEAD"), "branch": entry.get("branch"),
              "reference": reference, "reference_head": ref_head or None}
    reasons = []
    if tree == main or tree == current:
        reasons.append("Main or invoking worktree")
    if not tree.is_relative_to(main):
        reasons.append("External worktree")
    if not entry or "locked" in entry or "prunable" in entry:
        reasons.append("Worktree registration missing, locked or prunable")
    nested = [item["worktree"] for item in entries if item["worktree"] != str(tree)
              and Path(item["worktree"]).is_relative_to(tree)]
    if nested:
        reasons.append("Contains registered worktrees")
    if any(Path(path).is_relative_to(tree) for path in mountpoints()):
        reasons.append("Contains a mount boundary")
    if other_tasks:
        reasons.append("Other task records refer to this worktree")
    try:
        same_tree = tree.resolve(strict=True) == tree and identity(tree.stat()) == task["worktree_identity"]
    except OSError:
        same_tree = False
    if not same_tree:
        reasons.append("Task worktree missing or identity changed")
    if same_tree and entry and tree.is_relative_to(main):
        git_details(main, result, ref_head)
        if result.get("git_partial"):
            reasons.append("Git status incomplete")
        if result.get("unique_vs_ref") != 0:
            reasons.append("Commits not confirmed as reachable from the comparison ref")
        if result.get("status"):
            reasons.append("Tracked changes, untracked or ignored content require review")
        targets, opaque = local_process_paths(include_fds=True)
        if any(Path(path).is_relative_to(tree) for path in targets):
            reasons.append("Observed process use")
        if opaque:
            reasons.append("Some local process views are unavailable")
    if task["state"] not in {"completed", "reclaimed"}:
        reasons.append("Task acceptance not recorded")
    return {**result, "nested_worktrees": nested, "other_tasks": other_tasks, "blockers": reasons,
            "disposition": "retain" if reasons else "manual_review"}


def closeout(main, current, task_id, owner, reference):
    with registry(main) as (fd, data):
        task = data["tasks"].get(valid_id(task_id))
        require(task is not None and task["session"] == owner, "Task ownership mismatch")
        tree = Path(task["worktree"])
        other_tasks = [item["id"] for item in data["tasks"].values()
                       if item["id"] != task_id and item["worktree"] == str(tree)]
        worktree = inspect_worktree(main, current, tree, task, reference, worktrees(main), other_tasks)
        resources = []
        for resource in task["resources"].values():
            item = {"id": resource["id"], "path": str(tree / relative_resource(task, resource)),
                    "kind": resource["kind"]}
            try:
                plan = cleanup(main, tree, fd, data, task, resource["id"])
                item.update({key: plan[key] for key in ("state", "allocated_bytes", "record") if key in plan})
            except (OSError, ValueError, RecursionError, subprocess.SubprocessError) as error:
                item.update(state="retain", reason=str(error))
            resources.append(item)
        return {
            "id": task_id, "task_state": task["state"], "worktree": worktree, "resources": resources,
            "evidence_dir": str(main / "tmp" / STATE / "evidence"), "evidence": task["evidence"],
            "retained_notes": task["notes"], "mode": "read_only",
        }


def markdown(report):
    tree = report["worktree"]
    lines = [f"# Closeout {report['id']} (read-only)", "", f"Task state: {report['task_state']}",
             f"Worktree: {tree['path']} ({tree['disposition']})",
             f"HEAD {tree['head']} against {tree['reference']} at {tree['reference_head']}",
             f"Git status counts: {tree.get('status', 'unknown')}", ""]
    lines.extend(f"- Hold: {reason}" for reason in tree["blockers"])
    lines.extend(f"- Nested registration: {path}" for path in tree["nested_worktrees"])
    lines.extend(f"- Other task: {name}" for name in tree["other_tasks"])
    lines.extend(["", "## Resources", ""])
    for item in report["resources"]:
        detail = item.get("reason", f"{item.get('allocated_bytes', '?')} allocated bytes")
        if item["state"] == "already_reclaimed":
            detail = f"{item['record']['allocated_before']} → {item['record']['allocated_after']} bytes"
        lines.append(f"- {item['id']} {item['path']}: {item['state']} ({detail})")
    lines.extend(["", "## Recorded evidence and retained resources", "",
                  f"Evidence directory: {report['evidence_dir']}"])
    lines.extend(f"- {item['archive']} ← {item['source']} ({item['bytes']} bytes)"
                 for item in report["evidence"])
    lines.extend(f"- {item['type']}: {item.get('path', item.get('locator'))} (retain)"
                 for item in report["retained_notes"])
    lines.extend(["", "Confirm evidence, authorization and session/service release before taking action."])
    return "\n".join(lines)
