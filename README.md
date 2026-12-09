---
title: Pub/Sub Multi-Agent (All Versions)
emoji: 📡
colorFrom: purple
colorTo: pink
sdk: docker
pinned: false
license: gpl-3.0
short_description: Agent with Publish/Subscribe -- All Versions Together
---

# Pub/Sub Multi-Agent System — version 2.0

A dynamic multi-agent orchestration system using publish/subscribe architecture with small language models.

## Overview

This system allows you to create and orchestrate multiple AI agents that communicate through a message bus using the publish/subscribe pattern. Each agent:
- Subscribes to specific topics
- Processes messages when triggered
- Publishes results to new topics
- Uses configurable language models

## What's new in 2.0

- **Mundorum look and stack**: the UI uses the same palette (Marginalium design tokens), Vue 3, Tabler icons, marked and DOMPurify as the `noid/` editor of the Mundorum platform, so the two can be integrated.
- **One block stack**: agents, data sources and views live in a single vertical stack. Each row holds one block or two side by side. In development mode, drag a block by its handle: drop it on the upper or lower half of a row to put it in its own row before or after, or on the left or right edge of a one-block row to place it beside that block.
- **Run everything or one agent**: *Run all* runs the whole composition; each agent's ▶ button runs that agent alone (both modes), using the last message seen on its subscribe topic as input. Its output reaches views and passive data sources, but no other agent.
- **Metadata**: every block, and the configuration itself, has a hidden description, shown and edited with its ⓘ icon (both modes).
- **`{{name}}` injection**: placeholders now use double braces, e.g. `{{input}}`, `{{question}}`, `{{MyDataSource}}` (case-insensitive, inner spaces allowed). 1.x configs are converted on import.
- **Named, identified configurations**: the title is the configuration name (editable); each configuration has a hidden unique ID (a 128-bit hex hash).
- **Local storage**: *Save Config* / *Load Config* use the browser's local storage; *Import Config* / *Export Config* use files (exported as `<title>_v<version>.json`). The current configuration is also saved automatically whenever a run (total or partial) starts and when the page is closed or hidden, and reopened when the app loads. *New Config* starts an empty `Config <date> <time>` at version 1.0; as long as it stays unchanged it is never saved automatically (only *Save Config* stores it), and *New version* is unavailable for it.
- **Versioning**: *New version* stores the current version unchanged and continues on a copy with a new ID and a new version label; the two are linked (`nextVersion` / `previousVersion`). *Export Config → Version package* writes every linked version as `{"versions": {"1.0": {...}, "1.1": {...}}}`; importing a package restores all versions and opens the latest.
- **Agent kinds and external models**: an agent is a *Model prompt*, *SQL*, *Prolog* or *NER → Prolog* agent. Model prompt agents choose from the environment model list (⚙ icon, development mode), where each model is marked **internal** (Ollama LLM or transformers NER on this server) or **external** (an OpenAI-compatible provider: Groq, OpenRouter or Mistral). See [External models](#external-models).

## Features

- 🔄 **Dynamic Agent Creation**: Add/remove agents on the fly
- 📡 **Pub/Sub Architecture**: Event-driven agent orchestration
- 🤖 **Multiple Models**: Support for general, medical, coding, and NER models
- 🎯 **Topic-Based Routing**: Agents communicate through named topics
- 📋 **Real-Time Logging**: Watch the message flow through the bus
- ⚙️ **Customizable Prompts**: Each agent has its own prompt template; LLM agents also have an optional system prompt (folded, it is hidden in user mode but still sent) and a temperature (development mode)
- 🏷️ **Named Entity Recognition**: Dedicated NER agents with formatted output display
- 💾 **Save/Load, Import/Export, Versions**: Local storage, files with optional results, and linked versions
- 📊 **Subscribable Data Sources**: Data sources can subscribe to topics and update dynamically during execution
- 📄 **PDF Data Sources**: add PDF or TXT files to a *PDF* data source (both modes); the server extracts their text, and `{{label}}` injects it into a prompt as one `<document name="…">` block per file (wrap it yourself, e.g. `<documents>{{label}}</documents>`), as in the Mundorum platform's VP Studio. Scanned PDFs without a text layer are refused.

## How It Works

### 1. Agent Configuration
Each agent has:
- **Title**: A descriptive name
- **Kind**: Model prompt, SQL, Prolog or NER → Prolog
- **Prompt**: Template for processing (can use `{{input}}`, `{{question}}` and data source labels such as `{{schema}}`)
- **Model**: Which model to use (Model prompt agents), from the environment model list
- **Subscribe Topic**: Which topic triggers this agent
- **Publish Topic**: Where to publish results (use "FINAL" for end results)

### 2. Message Bus
- Agents subscribe to topics during initialization
- System publishes "START" message to begin
- Agents process messages and publish results
- Chain continues until no more subscribers

### 3. Execution Flow
```
User enters question → Published to START topic
     ↓
Agent1 (subscribes to START) → publishes to TOPIC_A
     ↓
Agent2 (subscribes to TOPIC_A) → publishes to TOPIC_B
     ↓
Agent3 (subscribes to TOPIC_B) → publishes to FINAL
     ↓
Final result displayed to user
```

## Example Use Case: NL to SQL Pipeline

**Agent 1: Schema Analyzer**
- Subscribe: `START`
- Publish: `SCHEMA_ANALYZED`
- Prompt: Analyze database schema and identify relevant tables

**Agent 2: SQL Generator**
- Subscribe: `SCHEMA_ANALYZED`
- Publish: `SQL_GENERATED`
- Prompt: Generate SQL query based on analyzed schema

**Agent 3: SQL Validator**
- Subscribe: `SQL_GENERATED`
- Publish: `SQL_VALIDATED`
- Prompt: Validate and optimize the SQL query

## Example Use Case: Medical Analysis (with BioMistral)

**Agent 1: Symptom Analyzer**
- Subscribe: `START`
- Publish: `SYMPTOMS_ANALYZED`
- Model: `biomistral:7b-chat`
- Prompt: Analyze medical symptoms from input

**Agent 2: Diagnosis Suggester**
- Subscribe: `SYMPTOMS_ANALYZED`
- Publish: `DIAGNOSIS_SUGGESTED`
- Model: `biomistral:7b-chat`
- Prompt: Suggest possible diagnoses based on symptoms

## Supported Models

The original model set (internal models, listed in `default_models.json`) is:

- **phi4-mini**: General-purpose model (3.8B parameters) - Great for text analysis, SQL generation, summarization, reasoning, and general tasks
- **MedAIBase/MedGemma1.5:4b**: Medical/healthcare model (4B parameters) - Specialized for clinical reasoning, medical documentation, and healthcare-related tasks
- **deepseek-coder:1.3b**: Code generation model (1.3B parameters) - Optimized for programming, code analysis, debugging, and technical documentation
- **samrawal/bert-base-uncased_clinical-ner**: Clinical NER model - Extracts medical entities (diseases, symptoms, medications) from clinical text
- **OpenMed/OpenMed-NER-AnatomyDetect-BioPatient-108M**: Anatomy NER model (108M parameters) - Detects anatomical entities and patient-related information

These models provide specialized capabilities for medical, coding, NER, and general-purpose tasks. Each browser can edit its own copy of the list in the environment configuration screen (⚙, development mode) and add external models; *Reset to original set* brings this list back. SQL, Prolog and NER → Prolog are agent kinds, not models.

## External models

External models are called through `llm_gateway.py`, which follows the Mundorum platform's LLM gateway (used by VP Studio): one registry of OpenAI-compatible providers (Groq, OpenRouter, Mistral; adding one is one entry in `PROVIDERS`) and API keys read only on the server, never sent to the browser. Keys are looked up in this order:

1. `<PROVIDER>_API_KEY_FILE`: an explicit path
2. `secrets/<provider>_api_key` (or `$LLM_SECRETS_DIR/<provider>_api_key`; `/run/secrets` in Docker when present)
3. `<PROVIDER>_API_KEY` environment variable: how HuggingFace Spaces exposes Space secrets

See [`secrets/README.md`](secrets/README.md). To use one, open ⚙, *Add model*, set **Source** to *External*, choose the provider and type the model ID exactly as the provider's current model list gives it (models get retired, and an unknown ID returns HTTP 404). Optional settings: `LLM_TIMEOUT_SECONDS` (120), `LLM_MAX_TOKENS` (2048), `LLM_APP_URL` (OpenRouter attribution).

Anyone who can open the app can spend the configured keys' credit, so configure keys only where you trust the users.

## Configuration format (2.0)

```json
{
  "systemVersion": "2.0",
  "id": "3f9c…",              // unique per configuration version
  "title": "Config 2026-12-08 14:30",
  "description": "",
  "version": "1.0",
  "previousVersion": null,     // id of the version this one was made from
  "nextVersion": null,         // id of the version made from this one
  "createdAt": "…", "updatedAt": "…",
  "stack": [
    [ { "id": "a1b2c3d4e5f6", "type": "datasource", "kind": "passive", "label": "Schema", "content": "…", "description": "", "visible": true } ],
    [ { "type": "agent", "kind": "model", "title": "SQL writer", "model": "phi4-mini", "prompt": "Schema: {{Schema}}\nQuestion: {{input}}", "subscribeTopic": "START", "publishTopic": "SQL", "…": "…" },
      { "type": "view", "kind": "textual", "title": "SQL", "subscribeTopic": "SQL", "…": "…" } ]
  ],
  "results": { "executionLog": "…", "lastMessages": {} }   // only with results
}
```

Each `stack` entry is a row of one or two blocks. External models are referenced as `provider:model` (e.g. `groq:<model-id>`). The full format is documented at the top of `static/js/configmodel.js`. Configs in the 1.x format (`agents` / `dataSources` / `views`) are still accepted by *Import Config* and by `?setup=<url>`.

## URL parameters

- `?mode=user`: start in user mode, i.e. with development mode off (`?mode=final`, the 1.x name, still works). In user mode, blocks hidden with the eye icon disappear and a textual view shows its content as Raw or Markdown, whichever was chosen in development mode.
- `?setup=<url>`: load a configuration (2.0, 1.x or version package) from a URL

## Architecture

```
Web UI (Vue 3) → FastAPI Server → Message Bus
                                    ↓
                              Agent 1 (LLM)
                                    ↓
                              Agent 2 (LLM)
                                    ↓
                              Agent 3 (LLM)
```

## Technical Stack

- **Backend**: FastAPI with streaming responses
- **Frontend**: Vue 3 (no build step), Tabler icons, marked + DOMPurify, Mundorum design tokens (`static/tokens.css`)
- **LLM Runtime**: Ollama (internal), OpenAI-compatible providers via `llm_gateway.py` (external)
- **Orchestration**: Custom pub/sub message bus

## Deployment

- **HuggingFace Space** (this repository's `origin`): the Docker image runs Ollama inside the container and pulls its models at start.
- **Mundorum platform**: the same code runs as *LLM Agents* at `/agents/` of the [Mundorum platform](https://github.com/mundorum/platform), behind its shared Google sign-in, through the GitHub mirror [mundorum/llm-agents](https://github.com/mundorum/llm-agents) (a git submodule there). It uses the host's Ollama and the platform's key files. See docs/ARCHITECTURE.md, *Mundorum platform*.

## Developer documentation

- [CLAUDE.md](CLAUDE.md): orientation and the rules that are easy to break
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): server, bus, agent kinds, models, gateway, event protocol, deployment
- [docs/FRONTEND.md](docs/FRONTEND.md): UI state, persistence and autosave, versioning, drag and drop, modes
- [docs/CONFIG_FORMAT.md](docs/CONFIG_FORMAT.md): configuration, package, local storage, requests, 1.x migration
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): running, testing, recipes for common changes, deploying
- [docs/DECISIONS.md](docs/DECISIONS.md): design decisions and their reasons
- [tests/README.md](tests/README.md): the test suite

## Educational Value

Perfect for learning:
- Event-driven architectures
- Multi-agent systems design
- Pub/Sub messaging patterns
- Asynchronous agent orchestration
- Dynamic workflow composition
