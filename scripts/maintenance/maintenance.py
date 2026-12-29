"""KingTurf repository maintenance commands."""

import argparse
import json
import math
import os
import subprocess
import sys
import time
from contextlib import ExitStack

from audit import THRESHOLDS, audit, markdown
from closeout import closeout, markdown as closeout_markdown
from common import context, directory, identity, require, valid_id
from reclaim import cleanup, pid_namespace, producer_exited, resource_version
from registry import (
    SLOTS, STATES, WRITABLE, allocate, archive, create, current_tree, lock_resource, owned_task, registry,
    register_note, register_object, relative_resource, require_ignored, resource_slot, save, transition,
)


def emit(data):
    print(json.dumps(data, ensure_ascii=True, indent=2))


def inventory_command(args, main):
    thresholds = THRESHOLDS.copy()
    for threshold in args.threshold:
        key, sep, bounds = threshold.partition("=")
        require(sep and key in thresholds, "Unknown space threshold")
        warning, critical = map(float, bounds.split(","))
        ordered = warning >= critical if key == "windows_free_gib" else critical >= warning
        require(ordered and all(math.isfinite(x) and x >= 0 for x in (warning, critical)),
                "Invalid threshold order or value")
        thresholds[key] = (warning, critical)
    mode = "worktrees" if args.command == "worktrees" else "deep" if args.deep else "quick"
    require(0 < args.seconds <= 3600, "Scan duration must be within 1–3600 seconds")
    result = audit(main, args.ref, mode, args.seconds, args.command != "report" or args.deep, thresholds)
    if args.format == "markdown":
        print(markdown(result))
    else:
        emit(result)


def session(args):
    return valid_id(args.session or os.environ.get("CODEX_THREAD_ID"))


def run_producer(args, main, tree):
    command = args.exec_args
    if command and command[0] == "--":
        command = command[1:]
    require(command, "Specify a foreground producer after --")
    with ExitStack() as lease:
        with registry(main, write=True) as (state_fd, data):
            task = owned_task(data, tree, args.id, session(args))
            resource = task["resources"].get(valid_id(args.resource))
            require(task["state"] in WRITABLE and resource and resource["state"] == "allocated",
                    "Producer requires an active allocated resource")
            current_tree(main, tree)
            path = tree / relative_resource(task, resource)
            require_ignored(tree, str(path.parent.relative_to(tree)))
            slot = lease.enter_context(resource_slot(tree, task, resource))
            lock_resource(slot)
            target = lease.enter_context(directory(path.name, parent=slot, private=True, same_mount=True))
            require(identity(os.fstat(target)) == resource["identity"], "Resource identity changed")
            for key in ("producer_version", "producer_session", "producer_pid_namespace", "producer_finished"):
                resource.pop(key, None)
            resource["producer_started"] = task["updated"] = time.time()
            save(state_fd, data)
        env = {**os.environ, "KINGTURF_MAINTENANCE_RESOURCE": str(path)}
        # Child inherits the lease while its foreground command runs.
        with subprocess.Popen(command, cwd=tree, env=env, pass_fds=(slot,),
                              start_new_session=True) as process:
            code = process.wait()
        if code == 0:
            producer_exited(process.pid)
            _, _, version = resource_version(target, path, resource["kind"])
            with directory(path.name, parent=slot, private=True, same_mount=True) as current:
                require(identity(os.fstat(current)) == resource["identity"], "Resource replaced by producer")
            with registry(main, write=True) as (state_fd, data):
                task = owned_task(data, tree, args.id, session(args))
                resource = task["resources"][args.resource]
                resource["producer_version"] = version
                resource["producer_session"] = process.pid
                resource["producer_pid_namespace"] = pid_namespace()
                resource["producer_finished"] = task["updated"] = time.time()
                save(state_fd, data)
        return code


def task_mutation(args, main, tree, fd, data):
    if args.action == "create":
        return create(data, main, tree, args.id, session(args))
    task = owned_task(data, tree, args.id, session(args))
    current_tree(main, tree)
    if args.action == "state":
        transition(tree, task, args.state, args.accepted)
        return task
    if args.action == "allocate":
        return allocate(main, tree, task, args.kind)
    if args.action == "archive":
        return archive(fd, args.path, tree, task)
    if args.action == "register-object":
        return register_object(tree, task, args.kind, args.locator)
    return register_note(tree, task, args.kind, args.path)


