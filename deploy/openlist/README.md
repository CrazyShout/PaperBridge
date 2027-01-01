# Optional Baidu PDF reads for OpenList v4.2.9

This source overlay is for a private PaperBridge relay and an OpenList server on the same machine. Members keep their current Zotero plugin and invitation. OpenList owns the Baidu authorization, renewals, path checks, signature verification and download proxy. The relay never receives a Baidu token or a provider URL. The default installation uses unmodified OpenList.

### License

This directory, including the installer and tests, remains under the
[GNU Affero General Public License v3 or later](LICENSE). Preserve the
OpenList notices and this license when distributing the overlay or a
modified OpenList build. The root MITNC-1.0 license does not apply here.

### What changes

For a verified, immutable standalone PDF, PaperBridge supplies its manifest size to the authenticated local `/api/fs/get` request. OpenList checks the scope, then asks Baidu for metadata and a download link using one exact path. The [Baidu metadata API](https://yun.baidu.com/union/doc/基础网盘服务/获取文件信息/查询文件信息/) accepts the path array as a form field. The driver still uses the [official download flow](https://yun.baidu.com/union/doc/基础网盘服务/下载/) and follows the first redirect explicitly. The signed `/p` endpoint streams bytes to the relay. The relay checks length, PDF type, SHA-256 and current Zotero access before completing delivery.

The overlay accepts only local, non-guest requests with global signing enabled. The request path must equal the authorized path. Only the selected mount, namespace and group may use the shortcut. It recognizes an attachment key, a UUID and the literal leaf `op.pdf`. Writes, existence probes, uploads, pack indexes, snapshots, images and unbound reads keep their normal logic. A directory cache hit can already provide the object. A missing path hint for a signed proxy request falls back to the ordinary driver. A metadata refusal, rate limit, incorrect file, malformed link or digest mismatch must never create or publish an entry. Existing token expiry codes go back to OpenList's own driver. An unsupported method or a valid metadata record without a link can use the original lookup.

### Build and review

Use a fresh, disposable copy of [OpenList commit 0497ee8](https://github.com/OpenListTeam/OpenList/tree/0497ee853853eff5fc0ada9f21684a990887de83) with LF line endings. The installer checks the source digest of every file it edits and refuses existing additions. It writes only to the supplied source tree. Run it once. A second run is expected to refuse the changed tree.

```sh
git clone --branch v4.2.9 --depth 1 https://github.com/OpenListTeam/OpenList.git OpenList-pb
test "$(git -C OpenList-pb rev-parse HEAD)" = 0497ee853853eff5fc0ada9f21684a990887de83
python3 deploy/openlist/install.py OpenList-pb
cd OpenList-pb
git diff --stat
git status --short
go test -mod=readonly -tags=jsoniter ./drivers/baidu_netdisk ./internal/net ./internal/op ./internal/model ./server/common ./server/handles
go test -mod=readonly -tags=jsoniter -race -run '^TestPaperBridge' ./drivers/baidu_netdisk ./internal/net ./internal/op ./server/common
```

Build on a development machine. Follow the upstream build process to supply the matching web frontend in `public/dist` before building a server with a UI. The upstream source archive contains only a placeholder there. A backend-only compilation check for Linux x86-64 is

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -mod=readonly -tags=jsoniter -trimpath -ldflags='-s -w' -o openlist-pb .
```

Keep the upstream license, attribution, private source changes and corresponding source available as appropriate. This repository includes no prebuilt OpenList executable, operator credentials or real configuration. Re-review the code on another upstream revision.

### Opt in on an isolated service

1. Back up the existing executable, service configuration and database. Keep a single owner of token renewal. Do not run cloned production credentials in a second server.
2. Use a loopback-only OpenList instance with the official Baidu driver, normal TLS verification, global signed downloads and Web Proxy enabled. Disable proxy range splitting, custom download proxy URLs and direct-link parameter forwarding. The optional transport is for direct internet access only. Keep it disabled if the deployment requires an outbound proxy.
3. Configure `PAPERBRIDGE_BAIDU_SCOPE=/MOUNT/NAMESPACE/GROUP_ID` for the OpenList process. Replace each placeholder with the exact existing value. Use the numeric group ID and the namespace from the private relay configuration. One scope is supported. The Baidu folder root remains part of its existing mount.
4. On an IPv4-only host, set `PAPERBRIDGE_BAIDU_IPV4_ONLY=1` for OpenList if dual-stack resolution is unreliable. Omit it to use both families. This setting affects only the scoped read transport. On a direct Linux host with IPv4-only mode enabled and multiple working system resolvers, optionally set `PAPERBRIDGE_BAIDU_FAST_DNS=1`. Each UDP exchange then waits at most 650 ms before the Go resolver applies its normal fallback policy. No name server is added. TCP fallback and shorter caller deadlines are preserved. Leave this second option unset on slow, split-DNS or single-resolver networks.
5. Restart the selected OpenList build and verify signed proxy access. Enable `"baiduExactReads": true` in the relay's private JSON with `"lowMemory": true` and a nonzero read cache or link budget. Restart the relay. No Zotero, client SSH or member configuration changes are needed.
6. With a test group, verify a cold read, a repeat hit, a permission refusal, a queued handoff and a Range restart. Confirm that the upload probe retains the original JSON shape. Compare cgroup high and OOM counters before increasing traffic. Leave verbose upstream HTTP and path logging disabled.

### Bounds and rollback

The metadata response is limited to 32 KiB. Each mount holds at most 12 pending descriptors for 30 seconds. One timer expires them during idle time. Token rotation clears pending descriptors. The provider's resolved link uses the existing OpenList link cache. The fast path adds no in-memory body cache. One short-lived DNS result can overlap a foreground metadata lookup, at most once per 45 seconds when the relay signals spare memory. All candidate addresses are checked before dialing a literal. TLS verification uses the original host name. The proxy sends only the required user agent, identity encoding and optional Range. It passes content headers to the local relay as soon as they arrive. Redirects, cookies and provider error bodies stay off this interface.

Remove the relay flag first and restart the relay. To discard existing cached links and revert completely, restore the original executable and OpenList environment, then restart that instance. No database migration or index rebuild is required. Keep the existing low-memory scheduling, live permission checks, download quotas and read verification enabled.
