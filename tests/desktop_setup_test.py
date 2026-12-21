"""Exercise setup with no GUI prompts, credentials or network dependency."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import setup_macos as wizard
import provision_profile as provision


class GuidedSetupTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.bundle = Path(temp.name).resolve()
        self.root = self.bundle / "new profile 测试"
        self.app = self.bundle / "Zotero.app"
        self.session = self.bundle / "member.json"
        self.token = "b" * 64
        provision.private_json(self.session, {"token": self.token, "userId": "1"})
        self.info = {"schemaVersion": 1, "storageNamespace": "test-only", "userId": "1",
                     "groups": [{"groupId": "123", "write": True}]}
        self.xpi = self.bundle / "PaperBridge-0.0.1.xpi"
        with zipfile.ZipFile(self.xpi, "w") as z:
            z.writestr("manifest.json", json.dumps({"name": "PaperBridge", "applications": {
                "zotero": {"id": "paperbridge@local.research"}}}))
        (self.bundle / "package.json").write_text(json.dumps({
            "version": "0.0.1", "xpiSHA256": hashlib.sha256(self.xpi.read_bytes()).hexdigest()}))
        self.output = io.StringIO()
        ctx = contextlib.ExitStack()
        self.addCleanup(ctx.close)
        ctx.enter_context(contextlib.redirect_stdout(self.output))
        ctx.enter_context(patch.object(wizard, "check_app", return_value="10.0.11"))
        self.service = ctx.enter_context(patch.object(provision, "service_info", return_value=self.info))

    def install(self, *choices, port=28475, check=False):
        answers = iter(choices)
        wizard.setup(self.root, self.app, self.session, port, self.bundle,
                     dry_run=check, ask=lambda prompt: next(answers))

    def config(self):
        return json.loads((self.root / "profile/group-cloud-sync.json").read_bytes())

    def test_manual_default_launcher_and_rerun(self):
        self.install("", "Y", "N")
        self.assertFalse(self.config()["autoUpload"])
        self.assertEqual(wizard.verify_install(self.root), (self.app, self.root / "profile"))
        self.assertTrue(os.access(self.root / "Start-PaperBridge.command", os.X_OK))
        self.assertNotIn(self.token, self.output.getvalue())
        before = self.config()
        with self.assertRaisesRegex(ValueError, "root_must_be_empty"):
            self.install()
        self.assertEqual(before, self.config())
        self.service.assert_called_once()

    def test_auto_only_after_explicit_selection(self):
        self.install("AUTO", "y", "n")
        self.assertTrue(self.config()["autoUpload"])

    def test_ordinal_choice_excludes_other_grants_and_readonly_stays_manual(self):
        self.info["groups"].append({"groupId": "456", "write": False})
        self.install("99", "2", "y", "n")
        self.assertEqual(self.config()["groupIds"], ["456"])
        self.assertFalse(self.config()["autoUpload"])

    def test_cancel_does_not_create_root(self):
        with self.assertRaisesRegex(ValueError, "cancelled"):
            self.install("AUTO", "")
        self.assertFalse(self.root.exists())

    def test_check_does_not_write_even_for_existing_root(self):
        self.root.mkdir()
        (self.root / "preserve").write_text("ok")
        self.install(check=True)
        self.assertEqual([p.name for p in self.root.iterdir()], ["preserve"])
        self.assertNotIn(self.token, self.output.getvalue())

    def test_expired_or_malformed_deadline_fails_closed(self):
        for deadline in (0, "tomorrow", False):
            self.info["expiresAt"] = deadline
            with self.assertRaisesRegex(ValueError, "expired|invalid_service_info"):
                self.install()
        self.assertFalse(self.root.exists())

    def test_out_of_range_port_never_sends_token(self):
        with self.assertRaisesRegex(ValueError, "local_endpoint_required"):
            self.install(port=65536)
        self.service.assert_not_called()

    def test_package_drift_before_session_discovery(self):
        self.xpi.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "wrong_addon"):
            self.install()
        self.service.assert_not_called()

    def test_changed_marker_or_extension_prevents_launch(self):
        self.install("", "y", "n")
        for target in ("data/.zgcs-isolated.json", "profile/extensions/paperbridge@local.research.xpi"):
            path = self.root / target
            before = path.read_bytes()
            path.write_text('{"profileDir":"wrong"}')
            with patch.object(wizard.subprocess, "run") as execute:
                with self.assertRaisesRegex(ValueError, "invalid_install"):
                    wizard.launch(self.root)
                execute.assert_not_called()
            path.write_bytes(before)

    def test_supported_builds_match_runtime(self):
        runtime = (wizard.HERE.parent / "plugin/src/compatibility.ts").read_text()
        for version, build in wizard.BUILDS:
            self.assertIn(f"['{version}', 'Darwin', '{build}']", runtime)

    def test_invite_port_scope_and_old_session_compatibility(self):
        self.assertEqual(provision.member_port({}), 28475)
        self.assertEqual(provision.member_port({"localPort":18476}, 23456),23456)
        member = json.loads(self.session.read_bytes())
        member.update(localPort=18476,storageNamespace='test-only')
        self.session.write_text(json.dumps(member))
        self.install("", "Y", "N", port=None)
        self.assertEqual(self.config()['endpoint'],'http://127.0.0.1:18476/')
        self.service.assert_called_once_with('http://127.0.0.1:18476/',self.token)

    def test_mismatched_deployment_does_not_write_profile(self):
        member = json.loads(self.session.read_bytes())
        member.update(localPort=18476,storageNamespace='wrong-space')
        self.session.write_text(json.dumps(member))
        with self.assertRaisesRegex(ValueError,"deployment_mismatch"):
            self.install(port=None)
        self.assertFalse(self.root.exists())

    def test_bad_port_never_sends_session(self):
        for bad in (False,0,-1,65536,'1234',None):
            member = json.loads(self.session.read_bytes())
            member.update(localPort=bad)
            self.session.write_text(json.dumps(member))
            with self.assertRaisesRegex(ValueError,"local_endpoint_required"):
                self.install(port=None)
        self.service.assert_not_called()

    def invitation(self):
        import base64
        import time
        self.session = self.bundle / "sample.paperbridge"
        invitation = dict(kind="paperbridge-invite-v1",inviteId="a"*36,
                          host="8.8.8.8",sshUser="fixture_user",sshPort=22,remotePort=18001,localPort=18002,
                          hostKey="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI"+"X"*43,
                          storageNamespace="test-only",userId="1",groupId="123",write=True,
                          deadline=int(time.time()*1000)+60000,code="a"*64,
                          joinKey=base64.b64encode(b"-----BEGIN OPENSSH "+b"PRIVATE KEY-----\n"+b"!"*256).decode())
        provision.private_json(self.session,invitation)
        return invitation

    def test_invite_rejects_expired_unsafe_addresses_and_missing_fields_before_connection(self):
        import member_setup as member
        invitation = self.invitation()
        with patch.object(member, "activate") as activate:
            self.install(check=True)
            with self.assertRaisesRegex(ValueError, "cancelled"):
                self.install("", "")
            for changes in [dict(deadline=0), dict(host="127.0.0.1"),dict(sshPort=True),
                            dict(host="-p22"),dict(sshUser="root"),dict(sshUser="-oBad"),dict(sshUser="one two"),dict(hostKey="wrong"),dict(extra="anything")]:
                self.session.write_text(json.dumps({**invitation,**changes}))
                with self.assertRaisesRegex(ValueError,"invite_expired|bad_invitation"):
                    self.install(check=True)
            activate.assert_not_called()
            self.assertFalse(self.root.exists())
            self.service.assert_not_called()

    def test_invite_only_persists_device_material_and_pinned_host(self):
        import member_setup as member
        invite = self.invitation()
        def activate(d, data):
            self.assertEqual(data, invite)
            member.private_bytes(d/"known_hosts",("paperbridge-member "+invite["hostKey"]+"\n").encode())
            member.private_bytes(d/"device",b"device fixture")
            self.info.update(maxBytes=104857600,expiresAt=invite["deadline"])
            return dict(token=self.token,userId='1',storageNamespace="test-only",localPort=18002),self.info,104857600
        with patch.object(member, "activate", side_effect=activate):
            self.install("", "Y", "N")
        config = self.config()
        self.assertEqual(config["relay"]["sshUser"],"fixture_user")
        self.assertEqual(member.arguments(config["relay"],"device")[-1],"fixture_user@"+invite["host"])
        self.assertEqual(config["maxBytes"],104857600)
        self.assertEqual(config["groupIds"],["123"])
        self.assertFalse(config["autoUpload"])
        self.assertNotIn(invite['code'],json.dumps(config)+self.output.getvalue())
        self.assertNotIn(invite['joinKey'],json.dumps(config)+self.output.getvalue())
        d=self.root/"profile/member-private"
        self.assertEqual(sorted(p.name for p in d.iterdir()),["device","known_hosts"])
        self.assertEqual((d/"device").stat().st_mode & 0o777,0o600)
        (d/"known_hosts").write_text("modified")
        with patch.object(member,"open_forward") as start:
            with self.assertRaisesRegex(ValueError,"invalid_install"):
                wizard.launch(self.root)
            start.assert_not_called()
