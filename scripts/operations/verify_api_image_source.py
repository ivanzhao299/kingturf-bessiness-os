#!/usr/bin/env python3
"""Bind an API OCI image's copied application sources to an exact Git commit."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile


SOURCE_PATHS = (
    'apps/api/src',
    'packages/config/src',
    'packages/database/src',
    'packages/database/migrations',
    'packages/domain/src',
    'packages/types/src',
)


def run(command: list[str], *, text: bool = True) -> str | bytes:
    try:
        return subprocess.check_output(command, text=text, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.CalledProcessError) as error:
        raise RuntimeError('source_binding_command_failed') from error


def verify(image: str, commit: str, repository: Path) -> dict:
    if not re.fullmatch(r'[a-f0-9]{40}', commit):
        raise RuntimeError('candidate_sha_must_be_full_commit')
    run(['git', '-C', str(repository), 'cat-file', '-e', f'{commit}^{{commit}}'])
    if not (re.search(r'@sha256:[a-f0-9]{64}$', image) or re.fullmatch(r'sha256:[a-f0-9]{64}', image)):
        raise RuntimeError('candidate_image_must_use_immutable_digest_or_local_image_id')
    image_id = str(run(['docker', 'image', 'inspect', '--format', '{{.Id}}', image])).strip()
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', image_id):
        raise RuntimeError('candidate_image_id_invalid')

    with tempfile.TemporaryDirectory(prefix='api-image-source-check-') as directory:
        root = Path(directory)
        container = str(run(['docker', 'create', '--entrypoint', 'true', image])).strip()
        try:
            for source in SOURCE_PATHS:
                destination = root / source
                destination.parent.mkdir(parents=True, exist_ok=True)
                run(['docker', 'cp', f'{container}:/app/{source}', str(destination)])
            local: dict[str, str] = {}
            for source in SOURCE_PATHS:
                for path in (root / source).rglob('*'):
                    if path.is_file():
                        relative = path.relative_to(root).as_posix()
                        local[relative] = str(run(['git', '-C', str(repository), 'hash-object', str(path)])).strip()
            raw = str(run([
                'git', '-C', str(repository), 'ls-tree', '-r', '--format=%(objectname) %(path)',
                commit, '--', *SOURCE_PATHS,
            ]))
            expected = {
                line.split(' ', 1)[1]: line.split(' ', 1)[0]
                for line in raw.splitlines()
                if ' ' in line
            }
            if local != expected:
                raise RuntimeError('candidate_image_sources_differ_from_git_commit')
            return {
                'kind': 'api_image_source_binding_v1',
                'verdict': 'PASS',
                'candidate_sha': commit,
                'image_id': image_id,
                'source_file_count': len(local),
            }
        finally:
            subprocess.run(['docker', 'rm', container], capture_output=True, check=False)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('image', help='immutable API image reference ending in @sha256:<digest>')
    parser.add_argument('commit_sha')
    parser.add_argument('--repository', type=Path, default=Path(__file__).resolve().parents[2])
    arguments = parser.parse_args(argv)
    try:
        print(json.dumps(verify(arguments.image, arguments.commit_sha, arguments.repository), sort_keys=True))
        return 0
    except (RuntimeError, ValueError) as error:
        print(json.dumps({'kind': 'api_image_source_binding_v1', 'verdict': 'FAIL', 'reason': str(error)}, sort_keys=True), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
