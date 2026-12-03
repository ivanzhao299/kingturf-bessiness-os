import importlib.util
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/materialize_release_candidate.py"
SPEC = importlib.util.spec_from_file_location("materialize_release_candidate", SCRIPT)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=repo, check=True, text=True, capture_output=True
    ).stdout.strip()


class MaterializeReleaseCandidateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.remote = root / "origin.git"
        self.repo = root / "control"
        subprocess.run(["git", "init", "--bare", str(self.remote)], check=True, capture_output=True)
        subprocess.run(["git", "init", "-b", "main", str(self.repo)], check=True, capture_output=True)
        git(self.repo, "config", "user.name", "Fixture")
        git(self.repo, "config", "user.email", "fixture@example.invalid")
        (self.repo / "safe.txt").write_text("trusted main\n")
        git(self.repo, "add", "safe.txt")
        git(self.repo, "commit", "-m", "trusted main")
        self.control = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "remote", "add", "origin", str(self.remote))
        git(self.repo, "push", "origin", "main")
        git(self.remote, "symbolic-ref", "HEAD", "refs/heads/main")
        MODULE.ORIGIN_URLS.add(str(self.remote))

    def tearDown(self):
        MODULE.ORIGIN_URLS.discard(str(self.remote))
        self.temp.cleanup()

    def test_materializes_exact_main_commit_and_tree(self):
        output = Path(self.temp.name) / "candidate"
        tree = MODULE.materialize(self.repo, self.control, self.control, output)
        self.assertEqual(git(output, "rev-parse", "HEAD"), self.control)
        self.assertEqual(git(output, "rev-parse", "HEAD^{tree}"), tree)
        self.assertEqual((output / "safe.txt").read_text(), "trusted main\n")

    def test_rejects_commit_outside_trusted_main_history(self):
        git(self.repo, "checkout", "-b", "untrusted")
        (self.repo / "untrusted.txt").write_text("not pushed to main\n")
        git(self.repo, "add", "untrusted.txt")
        git(self.repo, "commit", "-m", "untrusted branch")
        untrusted = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "checkout", self.control)
        with self.assertRaises(subprocess.CalledProcessError):
            MODULE.materialize(self.repo, untrusted, self.control, Path(self.temp.name) / "candidate")

    def test_git_ignores_runner_level_url_rewrite_configuration(self):
        env = {
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": f"url.file://{self.remote}.insteadOf",
            "GIT_CONFIG_VALUE_0": "https://github.com/ivanzhao299/kingturf-bessiness-os.git",
        }
        completed = subprocess.CompletedProcess(args=["git"], returncode=0, stdout="git version\n", stderr="")
        with patch.dict(os.environ, env, clear=True), patch.object(
            MODULE.subprocess, "run", return_value=completed
        ) as run:
            MODULE.git("version", cwd=self.repo)
        command_env = run.call_args.kwargs["env"]
        self.assertNotIn("GIT_CONFIG_COUNT", command_env)
        self.assertNotIn("GIT_CONFIG_KEY_0", command_env)
        self.assertEqual(command_env["GIT_CONFIG_NOSYSTEM"], "1")
        self.assertEqual(command_env["GIT_CONFIG_GLOBAL"], os.devnull)


if __name__ == "__main__":
    unittest.main()
