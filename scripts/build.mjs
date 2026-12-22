import { updateManifest } from './updates.mjs';
import { build } from 'esbuild';
import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const root = new URL('../', import.meta.url);
process.chdir(fileURLToPath(root));
const manifest = JSON.parse(await readFile('plugin/manifest.json', 'utf8'));
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
if (pkg.version !== manifest.version || !/^\d+\.\d+\.\d+$/.test(manifest.version))
  throw Error('Package and add-on versions must match.');
await mkdir('build/addon', { recursive: true });
await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ['plugin/src/main.ts'],
  bundle: true,
  outfile: 'build/addon/plugin.js',
  format: 'iife',
  globalName: 'ZGCS',
  target: 'firefox140',
  sourcemap: false,
});
for (const file of ['manifest.json', 'bootstrap.js', 'icon.png'])
  await copyFile(`plugin/${file}`, `build/addon/${file}`);
await copyFile('LICENSE', 'build/addon/LICENSE');
await mkdir('dist', { recursive: true });
execFileSync('python3', ['scripts/package.py']);
const file = `dist/PaperBridge-${manifest.version}.xpi`;
await writeFile(
  file + '.sha256',
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex') +
    '  ' +
    file.split('/').at(-1) +
    '\n',
);
const updates = updateManifest(manifest, await readFile(file));
await writeFile('dist/updates.json', JSON.stringify(updates, null, 2) + '\n');
console.log(file, 'dist/updates.json');
