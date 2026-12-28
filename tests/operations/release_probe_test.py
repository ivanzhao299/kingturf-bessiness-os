import json
import sys
import pathlib
import socket
import ssl
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "scripts/operations"))
import release_probe as probe
sys.path.pop(0)

EXPECTED = "a" * 40
PREVIOUS = "b" * 40


class ProbeTest(unittest.TestCase):
    def test_origin(self):
        self.assertEqual(probe.parse_origin(None), ("erp.kingturf.cn", 443, True))
        self.assertEqual(probe.parse_origin("http://127.0.0.1:1234"), ("127.0.0.1", 1234, False))
        for origin in ("https://erp.kingturf.cn", "http://localhost:80", "http://127.0.0.2:80",
                       "http://127.0.0.1:0", "http://127.0.0.1:65536",
                       "http://127.0.0.1:80/", "http://127.0.0.1:80@evil",
                       "http://127.0.0.1:80?secret", "http://127.0.0.1:080"):
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                probe.parse_origin(origin)

    def test_categories(self):
        cases = [
            ("/version", b"not-json", "bad_json", None),
            ("/version", b"{}", "missing_field", None),
            ("/version", b'{"sha":"secret"}', "wrong_value", None),
            ("/version", json.dumps({"sha": "c" * 40}).encode(), "version_mismatch", None),
            ("/version", json.dumps({"sha": EXPECTED}).encode(), "expected", EXPECTED),
            ("/version", json.dumps({"sha": PREVIOUS}).encode(), "previous", PREVIOUS),
            ("/health", b'{"status":"ok"}', "ok", None),
            ("/health", b'{"status":"secret"}', "wrong_value", None),
            ("/ready", b'{"status":"ready"}', "ok", None),
            ("/ready", b'{"ready":true}', "missing_field", None),
            ("/ready", b'{"ready":1}', "missing_field", None),
            ("/ready", b"{}", "missing_field", None),
        ]
        for endpoint, body, category, sha in cases:
            with self.subTest(endpoint=endpoint, body=body):
                self.assertEqual(probe.classify(endpoint, body, EXPECTED, PREVIOUS), (category, sha))

    def test_transport_errors(self):
        for error, category in ((TimeoutError(), "timeout"), (ssl.SSLError(), "tls"),
                                (socket.gaierror(), "dns"), (ConnectionRefusedError(), "connection")):
            with self.subTest(category=category), patch.object(probe.http.client, "HTTPConnection",
                                                               side_effect=error):
                self.assertEqual(probe.probe("/health", ("127.0.0.1", 1, False), 1,
                                             EXPECTED, PREVIOUS), (category, None, None))

    def test_no_redirect_or_proxy_and_redacted_output(self):
        response = Mock()
        response.status = 302
        conn = Mock()
        conn.getresponse.return_value = response
        with patch.object(probe.http.client, "HTTPConnection", return_value=conn) as factory:
            self.assertEqual(probe.probe("/version", ("127.0.0.1", 1234, False), 1,
                                         EXPECTED, PREVIOUS), ("http_status", 302, None))
            factory.assert_called_once_with("127.0.0.1", 1234, timeout=1)
            conn.request.assert_called_once_with(
                "GET", "/version", headers={"Accept": "application/json", "Connection": "close"})
            response.read.assert_not_called()
        with tempfile.TemporaryDirectory() as directory:
            output = pathlib.Path(directory) / "probe.jsonl"
            stop = threading.Event()
            barrier = threading.Barrier(3, action=stop.set, timeout=5)
            def sample(endpoint, *_):
                barrier.wait()
                return ("version_mismatch" if endpoint == "/version" else "ok", 200, None)
            with patch.object(probe, "probe", side_effect=sample):
                probe.run(output, ("127.0.0.1", 1234, False), EXPECTED, PREVIOUS,
                          1, 5, 10, stop)
            content = output.read_text()
            records = [json.loads(line) for line in content.splitlines()]
            self.assertCountEqual([r["endpoint"] for r in records], list(probe.ENDPOINTS))
            self.assertEqual([r["sequence"] for r in records], [1, 2, 3])
            self.assertEqual(next(r["category"] for r in records if r["endpoint"] == "/version"),
                             "version_mismatch")
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                probe.run(output, ("127.0.0.1", 1234, False), EXPECTED, PREVIOUS,
                          1, 1, 1, threading.Event())


if __name__ == "__main__":
    unittest.main()
