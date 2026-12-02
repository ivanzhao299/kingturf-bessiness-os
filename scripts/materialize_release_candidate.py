#!/usr/bin/env python3
"""Materialize a release candidate only after trusted-main provenance checks.

This program must be invoked from the immutable release-control checkout. The
dispatch SHA is treated only as a Git object identifier; it is never used as an
Actions checkout ref or as a shell fragment.
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
from pathlib import Path

REPOSITORY = "ivanzhao299/kingturf-bessiness-os"
ORIGIN_URLS = {
    f"https://github.com/{REPOSITORY}",
    f"https://github.com/{REPOSITORY}.git",
    f"git@github.com:{REPOSITORY}.git",
}
SHA = re.compile(r"[0-9a-f]{40}\Z")


def git(*args: str, cwd: Path) -> str:
    # Do not let runner-level Git configuration rewrite the trusted fetch URL
    # (for example through url.*.insteadOf). Repository-local configuration is
    # retained for the checkout's canonical origin and worktree metadata.
    git_env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith("GIT_CONFIG_")
    }
    git_env.update(
        {
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_NO_REPLACE_OBJECTS": "1",
            "GIT_TERMINAL_PROMPT": "0",
        }
    )
    result = subprocess.run(
        ["git", *args], cwd=cwd, check=True, text=True, capture_output=True,
        env=git_env,
    )
    return result.stdout.strip()


def materialize(repo: Path, candidate_sha: str, control_sha: str, output: Path) -> str:
    if not SHA.fullmatch(candidate_sha) or not SHA.fullmatch(control_sha):
        raise ValueError("release and control SHAs must be exact lowercase commits")
    # Read the configured URL (not a rewritten transport URL) so Git's
    # insteadOf configuration cannot make an arbitrary remote look canonical.
    origin = git("config", "--get-all", "remote.origin.url", cwd=repo).splitlines()
    if len(origin) != 1 or origin[0] not in ORIGIN_URLS:
        raise ValueError("release control origin is not canonical")
    if git("rev-parse", "--verify", "HEAD", cwd=repo) != control_sha:
        raise ValueError("running control checkout does not match the validated control SHA")
    git("fetch", "--no-tags", "--no-recurse-submodules", "origin",
        "+refs/heads/main:refs/remotes/origin/main", cwd=repo)
    main_sha = git("rev-parse", "--verify", "refs/remotes/origin/main", cwd=repo)
    for sha in (control_sha, candidate_sha):
        if git("cat-file", "-t", sha, cwd=repo) != "commit":
            raise ValueError("release and control objects must be commits")
        git("merge-base", "--is-ancestor", sha, main_sha, cwd=repo)
    destination = output.resolve()
    if destination.exists():
        raise ValueError("candidate destination must not already exist")
    git("worktree", "add", "--detach", str(destination), candidate_sha, cwd=repo)
    if git("rev-parse", "--verify", "HEAD", cwd=destination) != candidate_sha:
        raise ValueError("materialized candidate HEAD mismatch")
    tree = git("rev-parse", f"{candidate_sha}^{{tree}}", cwd=repo)
    if git("rev-parse", "HEAD^{tree}", cwd=destination) != tree:
        raise ValueError("materialized candidate tree mismatch")
    return tree


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--candidate-sha", required=True)
    parser.add_argument("--control-sha", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    print(materialize(args.repo.resolve(), args.candidate_sha, args.control_sha, args.output))


if __name__ == "__main__":
    main()
