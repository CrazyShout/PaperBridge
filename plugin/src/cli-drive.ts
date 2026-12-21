// Opt-in pilot. Run only the pinned upstream binary, with a private local config.
// rclone owns OAuth and refresh. Never load its credential file in the extension.
import { OneDrive } from './onedrive.ts';
import { GateError, sameContent, type Identity, type Manifest } from '../../shared/model.ts';
import { Files } from './files.ts';

const executables = {
  Darwin: ['rclone', '51a57a38e5f45fab1ab3e0b90f97674b3d66180719bc89018ace9b99d78761f5'],
  WINNT: ['rclone.exe', 'a85e45ea173c71fba29698c784a2af6173a3baafc522e67b409c3de6c4ad80c7'],
};
const folderID = /^[a-zA-Z0-9!._-]{1,256}#[a-zA-Z0-9!._-]{1,256}$/;
const flags = [
  '--retries',
  '1',
  '--low-level-retries',
  '2',
  '--contimeout',
  '15s',
  '--timeout',
  '60s',
  '--log-level',
  'ERROR',
];
const listing = ['--no-mimetype', '--no-modtime'];
export class CLIDrive extends OneDrive {
  private jobs = new Set<any>();
  private aborted = 0;
  operations = 0;
  // A normalized OneDrive ID includes both drive and item. Bind data operations
  // to the item ID so a replacement folder with the same name cannot redirect them.
  private bound(verb: string, ...args: string[]) {
    const id = this.config.oneDrive!.cliFolder;
    if (!id || !folderID.test(id)) throw new GateError('invalid_config');
    return [verb, '--onedrive-root-folder-id', id, ...args];
  }
  private async run(
    args: string[],
    maximum = 65536,
    bytes?: (chunk: Uint8Array) => Promise<void>,
    guard?: () => void,
  ) {
    this.live();
    const gen = this.aborted;
    const { PathUtils: p, IOUtils: io, Services: s, Zotero: z, ChromeUtils } = this.h;
    const platform = s.appinfo.OS as keyof typeof executables;
    if (!Object.hasOwn(executables, platform)) throw new GateError('invalid_config');
    const [binary, digest] = executables[platform];
    const dir = p.join(z.Profile.dir, 'paperbridge-tools');
    const command = p.join(dir, binary),
      cfg = p.join(dir, 'pb.conf');
    const f = new Files(this.h, this.config.maxBytes);
    for (const name of [command, cfg]) {
      await f.noLinks(name, z.Profile.dir);
      if (!(await io.exists(name)) || (await io.stat(name)).type !== 'regular')
        throw new GateError('drive_unbound');
    }
    if ((await io.computeHexDigest(command, 'sha256')) !== digest) throw new GateError('invalid_config');
    const { Subprocess } = ChromeUtils.importESModule('resource://gre/modules/Subprocess.sys.mjs');
    const environment = Object.fromEntries(
      Object.entries(Subprocess.getEnvironment()).filter(([k]) =>
        /^(SystemRoot|windir|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|https_proxy|http_proxy|no_proxy|lang)$/i.test(
          k,
        ),
      ),
    );
    const check = () => {
      if (gen !== this.aborted) throw new GateError('plugin_stopped');
      this.live();
      guard?.();
    };
    check();
    const proc = await Subprocess.call({
      command,
      arguments: ['--config', cfg, ...flags, ...args],
      environment,
      stderr: 'pipe',
      workdir: dir,
    }).catch(() => {
      throw new GateError('drive_unavailable');
    });
    this.operations++;
    this.jobs.add(proc);
    const timer = this.h.setTimeout(() => {
      void proc.kill().catch(() => {});
    }, 120000);
    let total = 0,
      value = '',
      failure = '';
    const decoder = new TextDecoder();
    try {
      check();
      await proc.stdin.close();
      const [result] = await Promise.all([
        proc.wait(),
        (async () => {
          for (;;) {
            const data = new Uint8Array(await proc.stdout.read());
            if (!data.byteLength) break;
            check();
            total += data.byteLength;
            if (total > maximum) throw new GateError('invalid_size');
            if (bytes) await bytes(data);
            else value += decoder.decode(data, { stream: true });
          }
        })(),
        (async () => {
          // Never log or return raw rclone diagnostics (URLs and filenames).
          const decoder = new TextDecoder();
          for (;;) {
            const data = await proc.stderr.read();
            if (!data.byteLength) break;
            failure = (failure + decoder.decode(data, { stream: true })).slice(-4096);
          }
        })(),
      ]);
      check();
      if (result.exitCode === 6 && args[0] === 'copyto') throw new GateError('content_conflict');
      if (result.exitCode === 3 || result.exitCode === 4) {
        this.session = undefined;
        throw new GateError('drive_missing');
      }
      if (result.exitCode !== 0) {
        if (/invalid_grant|InvalidAuthenticationToken|401 Unauthorized/i.test(failure)) {
          this.session = undefined;
          throw new GateError('needs_auth');
        }
        if (/accessDenied|403 Forbidden/i.test(failure)) throw new GateError('permission_denied');
        if (/quotaLimitReached|507 Insufficient Storage/i.test(failure)) throw new GateError('drive_full');
        if (/429 Too Many Requests/i.test(failure)) throw new GateError('service_busy');
        throw new GateError('drive_unavailable');
      }
      return value + decoder.decode();
    } catch (error) {
      await proc.kill().catch(() => {});
      if (error instanceof GateError) throw error;
      throw new GateError('drive_unavailable');
    } finally {
      this.h.clearTimeout(timer);
      this.jobs.delete(proc);
    }
  }
  private async info(args: string[]) {
    const raw = await this.run(args);
    try {
      return JSON.parse(raw);
    } catch {
      throw new GateError('invalid_metadata');
    }
  }
  override async validateConnection(force = false) {
    this.live();
    if (!force && this.session) return;
    this.session = undefined;
    const d = this.config.oneDrive!;
    const id = d.cliFolder;
    if (d.clientId || d.tenant !== 'consumers' || !id || !folderID.test(id))
      throw new GateError('invalid_config');
    const list = await this.info(['listremotes', '--json']);
    if (
      !Array.isArray(list) ||
      list.length !== 1 ||
      list[0]?.name !== 'pb' ||
      list[0]?.type !== 'onedrive' ||
      list[0].source !== 'file'
    )
      throw new GateError('invalid_config');
    await this.checkDir();
    this.session = { groups: [], maxBytes: this.config.maxBytes };
  }
  private async checkDir() {
    const rows = await this.info([
      'lsjson',
      'pb:',
      '--dirs-only',
      '--include',
      '/' + this.folderName + '/',
      ...listing,
    ]);
    const match =
      Array.isArray(rows) &&
      rows.filter((x) => x.IsDir && x.Path === this.folderName && x.Name === this.folderName);
    if (!match || match.length !== 1 || match[0].ID !== this.config.oneDrive!.cliFolder) {
      this.session = undefined;
      throw new GateError('drive_folder');
    }
  }
  override async manifest(i: Identity) {
    const m = this.expected(i);
    await this.validateConnection();
    const leaf = this.leaf(i);
    const list = await this.info(this.bound('lsjson', 'pb:', '--include', '/' + leaf, ...listing));
    if (!Array.isArray(list)) throw new GateError('invalid_metadata');
    if (!list.length) throw new GateError('not_published');
    if (
      list.length !== 1 ||
      list[0]?.Name !== leaf ||
      list[0]?.Path !== leaf ||
      list[0]?.IsDir !== false ||
      list[0]?.Size !== m.sizeBytes
    )
      throw new GateError('content_conflict');
    return m;
  }
  protected override async receive(i: Identity, m: Manifest, target: string, progress?: (p: number) => void) {
    if (!sameContent(this.expected(i), m)) throw new GateError('content_conflict');
    await this.validateConnection();
    const { IOUtils: io } = this.h;
    await io.write(target, new Uint8Array(), { mode: 'create' });
    let size = 0,
      last = -5,
      chunks: Uint8Array[] = [],
      pending = 0;
    const flush = async () => {
      const all = new Uint8Array(pending);
      let start = 0;
      for (const chunk of chunks) {
        all.set(chunk, start);
        start += chunk.byteLength;
      }
      if (pending) await io.write(target, all, { mode: 'append' });
      chunks = [];
      pending = 0;
    };
    await this.run(
      this.bound('cat', 'pb:' + this.leaf(i), '--count', String(m.sizeBytes + 1)),
      m.sizeBytes,
      async (data) => {
        chunks.push(data);
        pending += data.byteLength;
        size += data.byteLength;
        if (pending >= 524288) await flush();
        const pct = Math.floor((size * 100) / m.sizeBytes);
        if (pct >= last + 5 || pct === 100) {
          progress?.(pct);
          last = pct;
        }
      },
    );
    if (size !== m.sizeBytes) throw new GateError('incomplete_download');
    await flush();
  }
  override async publish(i: Identity, path: string, m: Manifest, _op: string, guard?: () => void) {
    const pin = this.expected(i);
    if (!sameContent(pin, m) || pin.parentItemKey !== m.parentItemKey)
      throw new GateError('content_conflict');
    const files = new Files(this.h, this.config.maxBytes);
    await files.noLinks(path, this.h.PathUtils.join(this.config.dataDir, 'group-cloud-sync', 'staging'));
    if (!sameContent(await files.digest(path), pin)) throw new GateError('source_changing');
    await this.validateConnection();
    await this.run(
      this.bound(
        'copyto',
        '--immutable',
        '--checksum',
        '--no-traverse',
        '--no-update-modtime',
        '--multi-thread-streams',
        '0',
        path,
        'pb:' + this.leaf(i),
      ),
      65536,
      undefined,
      guard,
    );
    guard?.();
    await this.verifyRemote(i, pin);
    guard?.();
    this.counters.uploaded++;
    return pin;
  }
  override abortActive() {
    this.aborted++;
    for (const job of this.jobs) void job.kill().catch(() => {});
    super.abortActive();
  }
}
