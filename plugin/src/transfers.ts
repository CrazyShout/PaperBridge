// One read and one publication may overlap. Both reserve their attachment
// synchronously, so a later operation can never overtake one on the same PDF.
export class Transfers {
  private read: Promise<void> = Promise.resolve();
  private write: Promise<void> = Promise.resolve();
  private byKey = new Map<string, Promise<void>>();

  run<T>(lane: 'read' | 'write', key: string, fn: () => Promise<T>): Promise<T> {
    const result = Promise.all([this[lane], this.byKey.get(key)]).then(fn);
    const done = result.then(
      () => {},
      () => {},
    );
    this[lane] = done;
    this.byKey.set(key, done);
    void done.then(() => {
      if (this.byKey.get(key) === done) this.byKey.delete(key);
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
