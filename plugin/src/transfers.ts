// One read and one publication may overlap. Both reserve their attachment
// synchronously, so a later operation can never overtake one on the same PDF.
export class Transfers {
  private read: Promise<void> = Promise.resolve();
  private write: Promise<void> = Promise.resolve();
  private byKey = new Map<string, Promise<void>>();

  get busy() { return this.byKey.size>0; }

  run<T>(lane: 'read' | 'write', key: string, fn: () => Promise<T>): Promise<T> {
    return this.reserve(lane, [key], fn);
  }

  runMany<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
    return this.reserve('write', keys, fn);
  }

  private reserve<T>(lane: 'read' | 'write', keys: string[], fn: () => Promise<T>): Promise<T> {
    const result = Promise.all([this[lane], ...keys.map(k => this.byKey.get(k))]).then(fn);
    const done = result.then(
      () => {},
      () => {},
    );
    this[lane] = done;
    for (const key of keys) this.byKey.set(key, done);
    void done.then(() => {
      for (const key of keys) if (this.byKey.get(key) === done) this.byKey.delete(key);
    });
    return result;
  }

  // Profile changes wait for both lanes and hold back all later work.
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.idle().then(fn);
    this.read = this.write = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async idle() {
    await Promise.all([this.read, this.write]);
  }
}
