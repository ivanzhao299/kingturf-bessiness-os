"""Deletion tests create and touch only disposable, private Git fixtures."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from audit import THRESHOLDS, alerts, location
from common import OWNED, STATE, context, worktrees
from reclaim import cleanup, inventory
from registry import owned_task, registry
from scan import Scanner

TOOL = Path(__file__).with_name("maintenance.py")
HOOK = TOOL.with_name("stop.py")
OWNER = "session-a"
TASK = "fixture"


class Fixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="kingturf-maintenance-test-")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.repo = self.base / "repo"
        self.repo.mkdir()
        self.git("init", "-q", "-b", "main")
        (self.repo / ".gitignore").write_text(
            f"/{STATE}/\n/{OWNED}/\n/tmp/\n/.local-acceptance/\n/node_modules/\n/.env\n/business-local/\n"
        )
        (self.repo / "source.ts").write_text("export const fixture = 1;\n")
        self.git("add", ".")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
                 "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture")

    def git(self, *args, cwd=None):
        env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        return subprocess.run(["git", *args], cwd=cwd or self.repo, env=env, text=True, check=True,
                              capture_output=True, timeout=15)

    def cli(self, *args, cwd=None, ok=True):
        result = subprocess.run([sys.executable, "-B", str(TOOL), *args], cwd=cwd or self.repo,
                                text=True, capture_output=True, timeout=12)
        self.assertEqual(result.returncode == 0, ok, result.stdout + result.stderr)
        return result

    def task(self, *args, **kwargs):
        return self.cli("task", "--session", OWNER, *args, **kwargs)

    def cache(self, kind="vite", name="dep.js", completed=True, cwd=None):
        self.task("create", TASK, cwd=cwd)
        record = json.loads(self.task("allocate", TASK, kind, cwd=cwd).stdout)
        path = Path(record["path"])
        if kind == "dependencies":
            name = "fixture-package/" + name
        code = (
            "from pathlib import Path; import os; "
            "p = Path(os.environ['KINGTURF_MAINTENANCE_RESOURCE']) / " + repr(name)
            + "; p.parent.mkdir(parents=True, exist_ok=True); p.write_text('generated')"
        )
        self.task("run", TASK, record["resource"]["id"], "--", sys.executable, "-c", code, cwd=cwd)
        if completed:
            self.task("state", TASK, "completed", "--accepted", cwd=cwd)
        return record["resource"]["id"], path

    def plan(self, resource, cwd=None):
        return json.loads(self.cli("cleanup", "--session", OWNER, TASK, resource, cwd=cwd).stdout)

    def apply(self, resource, plan, ok=True, cwd=None):
        return self.cli("cleanup", "--session", OWNER, TASK, resource, "--apply",
                        "--approve", plan["plan"], "--expires", str(plan["expires"]), ok=ok, cwd=cwd)

    def block(self, resource, reason, cwd=None):
        result = self.cli("cleanup", "--session", OWNER, TASK, resource, ok=False, cwd=cwd)
        self.assertIn(reason, json.loads(result.stdout)["reason"])

    def test_vite_preview_is_read_only_apply_and_retry(self):
        resource, path = self.cache()
        registry = self.repo / "tmp" / STATE / "tasks.json"
        before = registry.read_bytes()
        before_stat = (path / "dep.js").stat()
        plan = self.plan(resource)
        self.assertIn("dep.js", [name for name, _ in plan["entries"]])
        self.assertGreater(plan["allocated_bytes"], 0)
        self.assertEqual(registry.read_bytes(), before)
        self.assertEqual((path / "dep.js").stat().st_ctime_ns, before_stat.st_ctime_ns)
        result = json.loads(self.apply(resource, plan).stdout)
        self.assertFalse(path.exists())
        self.assertEqual(result["record"]["allocated_after"], 0)
        self.assertEqual(json.loads(self.apply(resource, plan).stdout)["state"], "already_reclaimed")

    def test_closeout_from_retained_tree_previews_and_preserves_evidence(self):
        tree = self.repo / "tmp" / "task-tree"
        self.git("worktree", "add", "--detach", str(tree))
        resource, path = self.cache(completed=False, cwd=tree)
        evidence = tree / ".local-acceptance" / "receipt.txt"
        evidence.parent.mkdir()
        evidence.write_text("fixture evidence")
        archived = json.loads(self.task("archive", TASK, str(evidence.relative_to(tree)), cwd=tree).stdout)
        self.task("register", TASK, "report", str(evidence.relative_to(tree)), cwd=tree)
        self.task("state", TASK, "completed", "--accepted", cwd=tree)
        state = self.repo / "tmp" / STATE / "tasks.json"
        before = state.read_bytes()
        params = ("closeout", TASK, "--session", OWNER, "--ref", "main", "--format", "json")
        report = json.loads(self.cli(*params).stdout)
        self.assertEqual(report["worktree"]["unique_vs_ref"], 0)
        self.assertIn("Tracked changes, untracked or ignored content require review",
                      report["worktree"]["blockers"])
        self.assertEqual(report["resources"][0]["id"], resource)
        self.assertEqual(report["resources"][0]["state"], "preview")
        self.assertGreater(report["resources"][0]["allocated_bytes"], 0)
        self.assertEqual(report["evidence"], [archived])
        self.assertEqual(report["retained_notes"][0]["policy"], "retain")
        self.assertEqual(state.read_bytes(), before)
        self.assertTrue(path.is_dir())
        self.assertTrue(evidence.is_file())
        self.cli("closeout", TASK, "--session", "other", ok=False)

    def test_closeout_holds_interrupted_task_and_worktree_with_nested_registration(self):
        parent = self.repo / "tmp" / "parent-run"
        self.git("worktree", "add", "--detach", str(parent))
        child = parent / "tmp" / "nested" / "child-tree"
        self.git("worktree", "add", "--detach", str(child))
        _, path = self.cache(completed=False, cwd=parent)
        self.task("state", TASK, "interrupted", cwd=parent)
        child.rename(child.with_name("moved-tree"))
        report = json.loads(self.cli("closeout", TASK, "--session", OWNER, "--format", "json").stdout)
        self.assertIn("Task acceptance not recorded", report["worktree"]["blockers"])
        self.assertIn("Contains registered worktrees", report["worktree"]["blockers"])
        self.assertEqual(report["worktree"]["nested_worktrees"], [str(child)])
        self.assertEqual(report["resources"][0]["state"], "retain")
        self.assertTrue(path.is_dir())
        rows = json.loads(self.cli("worktrees", "--format", "json").stdout)
        self.assertEqual(set(rows["tmp_worktree_ancestors"][str(parent)]), {str(parent), str(child)})
        self.assertTrue(next(row for row in rows["worktrees"] if row["path"] == str(child))["prunable"])

    def test_owned_dependencies_and_other_paths(self):
        resource, path = self.cache("dependencies", "index.js", completed=False)
        protected = {
            "node_modules/index.js", "business-local/custom.json", ".local-acceptance/oracle.json",
            "release/rollback.tgz", "db/pgdata/db", "db/snapshot.dump", ".env",
        }
        for name in protected:
            target = self.repo / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(name)
        (self.repo / "source.ts").write_text("local business edit")
        self.task("register", TASK, "fixture", "business-local/custom.json")
        self.task("state", TASK, "completed", "--accepted")
        self.apply(resource, self.plan(resource))
        self.assertFalse(path.exists())
        self.assertEqual((self.repo / "source.ts").read_text(), "local business edit")
        self.assertEqual(self.git("show", "HEAD:source.ts").stdout, "export const fixture = 1;\n")
        for name in protected:
            self.assertEqual((self.repo / name).read_text(), name)

    def test_evidence_is_preserved_and_worktree_bound(self):
        resource, path = self.cache(completed=False)
        self.task("archive", TASK, str(path / "dep.js"), ok=False)
        evidence = self.repo / "accepted.json"
        evidence.write_bytes(b"acceptance evidence")
        saved = json.loads(self.task("archive", TASK, evidence.name).stdout)
        self.assertEqual(saved["sha256"], hashlib.sha256(evidence.read_bytes()).hexdigest())
        self.task("state", TASK, "completed", "--accepted")
        other = self.repo / "tmp" / "new"
        other.parent.mkdir(exist_ok=True)
        self.git("worktree", "add", "-q", "--detach", str(other))
        result = self.cli("cleanup", "--session", OWNER, TASK, resource, cwd=other, ok=False)
        self.assertIn("different worktree", result.stdout)
        self.apply(resource, self.plan(resource))
        self.assertEqual((self.repo / "tmp" / STATE / "evidence" / saved["archive"]).read_bytes(),
                         evidence.read_bytes())
        self.assertEqual(context(other), (self.repo, other))

    def test_unleased_content_and_sensitive_evidence_are_refused(self):
        resource, path = self.cache("dependencies", "index.js", completed=False)
        (path / "business.json").write_text("local business data")
        for name in ("prompt-history.txt", ".env.zip", "acceptance-secret.json", "cert.key"):
            (self.repo / name).write_text("synthetic forbidden fixture")
            result = self.task("archive", TASK, name, ok=False)
            self.assertIn("Protected evidence", result.stderr)
        (self.repo / "linked.json").hardlink_to(self.repo / "source.ts")
        self.assertIn("shared evidence", self.task("archive", TASK, "linked.json", ok=False).stderr)
        self.task("state", TASK, "completed", "--accepted")
        self.block(resource, "Unexpected top-level dependency")
        (path / "business.json").unlink()
        self.block(resource, "producer receipt")

    def test_tracked_local_change_and_protected_names_refused(self):
        resource, path = self.cache(completed=False)
        (path / "evidence.json").write_text("evidence")
        self.task("state", TASK, "completed", "--accepted")
        self.block(resource, "Protected artifact")
        (path / "evidence.json").unlink()
        self.git("add", "-f", str(path / "dep.js"))
        (path / "dep.js").write_text("local edit")
        self.block(resource, "Tracked Git content")
        self.assertEqual((path / "dep.js").read_text(), "local edit")

    def test_symlinks_hardlinks_and_invalid_identifiers(self):
        resource, path = self.cache()
        target = self.repo / "source.ts"
        (path / "alias.js").symlink_to(target)
        self.block(resource, "Symlink")
        (path / "alias.js").unlink()
        (path / "alias.js").hardlink_to(target)
        self.block(resource, "Hardlinked")
        self.cli("cleanup", "--session", OWNER, TASK, "../source.ts", ok=False)
        self.cli("cleanup", "--session", OWNER, TASK, str(target), ok=False)
        self.assertTrue(target.exists())

    def test_replaced_resource_root_does_not_get_adopted(self):
        resource, path = self.cache()
        path.rename(path.with_name("old"))
        path.mkdir()
        (path / "dep.js").write_text("generated")
        self.block(resource, "Unexpected slot contents")
        (path / "dep.js").unlink()
        path.rmdir()
        path.symlink_to(self.repo, target_is_directory=True)
        self.block(resource, "Unexpected slot contents")
        (path.with_name("old") / "dep.js").unlink()
        path.with_name("old").rmdir()
        self.block(resource, "directory")
        self.assertTrue((self.repo / "source.ts").exists())

    def test_mount_boundary_refused(self):
        _, path = self.cache()
        with patch("reclaim.mountpoints", return_value={str(path / "dep.js")}):
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
            try:
                with self.assertRaisesRegex(ValueError, "Mount boundary"):
                    inventory(fd, path, "vite")
            finally:
                os.close(fd)

    def test_stale_plan_and_file_replacement(self):
        resource, path = self.cache()
        plan = self.plan(resource)
        self.apply(resource, {**plan, "expires": int(time.time()) - 1}, ok=False)
        (path / "dep.js").unlink()
        (path / "dep.js").write_text("generated")
        self.assertIn("producer receipt", self.apply(resource, plan, ok=False).stdout)
        self.assertTrue((path / "dep.js").exists())

    def test_nested_and_external_worktrees(self):
        resource, path = self.cache(completed=False)
        inside = path / "multi" / "layer" / "checkout"
        inside.parent.mkdir(parents=True)
        self.git("worktree", "add", "-q", "--detach", str(inside))
        outside = self.base / "external"
        self.git("worktree", "add", "-q", "--detach", str(outside))
        self.task("create", "other", cwd=outside, ok=False)
        self.task("state", TASK, "completed", "--accepted")
        self.block(resource, "nested registered worktree")
        rows = worktrees(self.repo)
        self.assertEqual(len(rows), 3)
        self.assertEqual(location(self.repo, outside), "external")
        self.assertTrue((inside / "source.ts").exists())

    def test_active_failed_interrupted_and_retained_states(self):
        resource, path = self.cache(completed=False)
        self.block(resource, "active")
        self.task("state", TASK, "failed")
        self.block(resource, "failed")
        self.task("state", TASK, "testing")
        self.task("state", TASK, "interrupted")
        self.block(resource, "interrupted")
        self.task("state", TASK, "retained")
        self.block(resource, "retained")
        self.assertTrue(path.exists())

    def test_pending_acceptance_and_other_task_protection(self):
        resource, _ = self.cache(completed=False)
        self.task("state", TASK, "pending_acceptance")
        self.block(resource, "pending_acceptance")
        self.task("state", TASK, "completed", ok=False)
        self.task("state", TASK, "completed", "--accepted")
        self.task("create", "other-active")
        self.block(resource, "Another registered task is active")

    def test_registered_external_producers_protect_task_resources(self):
        resource, path = self.cache(completed=False)
        self.task("register-object", TASK, "container", "fixture-container")
        self.task("state", TASK, "completed", "--accepted")
        self.block(resource, "external execution resources")
        self.assertTrue(path.is_dir())

    def test_running_producer_and_visible_process(self):
        resource, path = self.cache(completed=False)
        producer = [
            sys.executable, "-B", str(TOOL), "task", "--session", OWNER, "run", TASK, resource,
            "--", sys.executable, "-u", "-c",
            "import sys; print('ready'); sys.stdin.readline()",
        ]
        with subprocess.Popen(producer, cwd=self.repo, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True) as process:
            try:
                self.assertEqual(process.stdout.readline().strip(), "ready")
                result = self.task("state", TASK, "completed", "--accepted", ok=False)
                self.assertIn("active producer", result.stderr)
            finally:
                process.communicate("\n", timeout=8)
        self.assertEqual(process.returncode, 0)
        self.task("state", TASK, "completed", "--accepted")
        with subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.readline()"], cwd=path,
                              stdin=subprocess.PIPE, text=True) as process:
            try:
                self.block(resource, "visible process")
            finally:
                process.communicate("\n", timeout=8)

    def test_background_child_in_producer_session_blocks_receipt(self):
        resource, path = self.cache(completed=False)
        code = ("import subprocess, sys; "
                "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(1)'])")
        run = self.task("run", TASK, resource, "--", sys.executable, "-c", code, ok=False)
        self.assertIn("remains in the task producer session", run.stderr)
        self.task("state", TASK, "completed", "--accepted")
        self.block(resource, "producer receipt")
        self.assertTrue(path.exists())

    def test_unavailable_producer_namespace_preserves_cache(self):
        resource, path = self.cache()
        plan = self.plan(resource)
        with patch("reclaim.pid_namespace", return_value=[-1, -1]):
            with registry(self.repo) as (fd, data):
                task = owned_task(data, self.repo, TASK, OWNER)
                with self.assertRaisesRegex(ValueError, "Producer PID namespace unavailable"):
                    cleanup(self.repo, self.repo, fd, data, task, resource)
                with self.assertRaisesRegex(ValueError, "Producer PID namespace unavailable"):
                    cleanup(self.repo, self.repo, fd, data, task, resource, plan["expires"], plan["plan"])
        self.assertTrue(path.exists())

    def test_session_conflict_and_parallel_registration(self):
        with ThreadPoolExecutor(max_workers=4) as workers:
            results = list(workers.map(lambda i: self.task("create", f"task-{i}"), range(8)))
        self.assertEqual(len(results), 8)
        self.task("create", "task-0", ok=False)
        self.cli("task", "--session", "session-b", "allocate", "task-0", "vite", ok=False)
        self.assertEqual(len(json.loads(self.task("list").stdout)), 8)
        other = self.base / "separate"
        other.mkdir()
        self.git("init", "-q", cwd=other)
        self.assertEqual(json.loads(self.task("list", cwd=other).stdout), [])
        self.assertFalse((other / "tmp" / STATE).exists())

    def test_hook_repeats_without_writes_and_isolates_sessions(self):
        self.cache()
        state = self.repo / "tmp" / STATE / "tasks.json"
        before = state.read_bytes()
        event = {"hook_event_name": "Stop", "cwd": str(self.repo), "session_id": OWNER,
                 "stop_hook_active": False}

        def hook(payload):
            result = subprocess.run([sys.executable, "-B", str(HOOK)], input=json.dumps(payload),
                                    check=True, capture_output=True, text=True, timeout=3)
            return json.loads(result.stdout)

        first = hook(event)
        self.assertIn("systemMessage", first)
        self.assertEqual(first, hook(event))
        self.assertNotIn("decision", first)
        self.assertEqual(hook({**event, "session_id": "other"}), {})
        self.assertEqual(hook({**event, "stop_hook_active": True}), {})
        self.assertEqual(hook({**event, "hook_event_name": "SubagentStop"}), {})
        self.assertEqual(state.read_bytes(), before)

    def test_scan_hardlinks_symlinks_and_nested_accounting(self):
        child = self.repo / "tmp" / "nested" / "tree"
        child.parent.mkdir(parents=True, exist_ok=True)
        self.git("worktree", "add", "-q", "--detach", str(child))
        source = self.repo / "source.ts"
        (child / "hardlink").hardlink_to(source)
        outside = self.base / "outside"
        outside.mkdir()
        (outside / "large").write_bytes(b"x" * 128 * 1024)
        (child / "alias").symlink_to(outside, target_is_directory=True)
        scan = Scanner(self.repo, {self.repo, child}, True, 10).run()
        self.assertEqual(scan["observations"]["duplicate_hardlinks"], 1)
        self.assertLess(scan["by_worktree"][str(child)]["allocated"], 128 * 1024)
        self.assertGreater(scan["tmp"]["allocated"], 0)
        self.assertEqual(len(scan["by_worktree"]), 2)
        self.assertFalse(scan["partial"])

    def test_strict_thresholds(self):
        report = {"worktrees": [{} for _ in range(61)], "windows": {"available": 19 * 1024**3}}
        result = alerts(report, THRESHOLDS)
        self.assertEqual([item["severity"] for item in result], ["critical", "critical"])


if __name__ == "__main__":
    unittest.main()
