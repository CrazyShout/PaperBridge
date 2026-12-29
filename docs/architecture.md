# How a group attachment gets to another reader

```mermaid
flowchart LR
  A["Zotero desktop A"] <-->|"Items and annotations"| Z["Zotero data sync"]
  B["Zotero desktop B"] <-->|"Items and annotations"| Z
  A <-->|"Loopback or SSH forward"| M["PaperBridge service"]
  B <-->|"Loopback or SSH forward"| M
  M -->|"Key, group and item checks"| Z
  M <-->|"Manifest and operation state"| D[("Private SQLite")]
  M <-->|"Local API and signed proxy"| O["OpenList"]
  O <-->|"Attachment bytes"| S["Dedicated storage"]
```

## Daily integration

An unbound XPI adds only an invitation menu. Import validates the signed-in account and local group before activating an Ed25519 device. The system OpenSSH client pins the host key from the private invitation. Connection setup and reconnect are owned by the XPI. The private binding resides under the profile's `paperbridge` directory and the journal uses a distinct directory under the data root.

On supported builds the file engine checks `Storage.Local.getEnabledForLibrary` for every library. PaperBridge returns false only for the invited group in the bound account. The ZFS guard handles direct transfers, while native view, reader, and note-image calls fetch verified files. Data and annotation sync stay native. Every guard delegates unrelated requests and unwinds on stop. Disabling PaperBridge leaves the global preferences intact.

## Data boundaries

| Component | Holds | Responsibility |
| --- | --- | --- |
| Native Zotero | User login, group metadata, notes, annotations, stored files | Own the original attachment key, annotation authors and positions |
| Profile plugin | Service bearer in a private config, queue, verified manifests, staging and conflicts | Verify file identity before opening or saving annotations, block destructive transformations |
| Manifest service | Encrypted dedicated API keys, session hashes, permissions, immutable publication records | Bind operations to an owner, authenticate members, independently read back files and serialize commits |
| OpenList | Server API token and provider authorization | Maintain one dedicated mount and serve a signed proxy path |
| External provider | Original Attachment bytes and object paths | Store objects independently of desktop cache directories |

Group data sync may include notes, annotations and indexed text depending on Zotero settings. Anyone with access to the service host, a complete state backup or a readable provider object may have access to sensitive data. See [security](../SECURITY.md).

## Automatic publication in daily profiles

The daily integration marks newly created local stored attachments during the native save and accepts that mark only on the corresponding committed add event. A native incoming sync queue, an existing version, a download, a modification or a different group cannot independently create an automatic task. The daily profile never uses the legacy full-library discovery scan. It journals the operation before waiting for the official record, and reuses it across restarts. Only a live writable session and a matching policy generation permit a new automatic upload. The optional policy is kept separately from the SSH binding. The group upload limit does not lower the read limit.

## Publication

1. The client binds a task to a profile, Zotero user, namespace, group and attachment key. The identity also fixes the official API origin. Local paths come from Zotero. The service never supplies a destination path.
2. The client waits until the local item is synced. It hashes the source, checks whether the service already has a manifest and asks for the current official attachment metadata. Existing official files require the agreed SHA-256. A matching manifest can be reused.
3. A private staging snapshot and one operation UUID persist across retries. The client compares snapshot and source, then checks local write permission, parent and isolation again before sending.
4. The server checks the service grant, key scope, private membership, library and file editing, attachment type and current parent. It checks the declared file signature, byte count and digest before admitting new work. Valid operations bind owner, user, key, size, digest and parent.
5. The service marks an attempted cloud write before contacting storage. It writes to an operation-specific path, independently reads the entire result and rechecks live authority before the SQLite transaction publishes one immutable revision.
6. A repeated PUT is checked against its binding and body. Existing bytes do not generate another provider write. A mismatch stops with a conflict. Interrupted candidates are kept out of ready manifests.

## Incremental publication index

Zotero owns group metadata, annotation changes, trash and deletion. PaperBridge tracks immutable publications. Within one namespace the group ID and original attachment key identify one publication. SHA-256 verifies content. Identical bytes on distinct attachments keep their respective keys. The service has no replace or delete API. A revised PDF uses a new attachment key.

