import { extent } from './pack.mjs';
import { formats, leaf } from './formats.mjs';
import { fail, uuid, mountName } from './common.mjs';

const attachment = /^[A-Z0-9]{8}$/;
const group = /^[1-9][0-9]{0,14}$/;
const validIdentity = (id) =>
  typeof id === 'string' &&
  id.split('/').length === 2 &&
  group.test(id.split('/')[0]) &&
  attachment.test(id.split('/')[1]);

export function verifyRecord(config, identity, manifest, object) {
  const namespace = config.storageNamespace;
  const bad = () => {
    throw fail(500, 'invalid_manifest_record');
  };
  if (!validIdentity(identity) || typeof object !== 'string' || !manifest) bad();
  const packed = extent(object, manifest.sizeBytes);
  const parts = (packed?.logical ?? object).split('/');
  if (
    parts.length !== 7 ||
    parts[0] !== '' ||
    parts[1] !== mountName(config) ||
    parts[2] !== namespace ||
    parts[3] !== manifest.groupId ||
    parts[4] !== manifest.attachmentKey ||
    !uuid.test(parts[5]) ||
    !formats.includes(manifest.mimeType) || parts[6] !== leaf(manifest.mimeType) ||
    identity !== manifest.groupId + '/' + manifest.attachmentKey ||
    manifest.storageNamespace !== namespace ||
    manifest.zoteroAPIOrigin !== 'https://api.zotero.org' ||
    manifest.libraryType !== 'group' ||
    manifest.schemaVersion !== 1 ||
    manifest.contentRevision !== 1 ||
    manifest.manifestRevision !== 1 ||
    manifest.status !== 'ready' ||
    !Number.isSafeInteger(manifest.sizeBytes) ||
    manifest.sizeBytes < 8 ||
    typeof manifest.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
    (manifest.parentItemKey !== null &&
      (typeof manifest.parentItemKey !== 'string' || !attachment.test(manifest.parentItemKey)))
  )
    bad();
  return manifest;
}

export function auditRecords(db, config) {
  const namespace = config.storageNamespace;
  let invalidManifests = 0,
    invalidOperations = 0;
  const winner = db.prepare('SELECT identity,state,object,manifest FROM operations WHERE id=?');
  for (const row of db.prepare('SELECT identity,json,object FROM manifests').iterate()) {
    try {
      verifyRecord(config, row.identity, JSON.parse(row.json), row.object);
      const op = winner.get(row.object.split('/')[5]);
      if (
        op?.identity !== row.identity ||
        op.state !== 'committed' ||
        op.object !== row.object ||
        op.manifest !== row.json
      )
        invalidManifests++;
    } catch {
      invalidManifests++;
    }
  }
  const live = db.prepare('SELECT json, object FROM manifests WHERE identity=?');
  for (const op of db.prepare('SELECT * FROM operations').iterate()) {
    try {
      const binding = JSON.parse(op.binding);
      if (
        !uuid.test(op.id) ||
        !validIdentity(op.identity) ||
        binding.identity !== op.identity ||
        (extent(op.object, binding.sizeBytes)?.logical ?? op.object) !==
          '/' + mountName(config) + '/' + namespace + '/' + op.identity + '/' + op.id + '/' + leaf(binding.mimeType ?? 'application/pdf') ||
        !uuid.test(binding.owner) ||
        !group.test(binding.userId) ||
        !Number.isSafeInteger(binding.sizeBytes) ||
        binding.sizeBytes < 8 ||
        !/^[a-f0-9]{64}$/.test(binding.sha256) ||
        (binding.parentItemKey !== null && !attachment.test(binding.parentItemKey))
      )
        throw Error();
      if (op.state === 'committed') {
        const m = JSON.parse(op.manifest);
        if (
          live.get(op.identity)?.json !== op.manifest ||
          (op.object.includes('#') && live.get(op.identity)?.object !== op.object) ||
          m.mimeType !== (binding.mimeType ?? 'application/pdf') ||
          m.sha256 !== binding.sha256 ||
          m.sizeBytes !== binding.sizeBytes ||
          m.parentItemKey !== binding.parentItemKey
        )
          throw Error();
      } else if (op.manifest !== null) throw Error();
    } catch {
      invalidOperations++;
    }
  }
  return { invalidManifests, invalidOperations };
}
