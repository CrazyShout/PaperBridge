# Supported Zotero builds

PaperBridge wraps internal desktop entry points. Both the installation version range and the runtime version, OS and BuildID must match. The add-on may be disabled by Zotero before the startup diagnostic can run. A missing PaperBridge menu means protection is unavailable. Pause shared file changes and verify compatibility before continuing.

## Supported in PaperBridge 0.21.0

| Zotero | Platform | BuildID | Evidence |
| --- | --- | --- | --- |
| 10.0.11 | macOS | `20261216160235` | Native 0.21.0 shared counts, separate entry and PDF progress, transfer panel, publication history, member tables, automatic repair, cross-device downloads, installer and library isolation |
| 10.0.11 | Windows x64 | `20261216210303` | Native 0.21.0 shared counts, separate entry and PDF progress, transfer panel, publication history, member tables, automatic repair, cross-device downloads, installer and library isolation |

## Archived builds

These older builds were used for previous pilots and are outside the 0.21.0 manifest range.

| Zotero | Platform | BuildID | Evidence |
| --- | --- | --- | --- |
| 10.0.9 | macOS | `20261110213110` | 0.5.0 native 18-case run in a signed isolated copy |
| 10.0.8 | Windows x64 | `20261106171835` | Earlier authenticated 0.4.1 pilot |
| 10.0.6 | macOS | `20261007113827` | Earlier authenticated 0.4.1 pilot |
| 10.0.6 | Windows x64 | `20261007153950` | Package and adapter review. Windows updated before the authenticated pilot. |

Use the audited 10.0.11 builds for the in-place invitation flow. Earlier results cover isolated profiles only. The [official Zotero changelog](https://www.zotero.org/support/changelog) lists security fixes in 10.0.10 and 10.0.11. Avoid downgrading or disabling updates. Intermediate versions, Linux desktop and mobile clients have not been accepted. Linux is supported for the manifest service only.

## Audit a new distribution

1. Verify the official distribution source and signature. Compare its `application.ini` with the runtime BuildID. On Windows, verify both the ZIP SHA-256 and executable signature. On macOS, verify the app signature on an unmodified or metadata-clean copy.
2. Run `python3 -B scripts/audit_zotero.py LEFT RIGHT` using app directories, the app-level `omni.ja` with its adjacent `application.ini`, or the Windows x64 distribution ZIP. Use `--require-identical` for same-version Mac and Windows comparisons. The output contains hashes and changed paths, with no vendor source.
3. Inspect all changed modules and dependent call sites. Exercise group file isolation, transfer guards, annotation saves and deletion, export, parent merge, reader lifetime and shutdown. Add the exact tuple to [the allowlist](../plugin/src/compatibility.ts) and [negative and positive checks](../tests/compatibility.test.ts) only after review. Update the installation range and pinned Windows bundle together.
4. Repeat [native tests](../tests/README.md) and a separately authorized live-account trial. Module equality alone cannot demonstrate native or cloud behavior.

Across 10.0.11 for macOS and Windows, 24 of 24 inspected modules matched byte for byte. Between macOS 10.0.6 and 10.0.11, 18 matched. The six reviewed changes were in the reader, main pane, item model, PDF worker manager, API client and sync engine.

| Official distribution | SHA-256 observed in this review |
| --- | --- |
| [10.0.11 macOS DMG](https://download.zotero.org/client/release/10.0.11/Zotero-10.0.11.dmg) | `55664ccb566a649b0a8f572bd3f6aaee462c2b61c020707c370b8a6aa6181d5f` |
| [10.0.11 Windows x64 ZIP](https://download.zotero.org/client/release/10.0.11/Zotero-10.0.11_win-x64.zip) | `5b2c40f7a4ef2d7c5d922e5ad494555756c79cc29d31ad698374fb0e7e9fd728` |

These checksums identify the inspected packages. They do not replace vendor signature verification.
