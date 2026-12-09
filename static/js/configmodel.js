/*
 * Configuration model: format, migration, local storage and versioning.
 * Pure JavaScript, no Vue: app.js holds the UI.
 *
 * ── Config document (exported JSON, systemVersion 2.0) ──────────────────
 * {
 *   systemVersion: "2.0",          // version of this system that wrote it
 *   id: "<32 hex>",                // unique per config *version*; local-storage key
 *   title, description,            // editable name and hidden metadata
 *   version: "1.0",                // config version label
 *   previousVersion: id | null,    // link to the version this one was made from
 *   nextVersion: id | null,        // link to the version made from this one
 *   createdAt, updatedAt,          // ISO timestamps
 *   stack: [ [block], [block, block], ... ],   // rows; 1 or 2 blocks side by side
 *   results?: { executionLog, lastMessages }    // only when results are saved
 * }
 * Blocks share { id, type: agent|datasource|view, kind, description, visible }:
 *   agent      kind model|sql|prolog|ner2prolog; title, model, prompt,
 *              factsRules, query, subscribeTopic, publishTopic;
 *              LLM models only: systemPrompt (empty: none sent),
 *              systemFolded (folded: hidden in User Mode, still sent),
 *              temperature (0–2, default DEFAULT_TEMPERATURE)
 *   datasource kind passive|active|pdf; label, content, subscribeTopic,
 *              appendContent, splitLastLine, firstTopic, nextTopic, publishTopic;
 *              pdf: documents [{name, text, pages, words, truncated}]
 *              (extracted text, not the file; {{label}} injects one
 *              <document name="…"> block per file, with no wrapper)
 *   view       kind textual|ner|logs; title, subscribeTopic, renderMode,
 *              nerTab (+ content, entities with results)
 *
 * ── Version package ─────────────────────────────────────────────────────
 * { versions: { "<version label>": <config document>, ... } }
 *
 * ── 1.x configs ─────────────────────────────────────────────────────────
 * { version: "1.0", agents: [], dataSources: [], views: [], results? } are
 * migrated on import: single-brace placeholders become {{ }}, the agent kind
 * leaves `model`, each block gets its own stack row.
 */

export const SYSTEM_VERSION = '2.0';
export const MAX_BLOCKS_PER_ROW = 2;

const PREFIX = 'pubsub-agents:';
const CONFIG_PREFIX = `${PREFIX}config:`;
const KEY_CURRENT = `${PREFIX}current`;
const KEY_ENV = `${PREFIX}env`;

/* ── ids ─────────────────────────────────────────────────────────────── */

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);   // works on plain http too, unlike randomUUID
  return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
}
export const newConfigId = () => randomHex(16);
export const newBlockId = () => randomHex(6);
export const newRowId = () => 'r' + randomHex(4);

/* ── block catalog ───────────────────────────────────────────────────── */

export const AGENT_KINDS = [
  { value: 'model',      label: 'Model prompt' },
  { value: 'sql',        label: 'SQL' },
  { value: 'prolog',     label: 'Prolog' },
  { value: 'ner2prolog', label: 'NER → Prolog' },
];
const LEGACY_AGENT_KINDS = { SQL: 'sql', PROLOG: 'prolog', NER2PROLOG: 'ner2prolog' };

export const DATASOURCE_KINDS = [
  { value: 'passive', label: 'Passive' },
  { value: 'active',  label: 'Active CSV dispatcher' },
  { value: 'pdf',     label: 'PDF documents' },
];
export const MAX_DOCUMENTS = 10;   // per PDF data source (documents.MAX_FILES on the server)

/* One extracted file of a PDF data source; null if it has no text. */
export function normalizeDocument(raw) {
  const text = typeof raw?.text === 'string' ? raw.text : '';
  if (!text.trim()) return null;
  const count = v => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  return {
    name: String(raw.name || 'document'), text,
    pages: count(raw.pages), words: count(raw.words) ?? text.split(/\s+/).filter(Boolean).length,
    truncated: !!raw.truncated,
  };
}

export const VIEW_KINDS = {
  textual: { title: 'Textual Result', empty: 'Textual results will appear here…' },
  ner:     { title: 'NER Result',     empty: 'Named Entity Recognition results will appear here…' },
  logs:    { title: 'Execution Log',  empty: 'Execution logs will appear here when you run the pipeline…' },
};

