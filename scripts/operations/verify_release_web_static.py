#!/usr/bin/env python3
"""Bind public application bytes to the Web OCI already verified by release control."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import HTTPRedirectHandler, Request, build_opener


PUBLIC_HOST = "erp.kingturf.cn"
WEB_ROOT = "/usr/share/nginx/html"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


PUBLIC_OPENER = build_opener(NoRedirect())


def require(condition, message):
    if not condition:
        raise ValueError(message)


def release_binding():
    binding = {
        "commitSha": os.environ["RELEASE_SHA"],
        "controlSha": os.environ["RELEASE_CONTROL_SHA"],
        "runId": os.environ["GITHUB_RUN_ID"],
        "webDigest": os.environ["WEB_DIGEST"],
    }
    for key in ("commitSha", "controlSha"):
        require(re.fullmatch(r"[a-f0-9]{40}", binding[key]), f"Invalid {key}")
    require(re.fullmatch(r"[0-9]{1,20}", binding["runId"]), "Invalid run ID")
    require(re.fullmatch(r"sha256:[a-f0-9]{64}", binding["webDigest"]), "Invalid Web digest")
    return binding


def file_manifest(root):
    files = []
    for entry in sorted(root.rglob("*")):
        relative = entry.relative_to(root)
        if relative.parts[0] in {".vite", "50x.html"}:
            continue
        require(not entry.is_symlink(), f"Unexpected symbolic link: {relative}")
        if entry.is_dir():
            continue
        require(entry.is_file(), f"Not a regular static file: {relative}")
        data = entry.read_bytes()
        files.append({"path": relative.as_posix(), "bytes": len(data), "sha256": sha256(data).hexdigest()})
    checked_files(files)
    return files


def checked_files(files):
    paths = []
    for entry in files:
        path = entry["path"]
        require(
            all(part and part[0].isalnum() and all(char.isalnum() or char in "._-" for char in part)
                for part in path.split("/")),
            f"Unsafe public static path: {path!r}",
        )
        require(path.split("/")[0] not in {"api", "health", "ready", "version", "50x.html"}, "Not an application asset")
        require(type(entry["bytes"]) is int and entry["bytes"] > 0, f"Invalid size: {path}")
        require(re.fullmatch(r"[a-f0-9]{64}", entry["sha256"]), f"Invalid digest: {path}")
        paths.append(path)
    require(len(paths) == len(set(paths)), "Duplicate static file path")
    require("index.html" in paths and any(path.startswith("assets/") and path.endswith(".js") for path in paths),
            "Missing HTML or JavaScript entry point")
    return files


def collect(transport, binding):
    report = json.loads(transport.read_bytes())
    web = report["images"]["web"]
    digest = binding["webDigest"]
    require(report["release_sha"] == binding["commitSha"], "Transport candidate SHA mismatch")
    require(web["approved_digest"] == digest, "Transport Web digest mismatch")
    ref = web["local_ref"]
    require(re.fullmatch(r"127\.0\.0\.1:[0-9]+/kingturf-erp-web@" + digest, ref), "Unapproved Web image reference")
    require(ref in web["target"]["repo_digests"], "Immutable Web reference unavailable")
    container = subprocess.check_output(
        ["docker", "create", "--pull=never", "--platform=linux/amd64", ref], text=True,
    ).strip()
    try:
        with TemporaryDirectory(prefix="kingturf-web-static-") as directory:
            subprocess.run(["docker", "cp", f"{container}:{WEB_ROOT}/.", directory], check=True)
            return {"schemaVersion": 1, "candidate": binding, "files": file_manifest(Path(directory))}
    finally:
        subprocess.run(["docker", "rm", container], check=True, stdout=subprocess.DEVNULL)


def public_bytes(path, size):
    request = Request(
        f"https://{PUBLIC_HOST}{quote(path, safe='/')}",
        headers={"Accept-Encoding": "identity"},
    )
    try:
        with PUBLIC_OPENER.open(request, timeout=15) as response:
            require(response.status == 200, f"{path} returned HTTP {response.status}")
            require(response.headers.get("Content-Encoding", "identity").lower() == "identity",
                    f"{path} returned encoded bytes")
            return response.read(size + 1)
    except HTTPError as error:
        error.close()
        raise ValueError(f"{path} returned HTTP {error.code}") from None


def verify(manifest_bytes, expected_hash, binding):
    require(sha256(manifest_bytes).hexdigest() == expected_hash, "Web manifest hash mismatch")
    manifest = json.loads(manifest_bytes)
    require(manifest["schemaVersion"] == 1 and manifest["candidate"] == binding, "Web manifest candidate mismatch")
    paths = []
    for entry in checked_files(manifest["files"]):
        path = "/" + entry["path"]
        for route in ("/", path) if path == "/index.html" else (path,):
            data = public_bytes(route, entry["bytes"])
            require(len(data) == entry["bytes"] and sha256(data).hexdigest() == entry["sha256"],
                    f"Public static bytes differ at {route}")
            paths.append(route)
    return {"schemaVersion": 1, "candidate": binding, "host": PUBLIC_HOST,
            "manifestSha256": expected_hash, "matchedPaths": paths}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    collector = commands.add_parser("collect")
    collector.add_argument("transport", type=Path)
    collector.add_argument("output", type=Path)
    verifier = commands.add_parser("verify")
    verifier.add_argument("manifest", type=Path)
    verifier.add_argument("manifest_sha256")
    verifier.add_argument("output", type=Path)
    args = parser.parse_args()
    binding = release_binding()
    if args.command == "collect":
        evidence = collect(args.transport, binding)
    else:
        evidence = verify(args.manifest.read_bytes(), args.manifest_sha256, binding)
    with args.output.open("x") as stream:
        json.dump(evidence, stream, ensure_ascii=False, sort_keys=True)
        stream.write("\n")


if __name__ == "__main__":
    main()
