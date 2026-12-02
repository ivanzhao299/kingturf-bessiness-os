from hashlib import sha256
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError


SOURCE = Path(__file__).resolve().parents[2] / "scripts/operations/verify_release_web_static.py"
SPEC = importlib.util.spec_from_file_location("release_web_static", SOURCE)
PROOF = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROOF)


class PublicWebEvidenceTest(unittest.TestCase):
    def setUp(self):
        self.candidate = {
            "commitSha": "a" * 40,
            "controlSha": "b" * 40,
            "runId": "12345",
            "webDigest": "sha256:" + "c" * 64,
        }
        self.files = {
            "/index.html": b"<html>KingTurf</html>",
            "/assets/index.js": b"export {}",
            "/business-templates/01-订单.docx": b"template",
        }
        self.manifest = {
            "schemaVersion": 1,
            "candidate": self.candidate,
            "files": [
                {"path": path[1:], "bytes": len(data), "sha256": sha256(data).hexdigest()}
                for path, data in self.files.items()
            ],
        }

    def verify(self, manifest=None):
        payload = json.dumps(self.manifest if manifest is None else manifest).encode()
        return PROOF.verify(payload, sha256(payload).hexdigest(), self.candidate)

    def test_collects_app_bytes_and_excludes_internal_vite_and_base_nginx_files(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for path, data in {
                **self.files,
                "/.vite/manifest.json": b"internal build graph",
                "/50x.html": b"base image",
            }.items():
                target = root / path[1:]
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            self.assertCountEqual(PROOF.file_manifest(root), self.manifest["files"])

    def test_verifies_public_root_alias_and_each_application_file(self):
        with patch.object(PROOF, "public_bytes", side_effect=lambda path, _: self.files[
            "/index.html" if path == "/" else path
        ]):
            result = self.verify()
        self.assertEqual(result["candidate"], self.candidate)
        self.assertCountEqual(result["matchedPaths"], ["/", *self.files])

    def test_refuses_a_same_length_modified_response(self):
        with patch.object(PROOF, "public_bytes", side_effect=lambda _, size: b"x" * size):
            with self.assertRaisesRegex(ValueError, "Public static bytes differ"):
                self.verify()

    def test_refuses_wrong_hash_wrong_candidate_and_non_application_path_before_network(self):
        with patch.object(PROOF, "public_bytes") as request:
            with self.assertRaisesRegex(ValueError, "manifest hash mismatch"):
                PROOF.verify(json.dumps(self.manifest).encode(), "0" * 64, self.candidate)
            wrong_candidate = {**self.manifest, "candidate": {**self.candidate, "runId": "54321"}}
            with self.assertRaisesRegex(ValueError, "manifest candidate mismatch"):
                self.verify(wrong_candidate)
            wrong_path = {**self.manifest, "files": [
                *self.manifest["files"], {**self.manifest["files"][0], "path": "../../index.html"},
            ]}
            with self.assertRaisesRegex(ValueError, "Unsafe public static path"):
                self.verify(wrong_path)
            request.assert_not_called()

    def test_requests_unencoded_bytes_with_percent_encoded_name_and_refuses_redirect(self):
        target = "/business-templates/01-订单.docx"
        with patch.object(PROOF.PUBLIC_OPENER, "open") as opener:
            response = opener.return_value.__enter__.return_value
            response.status = 200
            response.headers.get.return_value = "identity"
            response.read.return_value = b"template"
            self.assertEqual(PROOF.public_bytes(target, 8), b"template")
            request, = opener.call_args.args
            self.assertEqual(request.get_method(), "GET")
            self.assertEqual(request.full_url, "https://erp.kingturf.cn/business-templates/01-%E8%AE%A2%E5%8D%95.docx")
            self.assertEqual(dict(request.header_items()), {"Accept-encoding": "identity"})
            response.read.assert_called_once_with(9)
            self.assertIsNone(PROOF.NoRedirect().redirect_request(None, None, 302, "", {}, "https://example.org/"))
            opener.side_effect = HTTPError(request.full_url, 302, "redirect", {}, None)
            with self.assertRaisesRegex(ValueError, "returned HTTP 302"):
                PROOF.public_bytes(target, 8)
            opener.side_effect = None
            response.headers.get.return_value = "gzip"
            with self.assertRaisesRegex(ValueError, "returned encoded bytes"):
                PROOF.public_bytes(target, 8)
