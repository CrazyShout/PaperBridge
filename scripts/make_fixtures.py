"""Generate deterministic three-page PDFs; no third-party content or personal data."""
from pathlib import Path
import hashlib, json
root = Path(__file__).resolve().parent.parent / 'tests/fixtures'
root.mkdir(parents=True, exist_ok=True)
def pdf(embedded=False, variant='A'):
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] >>']
    for page in range(3):
        ann = b' /Annots [10 0 R]' if embedded and page == 0 else b''
        objects.append(b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents ' + str(7 + page).encode() + b' 0 R' + ann + b' >>')
    objects.append(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
    for page in range(3):
        stream = f'BT /F1 18 Tf 72 700 Td (ZGCS synthetic fixture {variant} page {page+1}) Tj 0 -32 Td (Highlight this line. Shared notes stay in Zotero.) Tj ET'.encode()
        objects.append(b'<< /Length ' + str(len(stream)).encode() + b' >>\nstream\n' + stream + b'\nendstream')
    if embedded:
        objects.append(b'<< /Type /Annot /Subtype /Highlight /Rect [72 663 250 685] /QuadPoints [72 685 250 685 72 663 250 663] /C [1 1 0] /T (Fixture Author) /Contents (Embedded test annotation) /F 4 /P 3 0 R >>')
    data = b'%PDF-1.7\n%\xe2\xe3\xcf\xd3\n'; offsets = [0]
    for i, obj in enumerate(objects, 1):
        offsets.append(len(data)); data += f'{i} 0 obj\n'.encode() + obj + b'\nendobj\n'
    start = len(data); data += f'xref\n0 {len(objects)+1}\n0000000000 65535 f \n'.encode()
    data += b''.join(f'{n:010} 00000 n \n'.encode() for n in offsets[1:])
    data += f'trailer\n<< /Size {len(objects)+1} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n'.encode()
    return data
manifest = []
for name, embedded, variant in [('plain.pdf', False, 'A'), ('embedded.pdf', True, 'A'), ('different.pdf', False, 'B')]:
    data = pdf(embedded, variant); (root / name).write_bytes(data)
    manifest.append({'file': name, 'sha256': hashlib.sha256(data).hexdigest(), 'sizeBytes': len(data), 'pages': 3, 'embeddedAnnotations': embedded})
(root / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(json.dumps(manifest, indent=2))
