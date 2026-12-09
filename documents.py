"""
PDF data sources: plain text out of PDF and TXT files, and the block of text
a prompt receives through the data source's {{label}}.
Pure Python (pypdf), no FastAPI.

This mirrors the Mundorum platform's VP Studio (`vp/server/vp_studio/sources.py`):
same extraction, same <document> blocks. Keep the two in step.

Nothing is stored on the server: `POST /extract` returns the text, the
browser keeps it in the data source block and sends it back with each run.
"""
from __future__ import annotations

import io
import re
from pathlib import PurePath

MAX_FILES = 10
MAX_FILE_BYTES = 20 * 1024 * 1024
# Most document text one data source carries into a prompt (all its
# documents together, ~30k tokens). Longer documents are cut, each keeping
# a fair share. A single extracted document is also cut to this size, so the
# browser never stores text that could not reach a prompt.
MAX_SOURCE_CHARS = 120_000

TEXT_SUFFIXES = ('.txt', '.md')


class SourceError(ValueError):
    """A file that can't be used; the message is safe to show."""


def tidy(text: str) -> str:
    """Normalise extracted text: no NULs, no trailing spaces, at most one blank line."""
    text = text.replace('\x00', '').replace('\r\n', '\n').replace('\r', '\n')
    text = re.sub(r'[ \t]+\n', '\n', text)
    text = re.sub(r'\n{3,}', '\n\n', text)
    return text.strip()


def _decode(data: bytes) -> str:
    try:
        return data.decode('utf-8-sig')
    except UnicodeDecodeError:
        return data.decode('cp1252', errors='replace')


def _pdf_pages(data: bytes) -> list[str]:
    from pypdf import PdfReader

    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted and not reader.decrypt(''):
            raise SourceError('The PDF is password-protected.')
        return [page.extract_text() or '' for page in reader.pages]
    except SourceError:
        raise
    except Exception as exc:  # pypdf raises assorted errors on damaged files
        raise SourceError('The PDF could not be read.') from exc


def extract(name: str, data: bytes) -> dict:
    """One uploaded file → {name, text, pages, words, truncated}.
    Raises SourceError for unusable files and for files without text."""
    if not data:
        raise SourceError('The file is empty.')
    if len(data) > MAX_FILE_BYTES:
        raise SourceError(f'The file is larger than {MAX_FILE_BYTES // (1024 * 1024)} MB.')
    suffix = PurePath(name).suffix.lower()
    if suffix == '.pdf' or data[:5] == b'%PDF-':
        page_texts = _pdf_pages(data)
        text, pages = tidy('\n\n'.join(page_texts)), len(page_texts)
    elif suffix in TEXT_SUFFIXES:
        text, pages = tidy(_decode(data)), None
    else:
        raise SourceError('Only PDF and TXT files can be used.')
    if not text:
        raise SourceError('No text found (a scanned PDF needs text recognition first).')
    truncated = len(text) > MAX_SOURCE_CHARS
    if truncated:
        text = text[:MAX_SOURCE_CHARS].rstrip() + '\n[…]'
    return {'name': name, 'text': text, 'pages': pages, 'words': word_count(text), 'truncated': truncated}


def word_count(text: str) -> int:
    return len(text.split())


def document_blocks(documents: list[dict], limit: int = MAX_SOURCE_CHARS) -> tuple[str, bool]:
    """The documents as one <document name="…">…</document> block each,
    one after the other, with no wrapper (a prompt template adds its own,
    e.g. <documents>{{label}}</documents>), with at most `limit` characters
    of document text; returns (text, truncated). A document shorter than its
    fair share leaves the rest to the longer ones.
    No documents with text → ('', False)."""
    docs = [(str(d.get('name') or f'Document {i + 1}').replace('"', "'"), str(d.get('text') or ''))
            for i, d in enumerate(documents)]
    docs = [(name, text) for name, text in docs if text.strip()]
    if not docs:
        return '', False
    budget, shares = limit, {}
    for left, i in enumerate(sorted(range(len(docs)), key=lambda i: len(docs[i][1]))):
        shares[i] = min(len(docs[i][1]), budget // (len(docs) - left))
        budget -= shares[i]
    truncated = False
    parts = []
    for i, (name, text) in enumerate(docs):
        if len(text) > shares[i]:
            text, truncated = text[:shares[i]].rstrip() + '\n[…]', True
        parts.append(f'<document name="{name}">\n{text}\n</document>')
    return '\n'.join(parts), truncated
