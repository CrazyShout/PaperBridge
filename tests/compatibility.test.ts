import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSupportedBuild, nativeTested, supportsRelease } from '../plugin/src/compatibility.ts';

for (const [version, os, build] of [
  ['10.0.11', 'Darwin', '20261216160235'],
  ['10.0.11', 'WINNT', '20261216210303'],
  ['11.0', 'Darwin', '20261221135807'],
  ['11.0', 'WINNT', '20261221185920'],
  ['11.0.1', 'Darwin', '20261230132535'],
  ['11.0.1', 'WINNT', '20261230184442'],
]) {
  test(`audited Zotero ${version} distribution accepted for ${os}`, () => {
    assert.doesNotThrow(() => assertSupportedBuild(version, os, build));
    assert.ok(nativeTested(version, os, build));
  });
}
for (const [version, os, build] of [
  ['10.0.6', 'Darwin', '20261007113827'],
  ['10.0.6', 'WINNT', '20261007153950'],
  ['10.0.8', 'WINNT', '20261106171835'],
  ['10.0.9', 'Darwin', '20261110213110'],
  ['10.0.6', 'WINNT', '20261007113827'],
  ['10.0.6', 'Darwin', '20261007153950'],
  ['10.0.7', 'WINNT', '20261007153950'],
  ['10.0.6', 'Linux', '20261007153950'],
  ['10.0.6', 'WINNT', '20261007153951'],
  ['10.0.6', '__proto__', '20261007153950'],
  ['10.0.8', 'Darwin', '20261106171835'],
  ['10.0.8', 'WINNT', '20261007153950'],
  ['10.0.6', 'WINNT', '20261106171835'],
  ['10.0.7', 'WINNT', '20261106171835'],
  ['10.0.10', 'WINNT', '20261216210303'],
  ['10.0.11', 'Darwin', '20261216210303'],
  ['10.0.11', 'WINNT', '20261216160235'],
  ['12.0', 'WINNT', '20271216210304'],
  ['11.0', 'WINNT', '20261221135807'],
  ['11.0', 'Darwin', '20261221185920'],
  ['11.0.1', 'Darwin', '20261230184442'],
  ['11.0.1', 'WINNT', '20261230132535'],
  ['11.0.1', 'WINNT', 'bad-id'],
  ['11.0.1', 'WINNT', '2026123018'],
  ['11.00.1', 'WINNT', '20261230184443'],
  ['11.0-beta.1', 'WINNT', '20261230184443'],
  ['11.0.1', 'Linux', '20261230132535'],
  ['11.0.1-beta.1', 'Darwin', '20261230132535'],
  ['11.0.2', 'Darwin', '20261230132535'],
]) {
  test(`unknown or crossed platform tuple rejected: ${version}/${os}/${build}`, () => {
    assert.throws(() => assertSupportedBuild(version, os, build), /unsupported_build/);
  });
}

test('the update feed covers the reviewed releases and rejects unknown or crossed ranges', () => {
  for (const host of ['10.0.11','11.0','11.0.1']) {
    assert.ok(supportsRelease(host,'10.0.11','11.0.1'));
    assert.ok(supportsRelease(host,host,host));
    assert.ok(supportsRelease(host,'10.0.11','11.*'));
    for (const [lo,hi] of [['10.0.11','*'],['10.0.11','11.0.*'],['10.0.10','11.0.1'],
      ['11.0.1','10.0.11'],['11','11.0.1'],['*','*'],[null,null]]) {
      assert.equal(supportsRelease(host,lo,hi),false);
    }
  }
  assert.ok(!supportsRelease('11.0','10.0.11','10.0.11'));
  assert.ok(!supportsRelease('10.0.11','11.0.1','11.0.1'));
  assert.ok(!supportsRelease('11.0.2','10.0.11','11.0.1'));
});

test('stable patches, minor versions and rebuilt binaries do not need a new release', () => {
  for (const os of ['Darwin','WINNT']) {
    for (const version of ['10.0.11','10.0.12','10.1','11.0','11.0.1','11.0.2','11.0.17','11.1','11.11.12.1']) {
      assert.doesNotThrow(()=>assertSupportedBuild(version,os,'20271220091234'));
      assert.equal(nativeTested(version,os,'20271220091234'),false);
      assert.ok(supportsRelease(version,'10.0.11','11.*'));
    }
  }
  assert.equal(supportsRelease('12.0','10.0.11','11.*'),false);
  assert.equal(supportsRelease('11.0.2','11.0.3','11.*'),false);
  assert.equal(supportsRelease('11.0.10','11.0.1','11.0.9'),false);
});
