# CLAUDE.md

Orientation for working on this repository. Read this first, then the doc that matches the task:

| Task touches… | Read |
|---|---|
| server, bus, agents, events, models, gateway, PDF sources, Mundorum platform | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| UI, saving, versions, drag and drop, modes | [docs/FRONTEND.md](docs/FRONTEND.md) |
| config JSON, local storage, requests, 1.x migration | [docs/CONFIG_FORMAT.md](docs/CONFIG_FORMAT.md) |
| running, testing, deploying, step-by-step recipes | [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) |
| why something is the way it is | [docs/DECISIONS.md](docs/DECISIONS.md) |

The other files in `docs/` (QUICK_START, TUTORIAL, EXAMPLES, *_GUIDE, ENHANCEMENTS_SUMMARY, NER_TRANSFORMERS_IMPLEMENTATION) are 1.x user guides. Their placeholders were converted to `{{x}}`, but their UI descriptions (file-based Save/Load, separate sections) predate 2.0.

## What this is

Pub/Sub Multi-Agent System, **system version 2.0**. A FastAPI server runs a publish/subscribe bus of agents (Ollama LLMs, transformers NER, external OpenAI-compatible LLMs, DuckDB SQL, SWI-Prolog, NER→Prolog) and streams events (SSE) to a Vue 3 single page that edits the composition as a vertical stack of blocks. Deployed as a HuggingFace Docker Space (the `origin` remote): pushing `main` rebuilds the Space. Also part of the Mundorum platform (`~/git/mundorum/platform`) as **LLM Agents** at `/agents/`, through the GitHub mirror (the `github` remote, `mundorum/llm-agents`) cloned as the submodule `agents/app`. Push `main` to both remotes.

## Map

- `server.py`: FastAPI app, bus, agent execution, endpoints. `SYSTEM_VERSION` lives here.
- `llm_gateway.py`: external models (Groq, OpenRouter, Mistral) through one OpenAI-compatible client; API key lookup.
- `default_models.json`: the original model set offered to every browser.
- `documents.py`: PDF data sources: text extraction (pypdf) and the `<document>` blocks `{{label}}` injects (no wrapper). Mirrors the platform's `vp/server/vp_studio/sources.py`.
- `database.py`, `db_extensions.py`, `embeddings.py`, `parser.py`: DuckDB medical database for SQL agents (built lazily).
- `static/index.html`: shell; loads CDN libraries and `static/js/app.js` as an ES module. There is no build step.
- `static/js/configmodel.js`: pure logic, no Vue: config format, migration, local storage, versioning, request building. Its header comment is the format reference.
- `static/js/platformstore.js`: platform only: client of the platform's configuration API (Save/Load in its database) and the pending/known bookkeeping. No Vue.
- `static/js/app.js`: the Vue app: store, actions, components, templates, startup.
- `static/tokens.css` (Mundorum palette, from the platform) and `static/app.css` (layout and components).
- `secrets/`: API key files, gitignored except its README. Never read, print or commit them.
- `tests/`: server and Playwright UI tests; `tests/run_all.sh` runs everything.

## Rules that are easy to break

- **Vue templates use `[[ ]]` delimiters.** `{{ }}` is the prompt-injection syntax and appears literally in placeholders. Templates are JS template literals, so escape backslashes (`\\n`) and never write `${` inside them.
- **Prompt injection is `{{name}}`**: case-insensitive, inner spaces allowed, single pass, unknown names left untouched (`render_template` in server.py). `name` is `input`, `question` or a data source label.
- **Topics are case-insensitive** on both sides (`lower().strip()`); compare normalized values only.
- **Agent kind ≠ model.** `kind` is model|sql|prolog|ner2prolog. Only `model` agents use the model list. Keep the 1.x fallbacks: `model: "SQL"|"PROLOG"|"NER2PROLOG"` without `kind`, and model names without `model_spec`.
- **All saving goes through `saveCurrent()`** in app.js. Autosave (no `announce`) must skip an untouched New Config (`isPristine()`). `createVersion` writes the previous version from memory, not from storage.
- **Inside the platform, local storage is still written first**; `saveCurrent` only marks the config pending and `syncNow` sends it. Never send someone else's configuration (`canEdit(id)` false): their changes stay local until *Save as my copy*. The configuration API (`api/configs/`) is served by the platform's Django app, not by `server.py`. See FRONTEND.md, *Platform storage*.
- **No `window.confirm/alert/prompt`**: they fail silently in the HF Space iframe. Use `await ask(message, okLabel)`.
- **API keys never reach the browser.** `/environment` only reports `configured: true/false` per provider.
- **Relative URLs, calls through `api()`.** The page runs at `/` (HF) and at `/agents/` (Mundorum platform), so write `fetch`-style URLs as `environment`, `execute`, `static/...`, never `/environment`, and call the server with `api()` (it adds the platform token). A new endpoint that touches data or models gets `dependencies=api_auth`, and must be added to `API_PATHS` in the platform's `agents/server/agents_app/views.py`.
- **Two deployments, one codebase.** Platform behaviour is switched on only by env vars (`MUNDORUM_PLATFORM`, `AGENTS_API_KEY`, `OLLAMA_BASE_URL`) and the `WITH_OLLAMA` build argument; unset, the HF Space must behave as before. See ARCHITECTURE.md, *Mundorum platform*.
- **User Mode** is the name for Development Mode switched off (`?mode=user`; `?mode=final` is the 1.x name and still works). Presentation choices, such as a textual view's Raw/Markdown, are made in Development Mode and applied silently in User Mode.
- **New server file?** Add a `COPY` line to the Dockerfile. The image runs Python 3.11, the local venv 3.12, so check syntax with `uv run --no-project --python 3.11 python -m py_compile <file>`.
- **Changing the default Ollama models?** Update both `default_models.json` and the `ollama pull` lines in the Dockerfile.
- **System version bump** touches `SYSTEM_VERSION` in server.py and configmodel.js, the README heading, and the "What's new" section.

## Workflow

- Run locally: `source .venv/bin/activate && uvicorn server:app --port 7860 --reload` (Ollama must be running for internal LLMs; see start-server.md).
- Test: `tests/run_all.sh` (see tests/README.md). Extend the Playwright scenario when the UI changes.
- Commit only when asked. The commit style in this repo is `type (scope): message`, e.g. `update (interface): raw/markdown only in dev mode`.
- When a change alters architecture, format or behaviour, update the matching doc above in the same change. Record notable choices in docs/DECISIONS.md.
