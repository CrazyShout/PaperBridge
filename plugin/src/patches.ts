export class Patches {
  private undo: Array<() => void> = [];
  wrap(target: any, name: string, make: (original: any) => any) {
    const original = target?.[name];
    if (typeof original !== "function") throw new Error(`Unsupported Zotero hook: ${name}`);
    const hadOwn = Object.prototype.hasOwnProperty.call(target, name);
    const invoke = make(original);
    let active = true;
    // If another add-on retained this wrapper, disabling us must leave a
    // transparent pass-through even when we cannot restore the outer slot.
    const wrapped = function (this: any, ...args: any[]) {
      return (active ? invoke : original).apply(this, args);
    };
    target[name] = wrapped;
    this.undo.push(() => {
      active = false;
      // Preserve a later extension's wrapper; never clobber another owner's hook.
      if (target[name] === wrapped) {
        if (hadOwn) target[name] = original;
        else delete target[name];
      }
    });
  }
  restore() { for (const undo of this.undo.reverse()) undo(); this.undo = []; }
}
