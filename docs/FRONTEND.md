# Frontend implementation (system version 2.0)

The single page in `static/`. Server side: [ARCHITECTURE.md](ARCHITECTURE.md). JSON shapes: [CONFIG_FORMAT.md](CONFIG_FORMAT.md).

## Stack and loading

The UI uses the same stack as Mundorum noid and VP Studio, with no build step:

- `index.html` loads, from jsDelivr: Vue **3.5.13** global build (`Vue` global), marked **15.0.7**, DOMPurify **3.2.4**, Tabler icons webfont **3.19.0**; plus Google Fonts (Outfit, Lora, JetBrains Mono). Then `tokens.css`, `app.css` and the module `js/app.js`.
- Templates are **strings compiled at runtime** (`template:` in each component), with `app.config.compilerOptions.delimiters = ['[[', ']]']`, because `{{ }}` is the prompt-injection syntax and appears literally in the UI.
- Markdown is rendered as `DOMPurify.sanitize(marked.parse(text))`; never inject unsanitized HTML.
- `tokens.css` is a copy of the Mundorum platform tokens (`--c-*`, light and dark via `prefers-color-scheme`) plus noid's extras (`--c-node-*`, `--c-port-pub/sub`, `--c-danger`). Use tokens, not literal colours. `app.css` has sections for topbar, metadata, stack, blocks, fields, segmented tabs, views, modals and toasts.

## Module split

- `js/configmodel.js` (imported as `M`): **pure logic, no Vue, no DOM** except `downloadJson`. It holds constants and ids, the block catalog, `makeBlock`/`normalizeBlock`, `newConfig`, `fromDocument`/`toDocument`, 1.x migration, `parseImport`, `storage`, versioning helpers, file names, model helpers and request builders. Put new format or storage logic here.
- `js/platformstore.js`: the platform's configuration API (`createPlatformStore(api, base)`: `list`, `get`, `put`, `remove`, `share`; `PlatformError` with `status` and `body`), `tracking` (the pending and known maps in local storage) and `canonicalJson`. No Vue. Used only inside the platform.
- `js/app.js`: the reactive store, persistence, `actions`, event handling, the components (`NerView`, `TextualView`, `LogView`, `BlockCard`, `Root`) and startup.

## State (`app`, a `reactive` store in app.js)

| field | meaning |
|---|---|
| `cfg` | the open configuration (in-memory shape, see CONFIG_FORMAT.md) |
| `devMode` | Development Mode on; off = **User Mode** |
| `env` | `{models, defaults, providers, ready}`: the model list (per browser) and provider status |
| `running` | `null`, `'all'` or the id of the agent running alone; disables run, new and load actions |
| `agentStatus` | block id → `{state: running|done|error, message}` |
| `modal` | `null|'load'|'version'|'export'|'env'` |
| `ask` | open confirmation `{message, okLabel, altLabel, danger, resolve}`; rendered above any modal. `ask()` resolves `true`, `false` (Cancel, Esc, backdrop) or `'alt'` (the optional third button) |
| `showConfigMeta` | config description panel open |
| `drag` | `{armed, blockId, rowId, zone}` |
| `toasts` | at most 4; errors last 6 s, others 3.5 s |
| `lastSaved` | Date of the last write (toolbar note) |
| `storedVersion` | counter bumped to refresh the Load list (localStorage is not reactive) |
| `fresh` | the open config is an untouched New Config not written yet |
| `extracting` | PDF data source id → `true` while its files are being converted (`addDocuments`) |
| `auth` | `{state: checking\|open\|signin\|ok, user, error}`: Mundorum platform sign-in; `open` = standalone |
| `remote` | platform storage: `{on, list, known, pending, syncing, error}` (see *Platform storage*); `on` false standalone |

Module-level variables: `lastSavedSignature` (JSON of the last written document without `updatedAt`), `pristineSignature`, and `ready` (no saving until startup finishes).

## Server calls and URLs