def task_command(args, main, tree):
    if args.action == "run":
        return run_producer(args, main, tree)
    if args.action == "list":
        try:
            with registry(main) as (_, data):
                emit(list(data["tasks"].values()))
        except FileNotFoundError:
            emit([])
        return 0
    with registry(main, write=True) as (fd, data):
        result = task_mutation(args, main, tree, fd, data)
        save(fd, data)
    emit(result)
    return 0


def cleanup_command(args, main, tree):
    require(not args.apply or (args.approve is not None and args.expires is not None),
            "Execution requires --apply --approve PLAN --expires TIMESTAMP")
    require(args.apply or args.approve is None, "Use --apply when specifying an approval")
    # Avoid initializing state during either cleanup preview or a mistyped apply.
    with registry(main) as (_, data):
        owned_task(data, tree, args.id, session(args))
    with registry(main, write=args.apply) as (fd, data):
        task = owned_task(data, tree, args.id, session(args))
        result = cleanup(main, tree, fd, data, task, valid_id(args.resource), args.expires, args.approve)
    emit(result)


def parser():
    root = argparse.ArgumentParser(description=__doc__)
    commands = root.add_subparsers(dest="command", required=True)
    for name in ("report", "audit", "worktrees"):
        command = commands.add_parser(name)
        command.add_argument("--deep", action="store_true", default=name == "audit")
        command.add_argument("--quick", dest="deep", action="store_false")
        command.add_argument("--format", choices=("json", "markdown"), default="markdown")
        command.add_argument("--ref", default="refs/remotes/origin/main")
        command.add_argument("--seconds", type=int, default=300 if name == "audit" else 10)
        command.add_argument("--threshold", action="append", default=[], metavar="NAME=WARN,CRITICAL")
    task = commands.add_parser("task")
    task.add_argument("--session")
    actions = task.add_subparsers(dest="action", required=True)
    actions.add_parser("list")
    for name in ("create", "state", "allocate", "archive", "register", "register-object", "run"):
        action = actions.add_parser(name)
        action.add_argument("id")
        if name == "state":
            action.add_argument("state", choices=sorted(STATES))
            action.add_argument("--accepted", action="store_true")
        if name == "allocate":
            action.add_argument("kind", choices=sorted(SLOTS))
        if name == "register":
            action.add_argument("kind", choices=("log", "fixture", "report", "other"))
        if name == "register-object":
            action.add_argument("kind", choices=("worktree", "port", "container", "service", "database"))
            action.add_argument("locator")
        if name in {"archive", "register"}:
            action.add_argument("path")
        if name == "run":
            action.add_argument("resource")
            action.add_argument("exec_args", nargs=argparse.REMAINDER)
    clean = commands.add_parser("cleanup")
    clean.add_argument("--session")
    clean.add_argument("id")
    clean.add_argument("resource")
    clean.add_argument("--expires", type=int)
    clean.add_argument("--apply", action="store_true")
    clean.add_argument("--approve")
    finish = commands.add_parser("closeout", help="Read-only task closeout")
    finish.add_argument("id")
    finish.add_argument("--session")
    finish.add_argument("--ref", default="refs/remotes/origin/main")
    finish.add_argument("--format", choices=("json", "markdown"), default="markdown")
    return root


def main():
    args = parser().parse_args()
    try:
        main_tree, tree = context()
        if args.command == "task":
            return task_command(args, main_tree, tree)
        if args.command == "cleanup":
            cleanup_command(args, main_tree, tree)
        elif args.command == "closeout":
            result = closeout(main_tree, tree, args.id, session(args), args.ref)
            if args.format == "json":
                emit(result)
            else:
                print(closeout_markdown(result))
        else:
            inventory_command(args, main_tree)
        return 0
    except (ValueError, KeyError, OSError, RecursionError, subprocess.SubprocessError) as error:
        if args.command == "cleanup":
            emit({"state": "blocked", "reason": str(error)})
        else:
            print(f"Maintenance: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
