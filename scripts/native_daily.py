"""Native daily integration checks. No account, private invite, or service required."""
import argparse
import base64
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

REPO = Path(__file__).resolve().parents[1]


def run(executable, root):
    profile = root / "profile"
    extensions = profile / "extensions"
    extensions.mkdir(parents=True)
    (root / "data").mkdir()
    (root / "fixture-only").touch()
    shutil.copyfile(REPO / "tests/fixtures/plain.pdf", root / "sample.pdf")
    (root / "sample.html").write_text("<!doctype html><html><body>PaperBridge fixture</body></html>")
    (root / "sample.png").write_bytes(base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
    ))
    version = json.loads((REPO / "plugin/manifest.json").read_bytes())["version"]
    xpi = REPO / "dist" / ("PaperBridge-" + version + ".xpi")
    test_xpi = extensions / "paperbridge@local.research.xpi"
    with zipfile.ZipFile(xpi) as src, zipfile.ZipFile(test_xpi, "w", zipfile.ZIP_DEFLATED) as dst:
        for name in src.namelist():
            data = (REPO / "tests/native-daily.js").read_bytes() if name == "bootstrap.js" else src.read(name)
            dst.writestr(name, data)
    with zipfile.ZipFile(xpi) as src, zipfile.ZipFile(test_xpi) as dst:
        if src.read("plugin.js") != dst.read("plugin.js"):
            raise RuntimeError("Bundled plugin changed")
    prefs = {
        "extensions.zotero.useDataDir": True, "extensions.zotero.dataDir": str(root / "data"),
        "extensions.zotero.httpServer.enabled": False, "extensions.zotero.sync.storage.groups.enabled": True,
        "extensions.zotero.sync.autoSync": False, "extensions.zotero.automaticScraperUpdates": False,
        "extensions.zotero.sync.reminder.setUp.enabled": False, "extensions.zotero.firstRun2": False,
        "extensions.zoteroMacWordIntegration.skipInstallation": True,
        "extensions.zoteroWinWordIntegration.skipInstallation": True,
        "extensions.zoteroOpenOfficeIntegration.skipInstallation": True,
        "extensions.autoDisableScopes": 0, "extensions.startupScanScopes": 1,
    }
    (profile / "user.js").write_text("".join(
        "user_pref(" + json.dumps(k) + ", " + json.dumps(v) + ");\n" for k, v in prefs.items()))
    subprocess.run([str(executable), "-headless", "-no-remote", "-profile", str(profile)],
                   cwd=executable.parent, capture_output=True, check=True, timeout=90)
    report = json.loads((root / "native.json").read_bytes())
    print(json.dumps(report))
    expected = {"account-choice-before-contact", "account-recovery-visible", "native-identity-only", "native-wrong-callback-denied",
                "owner-role-options", "role-cancel-no-write", "role-editor-promoted", "role-editor-demoted",
                "role-before-first-connection","role-restored-code-required","role-no-self-promotion","alignment-role-editor",
                "owner-device-confirmation", "admin-code-required", "admin-code-cancelled", "admin-confirmed-once",
                "ordinary-member-no-admin-code", "eligible-device-no-admin", "eligible-device-code-private", "read-only-no-admin-code",
                "native-callback-private", "native-identity-fail-closed", "native-callback-closed",
                "native-recovery-no-application", "account-and-device-distinct", "account-actions-cancel",
                "prior-pending-recovery", "native-recovered-device-attached", "native-switched-during-identity",
                "later-build-onboarding", "missing-hook-detected", "recovery-ui-only", "recovery-cleanup",
                "later-build-resumes-binding", "later-build-preserves-journal", "later-build-shutdown",
                "status-member-no-admin", "status-technical-details", "status-cleared-on-account-change",
                "status-exact-filename-without-query", "setup-layout-transfers", "status-role-rechecked",
                "status-opens-live-gap", "status-cleared-after-resolution", "status-opens-approved",
                "device-column-alignment", "narrow-visible-metric-labels", "publication-columns",
                "summary-no-private-contact", "disclosure-restores-contact", "gap-file-identity", "gap-help-local",
                "forced-dialog", "alignment-release", "dismissal-cannot-resume",
                "owner-rejects-corrupt-xpi", "owner-schedules-version", "owner-rollback-without-github",
                "directory-number-collapsed", "directory-expanded", "directory-toggle-local",
                "directory-current-independent", "alignment-directory-multiple",
                "initial-pdf-uploaded", "missed-add-same-name", "admin-access-restored", "admin-can-inspect-gaps", "gap-creator-and-filename",
                "alignment-unpublished", "gap-view-no-write", "automatic-repair", "no-deleted-sibling-reuse",
                "no-duplicate-repair", "resolved-gap-disappears",
                "update-check-and-failure", "update-privacy", "update-old-fallback", "alignment-update-status",
                "reminder-cancel", "reminder-rejects-unverified-package", "reminder-one-device-only",
                "directory-refresh-by-device", "independent-details-and-roles", "details-no-write",
                "release-requirement", "optional-no-forced-dialog", "earlier-wrapper-restored"}
    if report.get("version", "").startswith("11."):
        expected |= {"second-library-loaded", "second-library-selected", "publish-only-active-library",
                     "first-library-still-private", "one-menu-per-window"}
    if (report.get("result") != "pass" or len(report.get("checks", [])) < 167 or
            not expected.issubset(report["checks"])):
        raise RuntimeError("Incomplete native checks")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--executable", type=Path, required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="paperbridge-daily-") as scratch:
        run(args.executable.resolve(strict=True), Path(scratch).resolve())
