#!/usr/bin/env python3
"""Observe release endpoints without logging response bodies or headers."""
import argparse
import datetime
import http.client
import json
import math
import os
import re
import signal
import socket
import ssl
import threading
import time

ENDPOINTS = ("/version", "/health", "/ready")
SHA = re.compile(r"[0-9a-f]{40}\Z")
LOCAL = re.compile(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})\Z")
MAX_BODY = 65536


def parse_origin(origin):
    if origin is None:
        return "erp.kingturf.cn", 443, True
    match = LOCAL.fullmatch(origin)
    if not match or int(match[1]) > 65535:
        raise ValueError("origin must be http://127.0.0.1:PORT")
    return "127.0.0.1", int(match[1]), False


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")


def classify(endpoint, body, expected, previous):
    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeError, ValueError, RecursionError):
        return "bad_json", None
    if not isinstance(data, dict):
        return "missing_field", None
    if endpoint == "/version":
        if "sha" not in data:
            return "missing_field", None
        sha = data["sha"]
        if not isinstance(sha, str) or not SHA.fullmatch(sha):
            return "wrong_value", None
        if sha == expected:
            return "expected", sha
        if previous and sha == previous:
            return "previous", sha
        # Do not retain an unapproved revision from the response.
        return "version_mismatch", None
    if "status" not in data:
        return "missing_field", None
    valid = data["status"] == ("ok" if endpoint == "/health" else "ready")
    return ("ok" if valid else "wrong_value"), None


def probe(endpoint, origin, timeout, expected, previous):
    host, port, tls = origin
    conn = None
    status = None
    sha = None
    try:
        cls = http.client.HTTPSConnection if tls else http.client.HTTPConnection
        conn = cls(host, port, timeout=timeout)
        conn.request("GET", endpoint, headers={"Accept": "application/json", "Connection": "close"})
        response = conn.getresponse()
        status = response.status
        if status != 200:
            category = "http_status"
        else:
            body = response.read(MAX_BODY + 1)
            if len(body) > MAX_BODY:
                category = "bad_json"
            else:
                category, sha = classify(endpoint, body, expected, previous)
    except (TimeoutError, socket.timeout):
        category = "timeout"
    except ssl.SSLError:
        category = "tls"
    except socket.gaierror:
        category = "dns"
    except (OSError, http.client.HTTPException):
        category = "connection"
    finally:
        if conn is not None:
            conn.close()
    return category, status, sha


def run(output, origin, expected, previous, interval, timeout, duration, stop):
    deadline = time.monotonic() + duration
    lock = threading.Lock()
    sequence = 0
    failed = threading.Event()

    def sample(endpoint):
        nonlocal sequence
        try:
            while not stop.is_set():
                tick = time.monotonic()
                if tick >= deadline:
                    return
                started = utc_now()
                category, status, sha = probe(endpoint, origin, min(timeout, deadline - tick),
                                              expected, previous)
                elapsed = time.monotonic() - tick
                ended = utc_now()
                with lock:
                    if failed.is_set():
                        return
                    sequence += 1
                    record = {
                        "sequence": sequence, "endpoint": endpoint,
                        "started_utc": started, "ended_utc": ended,
                        "elapsed_ms": round(elapsed * 1000, 3),
                        "status": status, "category": category, "sha": sha,
                    }
                    stream.write(json.dumps(record, separators=(",", ":")) + "\n")
                    stream.flush()
                stop.wait(max(0, min(interval - elapsed, deadline - time.monotonic())))
        except Exception:
            failed.set()
            stop.set()

    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        workers = [threading.Thread(target=sample, args=(path,), daemon=True) for path in ENDPOINTS]
        for worker in workers:
            worker.start()
        stop.wait(max(0, deadline - time.monotonic()))
        stop.set()
        # A resolver may outlive a socket timeout. Never wait indefinitely on exit.
        until = time.monotonic() + min(4, timeout + 0.5)
        for worker in workers:
            worker.join(max(0, until - time.monotonic()))
        if failed.is_set() or any(worker.is_alive() for worker in workers):
            raise OSError("incomplete probe")


def positive_number(value):
    try:
        result = float(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("must be a positive finite number") from exc
    if not math.isfinite(result) or result <= 0:
        raise argparse.ArgumentTypeError("must be a positive finite number")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--expected-sha", required=True)
    parser.add_argument("--previous-sha")
    parser.add_argument("--output", required=True)
    parser.add_argument("--origin")
    parser.add_argument("--interval", type=positive_number, default=2)
    parser.add_argument("--timeout", type=positive_number, default=3)
    parser.add_argument("--duration", type=positive_number, default=600)
    args = parser.parse_args()
    if not SHA.fullmatch(args.expected_sha) or (
        args.previous_sha is not None and
        (not SHA.fullmatch(args.previous_sha) or args.previous_sha == args.expected_sha)
    ):
        parser.error("SHA must be 40 lowercase hex characters and revisions must differ")
    try:
        origin = parse_origin(args.origin)
    except ValueError as exc:
        parser.error(str(exc))
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda _signum, _frame: stop.set())
    try:
        run(args.output, origin, args.expected_sha, args.previous_sha,
            args.interval, args.timeout, args.duration, stop)
    except OSError:
        parser.exit(1, "probe output could not be created or written\n")


if __name__ == "__main__":
    main()