A SQLite trigger appends a group sequence entry in the same transaction as the first manifest insert. Startup indexes missing rows from earlier versions. Replays, lost writes and uncommitted candidates produce no new feed entry. A cursor includes a group-specific epoch tag and sequence. An epoch change such as an offline restore causes a fresh traversal. The cursor only selects rows and never authorizes a request.

A connected service-mode client checks one group page at a time on startup, then approximately every two minutes when idle. More pages use a shorter delay. Each query uses the group and cursor. The service verifies membership and checks up to 24 candidate keys in a single [official items query](https://www.zotero.org/support/dev/web_api/v3/basics#search_parameters). Missing, deleted and unsupported records are filtered. Legacy clients receive only PDF rows. Existing local manifests remain immutable. Daily profiles retain up to 2,048 index hints. Legacy profiles retain up to 512. They never grant offline access, authorize uploads or overwrite files. Missing hints fall back to the per-item route. Direct providers use their own pins.

Downloads bind the expected account, namespace and SHA-256 after a compatible handshake. The server still verifies the user's grant before storage access and rechecks live rights after full readback. Independent post-read requests can overlap under the four-request cap. The [official API transport](../service/README.md#permission-checks-on-small-relays) reuses connections and briefly shares resolved addresses. Each release decision still uses fresh authorization, including on cache hits and after waiting in the queue. Low-memory mode allows one foreground reader. One verified PDF up to 8 MiB may finish sending after its online access check while a different bound reader starts. The relay still reads one foreground provider body at a time. The cap is eight requests including any draining response. Waiters reserve no file space. The default timeout is 20 seconds, or 180 seconds for a cached relay with the 100 MiB limit. Overflow and older clients receive busy responses and a retry delay. A disconnected waiter releases its queue entry.

### Preparing the next queued PDF

If every waiter has a verified cache candidate, a different device gets preference over another request from the last device, subject to the same bypass limits. The relay forgets the last device when the queue drains. Under [memory pressure](../service/README.md#adaptive-memory-use) the relay pauses speculative work, lowers its idle cache limit and can stop overlapping responses. Active transfers keep their descriptors. Only idle entries are evicted.

On a low-memory OpenList relay with the body cache enabled, each foreground reader can start at most one link preparation. Only one preparation runs at a time. An attempt, including a failed one, uses that waiter's opportunity. Later readers can still prepare another eligible file while the earlier waiter remains queued. Preparation requires a bound request, an exact digest and a verified standalone manifest. It skips duplicates of the active transfer, existing attempts for the same object, cached bodies and known signatures. It yields to uploads, index queries and memory pressure.

The service checks the waiting member's own access using one Zotero call at a time. The remaining three slots can serve an active reader. Authorization can start during foreground admission. If both requests need directory lookups, the foreground gets its signature first. The waiter can then locate the object and issue a signed loopback HEAD. This path opens no body and reserves no staging space. The eight-second budget includes the admission check and a handoff allowance of at most 250 ms to finish the same reader's pending lookup. A completed lookup may survive a cancelled HEAD for that reader and object only. Only a successful HEAD or verified read can populate the shared hint cache. The reader still needs a valid session, integrity checks and fresh authorization before release.

Link preparation never reserves a turn or consumes a bypass. The [bounded queue](../service/README.md#queued-pdf-downloads) favors small files and verified cache entries. After two later requests have passed a waiter, or after eight seconds in the queue, it cannot be overtaken again. If the first request is for a large cold PDF, a single 50 ms window can collect simultaneous requests before scheduling starts.

An idle startup scan can overlap the next attachment's sequential Zotero checks with the current signed HEAD when at least 48 MiB is available. OpenList requests remain serial. The service cancels this work on foreground traffic or memory pressure. Its results cannot authorize a member download.

## Streaming relay

With `lowMemory` enabled, the [spool](../service/spool.mjs) reserves the declared length before accepting a new snapshot or retrieving content. Admission is serialized across uploads and downloads. Existing files count against the quota. An open download file is immediately unlinked on the private POSIX filesystem and its reservation lives until close. This keeps incomplete bytes out of named files and allows the kernel to reclaim the space on exit.

Uploads use a file stream with an explicit length. A replay checks any retained snapshot again. The service hashes the provider readback incrementally, independently of the upload response. For ordinary downloads it hashes the object into a temporary file before a fresh membership check, then streams verified bytes to the client. The service can overlap one publication with one content download. A publication may itself include a provider readback. OpenList's own buffers and temporary files need separate capacity.

For a negotiated PDF miss the [sealed transfer](../service/sealed.mjs) overlaps the cloud read with the desktop transfer. Each request gets an independent AES-256-GCM key and IV. The sender reads only completed writes from the existing scratch descriptor, at explicit offsets, with one 128 KiB block and one outstanding encrypted write. A slow peer cannot queue a whole PDF in the relay heap. On a compatible Windows peer the service can compress the PDF stream before sealing it. The desktop holds the capped encrypted response in memory, authenticates it and bounds decompression by the original manifest. Only after verification and a live grant does the server send the final key material over the same private connection. This protects the timing of access. SSH remains necessary and both endpoints have access to plaintext. See the [wire format](../service/README.md#negotiated-pdf-downloads).

The [OpenList body reader](../service/resume.mjs) can reopen a stalled foreground PDF within a single active transfer. It measures upstream reads independently of local writes. Two slow windows can trigger a single early replacement if the projected remaining time justifies the setup cost, headroom allows it and a bounded prefix could be replayed. The offset counts bytes already consumed by the verifier, including any pending partial block. One verifier handles the original stream and validated suffixes, so the same hash, scratch descriptor and sealed sender survive recovery. No plaintext checkpoint or provider URL goes to the desktop. A new range request requires renewed access and a fresh signature. See [recovery limits](../service/README.md#recovering-a-stalled-openlist-body).

The Windows member client can negotiate a [second SSH connection](../plugin/src/paired.ts) for PDFs of 3–16 MiB when the forward is ready or opening. Cold setup starts alongside the main GET from 4 MiB, or during a slow single transfer. The relay takes an available match after checking a cache hit or at the first sealed block of a miss. A late connection never delays a single-stream response. The service [alternates blocks](../service/paired.mjs) of one sealed stream, including on verified cache hits. Both sockets use the same device grant. The queue, verified file, digest check and usage event belong to the primary request. The auxiliary listener is local to the client. No extra VPS port is opened. A failed setup falls back to the normal transport. Once a split transfer starts, loss of either stream invalidates the whole download.

On slow Windows connections one eligible device can negotiate a third pinned forward for a subsequent 4–16 MiB transfer. The extra path uses the existing payload, slot and spool reservation. The client can reuse a handshake already in progress under a live lease. It ignores very slow cache misses when deciding whether to warm this connection. A large verified hit may release clean file pages during reauthorization. The relay checks the device, live memory headroom and waiting readers again before use. Late or missing offers leave the normal paths available.

Foreground OpenList lookup, the initial proxy GET and proactive recovery of a slow body share a single replacement under the existing deadline. A received status ends header recovery for that step. A timed-out startup hint can rejoin its bounded window once at the end. Only one hint runs at a time. The [memory controller](../service/README.md#adaptive-memory-use) still cancels preparation.

The [official connection pool](../service/official-pool.mjs) multiplexes permission checks over verified HTTP/2 when available. The same four-request cap applies across reads, background work and writes. After calibration the relay can replace a single late foreground GET that still has no response headers, leaving its companion streams intact. An isolated gateway error can use the same recovery allowance after both other checks succeed. The relay verifies the local session before a replacement and honors Zotero backoff. The [operating limits](../service/README.md#permission-checks-on-small-relays) include a ten-second recovery cooldown.

When an enrolled device opens a session, key and group checks run in sequence. On an idle relay with an adaptive memory budget, one transient 500, 502 or 504 without a backoff instruction can use that recovery allowance. The device and memory budget are checked again after a short delay. Enrollment, approval, publication and administrative operations remain outside the recovery path.

## Upload history and device coverage

History pages revalidate group access and filter up to 24 publications against the visible Zotero attachment set. The author comes from the original committed operation referenced by the immutable object. A timestamp trigger runs in the same transaction for ordinary uploads and each pack member. Existing publications have no recorded timestamp. Display titles and author names resolve locally. The history request leaves the normal change cursor untouched.

After catching up, a daily member device may attach three counts to a normal index check. It counts locally present papers, indexed papers and the subset locally received through this plugin. It groups PDFs by parent, ignores deleted entries and counts standalone PDFs separately. File provenance remains in the local profile. Each server record holds only the latest totals and report time for that device. The management view requires a live administrator grant. Revoking a device clears the aggregate. Repeated transfers still count separately in the original usage totals.

## Read and recovery

The desktop [transfer scheduler](../plugin/src/transfers.ts) reserves one read lane and one publication lane. An operation also waits for the previous operation on its exact identity. The reservation happens synchronously before the first await. Both the attachment view and reader entry checks remain in place. Profile changes wait for both lanes and block subsequent operations. The background worker still processes queued tasks sequentially. All state snapshots use a single ordered write chain and shutdown drains both lanes. Closing the plugin aborts active network requests.

The [activity display](../plugin/src/activity.ts) records only in-memory stages for current transfers and the last completed download. Ordinary transfers show desktop write progress. Sealed transfers show received bytes capped at 99% until successful decryption and temporary file creation. The toolbar is independent of Zotero metadata sync.

With the optional 0.11.0 cache, the relay can retain verified bytes in unlinked temporary files. Entries use the immutable object path, SHA-256 and byte length. The server rehashes cached bytes and verifies live access on each delivery. A new publication can retain its independent cloud readback. A startup read of recent publications is optional. The cache shares the spool budget, with a separate ceiling for idle files. Authorization failures never release a file. The optional link-only pass checks recent publication records under the live sponsor grant and sends signed HEAD requests to loopback. Hints can survive a body eviction. They never authorize a download, persist to disk or change a publication. The service queues no additional body read during link preparation.

A missing PDF triggers a lookup on open. After reading the provider object the service verifies its size, SHA-256 and file signature, rechecks permission, then releases the readable content. The client downloads to a unique temporary file, verifies it again and moves it without overwriting an existing path. A cached open verifies local bytes and can work offline. Network authorization cannot retract an existing copy.

Metadata-only moves preserve published identity. The parent recorded at publication remains a snapshot. A changed parent on an unfinished operation requires review. A changed local file blocks editing. For recoverable differences, the plugin saves a separate conflict copy and leaves the original path untouched. Disk exhaustion and oversize files may prevent a copy. Always preserve the changed file before repair.

## Code map

- [Desktop entry point](../plugin/src/main.ts) owns the profile and transfer lifecycle. [Guards](../plugin/src/guards.ts) hold version-dependent Zotero hooks. [State](../plugin/src/state.ts), [queue](../plugin/src/queue.ts) and [status](../plugin/src/status.ts) handle validation, scheduling and member messages.
- [Transport](../plugin/src/transport.ts) bounds requests. [Files](../plugin/src/files.ts) validates local paths and hashes in 1 MiB chunks. [Shared types](../shared/model.ts) specify identities and manifests.
- [Service](../service/service.mjs) orchestrates [Zotero authorization](../service/zotero.mjs), [OpenList](../service/openlist.mjs) and [SQLite](../service/store.mjs). [Health checks](../service/status.mjs), [reference integrity](../service/integrity.mjs) and [backup](../service/backup.mjs) are separate operator paths.

The writer is deliberately single-process. The queue persists full JSON snapshots. Reading large objects still requires bounded memory on the host. No throughput or high-availability guarantee is made.

## Recovery when the add event was missed

On a managed daily profile, a separate reconciliation pass reads synchronized stored attachments in descending local ID order, 128 rows at a time. A completed pass is due again after 15 minutes. Startup, sync completion, policy changes and resuming transfers can request a fresh pass. Automatic checks ignore existing publication hints, received files, conflicts and existing tasks, including downloads and deliberate cancellations. Queries stay inside the bound library. The plugin does not walk the filesystem.

The writer checks the remote record for the creator, time, storage metadata, type, version and parent. The client also verifies the exact managed path before queuing at most two uploads per pass. Repairs use the existing durable queue and single-file writer. A fresh authorization and version check guards the final commit. SHA-256 verification binds each publication to the bytes staged under its own key. Normal small-file batches retain their existing path.

The management view starts with a live permission check. It shows confirmed gaps in the synchronized local inventory, without inferring a creator from parent metadata or upload history. Rows whose metadata could not be reconciled are reported separately. The server stores no inventory snapshot or reading log.
