import { createHash } from 'node:crypto';

const repository = 'https://github.com/CrazyShout/PaperBridge';
const id = 'paperbridge@local.research';

// Publish only the stable release asset. Its URL stays pinned to this tag even
// after another release becomes latest. The digest covers the finished ZIP.
export function updateManifest(manifest, bytes) {
  const { version } = manifest;
  const app = manifest.applications?.zotero;
  if (
    app?.id !== id || app.update_url !== repository + '/releases/latest/download/updates.json' ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    !/^\d+\.\d+\.\d+$/.test(app.strict_min_version) ||
    app.strict_min_version !== app.strict_max_version ||
    !Buffer.isBuffer(bytes) || !bytes.length
  ) throw Error('Invalid stable update metadata');
  const { strict_min_version, strict_max_version } = app;
  return {
    addons: {
      [id]: {
        updates: [{
          version,
          update_link: repository + '/releases/download/v' + version + '/PaperBridge-' + version + '.xpi',
          update_hash: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
          applications: { zotero: { strict_min_version, strict_max_version } },
        }],
      },
    },
  };
}
