# Reproducing the validation

Use a clean checkout or extracted source with `npm ci --ignore-scripts` and `npm run check`. The automated suite uses temporary files, SQLite, loopback listeners and simulated upstream dependencies. It runs without Zotero credentials or a provider account. See the [results and limits](../docs/validation.md).

## Zotero account recovery

Run `node --test service/test/membership.test.mjs service/test/zotero-identity.test.mjs` and `node --experimental-transform-types --test tests/account-login.test.ts tests/invitation.test.ts tests/bootstrap.test.mjs`. These fixtures use a local SQLite relay and simulated browser, OAuth, storage and SSH transport. The authorized-keys helper reads the real fixture database. Tests exercise lost responses, account and device scope, client version changes, refusal after revocation, service rollback and read-only permissions.

The native daily fixture uses the real loopback callback and OpenSSH key generator. It simulates browser launch, upstream identity and SSH transport, and verifies rejection, mid-flow account switches and a successful local binding. Use port 43119 only while free. Browser consent, provider acceptance, live account migration and public routing require a separate [operator trial](../docs/operations.md#account-recovery-in-0220).

## Missed attachment uploads

Run `node --experimental-transform-types --test tests/gaps.test.mjs tests/controller.test.ts tests/transport.test.mjs` and `node --test service/test/membership.test.mjs`. The SQLite fixture checks paging across 2,048 records and deletion between pages. The controller and service tests cover retries, role changes, cross-account safety and commit-time checks. The native daily test creates two same-name PDFs with distinct keys and suppresses one add notification. The separate [live checklist](../docs/validation.md#missing-uploads-in-0200) requires an isolated group and authorized test accounts.

## Startup checks and reminders

Run `node --experimental-transform-types --test tests/update-health.test.mjs tests/transport.test.mjs` and `node --test service/test/membership.test.mjs` for synthetic timing, opt-out, error, access and targeted delivery cases. The native daily fixture checks the details view, unreported versions, failure descriptions, reminder confirmation, bad package rejection and repeated clicks. Refer to [the real-device checklist](../docs/validation.md#update-checks-in-0192) for network and restart coverage.

## Native plugin updates

On macOS with Python 3.9+, OpenSSL 3+ and a trusted copy of Zotero, run `npm run build` followed by `python3 -B scripts/native_update.py --executable PATH_TO_ZOTERO_BINARY --previous PATH_TO_TRUSTED_OLDER_XPI`. Use only trusted packages. The test uses a signed-out temporary profile per case, a local HTTPS server and an ephemeral test CA inside that profile. It changes only the old fixture's update URL and serves the actual candidate XPI unchanged. An observer verifies host rejection of an incompatible release, hash rejection and native background installation. It also checks a synthetic personal attachment, a profile marker and the group sync preference. Append `--published` after publication to verify the GitHub channel and check that the installed version is not offered again. An unmodified 0.12.0 cannot update itself from its placeholder URL.

For a host upgrade, use the last public XPI with the old maximum and verify that the initial state is application-disabled on Zotero 11. A user-disabled plugin is an invalid fixture. Require native update security, the expected version, exact installed bytes, unchanged profile sentinel and personal file, and a working menu. No compatible upgrade should be offered after installation. Keep the real XPI unchanged for the live feed test.

## In-place group routing

Run `npm run build`, then `python3 -B scripts/native_daily.py --executable PATH_TO_ZOTERO_BINARY` on macOS or Windows. Use a trusted, supported executable. The runner starts a disposable headless profile and replaces only the test XPI's bootstrap. It checks compiled plugin behavior with two synthetic groups and a personal library. It exercises native device key generation without connecting to a server. On Zotero 11, check the active second library tab and independent reader window with the daily and smoke tests. Both host generations exercise a simulated future build, a missing storage hook and a recovery menu. Test real enrollment and live cloud transfers separately.

## Native desktop

Only use a trusted, reviewed Zotero binary and a new private scratch area. Close any other instances of the same test application. Never supply real accounts to these drivers. On macOS use an isolated copy of an audited Zotero app.

```sh
umask 077
scratch=$(mktemp -d)
exe="/absolute/path/to/Zotero.app/Contents/MacOS/zotero"
python3 -B scripts/native_smoke.py --executable "$exe" --scratch "$scratch"
python3 -B scripts/native_smoke.py --executable "$exe" --scratch "$scratch" --lifecycle
```

The first command creates a signed-out profile and private fixture server. It checks that the release `plugin.js`, icon and manifest are byte-identical in the test XPI. Only the bootstrap and test driver differ. The add-on sees a synthetic user object and an isolated synthetic group. Native Zotero remains signed out. Cases exercise the reader, annotations, conflict protection, session rotation and PDF transport.

The second command uses an unchanged production XPI and an independent observer add-on. No plugin configuration is supplied. Three launches confirm the unconfigured profile is inert, the native preference stays at its test value, and the original control PDF is still present after disable and uninstall. The scripts retain their scratch directories for local diagnosis.

## Automatic recovery after a desktop restart

With the same isolated prerequisites, run `python3 -B scripts/native_restart.py --executable "$exe" --scratch "$scratch"`. To launch a Windows executable from WSL, add `--wsl --server-scratch /path/on/linux` and supply a private Windows-mounted scratch path for the profile. The test prepares a synthetic attachment and parent, stops the test service and invokes a native open. After restarting Zotero it waits for another offline retry before restoring the same service. The second process never invokes a manual retry or selects the group. Both the operation and final digest must match.

## Eight-client Linux capacity exercise

Use a dedicated non-root systemd service with its own cgroup v2 memory controller and a private empty scratch directory. This generates synthetic data and starts a local-only OpenList driver, a separate relay, and eight HTTP clients. Use reviewed absolute paths, an account with permission to run the tools and a scratch directory owned by that account. Budget at least 1.1 GiB free plus headroom. This can saturate CPU and generate page reclaim. Run on an idle test host.

```sh
systemd-run --wait --pipe --collect -p User=paperbridge-test \
  -p MemoryHigh=240M -p MemoryMax=304M -p MemorySwapMax=0 \
  -p CPUQuota=65% -p TasksMax=88 -p RuntimeMaxSec=480 \
  /usr/bin/python3 -I -B /path/to/PaperBridge/scripts/capacity.py \
  --scratch /private/scratch --node /path/to/node --openlist /path/to/openlist
```

The runner verifies the eight separate sessions, stream digests, final SQLite state and empty named staging area, then removes only its successful temporary fixture. Failed runs may leave private test files for diagnosis. Sampled cgroup values include test clients, two services and file cache. Compare event deltas as well as sampled peaks. The mock authority does not measure network or Zotero rate limits. The original pilot used deployment-specific paths and the same four workloads.

## OpenList Local driver

Supply an independently verified OpenList v4.2.9 or v4.2.10 executable. The test uses a fresh temporary root and checks the generated empty fixture storage before any mount is created. A test-only local responder isolates optional download-tool probes from unrelated apps. The service uses an actual OpenList process, a disposable static token and a temporary Local mount. Upstream Zotero membership is simulated.

```sh
python3 -B scripts/openlist_smoke.py --executable /absolute/path/to/openlist --scratch "$scratch"
```

Prefix this command with `PAPERBRIDGE_TEST_LOW_MEMORY=1` to exercise the streaming relay at a 32 MiB file limit and a shared 128 MiB quota. It checks four verified reads in the first phase and two in the second.

Set both `PAPERBRIDGE_TEST_LOW_MEMORY=1` and `PAPERBRIDGE_TEST_100=1` to stream a 100 MiB synthetic PDF through a 256 MiB shared staging budget. This also checks that a 100 MiB plus one byte declared length returns HTTP 413 before the body is sent.

Check both `new.json` and `restart.json` in the unique run directory. The two payloads must match exactly after reads. The restart phase must issue no additional provider PUT. The fixture retains private database files and synthetic tokens. Do not publish its contents or reuse its token in a live profile.

## Paired native Mac and Windows

Use the same XPI SHA-256 and checkout on both hosts. The Windows machine needs a native x64 Zotero executable and a WSL session capable of launching it on an interactive desktop. The WSL service and OpenList scratch directory must be on the Linux filesystem. Windows profile scratch must be under a dedicated, private local Windows directory accessible from WSL.

1. On WSL, choose a fresh private scratch path and start an isolated OpenList-backed pair. The temporary folder name must be `paperbridge-pair-` followed by lowercase hex. Keep this process in the foreground.

```sh
umask 077
scratch=$(mktemp -d)
pair="$scratch/paperbridge-pair-$(python3 -c 'import secrets; print(secrets.token_hex(8))')"
mkdir "$pair"
printf '%s\n' "$pair"
python3 -B scripts/openlist_smoke.py --executable /absolute/path/to/openlist \
  --scratch "$scratch" --pair-root "$pair"
```

2. The server prints `ready PORT` and creates `A.json` and `B.json`. These test sessions work only on this server. Copy just A's fixture session to the Mac via a trusted private channel. Forward one Mac loopback port to the printed WSL port. Windows uses the WSL port via localhost. Reuse no existing profile.
3. Run the B and A commands close together, in separate terminals. Replace all placeholders. The peers have a limited wait for each other's publication.

```sh
# WSL shell with direct Windows executable access
python3 -B scripts/native_pair.py peer --role B --wsl --session "$pair/B.json" \
  --scratch /mnt/c/path/to/private-scratch --executable /mnt/c/path/to/zotero.exe

# macOS, using the forwarded port
python3 -B scripts/native_pair.py peer --role A --session /private/path/A.json \
  --port LOCAL_PORT --scratch "$scratch" --executable "$exe"
```

4. Each peer prints a report path. Transfer the two synthetic reports and the server's `events.jsonl` privately to one machine and run the verifier. End the test server with Ctrl+C and close only its dedicated SSH forward. Confirm that no test process still owns the scratch directory.

```sh
python3 -B scripts/native_pair.py verify --mac MAC_REPORT --windows WINDOWS_REPORT --events EVENTS_FILE
```

Expect two provider writes, two verification reads, two peer downloads and no duplicate transfers. The test constructs matching local attachment keys at both ends and triggers an item notification for automatic upload. It does not simulate Zotero's complete official sync engine. A live-account exercise is a separate milestone.

For a quick in-memory variant start `node tests/native-pair.mjs "$pair"` in a fresh directory instead of starting OpenList. The checks and native peers remain the same.
