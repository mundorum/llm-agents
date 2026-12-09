# Architecture (system version 2.0)

How the server, the bus and the browser fit together. UI internals are in [FRONTEND.md](FRONTEND.md); the JSON shapes in [CONFIG_FORMAT.md](CONFIG_FORMAT.md).

## Overview

```
Browser (Vue 3, static/js)                         Server (FastAPI, server.py)
┌───────────────────────────────┐   GET /environment   ┌──────────────────────────────┐
│ config in memory + localStorage│ ───────────────────▶ │ default_models.json          │
│ stack of blocks                │                      │ llm_gateway.configured_...() │
│                                │   POST /execute      │                              │
│ Run all ──────────────────────────────────────────▶   │ execute_pipeline ─┐          │
│ ▶ on one agent ───────────────────────────────────▶   │ execute_single_agent ─┐      │
│                                │ ◀── SSE events ───── │          run_agent ◀┘◀┘      │
│ handleEvent: views, log,       │                      │   execute_agent ─▶ Ollama     │
│ agent status, lastMessages     │                      │                 ─▶ transformers│
└───────────────────────────────┘                      │                 ─▶ llm_gateway │
                                                        │                 ─▶ DuckDB      │
                                                        │                 ─▶ SWI-Prolog  │
                                                        └──────────────────────────────┘
```

