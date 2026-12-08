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
