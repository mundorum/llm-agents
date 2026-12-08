# Development guide

How to run, test, change and deploy the system. Architecture: [ARCHITECTURE.md](ARCHITECTURE.md). UI: [FRONTEND.md](FRONTEND.md). Formats: [CONFIG_FORMAT.md](CONFIG_FORMAT.md).

## Local setup

- Python: a `.venv` with `pip install -r requirements.txt`. Locally it runs 3.12; the Docker image uses 3.11. `requirements-frozen.txt` is a snapshot and is not used by Docker.
- **Ollama** for internal LLMs: `ollama serve`, then `ollama pull phi4-mini` (and the other models in `default_models.json`). [start-server.md](../start-server.md) has GPU/CPU variants.
- **SWI-Prolog** for Prolog agents (`apt install swi-prolog`). It is not installed on the original dev machine, so the Prolog path is only exercised in Docker.
- NER models and the sentence-transformers model download on first use. The SQL agent's DuckDB file `medical.db` is created in the working directory on the first SQL run.
- External models: put a key in `secrets/<provider>_api_key` (see secrets/README.md). Without keys, external agents fail with a message saying where the key goes.

Run:

```bash
source .venv/bin/activate
uvicorn server:app --host 0.0.0.0 --port 7860 --reload
```

Open http://localhost:7860/. Static files are served without caching tricks, so reload the page after editing JS or CSS.

### Running inside the Mundorum platform locally

The platform's [dev setup](https://github.com/mundorum/platform/blob/main/docs/dev-setup.md) runs this app as its third terminal. To try the platform mode against a working copy of this repository, start it with the platform's settings and point the platform server at it:

```bash
MUNDORUM_PLATFORM=1 AGENTS_API_KEY=dev-key uvicorn server:app --port 7860 --reload
# platform: python server/manage.py runserver 8000   (AGENTS_URL defaults to http://localhost:7860)
```

Then open http://localhost:8000/agents/. Opening http://localhost:7860/ directly shows the sign-in screen but cannot sign in: the auth module lives on the platform.

## Tests

See [tests/README.md](../tests/README.md). In short:

```bash
PLAYWRIGHT_PYTHON=/path/to/python-with-playwright tests/run_all.sh
```

It starts a server on port 7999 with an **empty secrets folder** and the provider env vars unset (so no real API call is made), then runs:

- `test_server.py`: templating (single pass, unknown names kept), 1.x and 2.0 agent kinds through `/execute`, single-agent run, and an external model without a key.
- `test_ui.py`: the full UI scenario (blocks, runs, drag and drop, save/reload, versions, export/import, 1.x migration, confirmation dialog, environment, Development/User modes, dark mode). Screenshots go to `tests/output/`.
- `test_pristine.py`: the untouched New Config is never autosaved.
- `test_pdf.py`: PDF data sources.

`test_server.py` also checks `/platform` and the service key (`AGENTS_API_KEY`) in-process. The sign-in flow itself is tested on the platform side (`agents/server/agents_app/tests.py` there) and needs a platform server for a browser check.

The tests use the NER → Prolog kind because it needs no model. Ollama, NER and Prolog runs are not covered and need a manual check.

Also check Python 3.11 syntax for server files: `uv run --no-project --python 3.11 python -m py_compile server.py llm_gateway.py documents.py`.

## Recipes

### Add an agent kind
1. server.py: add it to `AGENT_KINDS`, add `is_<kind>_agent`, add a branch in `execute_agent` (returns `(result, entities, analyzed_text)`), and optionally an extra event in `run_agent`.
2. configmodel.js: add it to `AGENT_KINDS` (value and label); give it fields in `makeBlock`/`normalizeBlock`/`toDocument`/`requestAgent` if needed.
3. app.js `BlockCard`: the fields, label and placeholder for the kind; `handleEvent` for any new event.
4. Docs: the ARCHITECTURE.md kind table and event table, the CONFIG_FORMAT.md block table. Tests.

### Add an external provider
Add one `ProviderSpec` entry to `PROVIDERS` in llm_gateway.py (OpenAI-compatible `base_url`, plus any unsupported or renamed params). The UI picks it up from `/environment`. Document the key file name in secrets/README.md and README.md.

### Add a view kind
Add it to `VIEW_KINDS` in configmodel.js (title, empty text), handle it in `normalizeBlock`, write a component in app.js, route it in `BlockCard`, fill it in `handleEvent` (`message_published`), and add an add-bar button.

### Add a field to a block or config
`makeBlock` → `normalizeBlock` → `toDocument` (→ `requestAgent`/`requestDataSources` and the pydantic model if the server needs it) → template → CONFIG_FORMAT.md → tests. Old files without the field must still load (`normalizeBlock` defaults).

### Change the default models
Edit `default_models.json` **and** the `ollama pull` lines in the Dockerfile's `start.sh`. Browsers that edited their list keep their copy until *Reset to original set*.

### Bump the system version
`SYSTEM_VERSION` in server.py and configmodel.js, the README heading, a "What's new" section, CLAUDE.md, and the docs headers. If the document format changes, keep importing older documents (see `parseImport`) and describe the migration in CONFIG_FORMAT.md.

## Deploying

This repository has two remotes, and `main` goes to both:

```bash
git push origin main     # HuggingFace Space: rebuilds the Docker image
git push github main     # GitHub mirror mundorum/llm-agents: what the platform's submodule clones
```

Then, to deploy in the platform: there, `cd agents/app && git pull`, commit the submodule pointer, and redeploy (`git submodule update --init && docker compose up -d --build agents`). A platform commit must never point at a commit that is not on GitHub.

### HuggingFace

- The `origin` remote is the HF Space repository. Pushing `main` rebuilds the Docker image (README front matter: `sdk: docker`, port 7860).
- Every server Python file needs an explicit `COPY` in the Dockerfile. `static/` and `data/` are copied whole. `secrets/` must never be copied.
- External model keys are Space secrets: `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `MISTRAL_API_KEY`.
- The free tier has no GPU, and the start script pulls three Ollama models on every boot, so the first start is slow.

## Before finishing a change

- [ ] `tests/run_all.sh` passes; new behaviour has a check.
- [ ] Python 3.11 compile check for changed server files.
- [ ] Docs updated (this folder, CLAUDE.md if a rule changed, README for user-visible features); DECISIONS.md entry for non-obvious choices.
- [ ] No `window.confirm/alert/prompt`; no `{{ }}` as Vue delimiters; no key material in code, logs or responses.
- [ ] API calls through `api()` with relative URLs; a new API endpoint takes `dependencies=api_auth` and is added to `API_PATHS` in the platform's `agents/server/agents_app/views.py`.
