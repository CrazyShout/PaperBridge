import { GateError } from '../../shared/model.ts';

export class Patches {
  private undo: Array<() => void> = [];
  wrap(target: any, name: string, make: (original: any) => any) {
    const original = target?.[name];
    if (typeof original !== "function") throw new GateError('host_hook_unavailable');
    const hadOwn = Object.prototype.hasOwnProperty.call(target, name);
    const invoke = make(original);
    let active = true;
    // If another add-on retained this wrapper, disabling us must leave a
    // transparent pass-through even when we cannot restore the outer slot.
    const wrapped = function (this: any, ...args: any[]) {
      return (active ? invoke : original).apply(this, args);
    };
    try {
      target[name] = wrapped;
      if (target[name] !== wrapped) throw new Error();
    } catch {
      active = false;
      throw new GateError('host_hook_unavailable');
    }
    this.undo.push(() => {
      active = false;
      // Preserve a later extension's wrapper; never clobber another owner's hook.
      if (target[name] === wrapped) {
        if (hadOwn) target[name] = original;
        else delete target[name];
      }
    });
  }
  restore() {
    for (const undo of this.undo.splice(0).reverse()) {
      // Even if a later extension froze its slot, disable every other wrapper.
      try { undo(); } catch { /* Inert pass-through on a read-only slot. */ }
    }
  }
}