- **Every call to this app's API goes through `api(url, options)`**: plain `fetch` standalone, the platform's `apiFetch` (adds the shared token) inside the platform. On an expired session (`AuthError`) it saves and reloads, which shows the sign-in screen. Only `GET platform` (before `api` is set up) and `?setup=<url>` (an outside URL) use `fetch` directly.
- **URLs are relative** (`environment`, `execute`, `execute/agent`, `extract?name=…`, and `static/…` in index.html), so the page works at `/` and at `/agents/`. Modules import each other relatively (`./configmodel.js`).

## Mundorum platform

- `platformSignIn()` loads Google's GSI script and `authScript` (`/static/common/auth.js`, served by the platform), then `initAuth({app: 'agents'})`. With a user: `auth.state = 'ok'`. Without: it saves `location.search` in sessionStorage (`pubsub-agents:after-signin`), sets `auth.state = 'signin'`, and renders Google's button into `#signin-button`. Google's callback returns to `/agents/?auth_token=…` without the original query; after sign-in it is put back with `history.replaceState`, so links such as `?mode=user&setup=…` survive the sign-in.
- Root renders *Loading…* (`checking`), the sign-in screen (`signin`), or the app (`open`, `ok`). Toasts are outside that switch.
- Signed in, the topbar ends with *Mundorum home* (`/`), the user's picture (title = email) and *Sign out* (`actions.signOut`: save, `signOut()`, go to `/`).

## Platform storage

Inside the platform (`GET platform` gives `configsApi`), `startPlatformStorage()` creates `store` and Save/Load use the platform database. Standalone, `store` is `null` and none of this runs. Local storage stays the working copy: everything below adds to the standalone rules.

- **Bookkeeping** (persisted by `tracking`): `remote.pending`, ids saved in this browser and not yet sent; `remote.known`, id → the server summary the local copy is based on (its `revision`). `remote.list` is the last `GET` of the summaries.
- **Saving.** `saveCurrent` marks the config pending when it writes (or on an explicit Save of a config the platform has never seen) and schedules `syncNow` (1.5 s debounce). `actions.save` awaits `syncNow` and reports *to the platform* or *not yet on the platform*. When the tab is hidden the page saves and sends at once, with `keepalive` when the body is under 60 KB; whatever is still pending is sent at the next visit.
- **`pushPending`** sends each pending config with `PUT {document, revision: known.revision ?? null}`. Unreachable or 5xx: it stays pending. 409 with the stored summary → `resolveConflict`: identical content (`canonicalJson`, since `jsonb` reorders keys; e.g. a save whose answer was lost) is adopted silently; otherwise `ask` offers *Keep mine as a new version* (`forkDocument(id, {asVersion: true})`, then the stored copy replaces the local one), *Load the stored copy* (`adoptStored`), or Cancel (stays pending, `blocked` until the next Save or visit). 403 (someone else's shared one): forked as your copy. 409 without a summary (id taken by someone's private config): moved to a new id. Other errors: `blocked`, with a toast.
- **Someone else's shared config** (`canEdit(id)` false): it opens normally and autosave keeps changes in this browser, but it is never sent. The topbar shows *Shared by <owner>*, and *Save Config* becomes *Save as my copy* (`actions.saveAsCopy`: `forkDocument` as a new version linked to it, the next free label, then save and send; the local copy of the original is dropped, so it reverts to the stored one). *New version* does the same with the chosen label and does not write the original's `nextVersion`.
- **Opening** (`openStored`, now async) uses `freshDocument(id)`: the local copy when pending, when only in this browser, or when `known.revision` equals the listed revision; otherwise `GET` (cached locally). 404 forgets it.
- **`refreshRemote`** (startup, opening the Load dialog) reloads the list, updates rights in `known` (not the revision), and forgets local copies of known configs no longer on the platform (deleted or unshared), except the open one.
- **Load dialog**: tabs *Mine* (with the *Shared* toggle → `actions.toggleShare`) and *Shared with everyone* (owner column; delete only when `canEdit`, i.e. for managers). Configs only in this browser show a *this browser* chip; those not pending (from before the platform stored them) are offered in a banner, *Send to the platform* (`actions.uploadLocal`). *Earlier* means a later version exists that this user can see. Delete removes it from the platform (the server relinks the neighbours) and locally.
- **Families** (`familyLabels`, `nextVersionTitle`, export of a version package) use `allSummaries()`: the platform list plus configs only in this browser. A package export fetches the documents it lacks.

