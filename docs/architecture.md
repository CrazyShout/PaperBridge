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

Downloads bind the expected account, namespace and SHA-256 after a compatible handshake. The server still verifies the user's grant before storage access and rechecks live rights after full readback. Independent post-read requests can overlap under the four-request cap. Low-memory mode allows a single active download. Up to seven additional bound reads can wait for 20 seconds without reserving any file space. Overflow and older clients receive busy responses and a retry delay. A disconnected waiter releases its queue entry.

## Streaming relay

With `lowMemory` enabled, the [spool](../service/spool.mjs) reserves the declared length before accepting a new snapshot or retrieving content. Admission is serialized across uploads and downloads. Existing files count against the quota. An open download file is immediately unlinked on the private POSIX filesystem and its reservation lives until close. This keeps incomplete bytes out of named files and allows the kernel to reclaim the space on exit.

Uploads use a file stream with an explicit length. A replay checks any retained snapshot again. The service hashes the provider readback incrementally, independently of the upload response. For a download it hashes the entire object into a temporary file before a fresh membership check, then streams verified bytes to the client. The service can overlap one publication with one content download. A publication may itself include a provider readback. OpenList's own buffers and temporary files need separate capacity.

## Read and recovery

The desktop [transfer scheduler](../plugin/src/transfers.ts) reserves one read lane and one publication lane. An operation also waits for the previous operation on its exact identity. The reservation happens synchronously before the first await. Both the attachment view and reader entry checks remain in place. Profile changes wait for both lanes and block subsequent operations. The background worker still processes queued tasks sequentially. All state snapshots use a single ordered write chain and shutdown drains both lanes. Closing the plugin aborts active network requests.

The [activity display](../plugin/src/activity.ts) records only in-memory stages for current transfers and the last completed download. Progress measures bytes written by the desktop. Server-side retrieval and permission checks occur before the response body and have no byte estimate. The toolbar is independent of Zotero metadata sync.

With the optional 0.11.0 cache, the relay can retain verified bytes in unlinked temporary files. Entries use the immutable object path, SHA-256 and byte length. The server rehashes cached bytes and verifies live access on each delivery. A new publication can retain its independent cloud readback. A startup read of recent publications is optional. The cache shares the spool budget, with a separate ceiling for idle files. Authorization failures never release a file.

A missing PDF triggers a lookup on open. After reading the provider object the service verifies its size, SHA-256 and file signature, rechecks permission, then releases the bytes. The client downloads to a unique temporary file, verifies it again and moves it without overwriting an existing path. A cached open verifies local bytes and can work offline. Network authorization cannot retract an existing copy.

Metadata-only moves preserve published identity. The parent recorded at publication remains a snapshot. A changed parent on an unfinished operation requires review. A changed local file blocks editing. For recoverable differences, the plugin saves a separate conflict copy and leaves the original path untouched. Disk exhaustion and oversize files may prevent a copy. Always preserve the changed file before repair.

## Code map

- [Desktop entry point](../plugin/src/main.ts) owns the profile and transfer lifecycle. [Guards](../plugin/src/guards.ts) hold version-dependent Zotero hooks. [State](../plugin/src/state.ts), [queue](../plugin/src/queue.ts) and [status](../plugin/src/status.ts) handle validation, scheduling and member messages.
- [Transport](../plugin/src/transport.ts) bounds requests. [Files](../plugin/src/files.ts) validates local paths and hashes in 1 MiB chunks. [Shared types](../shared/model.ts) specify identities and manifests.
- [Service](../service/service.mjs) orchestrates [Zotero authorization](../service/zotero.mjs), [OpenList](../service/openlist.mjs) and [SQLite](../service/store.mjs). [Health checks](../service/status.mjs), [reference integrity](../service/integrity.mjs) and [backup](../service/backup.mjs) are separate operator paths.

The writer is deliberately single-process. The queue persists full JSON snapshots. Reading large objects still requires bounded memory on the host. No throughput or high-availability guarantee is made.
