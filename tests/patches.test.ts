import test from 'node:test';
import assert from 'node:assert/strict';
import { Patches } from '../plugin/src/patches.ts';
test('guard runs before mutations and preserves non-target calls', () => {
  let calls = 0; const target = { change: (id: number) => { calls++; return id; } };
  const original = target.change, patches = new Patches();
  patches.wrap(target, 'change', fn => (id: number) => { if (id === 1) throw Error('immutable'); return fn(id); });
  assert.throws(() => target.change(1)); assert.equal(calls, 0);
  assert.equal(target.change(2), 2); assert.equal(calls, 1);
  patches.restore(); assert.equal(target.change, original);
});
test('disable preserves later wrappers and inherited ownership', () => {
  const proto = { f: () => 'base' }, target = Object.create(proto), p = new Patches();
  p.wrap(target, 'f', f => () => f()); p.restore(); assert.equal(Object.hasOwn(target, 'f'), false);
  p.wrap(target, 'f', f => () => f()); const later = () => 'later'; target.f = later;
  p.restore(); assert.equal(target.f, later);
});
