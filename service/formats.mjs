// Only stored attachments with an explicitly supported, Zotero-bound type.
export const formats = ['application/pdf', 'text/html', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export function stored(d) {
  return d?.itemType === 'attachment' && !d.deleted && formats.includes(d.contentType) &&
    (['imported_file','imported_url'].includes(d.linkMode) ||
      (d.linkMode === 'embedded_image' && d.contentType.startsWith('image/') && !!d.parentItem));
}
export function leaf(mime) {
  if (!formats.includes(mime)) throw Error('invalid_type');
  return mime === 'application/pdf' ? 'op.pdf' : 'op.bin';
}
export function validPrefix(b, mime = 'application/pdf') {
  if (mime === 'application/x-paperbridge-pack') return b.subarray(0,8).toString('hex') === '50425041434b310a';
  if (mime === 'application/pdf') return b.subarray(0,5).toString() === '%PDF-';
  if (mime === 'image/png') return b.subarray(0,8).toString('hex') === '89504e470d0a1a0a';
  if (mime === 'image/jpeg') return b.subarray(0,3).toString('hex') === 'ffd8ff';
  if (mime === 'image/gif') return /^GIF8[79]a/.test(b.subarray(0,6).toString());
  if (mime === 'image/webp') return b.subarray(0,4).toString()==='RIFF' && b.subarray(8,12).toString()==='WEBP';
  return mime === 'text/html' && /^\s*<(?:!doctype\s+html|html|meta|head|!--)/i.test(b.subarray(0,256).toString());
}
