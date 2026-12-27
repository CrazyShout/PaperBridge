import { request } from 'node:http';
import { fail, uuid } from './common.mjs';
import { verifyStream } from './spool.mjs';

// The provider may ignore Range. Stream only the requested extent into the
// existing per-file verifier and abort the upstream response at its end.
async function* windowBytes(stream, skip, left) {
  for await (let chunk of stream) {
    if (skip >= chunk.length) { skip -= chunk.length; continue; }
    chunk = chunk.subarray(skip, skip + left);
    skip = 0;
    left -= chunk.length;
    if (chunk.length) yield chunk;
    if (!left) return;
  }
}

export async function readSlice(extent, expected, context, file) {
  const { cloud, total, offset } = extent;
  const size = expected.sizeBytes;
  const end = offset + size - 1;
  const leaf = cloud.split('/').at(-1);
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(total) ||
      offset < 8 || size < 8 || size > Math.min(this.maxBytes, 1048576) ||
      total > 2097160 || end >= total ||
      !(leaf === 'pack.bin' || (leaf.endsWith('.bin') && uuid.test(leaf.slice(0, -4))))) throw fail(503, 'object_corrupt');
  const url = await this.signedProxy(cloud, context);
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      const req = request(url, {
        headers: { Authorization: this.token, Range: 'bytes=' + offset + '-' + end },
        signal: context.clientSignal ? AbortSignal.any([context.clientSignal, AbortSignal.timeout(60000)]) :
          AbortSignal.timeout(60000),
      }, resolve);
      req.on('error', reject);
      req.end();
    });
    const partial = response.statusCode === 206;
    const range = response.headers['content-range'];
    const length = response.headers['content-length'];
    if (partial ? range !== 'bytes ' + offset + '-' + end + '/' + total
      : response.statusCode !== 200 || range !== undefined)
      throw fail(503, 'cloud_read_failed');
    if (length !== undefined && String(partial ? size : total) !== length)
      throw fail(503, 'object_corrupt');
    await verifyStream(partial ? response : windowBytes(response, offset, size), expected, file);
    return partial ? 'range' : 'stream';
  } catch (e) {
    if (e.code === 'ENOSPC' || e.code === 'EDQUOT') throw fail(507, 'staging_full');
    if (e.status) throw e;
    throw fail(503, 'cloud_read_failed');
  } finally { response?.destroy(); }
}