- The **browser owns the configuration**: blocks, layout, versions and results live in memory and in `localStorage` (inside the Mundorum platform, also in the platform's database; see *Mundorum platform*). The server is stateless between requests, except caches: NER pipelines, the DuckDB connection, and the process-wide Prolog engine.
- Each run sends the **whole relevant configuration** (agents and data sources) to the server. The server streams back events, and the browser applies them.
- Views (textual, NER, log) exist only in the browser. The server knows nothing about them: a view shows the messages published on its subscribe topic.

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /` | `static/index.html` |
| `GET /static/...` | static files |
| `GET /platform` | `{auth, app: "agents", authScript, configsApi}`: whether the page must sign in with the Mundorum platform first, and where Save/Load go there (`"api/configs/"`, served by the platform, not by this app; `null` standalone). See *Mundorum platform*. Public |
| `GET /environment` | `{systemVersion, defaultModels, providers:[{name,label,configured}]}`; never keys |
| `POST /execute` | full pipeline; body `ExecutionRequest`; SSE response |
| `POST /execute/agent` | one agent alone; body `SingleAgentRequest`; SSE response |
| `POST /extract?name=<file name>` | PDF data source: body = the file's raw bytes (PDF or TXT, at most 20 MB); returns `{name, text, pages, words, truncated}`, or 422/413 `{detail}`. Nothing is stored |
| `GET /health` | `{status:"ok", version}` |
| `GET /status` | `{ready: db_ready}` (DuckDB initialized?) |

`/`, `/static/...`, `/platform` and `/health` are always public. The other endpoints require `Authorization: Bearer <AGENTS_API_KEY>` when that variable is set (`require_service_key`, 401 otherwise); standalone it is unset and they are open.

SSE framing: each event is `data: <json>\n\n` (`create_event`). The browser parser (`streamEvents`) buffers across reads and skips malformed lines.

## Request models (pydantic, server.py)

- `DataSource {label, content, type: passive|active|pdf, subscribe_topic, append_content, split_last_line, first_topic, next_topic, publish_topic, documents: [{name, text}]}` (`documents` for pdf only)
- `ModelSpec {name, type: llm|ner, source: internal|external, provider}`
- `Agent {id, title, kind, prompt, system_prompt, temperature, model, model_spec, subscribe_topic, publish_topic, facts_rules, query}`. `system_prompt` and `temperature` (0–2, `None` → `DEFAULT_TEMPERATURE` 0.1) are used by LLM model agents only. `model_config = ConfigDict(protected_namespaces=())` because of the `model_` prefix.
- `ExecutionRequest {data_sources, user_question, agents}`
- `SingleAgentRequest {agent, data_sources, input, user_question}`

The browser builds these in `configmodel.js` (`requestAgent`, `requestDataSources`); see CONFIG_FORMAT.md.

## The bus and the full pipeline (`execute_pipeline`)

1. `MessageBus` keeps `subscribers` (topic → agents), `datasource_subscribers`, the last message per topic, and a `message_queue`. Topics are normalized (`lower().strip()`).
2. `prepare_data_sources` sets each PDF data source's content to its `<document>` blocks. Subscriptions are made in request order: agents on `subscribe_topic`; active data sources on `first_topic` and `next_topic`; passive data sources on `subscribe_topic`. PDF data sources never subscribe.
3. `START` is published with `user_question`, or `"System initialized"` when it is empty. The UI always sends an empty question, so `{{question}}` is empty in 2.0; see DECISIONS.md.
4. The queue is processed in order, up to `max_events = 200` messages. For each message, **data sources react first, then the agents** subscribed to the topic, sequentially in request order. An agent that publishes appends to the queue.
5. **Loop guard without active data sources**: each topic is processed once. A later message on an already processed topic only reaches passive data sources with `append_content`, and never re-triggers agents. With an active data source, every message is processed (row loops need it), bounded by `max_events`.
6. `no_subscribers` is emitted for topics nobody listens to.

### Data sources

- **Passive** (`update_passive_datasource`): content is replaced by the message, or appended with `append_content` (newline-separated). With `split_last_line`, only the message's last line is used. Emits `datasource_updated` with the new content.
- **Active CSV dispatcher**: the content is parsed once per run (`parse_csv_rows`, first line = headers). A message on `first_topic` sets the cursor to row 0; one on `next_topic` advances it. The row is published to `publish_topic` formatted as `* field: value` lines (`datasource_dispatched`, then `message_published`). Past the end it emits `datasource_exhausted`.
- **PDF** (`documents.py`, mirroring VP Studio's `vp/server/vp_studio/sources.py`): the browser sends each file to `POST /extract`, which extracts the text with pypdf (TXT/MD files are decoded) and tidies it. A file without text (a scanned PDF) or of another type is refused with a message; a document longer than `MAX_SOURCE_CHARS` (120 000 characters, ~30k tokens) is cut and marked `truncated`. The browser keeps only the text. At run time `document_blocks` turns the source's documents into one block per document, one after the other, each document keeping a fair share of `MAX_SOURCE_CHARS`:
  ```
  <document name="file.pdf">
  …extracted text…
  </document>
  <document name="notes.txt">
  …extracted text…
  </document>
  ```
  That text is the source's content, so `{{label}}` injects it. There is no wrapper: the prompt adds its own, e.g. `<documents>\n{{label}}\n</documents>`, as it does for any other injected text. The pdf source takes no part in the bus.
- Data source **labels are template variables** for every agent (`{{label}}`, case-insensitive). `template_values` is rebuilt for each agent call from `request.data_sources`, whose objects are updated in place: passive updates replace or append the content, and an active source holds its current row. Agents triggered later in the same run therefore see the updated content.

### Single agent run (`execute_single_agent`)

`/execute/agent` runs one agent once with the given `input`. It uses the same `run_agent` as the pipeline (PDF sources are prepared first). After the run, passive data sources subscribed to a topic the agent published on are updated. No other agent and no active data source reacts. The event stream is wrapped in `bus_init` and `execution_complete`, both carrying `single_agent` and `agent_id`. The browser picks the input; see FRONTEND.md, *Execution*.

## Agent execution (`run_agent` → `execute_agent`)

`run_agent` emits the agent events, calls `execute_agent`, then publishes the result on `publish_topic` (when set). Any exception becomes an `error` event with the `agent_id`; the run continues with other agents.

The template values are `{input, question, <data source labels>}`. `input` and `question` override a data source with the same label. `render_template` makes a single pass with `PLACEHOLDER_RE = \{\{\s*([^{}]+?)\s*\}\}`, so injected text is never expanded again and unknown names stay literally.

| `agent_kind` | Behaviour |
|---|---|
| `sql` | Rendered prompt is the SQL (empty → the input). `ensure_database_ready()` lazily builds DuckDB (`medical.db` in the working directory) from `data/DerivedKnowledgeGraph_final.csv`, with sentence-transformers embeddings (`paraphrase-MiniLM-L3-v2`) and UDFs `embed_symptoms(list)`, `cosine(v1, v2)`. Output JSON `{columns, rows, row_count}` or `{error}`. Extra events: `database_initializing/ready`, `sql_result`. |
| `prolog` | `facts_rules` and `query` are rendered. The input is appended to the facts unless `{{input}}` appears in them. If both are empty (1.x), the rendered prompt is split: `?-` line = query, the rest = facts. Runs with PySwip (consults a temp `.pl` file). Output `{solutions, solution_count}` or `{error}`. Extra event `prolog_result`. Needs SWI-Prolog installed (it is in the Docker image). |
| `ner2prolog` | Rendered prompt (empty → input) must be NER JSON `{entities:[{text, entity_type, start, end, score}]}`. Output is one `entity(I, 'TYPE', 'text', Start, End, Score).` fact per line. Extra event `ner_to_prolog_result`. |
| `model` | See below. |

`agent_kind` falls back to the 1.x convention (`model` = `SQL` / `PROLOG` / `NER2PROLOG`) when `kind` is missing or unknown.

### Model agents

`resolve_model_spec` uses the browser's `model_spec`. Without one (1.x request, or a key missing from the browser's model list), the `model` name is internal, and it is NER if it is one of `LEGACY_NER_MODELS`, LLM otherwise.

- **System prompt and temperature** (LLMs): `system_prompt` is rendered like the prompt; when it is empty (after trimming) none is sent. The temperature is the agent's, or `DEFAULT_TEMPERATURE` (0.1).
- **external** (LLM only): `await llm_gateway.chat(provider, name, [{role:system, content: system} if any, {role:user, content: prompt}], temperature=…)`.
- **internal NER**: transformers `pipeline("ner", aggregation_strategy="simple")`, cached per model, downloaded on first use. The text is the rendered prompt (empty → input). Output JSON `{text, entities:[{text, entity_type, start, end, score}]}`, which is what the NER view and `ner2prolog` read.
- **internal LLM**: `langchain_community.llms.Ollama(model, temperature, base_url=OLLAMA_BASE_URL, system=system or None).invoke` (`get_llm`; no system prompt leaves the model's own default in place, an empty string would replace it), run with `asyncio.to_thread` so the event stream keeps flowing. `OLLAMA_BASE_URL` defaults to `http://localhost:11434`.

## External model gateway (`llm_gateway.py`)

This module mirrors the Mundorum platform gateway (`platform/server/llm/gateway.py`, used by VP Studio).

- `PROVIDERS`: `groq` (`https://api.groq.com/openai/v1`), `openrouter` (`https://openrouter.ai/api/v1`, attribution headers), `mistral`. Every provider speaks OpenAI chat-completions, so adding one is one `ProviderSpec` entry (`unsupported_params`, `renamed_params`, `attribution_headers`).
- Key lookup (`locate_api_key`):
  1. `<PROVIDER>_API_KEY_FILE`;
  2. `<secrets_dir>/<provider>_api_key`, where `secrets_dir` is `$LLM_SECRETS_DIR`, else `/run/secrets` if it exists, else `./secrets`;
  3. env var `<PROVIDER>_API_KEY`, which is how HF Spaces exposes secrets.
- `chat()` posts `{base_url}/chat/completions` with httpx. Settings: `LLM_TIMEOUT_SECONDS` (default 120), `LLM_MAX_TOKENS` (default 2048, as `max_tokens`), `LLM_APP_URL` (OpenRouter referer). Errors raise `LLMError`, `UnknownProvider` or `ProviderNotConfigured`. Their messages say where to put the key and reach the UI as the agent's error.
- `configured_providers()` → `[{name, label, configured}]`; never the key.

## Event protocol (server → browser)

| type | fields | browser effect (`handleEvent`) |
|---|---|---|
| `bus_init` | `single_agent?`, `agent_id?` | log |
| `agent_subscribed` | `agent, agent_id, topic` | log |
| `datasource_subscribed` | `datasource, topic` | log |
| `message_published` | `topic, content` | log; `lastMessages[topic] = content`; fills views subscribed to the topic (NER view parses `{text, entities}`) |
| `no_subscribers` | `topic` | log (as error) |
| `datasource_updated` | `datasource, topic, content, appended, split_last_line` | log; sets that data source's content in the UI |
| `datasource_dispatched` | `datasource, source_topic, publish_topic, row, content` | log |
| `datasource_exhausted` | `datasource, topic` | log |
| `agent_triggered` | `agent, agent_id, topic` | status running |
| `agent_processing` | `agent, agent_id` | log |
| `agent_input` / `agent_output` | `agent_id, content` | log (output clipped) |
| `database_initializing` / `database_ready` | (none) | log |
| `sql_result` | `sql, rows` | log |
| `prolog_result` | `code, solutions` | log |
| `ner_to_prolog_result` | `facts, fact_count` | log |
| `agent_completed` | `agent, agent_id` | status done |
| `error` | `message, agent_id?` | log; status error with message (shown in the block) |
| `execution_complete` | `single_agent?, agent_id?` | log |

When adding an event, emit it in server.py, handle it in `handleEvent` (app.js), and add a row here.

## Deployment

- `Dockerfile`: python:3.11-slim, apt `curl zstd swi-prolog`, the Ollama install script (only with the build argument `WITH_OLLAMA=1`, the default), `pip install -r requirements.txt` (pypdf for PDF sources; with `TORCH_VARIANT=cpu`, the pinned torch version is installed first from PyTorch's CPU index, and its `+cpu` version satisfies the pin), explicit `COPY` of each server file plus `static/`, `data/` and `start.sh`. Port 7860. `start.sh`: with `WITH_OLLAMA=1` it starts `ollama serve` and pulls `phi4-mini`, `MedAIBase/MedGemma1.5:4b` and `deepseek-coder:1.3b`; then it runs uvicorn. NER models download on first use.
- The build context is this project's root, on HuggingFace and in the Mundorum platform alike. `.dockerignore` keeps `secrets/`, `.venv/`, `tests/` and `.git/` out of it.
- `secrets/` is never copied. On the Space, keys are Space secrets (env vars).
- HF docs say Docker Spaces run as UID 1000, while the image keeps Ollama data in `/root/.ollama`. This has worked since 1.x; it is the first place to look if model writes ever fail.
- The page is shown inside an iframe on huggingface.co, so the UI uses `localStorage` (partitioned per site by browsers, still works), no `window.confirm` (see DECISIONS.md), and downloads through `<a download>`.

## Mundorum platform

The same code runs inside the Mundorum platform (`~/git/mundorum/platform`, GitHub `mundorum/platform`) as **LLM Agents**, at `/agents/`, next to noid and VP Studio. The platform holds this repository as the git submodule `agents/app`, cloned from the GitHub mirror `mundorum/llm-agents`, and runs it as its own container. Nothing changes standalone: every platform behaviour is switched on by the container's environment.

```
browser ─▶ platform Django server: /agents/<path> ─▶ agents container :7860/<path>
             public:  "", static/…, platform, health         (no key sent)
             API:     environment, status, execute,          shared DRF token required;
                      execute/agent, extract                 forwarded with Bearer AGENTS_API_KEY
```

| Setting | Standalone (HF) | Platform (`docker-compose.yml` there) |
|---|---|---|
| build argument `WITH_OLLAMA` | `1`: Ollama installed and run in the container | `0`: no Ollama in the image |
| build argument `TORCH_VARIANT` | empty: torch from PyPI, with CUDA libraries (image ≈ 7 GB with Ollama's) | `cpu`: PyTorch's CPU-only build (image ≈ 3 GB) |
| `OLLAMA_BASE_URL` | unset → `http://localhost:11434` | the platform's `AGENTS_OLLAMA_URL`: the Ollama server noid's LM components use (http or https, e.g. a GPU machine); default the Docker host, `http://host.docker.internal:11434`. A trailing `/` is dropped |
| provider keys | Space secrets (`<PROVIDER>_API_KEY` env vars) | files `secrets/<provider>_api_key` mounted at `/run/secrets` (as noid and VP Studio; never env vars) |
| `MUNDORUM_PLATFORM` | unset | `1`: `/platform` reports `auth: true`, so the page signs in first |
| `AGENTS_API_KEY` | unset | shared secret with the platform server; the API refuses calls without it |

- **Sign-in.** The page always calls `GET platform` first. With `auth: true` it loads the platform's `/static/common/auth.js` (the module VP Studio uses) and Google's GSI script, and calls `initAuth({app: 'agents'})`. Signed out, it shows a sign-in screen; Google's callback returns to `/agents/?auth_token=…`. Signed in, every API call goes through `apiFetch`, which adds `Authorization: Token <token>`; the platform's proxy (`agents/server/agents_app/views.py` there) checks it and replaces it with the service key. See FRONTEND.md, *Mundorum platform*.
- **Relative URLs.** The page and its requests use relative URLs (`static/…`, `environment`, `execute`, …), so they resolve under `/` standalone and under `/agents/` in the platform. Never write an absolute `/path` for this app's own resources; the only absolute URL is the platform's auth module.
- **Storage in the platform database.** With `configsApi` set, *Save Config* and *Load Config* use the platform's `/agents/api/configs/` (Django app `agents_app` there, table `agents_agentconfig`; this app's server is not involved and stays stateless). Each configuration has an owner and is private until shared (`is_public`), as noid's scenes. Only its owner, or a manager for a shared one, may change, delete or share it; others save their own copy, a new version linked to it. Results are kept, so a shared configuration shows its owner's last run. Local storage stays the working copy and cache; see FRONTEND.md, *Platform storage*, and DECISIONS.md 24.

  | Platform API (`<configsApi>` relative to `/agents/`) | |
  |---|---|
  | `GET` | `{configs: [summary]}`: yours and the shared ones |
  | `GET <id>/` | `{config: summary, document}`; 404 when not visible |
  | `PUT <id>/` `{document, revision}` | create (owner = you), or update when `revision` is the stored one → `{config}`; 409 `{detail, config}` when changed since; 403 when someone else's shared one; 409 without `config` when the id belongs to someone's private one |
  | `DELETE <id>/` | relinks the neighbouring versions (no new revision) → 204 |
  | `POST <id>/share/` `{public}` | → `{config}` |

  `summary` = `{id, title, version, description, previousVersion, nextVersion, createdAt, updatedAt, owner: {name, email}, isPublic, mine, canEdit, revision}`.
- **Not yet shared with the platform:** its LLM gateway (`server/llm/`, with usage logging and per-user limits). This app keeps its own `llm_gateway.py`, which reads the same key files.
- **Updating the platform.** Commit and push here, to both remotes (DEVELOPMENT.md, *Deploying*), then in the platform: `cd agents/app && git pull`, and commit the moved submodule pointer there.