export function defaultTitle(type, kind, blocks) {
  const count = pred => blocks.filter(pred).length + 1;
  if (type === 'agent') return `Agent ${count(b => b.type === 'agent')}`;
  if (type === 'datasource') {
    const prefix = kind === 'pdf' ? 'Doc' : 'Data';
    const labels = new Set(blocks.filter(b => b.type === 'datasource').map(b => (b.label || '').toLowerCase()));
    let n = count(b => b.type === 'datasource' && (b.kind === 'pdf') === (kind === 'pdf'));
    while (labels.has(`${prefix.toLowerCase()}${n}`)) n++;
    return `${prefix}${n}`;
  }
  if (kind === 'logs') return VIEW_KINDS.logs.title;
  return `${VIEW_KINDS[kind].title} ${count(b => b.type === 'view' && b.kind === kind)}`;
}

export const DEFAULT_TEMPERATURE = 0.1;   // server.py DEFAULT_TEMPERATURE
export const MAX_TEMPERATURE = 2;
export const normalizeTemperature = v =>
  (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_TEMPERATURE ? v : DEFAULT_TEMPERATURE);

export function makeBlock(type, kind, blocks = []) {
  const base = { id: newBlockId(), type, kind, description: '', visible: true };
  if (type === 'agent') {
    return { ...base, kind: kind || 'model', title: defaultTitle(type, kind, blocks), model: '',
             prompt: '', systemPrompt: '', systemFolded: true, temperature: DEFAULT_TEMPERATURE,
             factsRules: '', query: '', subscribeTopic: '', publishTopic: '' };
  }
  if (type === 'datasource') {
    return { ...base, kind: kind || 'passive', label: defaultTitle(type, kind, blocks), content: '',
             subscribeTopic: '', appendContent: false, splitLastLine: false,
             firstTopic: '', nextTopic: '', publishTopic: '', documents: [] };
  }
  return { ...base, title: defaultTitle(type, kind, blocks), subscribeTopic: '',
           renderMode: 'raw', nerTab: 'highlighted', content: '', entities: [] };
}

/* Fill defaults on a block read from JSON (also guards against junk). */
export function normalizeBlock(raw) {
  const type = ['agent', 'datasource', 'view'].includes(raw?.type) ? raw.type : null;
  if (!type) return null;
  const str = v => (typeof v === 'string' ? v : (v == null ? '' : String(v)));
  const common = {
    id: str(raw.id) || newBlockId(),
    type,
    description: str(raw.description),
    visible: raw.visible !== false,
  };
  if (type === 'agent') {
    return { ...common,
      kind: AGENT_KINDS.some(k => k.value === raw.kind) ? raw.kind : 'model',
      title: str(raw.title), model: str(raw.model), prompt: str(raw.prompt),
      systemPrompt: str(raw.systemPrompt), systemFolded: raw.systemFolded !== false,
      temperature: normalizeTemperature(raw.temperature),
      factsRules: str(raw.factsRules), query: str(raw.query),
      subscribeTopic: str(raw.subscribeTopic), publishTopic: str(raw.publishTopic) };
  }
  if (type === 'datasource') {
    return { ...common,
      kind: DATASOURCE_KINDS.some(k => k.value === raw.kind) ? raw.kind : 'passive',
      label: str(raw.label), content: str(raw.content), subscribeTopic: str(raw.subscribeTopic),
      appendContent: !!raw.appendContent, splitLastLine: !!raw.splitLastLine,
      firstTopic: str(raw.firstTopic), nextTopic: str(raw.nextTopic), publishTopic: str(raw.publishTopic),
      documents: (Array.isArray(raw.documents) ? raw.documents : []).map(normalizeDocument).filter(Boolean).slice(0, MAX_DOCUMENTS) };
  }
  if (!VIEW_KINDS[raw.kind]) return null;
  return { ...common,
    kind: raw.kind, title: str(raw.title) || VIEW_KINDS[raw.kind].title,
    subscribeTopic: str(raw.subscribeTopic),
    renderMode: raw.renderMode === 'markdown' ? 'markdown' : 'raw',
    nerTab: ['highlighted', 'list', 'aggregated', 'raw'].includes(raw.nerTab) ? raw.nerTab : 'highlighted',
    content: str(raw.content), entities: Array.isArray(raw.entities) ? raw.entities : [] };
}

/* ── configs ─────────────────────────────────────────────────────────── */

