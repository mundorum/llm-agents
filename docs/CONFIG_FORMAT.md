# Data formats (system version 2.0)

Every JSON shape the system reads or writes. The code reference is the header comment and the functions of `static/js/configmodel.js`. Keep both in step.

## Configuration document (export, local storage)

```jsonc
{
  "systemVersion": "2.0",        // system that wrote it (M.SYSTEM_VERSION)
  "id": "<32 hex>",              // one per configuration VERSION; local-storage key
  "title": "Config 2026-12-08 14:30",
  "description": "",             // hidden metadata (ⓘ next to the title)
  "version": "1.0",              // free-text version label
  "previousVersion": null,       // id this version was made from
  "nextVersion": null,           // id of the version made from this one
  "createdAt": "ISO", "updatedAt": "ISO",
  "stack": [ [block], [block, block], ... ],   // rows, 1 or 2 blocks each
  "results": {                   // local storage always; export only if asked
    "executionLog": "…",
    "lastMessages": { "<normalized topic>": "<last content>" }
  }
}
```

- Ids: config `randomHex(16)` (32 hex chars, via `crypto.getRandomValues`, which works on plain http); block `randomHex(6)`; row ids (`r` + 8 hex) exist only in memory.
- A new config: title `Config YYYY-MM-DD HH:MM` (local time), version `1.0`, no rows.
- File names: `<title>_v<version>.json`; a package is `<title>_versions.json` (`safeFileName` strips `\/:*?"<>|`).

### Blocks

Common to all blocks: `id`, `type` (agent|datasource|view), `kind`, `description` (hidden metadata), `visible` (false hides the block in User Mode).

| type | kind | fields |
|---|---|---|
| `agent` | `model` \| `sql` \| `prolog` \| `ner2prolog` | `title`, `model` (model key, only for kind model), `prompt`, `systemPrompt` (LLMs; empty: none sent), `systemFolded` (default true: the system prompt is still sent but hidden in User Mode), `temperature` (LLMs; 0–2, default 0.1), `factsRules`, `query` (prolog), `subscribeTopic`, `publishTopic` |
| `datasource` | `passive` \| `active` \| `pdf` | `label` (the `{{label}}` name), `content`, `subscribeTopic`, `appendContent`, `splitLastLine` (passive), `firstTopic`, `nextTopic`, `publishTopic` (active), `documents` (pdf) |
| `view` | `textual` \| `ner` \| `logs` | `title`, `subscribeTopic` (not logs), `renderMode` (raw\|markdown), `nerTab` (highlighted\|list\|aggregated\|raw); with results also `content`, `entities` |

- `documents` (pdf only; written only when the kind is `pdf`): `[{name, text, pages, words, truncated}]`, at most 10 (`MAX_DOCUMENTS`). It holds the **extracted text**, never the file. `pages` is `null` for TXT. `truncated` means the text was cut to 120 000 characters. `normalizeDocument` drops entries without text. A file added under a name already in the list replaces that document.
- Model key: `name` for internal models, `provider:name` for external ones (e.g. `groq:<model-id>`).
- `normalizeBlock` fills defaults, drops unknown types or view kinds, and keeps at most 2 blocks per row. `rowsFromStack` regenerates duplicate block ids.

### In-memory config (app.js `app.cfg`)

This is the document without `systemVersion`, with `rows: [{id, blocks}]` instead of `stack`, and `logs` / `lastMessages` instead of `results`. Convert with `M.fromDocument(doc)` and `M.toDocument(cfg, {results})`.

## Version package

```jsonc
{ "versions": { "1.0": <config document>, "1.1": <config document>, ... } }
```

Keys are version labels in chain order (oldest first). A label repeated in a branch becomes `"<label> (<id prefix>)"`. Built by following the version links (`versionFamily`). On import, every version is stored and the latest head opens.

## Local storage (per browser and origin)

