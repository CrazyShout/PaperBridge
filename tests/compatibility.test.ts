import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSupportedBuild } from '../plugin/src/compatibility.ts';

for (const [version, os, build] of [
  ['10.0.6', 'Darwin', '20261007113827'],
  ['10.0.6', 'WINNT', '20261007153950'],
  ['10.0.8', 'WINNT', '20261106171835'],
  ['10.0.9', 'Darwin', '20261110213110'],
  ['10.0.11', 'Darwin', '20261216160235'],
  ['10.0.11', 'WINNT', '20261216210303'],
]) {
  test(`audited Zotero ${version} distribution accepted for ${os}`, () => {
    assert.doesNotThrow(() => assertSupportedBuild(version, os, build));
  });
}
for (const [version, os, build] of [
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
  ['10.0.11', 'WINNT', '20261216210304'],
]) {
  test(`unknown or crossed platform tuple rejected: ${version}/${os}/${build}`, () => {
    assert.throws(() => assertSupportedBuild(version, os, build), /unsupported_build/);
  });
}