const pad = n => String(n).padStart(2, '0');
export function defaultConfigTitle(date = new Date()) {
  return `Config ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
         `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/* In-memory config: like the document, but rows carry ids for the UI and
   results live in `logs` / `lastMessages`. */
export function newConfig() {
  const now = new Date().toISOString();
  return {
    id: newConfigId(), title: defaultConfigTitle(), description: '', version: '1.0',
    previousVersion: null, nextVersion: null, createdAt: now, updatedAt: now,
    rows: [], logs: '', lastMessages: {},
  };
}

export function allBlocks(cfg) {
  return cfg.rows.flatMap(r => r.blocks);
}

function rowsFromStack(stack) {
  const rows = [];
  for (const entry of Array.isArray(stack) ? stack : []) {
    const blocks = (Array.isArray(entry) ? entry : [entry])
      .map(normalizeBlock).filter(Boolean).slice(0, MAX_BLOCKS_PER_ROW);
    if (blocks.length) rows.push({ id: newRowId(), blocks });
  }
  // Block ids must be unique inside a config (drag and drop, agent runs).
  const seen = new Set();
  for (const b of rows.flatMap(r => r.blocks)) {
    if (seen.has(b.id)) b.id = newBlockId();
    seen.add(b.id);
  }
  return rows;
}

/* Document (2.0) → in-memory config. */
export function fromDocument(doc) {
  const now = new Date().toISOString();
  return {
    id: typeof doc.id === 'string' && doc.id ? doc.id : newConfigId(),
    title: typeof doc.title === 'string' && doc.title.trim() ? doc.title : defaultConfigTitle(),
    description: typeof doc.description === 'string' ? doc.description : '',
    version: doc.version ? String(doc.version) : '1.0',
    previousVersion: doc.previousVersion || null,
    nextVersion: doc.nextVersion || null,
    createdAt: doc.createdAt || now,
    updatedAt: doc.updatedAt || now,
    rows: rowsFromStack(doc.stack),
    logs: doc.results?.executionLog || '',
    lastMessages: (doc.results && typeof doc.results.lastMessages === 'object' && doc.results.lastMessages) || {},
  };
}

/* In-memory config → document. Results (view contents, log, last bus
   messages) only when asked: local storage keeps them, exports may not. */
export function toDocument(cfg, { results = false } = {}) {
  const blockDoc = b => {
    const common = { id: b.id, type: b.type, kind: b.kind, description: b.description || '', visible: b.visible !== false };
    if (b.type === 'agent') {
      return { ...common, title: b.title, model: b.kind === 'model' ? b.model : '', prompt: b.prompt,
               systemPrompt: b.systemPrompt || '', systemFolded: b.systemFolded !== false,
               temperature: normalizeTemperature(b.temperature),
               factsRules: b.factsRules, query: b.query, subscribeTopic: b.subscribeTopic, publishTopic: b.publishTopic };
    }
    if (b.type === 'datasource') {
      const ds = { ...common, label: b.label, content: b.content, subscribeTopic: b.subscribeTopic,
                   appendContent: !!b.appendContent, splitLastLine: !!b.splitLastLine,
                   firstTopic: b.firstTopic, nextTopic: b.nextTopic, publishTopic: b.publishTopic };
      // Only a PDF source keeps its documents: extracted text is large.
      if (b.kind === 'pdf') ds.documents = (b.documents || []).map(d => ({ ...d }));
      return ds;
    }
    const view = { ...common, title: b.title, subscribeTopic: b.subscribeTopic, renderMode: b.renderMode, nerTab: b.nerTab };
    if (results && b.kind !== 'logs') { view.content = b.content || ''; view.entities = b.entities || []; }
    return view;
  };
  const doc = {
    systemVersion: SYSTEM_VERSION,
    id: cfg.id, title: cfg.title, description: cfg.description || '', version: cfg.version,
    previousVersion: cfg.previousVersion || null, nextVersion: cfg.nextVersion || null,
    createdAt: cfg.createdAt, updatedAt: cfg.updatedAt,
    stack: cfg.rows.map(r => r.blocks.map(blockDoc)),
  };
  if (results) doc.results = { executionLog: cfg.logs || '', lastMessages: cfg.lastMessages || {} };
  return doc;
}

/* ── 1.x migration ───────────────────────────────────────────────────── */

/* {name} → {{name}} for the names 1.x injected: input, question and the data
   source labels. Anything else in braces (JSON, Prolog terms) is left alone. */
export function migratePlaceholders(text, names) {
  return (text || '').replace(/(?<!\{)\{([^{}\n]+)\}(?!\})/g,
    (match, name) => (names.has(name.trim().toLowerCase()) ? `{{${name}}}` : match));
}

export function isLegacyConfig(json) {
  return !!json && !json.stack && !json.versions && Array.isArray(json.agents) && Array.isArray(json.dataSources);
}

export function migrateLegacy(json, title) {
  const names = new Set(['input', 'question',
    ...json.dataSources.map(ds => String(ds.label || '').trim().toLowerCase()).filter(Boolean)]);
  const fix = t => migratePlaceholders(t, names);
  const blocks = [
    ...json.agents.map(a => {
      const legacyKind = LEGACY_AGENT_KINDS[String(a.model || '').toUpperCase()];
      return { type: 'agent', kind: legacyKind || 'model', title: a.title, model: legacyKind ? '' : a.model,
               prompt: fix(a.prompt), factsRules: fix(a.factsRules), query: fix(a.query),
               subscribeTopic: a.subscribeTopic, publishTopic: a.publishTopic, visible: a.visible };
    }),
    ...json.dataSources.map(ds => ({
      type: 'datasource', kind: ds.type, label: ds.label, content: ds.content,
      subscribeTopic: ds.subscribeTopic, appendContent: ds.appendContent, splitLastLine: ds.splitLastLine,
      firstTopic: ds.firstTopic, nextTopic: ds.nextTopic, publishTopic: ds.publishTopic, visible: ds.visible })),
    ...(json.views || []).map(v => ({
      type: 'view', kind: v.type, title: v.title, subscribeTopic: v.subscribeTopic, visible: v.visible,
      content: v.savedContent, entities: v.savedEntities })),
  ];
  const now = new Date().toISOString();
  return fromDocument({
    id: newConfigId(), title, version: '1.0',
    createdAt: json.timestamp || now, updatedAt: now,
    stack: blocks.map(b => [b]),
    results: json.results ? { executionLog: json.results.executionLog || '' } : undefined,
  });
}

/* Any imported JSON → { kind: 'config', config } | { kind: 'package', configs }.
   Throws on anything else. */
export function parseImport(json, fallbackTitle) {
  if (!json || typeof json !== 'object') throw new Error('not a JSON object');
  if (json.versions && typeof json.versions === 'object' && !json.stack) {
    const configs = Object.entries(json.versions).map(([label, doc]) => {
      if (!doc || !Array.isArray(doc.stack)) throw new Error(`version "${label}" is not a configuration`);
      return fromDocument({ ...doc, version: doc.version || label });
    });
    if (!configs.length) throw new Error('the version package is empty');
    return { kind: 'package', configs };
  }
  if (Array.isArray(json.stack)) return { kind: 'config', config: fromDocument(json) };
  if (isLegacyConfig(json)) return { kind: 'config', config: migrateLegacy(json, fallbackTitle || defaultConfigTitle()), legacy: true };
  throw new Error('unrecognized configuration format');
}

/* ── local storage ───────────────────────────────────────────────────── */

export const storage = {
  save(doc) {
    // Throws QuotaExceededError when local storage is full; callers report it.
    localStorage.setItem(CONFIG_PREFIX + doc.id, JSON.stringify(doc));
  },
  load(id) {
    if (!id) return null;
    try { return JSON.parse(localStorage.getItem(CONFIG_PREFIX + id) || 'null'); }
    catch { return null; }
  },
  has(id) { return localStorage.getItem(CONFIG_PREFIX + id) !== null; },
  ids() {
    const out = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(CONFIG_PREFIX)) out.push(key.slice(CONFIG_PREFIX.length));
    }
    return out;
  },
  /* Summaries of every stored config, newest first. */
  list() {
    return this.ids().map(id => this.load(id)).filter(Boolean).map(doc => ({
      id: doc.id, title: doc.title, version: doc.version, description: doc.description || '',
      previousVersion: doc.previousVersion || null, nextVersion: doc.nextVersion || null,
      createdAt: doc.createdAt, updatedAt: doc.updatedAt,
    })).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  },
  /* Delete a config and stitch its neighbours' links together. */
  remove(id) {
    const doc = this.load(id);
    localStorage.removeItem(CONFIG_PREFIX + id);
    if (!doc) return;
    const prev = this.load(doc.previousVersion);
    const next = this.load(doc.nextVersion);
    if (prev && prev.nextVersion === id) { prev.nextVersion = next ? next.id : null; this.save(prev); }
    if (next && next.previousVersion === id) { next.previousVersion = prev ? prev.id : null; this.save(next); }
  },
  /* Delete the local copy only, links untouched (platform cache). */
  drop(id) { localStorage.removeItem(CONFIG_PREFIX + id); },
  getCurrentId() { return localStorage.getItem(KEY_CURRENT); },
  setCurrentId(id) { localStorage.setItem(KEY_CURRENT, id); },
  loadEnv() {
    try { return JSON.parse(localStorage.getItem(KEY_ENV) || 'null'); } catch { return null; }
  },
  saveEnv(env) { localStorage.setItem(KEY_ENV, JSON.stringify(env)); },
  clearEnv() { localStorage.removeItem(KEY_ENV); },
};

