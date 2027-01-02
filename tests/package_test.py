import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from package_source import check_path, check_content, make_archive
from verify_release import inspect_archive, verify_docs


class PackageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                        "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", *args],
                       cwd=self.root, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=True)

    def example(self):
        self.git("init", "--quiet")
        for path in ("scripts", "plugin"):
            (self.root / path).mkdir()
        for name in ("package.json", "plugin/manifest.json"):
            (self.root / name).write_text(json.dumps({"version": "0.0.1"}))
        (self.root / "LICENSE").write_text("fixture")
        (self.root / "scripts/build.mjs").write_text("// fixture\n")
        (self.root / ".gitignore").write_text("dist/\n*.key\n")
        self.git("add", "--", "LICENSE", "package.json", "plugin/manifest.json", "scripts/build.mjs", ".gitignore")
        self.git("commit", "-m", "Fixture")

    def test_private_deployment_cannot_replace_an_example(self):
        for filename, key in [('service/request.example.json','host'),('service/config.example.json','memberUser')]:
            sample = json.loads((Path(__file__).resolve().parents[1]/filename).read_bytes())
            check_content(filename, json.dumps(sample).encode())
            sample[key] = 'changed'
            with self.assertRaises(ValueError):
                check_content(filename, json.dumps(sample).encode())

    def test_source_path_rejects_workspaces_and_secrets(self):
        for name in (".env", ".git/config", "../source.js", "/README.md", "work/profile/config.json",
                     "tests/fixtures/private.pdf", "docs/LOCAL_REPORT.md", "docs/evidence/manifest.json",
                     "service/session.json", "service/manifest.sqlite", "tests/../a.ts", "scripts//run.py"):
            with self.assertRaises(ValueError):
                check_path(name)

    def test_licenses_follow_their_distribution_boundaries(self):
        repo = Path(__file__).resolve().parents[1]
        license_text = (repo / "LICENSE").read_text(encoding="utf-8")
        self.assertIn("SPDX-License-Identifier: LicenseRef-MITNC-1.0", license_text)
        self.assertIn("NO CLAUDE EXCLUSION AND RESERVATION OF RIGHTS", license_text)
        project = json.loads((repo / "package.json").read_bytes())
        lock = json.loads((repo / "package-lock.json").read_bytes())
        self.assertEqual(project["license"], "SEE LICENSE IN LICENSE")
        self.assertEqual(project["license"], lock["packages"][""]["license"])
        overlay = repo / "deploy/openlist"
        terms = (overlay / "LICENSE").read_text(encoding="utf-8")
        self.assertIn("GNU AFFERO GENERAL PUBLIC LICENSE", terms)
        self.assertNotIn("MITNC", terms)
        for path in overlay.glob("*.go"):
            self.assertTrue(path.read_bytes().startswith(b"// SPDX-License-Identifier: AGPL-3.0-or-later"))

    def test_openlist_overlay_only_contains_reviewed_sources(self):
        overlay = Path(__file__).resolve().parents[1] / "deploy" / "openlist"
        for name in ("LICENSE", "README.md", "install.py", "driver.go", "transport.go",
                     "driver_test.go", "transport_test.go", "flush_test.go", "promotion_test.go"):
            relative = "deploy/openlist/" + name
            check_path(relative)
            check_content(relative, (overlay / name).read_bytes())
        for name in ("LICENSE.local", "data.db", "server.env", "test.json", "openlist-pb", "local.go",
                     "access.txt", "tmp/driver.go", "other.py", "README-local.md"):
            with self.assertRaises(ValueError):
                check_path("deploy/openlist/" + name)

    def test_review_filter_does_not_echo_possible_bearers(self):
        check_content("service/test/fixture.test.mjs", b"const input = { clientSecret: app.clientKey };")
        for content in (b'{"sessionToken": "' + b'f'*64 + b'"}', b"-----BEGIN " + b"OPENSSH PRIVATE KEY-----",
                        b'{"clientSecret":"' + b'f'*18 + b'"}', b'oauth_token_secret=' + b'f'*18,
                        b'https://www.zotero.org/oauth/authorize?oauth_token=' + b'f'*18 + b'&identity=1',
                        b"https://example.invalid/doc.pdf?sign=" + b'f'*65):
            with self.assertRaises(ValueError) as error:
                check_content("README.md", content)
            self.assertNotIn("ffff", str(error.exception))

    def test_archive_rebuild_ignores_private_files_and_rejects_dirty_staged_files(self):
        self.example()
        first = make_archive(self.root).read_bytes()
        (self.root / "test.key").write_text("private fixture")
        self.assertEqual(make_archive(self.root).read_bytes(), first)
        with zipfile.ZipFile(make_archive(self.root)) as z:
            self.assertNotIn("PaperBridge/test.key", z.namelist())
            self.assertEqual(z.read("PaperBridge/LICENSE"), b"fixture")
        (self.root / "LICENSE").write_text("dirty")
        with self.assertRaisesRegex(ValueError, "Commit reviewed"):
            make_archive(self.root)
        self.git("add", "--", "LICENSE")
        with self.assertRaisesRegex(ValueError, "Commit reviewed"):
            make_archive(self.root)

    def test_archive_refuses_committed_symlink(self):
        self.example()
        (self.root / "scripts/link.py").symlink_to("../LICENSE")
        self.git("add", "--", "scripts/link.py")
        self.git("commit", "-m", "Symbolic link")
        with self.assertRaisesRegex(ValueError, "Unexpected Git entry"):
            make_archive(self.root)

    def test_rejects_extra_or_changed_package_files_even_with_updated_checksum(self):
        file = self.root / "test.zip"
        for contents in ({"LICENSE": b"ok", "driver.js": b"bad"}, {"LICENSE": b"bad"}):
            with zipfile.ZipFile(file, "w") as z:
                for name, data in contents.items():
                    info = zipfile.ZipInfo(name)
                    info.external_attr = 0o100644 << 16
                    z.writestr(info, data)
            Path(str(file) + ".sha256").write_text(hashlib.sha256(file.read_bytes()).hexdigest() +
                                                 "  " + file.name + "\n")
            with self.assertRaises(ValueError):
                inspect_archive(file, {"LICENSE": b"ok"})

    def test_docs_cannot_link_to_private_evidence_files(self):
        verify_docs({"README.md": (0, b"[doc](docs/a.md)"), "docs/a.md": (0, b"[home](../README.md)")})
        with self.assertRaisesRegex(ValueError, "Missing documentation"):
            verify_docs({"README.md": (0, b"[doc](docs/private.md)")})


if __name__ == "__main__":
    unittest.main()
