export class Patches {
  private undo: Array<() => void> = [];
  wrap(target: any, name: string, make: (original: any) => any) {
    const original = target?.[name];
    if (typeof original !== "function") throw new Error(`Unsupported Zotero hook: ${name}`);
    const hadOwn = Object.prototype.hasOwnProperty.call(target, name);
    const wrapped = make(original);
    target[name] = wrapped;
    this.undo.push(() => {
      // Preserve a later extension's wrapper; never clobber another owner's hook.
      if (target[name] === wrapped) {
        if (hadOwn) target[name] = original;
        else delete target[name];
      }
    });
  }
  restore() { for (const undo of this.undo.reverse()) undo(); this.undo = []; }
}
