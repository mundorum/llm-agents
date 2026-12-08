"""Shared settings for the test scripts (see tests/README.md)."""
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASE = os.environ.get('TEST_BASE_URL', 'http://localhost:7999').rstrip('/') + '/'
# Screenshots and files the UI tests write (gitignored).
OUT = os.environ.get('TEST_OUTPUT_DIR', str(Path(__file__).resolve().parent / 'output'))
os.makedirs(OUT, exist_ok=True)


def launch(playwright):
    """Headless Chromium. Set CHROMIUM_PATH when Playwright's bundled browser
    does not match the installed Playwright version."""
    path = os.environ.get('CHROMIUM_PATH')
    return playwright.chromium.launch(executable_path=path) if path else playwright.chromium.launch()


def make_pdf(pages):
    """A small valid PDF, one page per list of text lines (Helvetica). Lets
    the tests extract real PDF text without a binary fixture."""
    def esc(text):
        return text.replace('\\', '\\\\').replace('(', '\\(').replace(')', '\\)')
    n = len(pages)
    # objects: 1 catalog, 2 pages, 3 font, then (page, content) per page
    kids = ' '.join(f'{4 + 2 * i} 0 R' for i in range(n))
    objects = [
        b'<< /Type /Catalog /Pages 2 0 R >>',
        f'<< /Type /Pages /Kids [{kids}] /Count {n} >>'.encode(),
        b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ]
    for i, lines in enumerate(pages):
        ops = 'BT /F1 12 Tf 72 720 Td 16 TL ' + ' '.join(f'({esc(l)}) Tj T*' for l in lines) + ' ET'
        objects.append(f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] '
                       f'/Resources << /Font << /F1 3 0 R >> >> /Contents {5 + 2 * i} 0 R >>'.encode())
        objects.append(f'<< /Length {len(ops)} >>\nstream\n{ops}\nendstream'.encode())
    out = bytearray(b'%PDF-1.4\n')
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f'{number} 0 obj\n'.encode() + body + b'\nendobj\n'
    xref = len(out)
    out += f'xref\n0 {len(objects) + 1}\n0000000000 65535 f \n'.encode()
    out += b''.join(f'{o:010d} 00000 n \n'.encode() for o in offsets)
    out += f'trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode()
    return bytes(out)