## Persistence rules

- **Every write goes through `saveCurrent({announce})`.** It serializes `toDocument(cfg, {results: true})` and skips the write when the signature equals the last one (so `updatedAt` stays meaningful), unless the id is missing from storage. Then it sets the current id and clears `fresh`. With `announce` (the Save Config button) it shows a toast. `QuotaExceededError` becomes an explanatory toast.
- **Autosave triggers**: run all and single-agent run (before and after), New Config (the old one), Load Config (opening the dialog and switching), Import (the old one), export of a version package, the version dialog, `beforeunload`, `pagehide`, and `visibilitychange` → hidden.
- **Untouched New Config is never autosaved.** `setConfig(cfg, {fresh: true})` is used by New Config, at startup when nothing is stored, and after deleting the open config. `isPristine()` = `fresh` && no rows && content signature unchanged. While pristine, autosave returns without writing and without moving the current pointer, so a reload reopens the last saved config. The toolbar shows *Not saved*, and *New version* is disabled. *Save Config* writes it anyway.
- `setConfig(cfg)` resets agent status and the meta panel, and records the signature of what is loaded, so opening a config does not count as a change.
- Local storage keys: see CONFIG_FORMAT.md.

## Startup (`start()`)

0. `platformSignIn()`: `GET platform`. Standalone → `auth.state = 'open'`. Inside the Mundorum platform → sign in first (see *Mundorum platform*); signed out, `start()` stops at the sign-in screen.
1. `?mode=user` or `?mode=final` → User Mode.
2. `loadEnvironment()`: `GET environment`. The model list is `localStorage env.models`, else the server defaults. A deep watch then persists edits.
3. Inside the platform, `startPlatformStorage()`: list, then send what is pending (conflicts are asked here).
4. `?setup=<url>`: fetch and import (2.0, 1.x or package); otherwise open the stored current config (inside the platform, from the platform when its copy is newer), otherwise a fresh New Config. A new browser starts with a New Config; the user's configurations are in Load Config.
5. `ready = true`, `saveCurrent()` (no-op when pristine), tab title follows the config title, unload listeners registered.

## Versioning

- A config's `id` identifies one **version**. Links: `previousVersion` (made from) and `nextVersion` (made from this one).
- `createVersion(label)`: writes the current in-memory config (`toDocument` with results) under its id with `nextVersion = newId`. The in-memory config then becomes the copy: new id, the new label, `previousVersion` = old id, `nextVersion = null`, new timestamps. Then it saves. The previous version is written from memory, so unsaved edits are kept, and a stale stored copy (e.g. from another tab) is never reused.
- Version dialog: suggests `suggestNextVersion` (1.0 → 1.1, skipping labels used in the family) and rejects labels already used. It warns when the current version already has a `nextVersion`: the new version starts a branch, and the link moves to it.
- `versionFamily(id)`: closure over previous/next links in both directions, including any config pointing into the family (branches); oldest first by `createdAt`.
- Load dialog hides versions that have a `nextVersion` (except the open one) unless *Show earlier versions* is on.
- Deleting a stored config relinks its neighbours (`storage.remove`) and mirrors that in memory.

## Import and export

- Import (`importParsed`): `M.parseImport` gives a single config (2.0, or 1.x migrated with `legacy: true`) or a package.
  - **Package**: every version is stored, and the latest head opens (no successor inside the package, newest `createdAt`).
  - **Single**: asks before replacing a stored config with the same id, or the open one.
- Export dialog: *this version* (`<title>_v<version>.json`) or *version package* (`<title>_versions.json`, `{versions: {label: doc}}`, chain order; a duplicate label gets the id prefix). Optionally includes results.

## Execution

- **Run all**: clears the log, `lastMessages`, statuses and view contents, then posts `/execute` with every agent and data source.
- **Run one agent** (▶, both modes): input = `cfg.lastMessages[normalized subscribe topic]`, the last message seen on that topic in an earlier run and kept with the results. If none: `"System initialized"` when the topic is START, else empty. Posts `/execute/agent`. The log is appended to, not cleared.
- `requestAgent` sends the model as `model_spec` from the environment list. If the key is not in the list, there is no spec, and the server treats the name as an internal model (1.x behaviour). The block shows a "not in environment" badge.
- `handleEvent` maps events to the log, `agentStatus`, `lastMessages`, view contents and data source contents (table in ARCHITECTURE.md).

