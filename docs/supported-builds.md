# Supported Zotero builds

PaperBridge 0.22.0 targets stable Zotero desktop releases from 10.0.11 through 11.x on macOS and Windows x64. The XPI and update feed declare the same limits. A different numeric BuildID inside this range no longer requires a plugin release just to recognize the number.

## What happens on upgrade

- **Tested** means the host version, platform and BuildID match one of the native runs below.
- **Interface checks passed** means a stable build in range passed the same startup checks. This cannot detect every behavior change. Confirm service access and open a known shared attachment before relying on a new build.
- **Limited compatibility** means a required interface is unavailable. PaperBridge checks storage, library, reader, filesystem, account and window APIs before opening its state. On failure it avoids starting transfers. When Zotero can still load the plugin and its menu, use the diagnostics and update controls to recover.
- **Disabled by Zotero** means the plugin may never start. Use Tools → Plugins → Check for Updates, or install a compatible XPI over the existing copy. Keep your profile. Do not downgrade the database. When PaperBridge is inactive, Zotero follows its own storage preferences. Pause shared changes until you have verified the connection.

Zotero enforces the declared maximum in stable distributions. Follow the [official compatibility guidance](https://www.zotero.org/support/dev/zotero_11_for_developers#updating_plugin_compatibility). Before a new major, test the announced candidate and release a compatible plugin while the previous major is still in use. Never set an unlimited maximum. The connected plugin can warn when the host announces a pending update outside the range. An external installer may give no warning.

## Natively tested in PaperBridge 0.22.0

| Zotero | Platform | BuildID | Coverage |
| --- | --- | --- | --- |
| 11.0.1 | macOS | `20261230132535` | Native plugin upgrade, account recovery, member roles, library tabs and reader windows |
| 11.0.1 | Windows 11 x64 | `20261230184442` | Native plugin upgrade, account recovery, member roles, library tabs and reader windows |
| 11.0 | macOS | `20261221135807` | Package, daily workflow, role editor, library tabs, reader and group isolation |
| 11.0 | Windows 11 x64 | `20261221185920` | Package, daily workflow, role editor, library tabs, reader and group isolation |
| 10.0.11 | macOS | `20261216160235` | Native plugin upgrade, role editor, reader and group isolation |
| 10.0.11 | Windows 11 x64 | `20261216210303` | Native plugin upgrade, role editor, reader and group isolation |

See [validation scope](validation.md) for the distinction between fixtures, direct native tests and the separate two-account trial. This table covers the daily XPI. The legacy standalone Windows launcher downloads a pinned 10.0.11 executable. It is unnecessary for an existing Zotero installation.

## Archived builds

These older builds were used for previous pilots and are outside the current manifest range.

| Zotero | Platform | BuildID | Evidence |
| --- | --- | --- | --- |
| 10.0.9 | macOS | `20261110213110` | 0.5.0 native 18-case run in a signed isolated copy |
| 10.0.8 | Windows x64 | `20261106171835` | Earlier authenticated 0.4.1 pilot |
| 10.0.6 | macOS | `20261007113827` | Earlier authenticated 0.4.1 pilot |
| 10.0.6 | Windows x64 | `20261007153950` | Package and adapter review. Windows updated before the authenticated pilot. |

Earlier results only cover isolated profiles. Beta, development, Linux desktop and mobile clients are outside this support scope. Linux is supported for the manifest service.

## Audit a new distribution

1. Verify the official distribution source and signature. Compare its `application.ini` with the runtime BuildID. On Windows, verify both the ZIP SHA-256 and executable signature. On macOS, verify the app signature on an unmodified or metadata-clean copy.
2. Run `python3 -B scripts/audit_zotero.py LEFT RIGHT` using app directories, the app-level `omni.ja` with its adjacent `application.ini`, or the Windows x64 distribution ZIP. Use `--require-identical` for same-version Mac and Windows comparisons. The output contains hashes and changed paths, with no vendor source.
3. Inspect changed modules and dependent call sites. Exercise group file isolation, transfer guards, annotation saves and deletion, export, parent merge, multiple library tabs, reader lifetime and shutdown.
4. Repeat [native tests](../tests/README.md) and an authorized live-account trial. Include a previously disabled XPI, one permitted update, one out-of-range offer and a digest mismatch. Verify that the original approval, queues and local files survive a restart. Record the exact tuple in the [test matrix](../plugin/src/compatibility.ts) and [regressions](../tests/compatibility.test.ts) only after review.
5. For a new major, align the XPI, generated feed, runtime range, release verifier and tests after native review. Release before the host ships when possible. Verify the public feed from the oldest supported host as well as the new one.

All 24 inspected modules matched across the two platforms for each of 11.0 and 11.0.1. From macOS 10.0.11 to 11.0.1, 18 of those modules changed. From 11.0 to 11.0.1 only `xpcom/attachments.js`, `zoteroPane.js` and `zoteroPane.xhtml` changed.

Across 10.0.11 for macOS and Windows, 24 of 24 inspected modules matched byte for byte. Between macOS 10.0.6 and 10.0.11, 18 matched. The six reviewed changes were in the reader, main pane, item model, PDF worker manager, API client and sync engine.

| Official distribution | SHA-256 observed in this review |
| --- | --- |
| [11.0.1 macOS DMG](https://download.zotero.org/client/release/11.0.1/Zotero-11.0.1.dmg) | `defcef3294f252205126d68114362404bcfa882cf9ffa81b5cc23578af8c1487` |
| [11.0.1 Windows x64 ZIP](https://download.zotero.org/client/release/11.0.1/Zotero-11.0.1_win-x64.zip) | `ef7195ad2503715447a8cc5514c4c4d710b5fb9d2b1b02d490ffcb82b964734a` |
| [11.0 macOS DMG](https://download.zotero.org/client/release/11.0/Zotero-11.0.dmg) | `5f9adda3cbaa0685713d7408a03328aa5395b6e61e4dfa7c0553e82764574b22` |
| [11.0 Windows x64 ZIP](https://download.zotero.org/client/release/11.0/Zotero-11.0_win-x64.zip) | `29d1c72b258d757e64a30f6c7efe166a8b923928c8c4d6be3e4cd2b637bd247c` |
| [10.0.11 macOS DMG](https://download.zotero.org/client/release/10.0.11/Zotero-10.0.11.dmg) | `55664ccb566a649b0a8f572bd3f6aaee462c2b61c020707c370b8a6aa6181d5f` |
| [10.0.11 Windows x64 ZIP](https://download.zotero.org/client/release/10.0.11/Zotero-10.0.11_win-x64.zip) | `5b2c40f7a4ef2d7c5d922e5ad494555756c79cc29d31ad698374fb0e7e9fd728` |

These checksums identify the inspected packages. They do not replace vendor signature verification.
