# Tests

These tests are not part of the Docker image.

## Requirements

- The project venv (`.venv`, from `requirements.txt`) to run the server and `test_server.py`.
- A Python with Playwright for the UI tests. Either install it into the venv, or keep a separate one:

  ```bash
  python -m venv ~/pw && ~/pw/bin/pip install playwright httpx && ~/pw/bin/playwright install chromium
  ```

## Run everything

```bash
tests/run_all.sh                                   # Playwright installed in .venv
PLAYWRIGHT_PYTHON=~/pw/bin/python tests/run_all.sh # separate Playwright env
```

The script starts `uvicorn server:app` on port **7999** with `LLM_SECRETS_DIR` set to an empty temp folder and the `*_API_KEY*` env vars unset, so external models report "no key" and nothing is billed. It runs the four scripts, prints one line per script, and stops the server. Logs and screenshots go to `tests/output/` (gitignored).

| variable | default | meaning |
|---|---|---|
| `PYTHON` | `.venv/bin/python` | interpreter for the server and `test_server.py` |
| `PLAYWRIGHT_PYTHON` | `$PYTHON` | interpreter with Playwright |
| `CHROMIUM_PATH` | (bundled browser) | browser binary, when Playwright's bundled Chromium does not match its version (e.g. `~/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome`) |
| `TEST_BASE_URL` | `http://localhost:7999` | server to test (when running a script by hand) |
| `TEST_OUTPUT_DIR` | `tests/output` | screenshots and temporary files |

## Scripts

To run a script by hand, start the server as `run_all.sh` does, then `cd tests && python <script>.py`. The UI scripts exit with status 1 if any check fails.

- `test_server.py`: API-level checks; imports `server` for the templating unit checks.
- `test_ui.py`: the main UI scenario. It needs an empty browser profile; Playwright gives each run a fresh one.
- `test_pristine.py`: the autosave rules for an untouched New Config.
- `test_pdf.py`: PDF data sources: conversion through `/extract`, the document list, the run request, storage, User Mode.
- `test_platform.py`: **not run by `run_all.sh`**: Save/Load in the Mundorum platform database, with two users (private, shared, *Save as my copy*, conflicts from a second browser, pending saves sent at the next visit, upload of browser-only configurations, delete, unshare). See *Platform test*.
- `_common.py`: base URL, output folder, browser launch, and `make_pdf()`, which builds small real PDFs so no binary fixture is needed.

When the UI changes, extend `test_ui.py` with a `check(condition, 'description')` per new behaviour. Prefer selectors by `aria-label`, `title` or class. A text selector such as `text=Replace` can match a dialog's message before its button; use `button:has-text("Replace")`.

## Platform test

`test_platform.py` needs the platform (`~/git/mundorum/platform`) running with this app behind `/agents/`, and two users without the manager role. With the platform's dev setup (PostgreSQL in `DATABASE_URL`):

```bash
# in the platform's server/: tables, two users and their tokens
python manage.py migrate
python manage.py shell -c "
import json; from django.contrib.auth.models import User; from rest_framework.authtoken.models import Token; from accounts.models import Profile
t = {}
for n in ('ann', 'bob'):
    u, _ = User.objects.get_or_create(username=n + '@example.org', email=n + '@example.org', first_name=n.title())
    Profile.objects.get_or_create(user=u); t[n] = Token.objects.get_or_create(user=u)[0].key
open('/tmp/tokens.json', 'w').write(json.dumps(t))"
# this app, in platform mode (here), and the platform server pointing at it (there)
MUNDORUM_PLATFORM=1 AGENTS_API_KEY=dev-key uvicorn server:app --port 7861
AGENTS_URL=http://localhost:7861 AGENTS_API_KEY=dev-key python manage.py runserver 8765
# then
cd tests && PLATFORM_URL=http://localhost:8765 PLATFORM_TOKENS=/tmp/tokens.json python test_platform.py
```

It deletes every configuration those two users own, before and after.