## Stack layout and drag and drop

- `cfg.rows = [{id, blocks: [1 or 2 blocks]}]` (`MAX_BLOCKS_PER_ROW = 2`). A row with two visible blocks gets class `split` (side by side; stacks on narrow screens).
- A block is `draggable` only while its handle is pressed (`armDrag` on mousedown; a window mouseup disarms), so text in its fields stays selectable.
- `onDragOver` computes the zone from the pointer position in the target row:
  - outer 25 % left or right of a one-block row (not the dragged block's own row): `left` or `right`, which places the block beside;
  - sides of a two-block row that contains the dragged block: swap;
  - otherwise top or bottom half: `before` or `after`, a new row;
  - onto its own one-block row: nothing.
- `moveBlock` applies the change and removes emptied rows. CSS classes `drop-<zone>` draw the indicator.

## Modes

| | Development Mode | User Mode |
|---|---|---|
| drag handles, add bar, delete, visibility (eye) | ✓ | hidden |
| block kind, model, temperature, topics, data source options | ✓ | hidden |
| LLM agent's system prompt | fold/unfold with the chevron | shown (editable) only if left unfolded |
| config title, block titles | editable | read-only |
| prompts, data source content | editable | editable |
| PDF data source: add, inspect and remove documents | ✓ | ✓ |
| textual view Raw/Markdown switch | ✓ | hidden; the chosen mode is applied |
| blocks with `visible: false` | shown dimmed | not rendered |
| run all, ▶ per agent, metadata ⓘ, New version, Save/Load/Import/Export | ✓ | ✓ |
| system version chip, ⚙ environment screen | ✓ | hidden |

## Components

- `BlockCard`: header (handle, icon, title or label, badge, status, ▶, ⓘ, eye, trash), optional description panel, body per type. The badge shows the model and provider, the kind for non-model agents, `{{label}}` for data sources (warning on duplicate labels), or a missing-model warning.
- PDF data source (in `BlockCard`): a document list (icon, name, pages and words, `cut` badge when truncated, show extracted text, remove with `ask`), an *Add PDF or TXT* button over a hidden multi-file input, and the same area as a file drop zone (it handles only drags carrying files, so block drag and drop is unaffected). `actions.addDocuments` posts each file to `/extract` one at a time and reports each result in a toast; `actions.removeDocument` asks first. A PDF source shows no content box, topics or append upload.
- `TextualView`: Raw (read-only textarea) or Markdown (sanitized HTML) according to `renderMode`.
- `NerView`: tabs `highlighted | list | aggregated | raw` (`nerTab` is saved); entity colours cycle through the `--c-tag-*` tokens.
- `LogView`: the config's log, auto-scrolled. At most one per config (the add button is disabled).
- Root: topbar (title, description ⓘ, version chip, New version, mode toggle, system version, ⚙), toolbar (New, Save, Load | Import, Export | Saved note, Run all), the stack and add bar, modals (load, version, export, env), the confirmation, and toasts.

## Environment (model list) screen

- Development mode only. It edits `app.env.models` (`{name, type: llm|ner, source: internal|external, provider, description}`), stored in `localStorage` per browser. *Reset to original set* restores the server defaults.
- External models are LLM only and need a provider. Duplicate keys are flagged.
- `modelKey`: `name` for internal models, `provider:name` for external ones. Agents store this key in `block.model`.

## Conventions

- Confirmations: `await ask(message, okLabel = 'Delete')`, never `window.confirm`. Notifications: `toast(msg, 'info'|'success'|'error')`.
- Non-reactive sources (localStorage) feed computeds through a "touch" of `app.storedVersion`, `app.modal` or `app.lastSaved`.
- New block field: add it in `makeBlock`, `normalizeBlock`, `toDocument` (and the request builder if the server needs it), then the template, CONFIG_FORMAT.md and the tests.