/* ── versioning ──────────────────────────────────────────────────────── */

/* Every stored version linked to `id`, following previous/next links in
   both directions (and links pointing into the family, so a branch made
   from an older version is included). Oldest first. */
export function versionFamily(id, summaries = storage.list()) {
  const byId = new Map(summaries.map(s => [s.id, s]));
  const family = new Set();
  const queue = [id];
  while (queue.length) {
    const cur = queue.pop();
    if (!cur || family.has(cur) || !byId.has(cur)) continue;
    family.add(cur);
    const s = byId.get(cur);
    queue.push(s.previousVersion, s.nextVersion);
    for (const other of summaries) {
      if (other.previousVersion === cur || other.nextVersion === cur) queue.push(other.id);
    }
  }
  return [...family].map(fid => byId.get(fid))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

/* "1.0" → "1.1", "1.9" → "1.10", "draft" → "draft.1"; skips taken labels. */
export function suggestNextVersion(label, taken = new Set()) {
  let candidate = String(label || '1.0');
  do {
    const m = candidate.match(/^(.*?)(\d+)$/);
    candidate = m ? m[1] + (parseInt(m[2], 10) + 1) : `${candidate}.1`;
  } while (taken.has(candidate));
  return candidate;
}

/* { versions: { label: document } } for a family, keys in chain order. */
export function buildVersionPackage(docs) {
  const versions = {};
  for (const doc of docs) {
    let key = String(doc.version || '?');
    if (key in versions) key = `${key} (${doc.id.slice(0, 8)})`;   // branches reusing a label
    versions[key] = doc;
  }
  return { versions };
}

/* ── files ───────────────────────────────────────────────────────────── */

export function safeFileName(text) {
  return String(text || '').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim() || 'config';
}
export const configFileName = cfg => `${safeFileName(cfg.title)}_v${safeFileName(cfg.version)}.json`;
export const packageFileName = cfg => `${safeFileName(cfg.title)}_versions.json`;

export function downloadJson(data, fileName) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/* ── model environment ───────────────────────────────────────────────── */

/* Agents reference a model by key: its name if internal, provider:name if
   external (the same name may exist on several providers). */
export const modelKey = m => (m.source === 'external' ? `${m.provider || ''}:${m.name}` : m.name);

export function normalizeModel(raw) {
  const source = raw?.source === 'external' ? 'external' : 'internal';
  return {
    name: String(raw?.name || '').trim(),
    type: source === 'external' ? 'llm' : (raw?.type === 'ner' ? 'ner' : 'llm'),
    source,
    provider: source === 'external' ? String(raw?.provider || '') : '',
    description: String(raw?.description || ''),
  };
}

/* What the server needs to run an agent's model. */
export function modelSpec(model) {
  if (!model) return null;
  return { name: model.name, type: model.type, source: model.source, provider: model.provider || null };
}

/* ── execution requests ──────────────────────────────────────────────── */

export const normalizeTopic = t => String(t || '').toLowerCase().trim();

export function requestDataSources(cfg) {
  return allBlocks(cfg).filter(b => b.type === 'datasource').map(ds => ({
    label: ds.label, type: ds.kind, content: ds.content,
    subscribe_topic: ds.subscribeTopic || null, append_content: !!ds.appendContent,
    split_last_line: !!ds.splitLastLine, first_topic: ds.firstTopic || null,
    next_topic: ds.nextTopic || null, publish_topic: ds.publishTopic || null,
    documents: ds.kind === 'pdf' ? (ds.documents || []).map(d => ({ name: d.name, text: d.text })) : [],
  }));
}

export function requestAgent(agent, models) {
  const model = agent.kind === 'model' ? models.find(m => modelKey(m) === agent.model) : null;
  return {
    id: agent.id, title: agent.title, kind: agent.kind,
    model: agent.kind === 'model' ? agent.model : '',
    // Unknown model keys go without a spec: the server then treats the name
    // as an internal (Ollama) model, which is what 1.x configs expect.
    model_spec: model ? modelSpec(model) : null,
    prompt: agent.prompt, facts_rules: agent.factsRules || '', query: agent.query || '',
    // Only model agents use them; the server ignores them for NER models.
    system_prompt: agent.kind === 'model' ? agent.systemPrompt || '' : '',
    temperature: agent.kind === 'model' ? normalizeTemperature(agent.temperature) : null,
    subscribe_topic: agent.subscribeTopic || '', publish_topic: agent.publishTopic || null,
  };
}