| key | value |
|---|---|
| `pubsub-agents:config:<id>` | a configuration document (with `results`) |
| `pubsub-agents:current` | id of the config to reopen on load |
| `pubsub-agents:env` | `{models: [...]}`: this browser's model list (absent = server defaults) |
| `pubsub-agents:pending` | platform only: `[id]`, configurations saved here and not yet sent to the platform |
| `pubsub-agents:platform` | platform only: `{id: summary}`, the platform copy each local copy is based on (its `revision`); see FRONTEND.md, *Platform storage* |
| `pubsub-agents:after-signin` | sessionStorage, platform only: the query to restore after Google's sign-in redirect |

Inside the platform the database holds the same configuration document, unchanged (column `document`, jsonb, which does not keep key order), with owner, sharing and revision kept beside it.

## 1.x configuration (import only)

```jsonc
{ "version": "1.0", "timestamp": "…",
  "dataSources": [{ "label", "content", "type", "subscribeTopic", "appendContent", "splitLastLine", "firstTopic", "nextTopic", "publishTopic", "visible" }],
  "agents":      [{ "title", "prompt", "model", "factsRules", "query", "subscribeTopic", "publishTopic", "visible" }],
  "views":       [{ "type", "title", "subscribeTopic", "visible", "savedContent", "savedEntities" }],
  "results"?: { "executionLog" } }
```

`isLegacyConfig` = has `agents` and `dataSources` arrays, no `stack` and no `versions`. `migrateLegacy`:

- `{name}` → `{{name}}` only for `input`, `question` and the data source labels (regex `(?<!\{)\{([^{}\n]+)\}(?!\})`). Other braces, such as JSON or Prolog terms, stay.
- `model: "SQL"|"PROLOG"|"NER2PROLOG"` → `kind`, with an empty model.
- Each block gets its own row: agents, then data sources, then views.
- New id, version `1.0`, title from the file name.

## Server requests (built by `requestAgent` / `requestDataSources`)

```jsonc
// POST /execute
{ "data_sources": [ { "label", "type": "passive|active", "content", "subscribe_topic", "append_content",
                      "split_last_line", "first_topic", "next_topic", "publish_topic",
                      "documents": [ { "name", "text" } ] } ],      // documents: pdf only, else []
  "user_question": "",
  "agents": [ { "id", "title", "kind", "model", "prompt", "system_prompt", "temperature", "facts_rules", "query",
                "subscribe_topic", "publish_topic",          // system_prompt, temperature: model agents ('' and null otherwise)
                "model_spec": { "name", "type": "llm|ner", "source": "internal|external", "provider" } | null } ] }

// POST /execute/agent
{ "agent": { ...as above }, "data_sources": [ ... ], "input": "…", "user_question": "" }
```

The server also accepts 1.x requests: no `kind`, no `model_spec`.

```jsonc
// POST /extract?name=<file name>      body: the file's raw bytes (PDF or TXT)
{ "name": "case.pdf", "text": "…", "pages": 3, "words": 812, "truncated": false }
// errors: 422 or 413 { "detail": "No text found (a scanned PDF needs text recognition first)." }
```

## Environment

```jsonc
// GET /environment
{ "systemVersion": "2.0",
  "defaultModels": [ { "name", "type": "llm|ner", "source": "internal|external", "provider"?, "description" } ],
  "providers": [ { "name": "groq", "label": "Groq", "configured": false }, ... ] }
```

`default_models.json` is `{"_comment": "...", "models": [same model objects]}`. The server path can be overridden with `DEFAULT_MODELS_FILE`. The original set is phi4-mini, MedAIBase/MedGemma1.5:4b and deepseek-coder:1.3b (internal LLM, via Ollama), plus samrawal/bert-base-uncased_clinical-ner and OpenMed/OpenMed-NER-AnatomyDetect-BioPatient-108M (internal NER, via transformers).

## URL parameters

- `?mode=user` (or 1.x `?mode=final`): start in User Mode.
- `?setup=<url>`: import a configuration, 1.x config or version package from a URL at startup.
