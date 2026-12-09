/*
 * Pub/Sub Multi-Agent System: Vue 3 UI (global build, runtime templates).
 * Templates use [[ ]] delimiters: {{ }} is the prompt-injection syntax.
 * Config format, storage and versioning live in configmodel.js.
 */
import * as M from './configmodel.js';
import { createPlatformStore, tracking, PlatformError, canonicalJson } from './platformstore.js';

const { createApp, reactive, computed, watch, nextTick, onMounted, provide, inject, ref } = Vue;

/* ── shared state ────────────────────────────────────────────────────── */

const app = reactive({
  cfg: M.newConfig(),
  devMode: true,
  env: { models: [], defaults: [], providers: [], ready: false },
  running: null,            // null | 'all' | <agent block id>
  agentStatus: {},          // block id → { state: running|done|error, message }
  modal: null,              // null | load | version | export | env
  ask: null,                // open confirmation: { message, okLabel, resolve }
  showConfigMeta: false,
  drag: { armed: null, blockId: null, rowId: null, zone: null },
  toasts: [],
  lastSaved: null,
  storedVersion: 0,         // bumped to refresh the Load list
  fresh: false,             // a New Config not written yet (see isPristine)
  extracting: {},           // PDF data source id → true while its files are converted
  // Mundorum platform sign-in (see platformSignIn). state: checking | open
  // (standalone, no sign-in) | signin (button shown) | ok (signed in)
  auth: { state: 'checking', user: null, error: '' },
  // Configurations in the platform database (see "platform storage"); off
  // standalone. list: last GET of the summaries; known: id → summary of the
  // server copy this browser's copy is based on; pending: ids not sent yet.
  remote: { on: false, list: [], known: {}, pending: [], syncing: false, error: '' },
});
const remote = app.remote;

let lastSavedSignature = null;
let pristineSignature = null;   // content of the fresh config as created
let ready = false;          // no saving until the startup config is in place

/* ── server API ──────────────────────────────────────────────────────── */

/* Inside the Mundorum platform the page signs in with the platform's shared
   auth module (/static/common/auth.js, the same one VP Studio uses). It is
   loaded only when GET platform says so; standalone (HuggingFace) it is null. */
let authModule = null;
let platformInfo = {};      // GET platform's answer; {} standalone
const AFTER_SIGNIN_KEY = 'pubsub-agents:after-signin';

/* Every call to this app's API. URLs are relative: the page is served at /
   standalone and at /agents/ inside the platform. There the shared token
   goes along; an expired session reloads the page, which asks to sign in. */
async function api(url, options = {}) {
  if (!authModule) return fetch(url, options);
  try {
    return await authModule.apiFetch(url, options);
  } catch (e) {
    if (e instanceof authModule.AuthError) {
      saveCurrent();
      window.location.reload();
    }
    throw e;
  }
}

function loadScript(src) {
  if (document.querySelector(`script[src="${src}"]`)) return;
  const script = document.createElement('script');
  script.src = src;
  script.async = true;
  document.head.appendChild(script);
}

/* Returns true when the app may start: standalone, or signed in. */
async function platformSignIn() {
  let platform = {};
  try {
    const response = await fetch('platform');
    if (response.ok) platform = await response.json();
  } catch { /* an older server without /platform: standalone */ }
  if (!platform.auth) { app.auth.state = 'open'; return true; }
  platformInfo = platform;

  const appKey = platform.app || 'agents';
  loadScript('https://accounts.google.com/gsi/client');
  try {
    authModule = await import(platform.authScript || '/static/common/auth.js');
  } catch (e) {
    app.auth.state = 'signin';
    app.auth.error = `Could not load the platform sign-in: ${e.message}`;
    return false;
  }
  let { user, error } = await authModule.initAuth({ app: appKey });
  if (user) {
    // Google's callback returns to /agents/ without the original query
    // (?mode=user, ?setup=…): put it back.
    let after = null;
    try { after = sessionStorage.getItem(AFTER_SIGNIN_KEY); sessionStorage.removeItem(AFTER_SIGNIN_KEY); } catch { /* blocked */ }
    if (after && !window.location.search) history.replaceState(null, '', window.location.pathname + after);
    app.auth.user = user;
    app.auth.state = 'ok';
    return true;
  }
  try { if (window.location.search) sessionStorage.setItem(AFTER_SIGNIN_KEY, window.location.search); } catch { /* blocked */ }
  app.auth.state = 'signin';
  await nextTick();
  ({ user, error } = await authModule.initAuth({ app: appKey, buttonEl: document.getElementById('signin-button') }));
  app.auth.error = error;
  return false;
}

/* ── helpers ─────────────────────────────────────────────────────────── */

function toast(msg, kind = 'info') {
  const t = { id: Math.random(), msg, kind };
  app.toasts.push(t);
  if (app.toasts.length > 4) app.toasts.splice(0, app.toasts.length - 4);
  setTimeout(() => { const i = app.toasts.indexOf(t); if (i >= 0) app.toasts.splice(i, 1); }, kind === 'error' ? 6000 : 3500);
}

function addLog(message, type = 'info') {
  const timestamp = new Date().toLocaleTimeString();
  const prefix = { error: '❌', success: '✅', agent: '🤖', bus: '📡' }[type] || 'ℹ️';
  app.cfg.logs += `[${timestamp}] ${prefix} ${message}\n`;
}

const fmtDate = iso => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '');
const providerLabel = name => app.env.providers.find(p => p.name === name)?.label || name || '?';
const findModel = key => app.env.models.find(m => m.name && M.modelKey(m) === key);

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => resolve(e.target.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

/* In-page confirmation (window.confirm is blocked in sandboxed iframes such as
   a HuggingFace Space without allow-modals). Resolves true or false, or
   'alt' for the optional third button (altLabel). danger: red OK button. */
function ask(message, okLabel = 'Delete', { altLabel = null, danger = true } = {}) {
  return new Promise(resolve => {
    if (app.ask) app.ask.resolve(false);
    app.ask = { message, okLabel, altLabel, danger, resolve };
  });
}
function answerAsk(value) {
  const pending = app.ask;
  app.ask = null;
  if (pending) pending.resolve(value);
}

/* ── persistence ─────────────────────────────────────────────────────── */

/* An untouched New Config: created by default and never changed or saved.
   Autosave leaves it out of local storage; only Save Config writes it. */
function contentSignature(cfg) {
  return JSON.stringify({ ...M.toDocument(cfg, { results: false }), updatedAt: null });
}
function isPristine() {
  return app.fresh && app.cfg.rows.length === 0 && contentSignature(app.cfg) === pristineSignature;
}

/* Write the current config (with results) to local storage. Skips the write
   when nothing changed since the last save, so updatedAt stays meaningful.
   Automatic saves (announce false) skip an untouched New Config. */
function saveCurrent({ announce = false } = {}) {
  if (!ready) return false;
  if (!announce && isPristine()) return true;
  const doc = M.toDocument(app.cfg, { results: true });
  const signature = JSON.stringify({ ...doc, updatedAt: null });
  try {
    let wrote = false;
    if (signature !== lastSavedSignature || !M.storage.has(app.cfg.id)) {
      app.cfg.updatedAt = doc.updatedAt = new Date().toISOString();
      M.storage.save(doc);
      lastSavedSignature = signature;
      app.lastSaved = new Date();
      wrote = true;
    }
    app.fresh = false;
    M.storage.setCurrentId(app.cfg.id);
    // Inside the platform: send it there soon (someone else's shared
    // configuration is never sent; changes to it stay in this browser).
    if (store && canEdit(app.cfg.id) && (wrote || (announce && !remote.known[app.cfg.id]))) {
      setPending(app.cfg.id, true);
      if (!announce) scheduleSync();
    }
    if (announce && !store) toast(`Saved "${app.cfg.title}" v${app.cfg.version} to local storage`, 'success');
    return true;
  } catch (e) {
    const full = e && (e.name === 'QuotaExceededError' || e.code === 22);
    toast(full ? 'Local storage is full: export your configuration and delete old ones (Load Config).'
               : `Could not save to local storage: ${e.message}`, 'error');
    return false;
  }
}

function setConfig(cfg, { fresh = false } = {}) {
  app.cfg = cfg;
  app.fresh = fresh;
  pristineSignature = fresh ? contentSignature(cfg) : null;
  app.agentStatus = {};
  app.showConfigMeta = false;
  lastSavedSignature = JSON.stringify({ ...M.toDocument(cfg, { results: true }), updatedAt: null });
}

async function openStored(id, { quiet = false } = {}) {
  const doc = store ? await freshDocument(id) : M.storage.load(id);
  if (!doc) {
    if (!quiet) toast(store ? 'That configuration is no longer available.' : 'That configuration is no longer in local storage.', 'error');
    return false;
  }
  setConfig(M.fromDocument(doc));
  M.storage.setCurrentId(id);
  return true;
}

/* ── platform storage ────────────────────────────────────────────────────
   Inside the Mundorum platform (GET platform gives configsApi), Save and
   Load use the platform database; platformstore.js has the API. Local
   storage remains the working copy: saveCurrent writes it and marks the
   config pending; syncNow sends pending configs (debounced, at Save, and at
   the next visit when the page closed first). Rules:
   - a local copy is used as long as the server copy it came from is the
     stored one (same revision); otherwise the server copy is fetched;
   - someone else's shared configuration is never sent: Save makes your own
     copy, a new version linked to it (forkDocument);
   - a config changed elsewhere since its local copy was made (409) asks:
     keep mine as a new version, or load the stored copy. */

let store = null;
let syncPromise = null, syncAgain = false, syncTimer = null;
const blocked = new Set();   // pending ids not retried automatically (asked, or refused)
let leaving = false;         // page hidden: requests may outlive it (keepalive)
let conflictAsked = false;   // a conflict was put to the user (its outcome has its own message)

const listed = id => remote.list.find(s => s.id === id);
const isPending = id => remote.pending.includes(id);
/* False only for someone else's configuration we may not change. */
function canEdit(id) {
  const s = remote.known[id] || listed(id);
  return !s || s.canEdit;
}
function setKnown(id, summary) {
  if (summary) remote.known[id] = summary; else delete remote.known[id];
  tracking.setKnown(remote.known);
}
function setPending(id, on) {
  if (on === isPending(id)) return;
  remote.pending = on ? [...remote.pending, id] : remote.pending.filter(p => p !== id);
  tracking.setPending(remote.pending);
}
function putListed(summary) {
  remote.list = [summary, ...remote.list.filter(s => s.id !== summary.id)];
}
const currentId = () => (ready ? app.cfg.id : M.storage.getCurrentId());

function cacheDocument(doc) {
  try { M.storage.save(doc); } catch { /* local storage full: the platform keeps it */ }
}

/* Every configuration this user can open: the platform's, plus those only
   in this browser (local: true). Newest first, like storage.list(). */
function allSummaries() {
  const local = M.storage.list();
  if (!store) return local;
  const byId = new Map(remote.list.map(s => [s.id, s]));
  for (const s of local) {
    const server = byId.get(s.id);
    if (server && !isPending(s.id)) continue;
    const k = remote.known[s.id];
    byId.set(s.id, { ...(server || {}), ...s, local: !server,
                     ...(server ? {} : k ? { owner: k.owner, mine: k.mine, canEdit: k.canEdit, isPublic: k.isPublic }
                                         : { mine: true, canEdit: true, isPublic: false }) });
  }
  return [...byId.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

async function refreshRemote() {
  if (!store) return false;
  try {
    remote.list = await store.list();
    remote.error = '';
  } catch (e) {
    remote.error = e.message;
    return false;
  }
  // Rights may have changed (shared, unshared); the revision stays the one
  // the local copy is based on. Gone from the platform: forget the copy.
  for (const [id, k] of Object.entries(remote.known)) {
    const s = listed(id);
    if (s) remote.known[id] = { ...s, revision: k.revision };
    else if (!isPending(id)) {
      delete remote.known[id];
      if (id !== currentId()) M.storage.remove(id);
    }
  }
  tracking.setKnown(remote.known);
  return true;
}

/* The freshest copy of a configuration, cached in local storage. */
async function freshDocument(id) {
  const local = M.storage.load(id);
  if (isPending(id)) return local;
  const known = remote.known[id];
  if (local && !known) return local;                   // only in this browser
  if (local && listed(id)?.revision === known.revision) return local;
  try {
    const stored = await store.get(id);
    if (!stored) {
      if (known) { setKnown(id, null); remote.list = remote.list.filter(s => s.id !== id); M.storage.remove(id); }
      return null;
    }
    cacheDocument(stored.document);
    setKnown(id, stored.config);
    putListed(stored.config);
    return stored.document;
  } catch (e) {
    toast(`Could not reach the platform: ${e.message}`, 'error');
    return local;
  }
}

/* Put the stored copy in place of this browser's copy. */
function adoptStored(id, { config, document }) {
  cacheDocument(document);
  setKnown(id, config);
  putListed(config);
  setPending(id, false);
  blocked.delete(id);
  if (ready && app.cfg.id === id) setConfig(M.fromDocument(document));
}

/* Move this browser's copy of `id` to a new id of its own. asVersion: a new
   version linked to `id` (previousVersion), with the next free label.
   The old id's local copy is dropped (it is not ours to keep). */
function forkDocument(id, { asVersion }) {
  const doc = M.storage.load(id);
  const now = new Date().toISOString();
  const copy = { ...doc, id: M.newConfigId(), createdAt: now, updatedAt: now, nextVersion: null };
  if (asVersion) {
    copy.previousVersion = id;
    copy.version = M.suggestNextVersion(doc.version, new Set(M.versionFamily(id, allSummaries()).map(s => s.version)));
  }
  M.storage.save(copy);
  M.storage.drop(id);
  setKnown(id, null);
  setPending(id, false);
  blocked.delete(id);
  setPending(copy.id, true);
  if (ready && app.cfg.id === id) {
    Object.assign(app.cfg, { id: copy.id, version: copy.version, previousVersion: copy.previousVersion,
                             nextVersion: null, createdAt: now, updatedAt: now });
    lastSavedSignature = null;   // newer edits in memory get saved next time
  }
  if (M.storage.getCurrentId() === id) M.storage.setCurrentId(copy.id);
  return copy;
}

function scheduleSync(delay = 1500) {
  if (!store) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncNow(), delay);
}

/* Send the pending configurations. Resolves true when all were sent. */
function syncNow() {
  if (!store) return Promise.resolve(true);
  clearTimeout(syncTimer);
  if (syncPromise) { syncAgain = true; return syncPromise; }
  syncPromise = (async () => {
    remote.syncing = true;
    let ok = true;
    try {
      do { syncAgain = false; ok = await pushPending(); } while (syncAgain);
    } finally {
      remote.syncing = false;
      syncPromise = null;
    }
    return ok;
  })();
  return syncPromise;
}

async function pushPending() {
  let ok = true;
  for (const id of [...remote.pending]) {
    if (blocked.has(id)) { ok = false; continue; }
    const doc = M.storage.load(id);
    if (!doc) { setPending(id, false); continue; }
    try {
      const { config } = await store.put(doc, remote.known[id]?.revision ?? null, { keepalive: leaving });
      setKnown(id, config);
      putListed(config);
      setPending(id, false);
      remote.error = '';
    } catch (e) {
      ok = false;
      if (!(e instanceof PlatformError) || e.status >= 500) {
        remote.error = e.message;   // unreachable: stays pending, tried again later
        return false;
      }
      if (e.status === 409 && e.body.config) {
        await resolveConflict(id, doc);
      } else if (e.status === 403 || e.status === 409) {
        // Someone else's (shared: 403) or an id taken by a private one (409).
        const copy = forkDocument(id, { asVersion: e.status === 403 });
        toast(e.status === 403 ? `"${doc.title}" belongs to someone else: saved as your own copy, v${copy.version}`
                               : `"${doc.title}" got a new id: its id was already in use`, 'info');
        syncAgain = true;
      } else {
        blocked.add(id);
        remote.error = e.message;
        toast(`"${doc.title}" was not saved to the platform: ${e.message}`, 'error');
      }
    }
  }
  return ok;
}

async function resolveConflict(id, doc) {
  let stored = null;
  try { stored = await store.get(id); } catch { /* unreachable */ }
  if (!stored) { blocked.add(id); return; }
  // Same content (e.g. a save sent as the page closed, whose answer never
  // arrived): nothing to ask.
  const signature = d => canonicalJson({ ...d, updatedAt: null });
  if (signature(stored.document) === signature(doc)) { adoptStored(id, stored); return; }
  const by = stored.config.mine ? '' : ` by ${stored.config.owner?.name || 'a manager'}`;
  const answer = await ask(
    `"${doc.title}" v${doc.version} was changed on the platform${by} (${fmtDate(stored.config.updatedAt)}) ` +
    'after the copy in this browser was made.\nKeep your changes as a new version, or replace them with the stored copy?',
    'Keep mine as a new version', { altLabel: 'Load the stored copy', danger: false });
  conflictAsked = true;
  if (answer === true) {
    const copy = forkDocument(id, { asVersion: true });
    adoptStored(id, stored);
    toast(`Your changes are now v${copy.version}`, 'success');
    syncAgain = true;
  } else if (answer === 'alt') {
    adoptStored(id, stored);
    toast(`Loaded the stored copy of "${stored.config.title}" v${stored.config.version}`, 'success');
  } else {
    blocked.add(id);   // stays pending: asked again at the next Save or visit
  }
}

async function startPlatformStorage() {
  if (!platformInfo.configsApi) return;
  store = createPlatformStore(api, platformInfo.configsApi);
  remote.on = true;
  remote.known = tracking.known();
  remote.pending = [...tracking.pending()];
  if (await refreshRemote()) await syncNow();
  else toast(`Could not reach the platform's configurations: ${remote.error}. Working in this browser for now.`, 'error');
}

/* ── config actions ──────────────────────────────────────────────────── */

const actions = {
  newConfig() {
    if (app.running) return;
    saveCurrent();
    setConfig(M.newConfig(), { fresh: true });
    toast(`New configuration "${app.cfg.title}"`, 'success');
  },

  async save() {
    if (store && !canEdit(app.cfg.id)) return actions.saveAsCopy();
    if (!saveCurrent({ announce: true }) || !store) return;
    const { id, title, version } = app.cfg;
    blocked.delete(id);
    conflictAsked = false;
    await syncNow();
    if (conflictAsked) return;
    if (!isPending(app.cfg.id)) toast(`Saved "${title}" v${app.cfg.version} to the platform`, 'success');
    else toast(`"${title}" v${version} is saved in this browser, not yet on the platform` +
               (remote.error ? `: ${remote.error}` : ''), 'error');
  },

  /* Platform: someone else's shared configuration becomes a new version of
     your own, linked to it; theirs stays as it is. */
  async saveAsCopy() {
    if (app.running) return;
    const owner = remote.known[app.cfg.id]?.owner?.name || 'someone else';
    saveCurrent();
    let copy;
    try { copy = forkDocument(app.cfg.id, { asVersion: true }); } catch (e) {
      toast(`Could not save the copy: ${e.message}`, 'error');
      return;
    }
    saveCurrent();
    await syncNow();
    toast(`Saved as your own copy, v${copy.version}; the original by ${owner} is unchanged`, 'success');
  },

  openLoad() {
    saveCurrent();
    app.modal = 'load';
    if (store) refreshRemote();
  },

  async loadStored(id) {
    if (app.running) return;
    saveCurrent();
    if (await openStored(id)) {
      app.modal = null;
      toast(`Loaded "${app.cfg.title}" v${app.cfg.version}`, 'success');
    }
  },

  /* Platform: share with every user, or make private again. */
  async toggleShare(summary) {
    try {
      const config = await store.share(summary.id, !summary.isPublic);
      putListed(config);
      const k = remote.known[summary.id];
      if (k) setKnown(summary.id, { ...config, revision: k.revision });
      toast(config.isPublic ? `"${config.title}" v${config.version} is shared with every user`
                            : `"${config.title}" v${config.version} is private again`, 'success');
    } catch (e) {
      toast(e.message, 'error');
    }
  },

  /* Platform: configurations kept only in this browser (from before the
     platform stored them) are sent there. */
  async uploadLocal(summaries) {
    for (const s of summaries) { blocked.delete(s.id); setPending(s.id, true); }
    const ok = await syncNow();
    toast(ok ? `Sent ${summaries.length} configuration(s) to the platform`
             : `Some configurations were not sent${remote.error ? `: ${remote.error}` : ''}`, ok ? 'success' : 'error');
  },

  async deleteStored(summary) {
    const isCurrent = summary.id === app.cfg.id;
    const onServer = !!(store && (listed(summary.id) || remote.known[summary.id]));
    const msg = `Delete "${summary.title}" v${summary.version} ${onServer ? 'from the platform' : 'from local storage'}?` +
                (onServer && summary.isPublic ? '\nIt is shared: other users will lose it too.' : '') +
                (isCurrent ? '\nIt is the configuration open now; a new one will be started.' : '');
    if (!(await ask(msg))) return;
    if (onServer) {
      try { await store.remove(summary.id); } catch (e) { toast(e.message, 'error'); return; }
      remote.list = remote.list.filter(s => s.id !== summary.id);
      setKnown(summary.id, null);
    }
    if (store) { setPending(summary.id, false); blocked.delete(summary.id); }
    // The platform relinked the neighbours too, without a new revision.
    M.storage.remove(summary.id);
    if (isCurrent) {
      setConfig(M.newConfig(), { fresh: true });
    } else if (app.cfg.previousVersion === summary.id || app.cfg.nextVersion === summary.id) {
      // storage.remove relinked the neighbours; mirror that in memory
      const fresh = M.storage.load(app.cfg.id);
      if (fresh) { app.cfg.previousVersion = fresh.previousVersion; app.cfg.nextVersion = fresh.nextVersion; }
    }
    app.storedVersion++;
  },

  /* Import: a 2.0 config, a 1.x config (migrated) or a version package. */
  async importFile(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      const json = JSON.parse(await readFileText(file));
      await importParsed(json, file.name.replace(/\.json$/i, ''), { confirmReplace: true });
    } catch (e) {
      toast(`Import failed: ${e.message}`, 'error');
    }
  },

  async exportConfig({ pkg, results }) {
    if (pkg) {
      saveCurrent();
      const family = [];
      for (const s of M.versionFamily(app.cfg.id, allSummaries())) {
        const doc = store ? await freshDocument(s.id) : M.storage.load(s.id);
        if (doc) family.push(results ? doc : M.toDocument(M.fromDocument(doc), { results: false }));
      }
      M.downloadJson(M.buildVersionPackage(family), M.packageFileName(app.cfg));
      toast(`Exported ${family.length} version(s)`, 'success');
    } else {
      M.downloadJson(M.toDocument(app.cfg, { results }), M.configFileName(app.cfg));
      toast(`Exported "${M.configFileName(app.cfg)}"`, 'success');
    }
    app.modal = null;
  },

  /* Store the current version as it is in memory (not the last saved copy),
     linked to a new copy with a new id and label; work continues on the copy. */
  createVersion(label) {
    if (app.running) return false;
    const newId = M.newConfigId();
    const oldDoc = M.toDocument(app.cfg, { results: true });
    oldDoc.updatedAt = new Date().toISOString();
    oldDoc.nextVersion = newId;
    if (store && !canEdit(oldDoc.id)) {
      // Someone else's: theirs stays as stored; the new version is our copy.
      M.storage.drop(oldDoc.id);
      setKnown(oldDoc.id, null);
    } else {
      try { M.storage.save(oldDoc); } catch (e) {
        const full = e && (e.name === 'QuotaExceededError' || e.code === 22);
        toast(full ? 'Local storage is full: export your configuration and delete old ones (Load Config).'
                   : `Could not store the version: ${e.message}`, 'error');
        return false;
      }
      if (store) setPending(oldDoc.id, true);
    }
    const previous = app.cfg.version;
    const now = new Date().toISOString();
    Object.assign(app.cfg, { id: newId, version: label, previousVersion: oldDoc.id, nextVersion: null, createdAt: now, updatedAt: now });
    lastSavedSignature = null;
    saveCurrent();
    app.modal = null;
    toast(`v${previous} stored; now working on v${label}`, 'success');
    return true;
  },

  /* ── blocks ── */
  addBlock(type, kind) {
    const block = M.makeBlock(type, kind, M.allBlocks(app.cfg));
    if (type === 'agent') {
      const firstLlm = app.env.models.find(m => m.name && m.type === 'llm');
      block.model = firstLlm ? M.modelKey(firstLlm) : '';
    }
    app.cfg.rows.push({ id: M.newRowId(), blocks: [block] });
    nextTick(() => document.getElementById(`block-${block.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  },

  async removeBlock(block) {
    const name = block.type === 'datasource' ? block.label : block.title;
    if (!(await ask(`Delete "${name}"?`))) return;
    const row = app.cfg.rows.find(r => r.blocks.includes(block));
    if (!row) return;
    row.blocks.splice(row.blocks.indexOf(block), 1);
    if (!row.blocks.length) app.cfg.rows.splice(app.cfg.rows.indexOf(row), 1);
    delete app.agentStatus[block.id];
  },

  async uploadInto(ds, event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    const text = await readFileText(file);
    ds.content = ds.content ? `${ds.content}\n\n--- Uploaded File ---\n\n${text}` : text;
  },

  /* PDF data source: each file goes to POST /extract, which returns its text.
     Only the text is kept (no file); a file with the name of a document
     already in the source replaces it. */
  async addDocuments(ds, fileList) {
    const files = [...fileList];
    if (!files.length || app.extracting[ds.id]) return;
    app.extracting[ds.id] = true;
    try {
      for (const file of files) {
        const index = ds.documents.findIndex(d => d.name === file.name);
        if (index < 0 && ds.documents.length >= M.MAX_DOCUMENTS) {
          toast(`"${file.name}" skipped: a PDF data source holds at most ${M.MAX_DOCUMENTS} documents.`, 'error');
          continue;
        }
        try {
          const response = await api(`extract?name=${encodeURIComponent(file.name)}`, {
            method: 'POST',
            headers: { 'Content-Type': file.type || 'application/octet-stream' },
            body: file,
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.detail || `HTTP error ${response.status}`);
          const doc = M.normalizeDocument(data);
          if (!doc) throw new Error('No text found.');
          if (index >= 0) ds.documents.splice(index, 1, doc); else ds.documents.push(doc);
          toast(`"${file.name}": ${doc.words} words${doc.truncated ? ', cut to fit a prompt' : ''}`, doc.truncated ? 'info' : 'success');
        } catch (e) {
          toast(`"${file.name}": ${e.message}`, 'error');
        }
      }
    } finally {
      delete app.extracting[ds.id];
    }
  },

  /* Mundorum platform only. */
  signOut() {
    saveCurrent();
    authModule?.signOut();
    window.location.href = '/';
  },

  async removeDocument(ds, doc) {
    if (!(await ask(`Remove "${doc.name}" from "${ds.label}"?`, 'Remove'))) return;
    const index = ds.documents.indexOf(doc);
    if (index >= 0) ds.documents.splice(index, 1);
  },

  /* ── drag and drop ──
     A block is draggable only while its handle is pressed (so text in its
     fields stays selectable). Dropping on a row: top/bottom half inserts a
     new row before/after it; the outer quarter of a one-block row puts the
     block beside it (left/right). In a two-block row the side zones swap
     the pair when the dragged block is one of them. */
  armDrag(id) { app.drag.armed = id; },

  onDragStart(event, block) {
    if (app.drag.armed !== block.id) return;
    app.drag.blockId = block.id;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', block.id);
  },

  onDragEnd() { Object.assign(app.drag, { armed: null, blockId: null, rowId: null, zone: null }); },

  onDragOver(event, row) {
    const dragged = app.drag.blockId;
    if (!dragged) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const fx = (event.clientX - rect.left) / rect.width;
    const fy = (event.clientY - rect.top) / rect.height;
    const inRow = row.blocks.some(b => b.id === dragged);
    const side = fx < 0.25 ? 'left' : (fx > 0.75 ? 'right' : null);
    let zone;
    if (side && ((row.blocks.length < M.MAX_BLOCKS_PER_ROW && !inRow) || (row.blocks.length === 2 && inRow))) zone = side;
    else if (inRow && row.blocks.length === 1) zone = null;     // onto itself: nothing to do
    else zone = fy < 0.5 ? 'before' : 'after';
    app.drag.rowId = row.id;
    app.drag.zone = zone;
    event.dataTransfer.dropEffect = zone ? 'move' : 'none';
  },

  onDragLeave(event, row) {
    if (app.drag.rowId === row.id && !event.currentTarget.contains(event.relatedTarget)) {
      app.drag.rowId = null; app.drag.zone = null;
    }
  },

  onDrop(event, row) {
    const { blockId, zone } = app.drag;
    if (!blockId) return;
    event.preventDefault();
    if (zone) moveBlock(blockId, row, zone);
    actions.onDragEnd();
  },

  /* ── execution ── */
  async runAll() {
    if (app.running) return;
    const cfg = app.cfg;
    const blocks = M.allBlocks(cfg);
    const agents = blocks.filter(b => b.type === 'agent');
    saveCurrent();
    app.running = 'all';
    cfg.logs = '';
    cfg.lastMessages = {};
    app.agentStatus = {};
    for (const v of blocks.filter(b => b.type === 'view')) { v.content = ''; v.entities = []; }
    addLog('Initializing Pub/Sub Agent System...', 'info');
    addLog(`Total agents configured: ${agents.length}`, 'info');
    addLog(`Data sources: ${blocks.filter(b => b.type === 'datasource').length}`, 'info');
    try {
      await streamEvents('execute', {
        data_sources: M.requestDataSources(cfg),
        user_question: '',
        agents: agents.map(a => M.requestAgent(a, app.env.models)),
      });
    } catch (e) {
      addLog(`Error: ${e.message}`, 'error');
    } finally {
      app.running = null;
      saveCurrent();
    }
  },

  /* Run one agent alone. Its input is the last message seen on its subscribe
     topic (kept with the config's results), so a pipeline can be re-run step
     by step; its output reaches views and passive data sources only. */
  async runAgent(agent) {
    if (app.running) return;
    const cfg = app.cfg;
    saveCurrent();
    app.running = agent.id;
    delete app.agentStatus[agent.id];
    const topic = M.normalizeTopic(agent.subscribeTopic);
    const last = topic ? cfg.lastMessages[topic] : undefined;
    const input = last !== undefined ? last : (topic === 'start' ? 'System initialized' : '');
    if (cfg.logs && !cfg.logs.endsWith('\n\n')) cfg.logs += '\n';
    addLog(`Running agent "${agent.title}" alone`, 'info');
    addLog(last !== undefined
      ? `Input: last message published on "${agent.subscribeTopic}"`
      : `No earlier message on "${agent.subscribeTopic || '(no topic)'}": running with ${input ? 'the START message' : 'an empty input'}`, 'info');
    try {
      await streamEvents('execute/agent', {
        agent: M.requestAgent(agent, app.env.models),
        data_sources: M.requestDataSources(cfg),
        input,
        user_question: '',
      });
    } catch (e) {
      addLog(`Error: ${e.message}`, 'error');
      app.agentStatus[agent.id] = { state: 'error', message: e.message };
    } finally {
      app.running = null;
      saveCurrent();
    }
  },

  /* ── environment (model list) ── */
  addModel() { app.env.models.push(M.normalizeModel({ name: '', type: 'llm', source: 'internal' })); },
  removeModel(i) { app.env.models.splice(i, 1); },
  onModelSourceChange(m) {
    if (m.source === 'external') {
      m.type = 'llm';
      if (!m.provider) m.provider = (app.env.providers.find(p => p.configured) || app.env.providers[0] || {}).name || '';
    } else {
      m.provider = '';
    }
  },
  async resetModels() {
    if (!(await ask('Replace the model list with the original model set?', 'Reset'))) return;
    M.storage.clearEnv();
    app.env.models = app.env.defaults.map(m => ({ ...m }));
  },
};

function moveBlock(blockId, targetRow, zone) {
  const rows = app.cfg.rows;
  const srcRow = rows.find(r => r.blocks.some(b => b.id === blockId));
  if (!srcRow) return;
  const block = srcRow.blocks.find(b => b.id === blockId);
  if ((zone === 'left' || zone === 'right') && srcRow === targetRow) {
    targetRow.blocks.splice(targetRow.blocks.indexOf(block), 1);
    if (zone === 'left') targetRow.blocks.unshift(block); else targetRow.blocks.push(block);
    return;
  }
  srcRow.blocks.splice(srcRow.blocks.indexOf(block), 1);
  if (!srcRow.blocks.length) rows.splice(rows.indexOf(srcRow), 1);
  if (zone === 'left') targetRow.blocks.unshift(block);
  else if (zone === 'right') targetRow.blocks.push(block);
  else {
    const index = rows.indexOf(targetRow) + (zone === 'after' ? 1 : 0);
    rows.splice(index, 0, { id: M.newRowId(), blocks: [block] });
  }
}

async function importParsed(json, fallbackTitle, { confirmReplace }) {
  const parsed = M.parseImport(json, fallbackTitle);
  saveCurrent();
  if (parsed.kind === 'package') {
    const existing = parsed.configs.filter(c => M.storage.has(c.id));
    if (confirmReplace && existing.length &&
        !(await ask(`${existing.length} of the ${parsed.configs.length} versions in this package are already in local storage. Replace them?`, 'Replace'))) return;
    for (const c of parsed.configs) {
      M.storage.save(M.toDocument(c, { results: true }));
      if (store && canEdit(c.id)) setPending(c.id, true);
    }
    scheduleSync();
    // continue on the latest version: no successor inside the package
    const ids = new Set(parsed.configs.map(c => c.id));
    const heads = parsed.configs.filter(c => !c.nextVersion || !ids.has(c.nextVersion));
    const latest = (heads.length ? heads : parsed.configs)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).pop();
    await openStored(latest.id);
    toast(`Imported ${parsed.configs.length} version(s) of "${latest.title}"; opened v${latest.version}`, 'success');
    return;
  }
  const cfg = parsed.config;
  if (confirmReplace && M.storage.has(cfg.id) && cfg.id !== app.cfg.id) {
    const stored = M.storage.load(cfg.id);
    if (!(await ask(`"${stored.title}" v${stored.version} (saved ${fmtDate(stored.updatedAt)}) is already in local storage with this ID. Replace it with the imported file?`, 'Replace'))) return;
  } else if (confirmReplace && cfg.id === app.cfg.id &&
             !(await ask('The imported file is the configuration open now. Replace your current work with it?', 'Replace'))) {
    return;
  }
  setConfig(cfg);
  lastSavedSignature = null;
  saveCurrent();
  toast(parsed.legacy ? `Imported 1.x configuration as "${cfg.title}" ({x} placeholders converted to {{x}})`
                      : `Imported "${cfg.title}" v${cfg.version}`, 'success');
}

/* ── server events ───────────────────────────────────────────────────── */

async function streamEvents(url, body) {
  const response = await api(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const flush = chunk => {
    for (const line of chunk.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      let data;
      try { data = JSON.parse(line.slice(6)); } catch { continue; }   // skip malformed JSON
      handleEvent(data);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {   // events may span reads
      flush(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 2);
    }
  }
  if (buffer.trim()) flush(buffer);
}

function handleEvent(data) {
  const cfg = app.cfg;
  const blocks = M.allBlocks(cfg);
  const setStatus = (id, state, message = '') => { if (id) app.agentStatus[id] = { state, message }; };
  const clip = (text, n) => (text.length > n ? `${text.substring(0, n)}...` : text);
  switch (data.type) {
    case 'bus_init':
      addLog(data.single_agent ? `Bus initialized for agent "${data.single_agent}" alone` : 'Bus initialized', 'bus'); break;
    case 'agent_subscribed':
      addLog(`Agent "${data.agent}" subscribed to topic "${data.topic}"`, 'bus'); break;
    case 'datasource_subscribed':
      addLog(`Data source "${data.datasource}" subscribed to topic "${data.topic}"`, 'bus'); break;
    case 'datasource_updated':
      addLog(`Data source "${data.datasource}" ${data.appended ? 'appended' : 'updated'} ${data.split_last_line ? 'last line from' : 'with message from'} "${data.topic}"`, 'bus');
      for (const ds of blocks) if (ds.type === 'datasource' && ds.label === data.datasource) ds.content = data.content;
      break;
    case 'datasource_dispatched':
      addLog(`Data source "${data.datasource}" dispatched row ${data.row} to "${data.publish_topic}"`, 'bus'); break;
    case 'datasource_exhausted':
      addLog(`Data source "${data.datasource}" has no more rows for "${data.topic}"`, 'bus'); break;
    case 'message_published': {
      addLog(`Published to "${data.topic}": ${clip(data.content, 100)}`, 'bus');
      const topic = M.normalizeTopic(data.topic);
      cfg.lastMessages[topic] = data.content;
      for (const view of blocks) {
        if (view.type !== 'view' || view.kind === 'logs' || M.normalizeTopic(view.subscribeTopic) !== topic || !topic) continue;
        if (view.kind === 'ner') {
          try {
            const parsed = JSON.parse(data.content);
            view.content = parsed.text || data.content;
            view.entities = parsed.entities || [];
          } catch { view.content = data.content; view.entities = []; }
        } else {
          view.content = data.content;
        }
      }
      break;
    }
    case 'agent_triggered':
      setStatus(data.agent_id, 'running');
      addLog(`Agent "${data.agent}" triggered by topic "${data.topic}"`, 'agent'); break;
    case 'agent_processing':
      addLog(`Agent "${data.agent}" processing...`, 'agent'); break;
    case 'database_initializing':
      addLog('Initializing database for SQL agent...', 'info'); break;
    case 'database_ready':
      addLog('Database ready', 'success'); break;
    case 'agent_input':
      addLog(`Input: ${data.content}`, 'info'); break;
    case 'agent_output':
      addLog(`Output: ${clip(data.content, 200)}`, 'info'); break;
    case 'sql_result':
      addLog(`SQL Query executed: ${data.rows} rows returned`, 'success'); break;
    case 'prolog_result':
      addLog(`Prolog query executed: ${data.solutions} solutions returned`, 'success'); break;
    case 'ner_to_prolog_result':
      addLog(`NER converted to ${data.fact_count} Prolog facts`, 'success'); break;
    case 'agent_completed':
      setStatus(data.agent_id, 'done');
      addLog(`Agent "${data.agent}" completed`, 'success'); break;
    case 'no_subscribers':
      addLog(`No subscribers for topic "${data.topic}"`, 'error'); break;
    case 'execution_complete':
      addLog(data.single_agent ? `=== AGENT "${data.single_agent}" COMPLETE ===` : '\n=== EXECUTION COMPLETE ===', 'success'); break;
    case 'error':
      setStatus(data.agent_id, 'error', data.message);
      addLog(`Error: ${data.message}`, 'error'); break;
  }
}

/* ── components ──────────────────────────────────────────────────────── */

const NER_PALETTE = ['char', 'place', 'trans', 'text', 'state', 'err']
  .map(n => ({ color: `var(--c-tag-${n})`, bg: `var(--c-tag-${n}-bg)` }))
  .concat([{ color: 'var(--c-accent)', bg: 'var(--c-accent-light)' }])
  .map(c => ({ ...c, border: `color-mix(in srgb, ${c.color} 45%, transparent)` }));
const nerLabel = e => (e.entity_type || e.label || e.entity_group || e.type || 'ENT').toUpperCase();

const NerView = {
  props: ['view'],
  setup(props) {
    const types = computed(() => [...new Set((props.view.entities || []).map(nerLabel))]);
    const colorOf = label => NER_PALETTE[Math.max(0, types.value.indexOf(label)) % NER_PALETTE.length];
    const parts = computed(() => {
      const text = props.view.content || '';
      const entities = [...(props.view.entities || [])].sort((a, b) => (a.start || 0) - (b.start || 0));
      const out = [];
      let last = 0;
      for (const e of entities) {
        const label = nerLabel(e);
        const word = e.word || e.text || '';
        if (e.start !== undefined && e.end !== undefined && e.start >= last) {
          if (e.start > last) out.push({ text: text.substring(last, e.start) });
          out.push({ label, word: word || text.substring(e.start, e.end) });
          last = e.end;
        } else if (e.start === undefined) {
          out.push({ label, word });
        }
      }
      if (last < text.length) out.push({ text: text.substring(last) });
      return out;
    });
    const groups = computed(() => {
      const map = {};
      for (const e of props.view.entities || []) {
        const label = nerLabel(e);
        const word = (e.word || e.text || '').trim();
        map[label] = map[label] || { count: 0, words: new Map() };
        map[label].count++;
        if (word) {
          const w = map[label].words.get(word) || { count: 0, score: null };
          w.count++;
          if (e.score !== undefined && (w.score === null || e.score > w.score)) w.score = e.score;
          map[label].words.set(word, w);
        }
      }
      return Object.entries(map).map(([label, g]) => ({
        label, count: g.count, words: [...g.words.entries()].sort((a, b) => b[1].count - a[1].count),
      }));
    });
    const rawJson = computed(() => {
      try {
        const parsed = JSON.parse(props.view.content || 'null');
        if (parsed && typeof parsed === 'object') return JSON.stringify(parsed, null, 2);
      } catch { /* plain text */ }
      return JSON.stringify({ text: props.view.content || '', entities: props.view.entities || [] }, null, 2);
    });
    const tabs = [['highlighted', 'Highlighted Text'], ['list', 'Entities List'], ['aggregated', 'By Type'], ['raw', 'Raw']];
    return { types, colorOf, parts, groups, rawJson, tabs, empty: M.VIEW_KINDS.ner.empty };
  },
  template: `
  <div class="field">
    <div class="seg">
      <button v-for="[key, label] in tabs" :key="key" :class="{active: view.nerTab === key}" @click="view.nerTab = key">[[ label ]]</button>
    </div>
  </div>
  <template v-if="view.nerTab === 'highlighted'">
    <div v-if="types.length" class="ner-legend">
      <span v-for="t in types" :key="t" :style="{color: colorOf(t).color}"><b :style="{background: colorOf(t).bg, border: '1px solid ' + colorOf(t).border}"></b>[[ t ]]</span>
    </div>
    <div class="view-box ner-text">
      <template v-if="view.content || view.entities.length">
        <template v-for="(p, i) in parts" :key="i">
          <span v-if="!p.label">[[ p.text ]]</span>
          <span v-else class="ner-ent">
            <span class="lbl" :style="{color: colorOf(p.label).color}">[[ p.label ]]</span>
            <span class="word" :style="{background: colorOf(p.label).bg, color: colorOf(p.label).color, borderColor: colorOf(p.label).border}">[[ p.word ]]</span>
          </span>
        </template>
      </template>
      <p v-else class="empty-note">[[ empty ]]</p>
    </div>
  </template>
  <div v-else-if="view.nerTab === 'list'" class="view-box">
    <div v-if="view.entities.length" class="ner-grid">
      <div v-for="(e, i) in view.entities" :key="i" class="ner-card" :style="{borderLeftColor: colorOf(nerLabel(e)).border}">
        <strong>[[ e.word || e.text ]]</strong>
        <span :style="{color: colorOf(nerLabel(e)).color, fontWeight: 600}">[[ nerLabel(e) ]]</span>
        <div v-if="e.score !== undefined" class="muted">Score: [[ (e.score * 100).toFixed(1) ]]%</div>
        <div v-if="e.start !== undefined" class="muted">Position: [[ e.start ]]–[[ e.end ]]</div>
      </div>
    </div>
    <p v-else class="empty-note">[[ view.content ? 'No structured entities available.' : empty ]]</p>
  </div>
  <div v-else-if="view.nerTab === 'aggregated'" class="view-box">
    <template v-if="groups.length">
      <div v-for="g in groups" :key="g.label" class="ner-group">
        <div class="ner-group-head" :style="{background: colorOf(g.label).bg, color: colorOf(g.label).color}">
          <span>[[ g.label ]]</span><span class="ner-count" :style="{background: colorOf(g.label).color}">[[ g.count ]]</span>
        </div>
        <div class="ner-group-words">
          <span v-for="[word, meta] in g.words" :key="word" class="ner-chip"
                :title="meta.score !== null ? 'Best score: ' + (meta.score * 100).toFixed(1) + '%' : undefined"
                :style="{background: colorOf(g.label).bg, color: colorOf(g.label).color, borderColor: colorOf(g.label).border}">
            [[ word ]]<span v-if="meta.count > 1" class="ner-count" :style="{background: colorOf(g.label).color}">×[[ meta.count ]]</span>
          </span>
        </div>
      </div>
    </template>
    <p v-else class="empty-note">[[ view.content ? 'No structured entities available.' : empty ]]</p>
  </div>
  <textarea v-else class="inp code view-out" readonly :value="rawJson" :placeholder="empty"></textarea>
  `,
  methods: { nerLabel },
};

const TextualView = {
  props: ['view'],
  setup(props) {
    const html = computed(() => (props.view.content ? DOMPurify.sanitize(marked.parse(props.view.content)) : ''));
    return { app, html, empty: M.VIEW_KINDS.textual.empty };
  },
  /* The Raw/Markdown choice is part of the configuration: set in development
     mode, applied as is in user mode. */
  template: `
  <div v-if="app.devMode" class="field">
    <div class="seg" title="How this view shows its content in user mode">
      <button :class="{active: view.renderMode !== 'markdown'}" @click="view.renderMode = 'raw'">Raw</button>
      <button :class="{active: view.renderMode === 'markdown'}" @click="view.renderMode = 'markdown'">Markdown</button>
    </div>
  </div>
  <div v-if="view.renderMode === 'markdown'" class="view-box markdown">
    <div v-if="html" v-html="html"></div>
    <p v-else class="empty-note">[[ empty ]]</p>
  </div>
  <textarea v-else class="inp view-out" readonly :value="view.content" :placeholder="empty"></textarea>
  `,
};

const LogView = {
  setup() {
    const box = ref(null);
    watch(() => app.cfg.logs, () => nextTick(() => { if (box.value) box.value.scrollTop = box.value.scrollHeight; }));
    return { app, box, empty: M.VIEW_KINDS.logs.empty };
  },
  template: `<textarea ref="box" class="inp code view-out" readonly :value="app.cfg.logs" :placeholder="empty"></textarea>`,
};

const BlockCard = {
  components: { NerView, TextualView, LogView },
  props: ['block'],
  setup(props) {
    const showMeta = ref(false);
    const b = props.block;
    const icon = computed(() => (b.type === 'agent' ? 'ti-robot'
      : b.type === 'datasource' ? (b.kind === 'pdf' ? 'ti-file-type-pdf' : 'ti-database')
      : b.kind === 'ner' ? 'ti-tags' : b.kind === 'logs' ? 'ti-terminal-2' : 'ti-file-text'));
    const title = computed({
      get: () => (b.type === 'datasource' ? b.label : b.title),
      set: v => { if (b.type === 'datasource') b.label = v; else b.title = v; },
    });
    const model = computed(() => (b.type === 'agent' && b.kind === 'model' ? findModel(b.model) : null));
    // System prompt and temperature: LLMs only (a model not in the environment runs as an Ollama LLM).
    const isLlm = computed(() => b.type === 'agent' && b.kind === 'model' && model.value?.type !== 'ner');
    const status = computed(() => app.agentStatus[b.id] || null);
    const duplicateLabel = computed(() => b.type === 'datasource' && !!b.label &&
      M.allBlocks(app.cfg).some(o => o !== b && o.type === 'datasource' && o.label.trim().toLowerCase() === b.label.trim().toLowerCase()));
    const badge = computed(() => {
      if (b.type === 'agent') {
        if (b.kind !== 'model') return { text: M.AGENT_KINDS.find(k => k.value === b.kind).label };
        if (!b.model) return { text: 'no model', cls: 'warn' };
        if (!model.value) return { text: `${b.model} (not in environment)`, cls: 'warn' };
        const m = model.value;
        return { text: m.source === 'external' ? `${m.name} · ${providerLabel(m.provider)}` : m.name,
                 title: m.description || '' };
      }
      if (b.type === 'datasource') {
        if (!app.devMode) return null;
        return duplicateLabel.value
          ? { text: `{{${b.label}}} duplicate`, cls: 'warn', title: 'Another data source has the same label' }
          : { text: `{{${b.label}}}`, cls: 'sub', title: 'Inject this data source into prompts with this placeholder' };
      }
      return null;
    });
    const internalModels = computed(() => app.env.models.filter(m => m.name && m.source === 'internal'));
    const externalModels = computed(() => app.env.models.filter(m => m.name && m.source === 'external'));
    const providerNote = m => (app.env.providers.find(p => p.name === m.provider)?.configured === false ? ' (no key)' : '');
    // PDF data source
    const docInput = ref(null);
    const openDoc = ref(null);          // document whose text is shown
    const fileDrag = ref(false);
    const docIcon = d => (/\.pdf$/i.test(d.name) ? 'ti-file-type-pdf' : 'ti-file-text');
    const docStats = d => [d.pages != null ? `${d.pages} page${d.pages === 1 ? '' : 's'}` : '',
                           `${d.words.toLocaleString()} words`].filter(Boolean).join(' · ');
    const pickDocuments = event => { const files = event.target.files; actions.addDocuments(b, files).finally(() => { event.target.value = ''; }); };
    const hasFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
    const onFileDragOver = event => { if (b.kind === 'pdf' && hasFiles(event)) { event.preventDefault(); fileDrag.value = true; } };
    const onFileDrop = event => {
      fileDrag.value = false;
      if (b.kind !== 'pdf' || !event.dataTransfer?.files?.length) return;
      event.preventDefault();
      actions.addDocuments(b, event.dataTransfer.files);
    };
    return { app, a: actions, M, showMeta, icon, title, model, isLlm, status, badge,
             internalModels, externalModels, providerLabel, providerNote, modelKey: M.modelKey,
             docInput, openDoc, fileDrag, docIcon, docStats, pickDocuments, onFileDragOver, onFileDrop };
  },
  template: `
  <article :id="'block-' + block.id" class="block" :class="['block-' + block.type, {
      'is-hidden': !block.visible, dragging: app.drag.blockId === block.id, running: app.running === block.id || status?.state === 'running' }]"
      :draggable="app.drag.armed === block.id"
      @dragstart="a.onDragStart($event, block)" @dragend="a.onDragEnd()">
    <header class="block-header">
      <span v-if="app.devMode" class="drag-handle" title="Drag to move; drop beside another block to share its row"
            @mousedown="a.armDrag(block.id)"><i class="ti ti-grip-vertical"></i></span>
      <i class="ti block-icon" :class="icon"></i>
      <input class="block-title" v-model="title" :readonly="!app.devMode"
             :placeholder="block.type === 'datasource' ? 'Label' : 'Title'" :aria-label="block.type + ' title'">
      <span v-if="badge" class="block-badge" :class="badge.cls" :title="badge.title || badge.text">[[ badge.text ]]</span>
      <span class="block-actions">
        <span v-if="status" class="agent-status" :class="status.state" :title="status.message || status.state">
          <i class="ti" :class="status.state === 'running' ? 'ti-loader-2 spin' : status.state === 'done' ? 'ti-circle-check' : 'ti-alert-triangle'"></i>
        </span>
        <button v-if="block.type === 'agent'" class="icon-btn run" :disabled="!!app.running"
                title="Run this agent alone" aria-label="Run this agent alone" @click="a.runAgent(block)">
          <i class="ti" :class="app.running === block.id ? 'ti-loader-2 spin' : 'ti-player-play'"></i>
        </button>
        <button class="icon-btn" :class="{active: showMeta, 'has-meta': !!block.description}"
                title="Metadata: description" aria-label="Metadata" @click="showMeta = !showMeta">
          <i class="ti ti-info-circle"></i>
        </button>
        <template v-if="app.devMode">
          <button class="icon-btn" :title="block.visible ? 'Visible in user mode' : 'Hidden in user mode'"
                  @click="block.visible = !block.visible"><i class="ti" :class="block.visible ? 'ti-eye' : 'ti-eye-off'"></i></button>
          <button class="icon-btn danger" title="Delete block" @click="a.removeBlock(block)"><i class="ti ti-trash"></i></button>
        </template>
      </span>
    </header>

    <div v-if="showMeta" class="block-meta field">
      <label>Description</label>
      <textarea v-model="block.description" class="inp meta-text" rows="3" placeholder="Describe this block: purpose, expected input and output, notes…"></textarea>
    </div>

    <div class="block-body">
      <!-- agent -->
      <template v-if="block.type === 'agent'">
        <div v-if="app.devMode" class="field-row">
          <div class="field" style="flex: 0 1 180px">
            <label>Agent kind</label>
            <select v-model="block.kind" class="inp">
              <option v-for="k in M.AGENT_KINDS" :key="k.value" :value="k.value">[[ k.label ]]</option>
            </select>
          </div>
          <div v-if="block.kind === 'model'" class="field grow">
            <label>Model</label>
            <select v-model="block.model" class="inp">
              <option value="" disabled>Select a model…</option>
              <optgroup v-if="internalModels.length" label="Internal">
                <option v-for="m in internalModels" :key="modelKey(m)" :value="modelKey(m)">[[ m.name ]] — [[ m.type.toUpperCase() ]]</option>
              </optgroup>
              <optgroup v-if="externalModels.length" label="External">
                <option v-for="m in externalModels" :key="modelKey(m)" :value="modelKey(m)">[[ m.name ]] · [[ providerLabel(m.provider) ]][[ providerNote(m) ]]</option>
              </optgroup>
              <option v-if="block.model && !model" :value="block.model">[[ block.model ]] (not in environment)</option>
            </select>
          </div>
          <div v-if="isLlm" class="field temp-field">
            <label>Temperature</label>
            <input v-model.number="block.temperature" type="number" min="0" :max="M.MAX_TEMPERATURE" step="0.05" class="inp"
                   :title="'0 to ' + M.MAX_TEMPERATURE + '; default ' + M.DEFAULT_TEMPERATURE">
          </div>
        </div>
        <!-- System prompt: folded, it is still sent but hidden in User Mode. -->
        <div v-if="isLlm && (app.devMode || !block.systemFolded)" class="field system-field">
          <button v-if="app.devMode" type="button" class="fold-toggle field-label" :aria-expanded="!block.systemFolded"
                  :title="block.systemFolded ? 'Folded: sent, but hidden in User Mode' : 'Open: shown in User Mode too'"
                  @click="block.systemFolded = !block.systemFolded">
            <i class="ti" :class="block.systemFolded ? 'ti-chevron-right' : 'ti-chevron-down'"></i>System prompt
            <span v-if="block.systemFolded" class="fold-note">[[ block.systemPrompt.trim() ? '· hidden in user mode' : '· empty, none sent' ]]</span>
          </button>
          <label v-else>System prompt</label>
          <textarea v-if="!block.systemFolded" v-model="block.systemPrompt" class="inp code" rows="3"
                    placeholder="Optional; empty sends none. Inject with {{input}}, {{question}} or a data source label, as in the prompt"></textarea>
        </div>
        <template v-if="block.kind === 'prolog'">
          <div class="field">
            <label>Facts / rules</label>
            <textarea v-model="block.factsRules" class="inp code" rows="5"
                      placeholder="Prolog facts and rules, e.g. parent(john, mary). The input is appended unless {{input}} appears here."></textarea>
          </div>
          <div class="field">
            <label>Query</label>
            <textarea v-model="block.query" class="inp code" rows="2" placeholder="Prolog query, e.g. parent(john, X)."></textarea>
          </div>
        </template>
        <div v-else class="field">
          <label>[[ block.kind === 'sql' ? 'SQL template' : block.kind === 'ner2prolog' ? 'NER JSON template' : 'Prompt template' ]]</label>
          <textarea v-model="block.prompt" class="inp code" rows="5"
                    :placeholder="block.kind === 'model'
                      ? 'Inject with {{input}}, {{question}} or a data source label such as {{Data1}} (case insensitive)'
                      : 'Leave empty to use the input as is, or inject with {{input}} and data source labels'"></textarea>
        </div>
        <div v-if="app.devMode" class="field-row">
          <div class="field"><label>Subscribe topic</label>
            <input v-model="block.subscribeTopic" class="inp" placeholder="e.g. START (case insensitive)"></div>
          <div class="field"><label>Publish topic</label>
            <input v-model="block.publishTopic" class="inp" placeholder="Optional; empty publishes nothing"></div>
        </div>
        <div v-if="status?.state === 'error'" class="block-error">[[ status.message ]]</div>
      </template>

      <!-- data source -->
      <template v-else-if="block.type === 'datasource'">
        <div v-if="app.devMode" class="field-row">
          <div class="field" style="flex: 0 1 220px">
            <label>Type</label>
            <select v-model="block.kind" class="inp">
              <option v-for="k in M.DATASOURCE_KINDS" :key="k.value" :value="k.value">[[ k.label ]]</option>
            </select>
          </div>
        </div>
        <div v-if="block.kind === 'pdf'" class="field doc-zone" :class="{ 'file-over': fileDrag }"
             @dragover="onFileDragOver" @dragleave="fileDrag = false" @drop="onFileDrop">
          <label>Documents</label>
          <ul v-if="block.documents.length" class="doc-list">
            <li v-for="(d, i) in block.documents" :key="i" class="doc-item">
              <div class="doc-row">
                <i class="ti" :class="docIcon(d)"></i>
                <span class="doc-name" :title="d.name">[[ d.name ]]</span>
                <span class="doc-stats">[[ docStats(d) ]]</span>
                <span v-if="d.truncated" class="block-badge warn" title="Too long for one prompt: only the beginning is kept">cut</span>
                <button class="icon-btn" :class="{ active: openDoc === d.name }" title="Show extracted text"
                        aria-label="Show extracted text" @click="openDoc = openDoc === d.name ? null : d.name"><i class="ti ti-align-left"></i></button>
                <button class="icon-btn danger" title="Remove document" aria-label="Remove document"
                        :disabled="!!app.extracting[block.id]" @click="a.removeDocument(block, d)"><i class="ti ti-x"></i></button>
              </div>
              <textarea v-if="openDoc === d.name" class="inp code doc-text" rows="8" readonly :value="d.text" aria-label="Extracted text"></textarea>
            </li>
          </ul>
          <p v-else class="doc-empty">Add PDF or TXT files (or drop them here). Their text is injected into prompts with <code>{{[[ block.label ]]}}</code>.</p>
          <div class="doc-actions">
            <button class="tb-btn ghost small" :disabled="!!app.extracting[block.id] || block.documents.length >= M.MAX_DOCUMENTS"
                    @click="docInput.click()" aria-label="Add documents">
              <i class="ti" :class="app.extracting[block.id] ? 'ti-loader-2 spin' : 'ti-upload'"></i>
              [[ app.extracting[block.id] ? 'Converting…' : 'Add PDF or TXT' ]]
            </button>
            <input ref="docInput" type="file" multiple hidden accept=".pdf,.txt,.md,application/pdf,text/plain"
                   class="doc-input" @change="pickDocuments">
            <span v-if="block.documents.length" class="muted">[[ block.documents.length ]] / [[ M.MAX_DOCUMENTS ]]</span>
          </div>
        </div>
        <div v-else class="field">
          <label>Content</label>
          <textarea v-model="block.content" class="inp code" rows="5"
                    :placeholder="block.kind === 'active' ? 'field1, field2\\nvalue1a, value2a\\nvalue1b, value2b' : 'Enter content, upload a file, or receive it from the bus…'"></textarea>
        </div>
        <template v-if="app.devMode">
          <div v-if="block.kind === 'active'" class="field-row">
            <div class="field"><label>First topic</label><input v-model="block.firstTopic" class="inp" placeholder="e.g. FIRST_ROW"></div>
            <div class="field"><label>Next topic</label><input v-model="block.nextTopic" class="inp" placeholder="e.g. NEXT_ROW"></div>
            <div class="field"><label>Publish topic</label><input v-model="block.publishTopic" class="inp" placeholder="e.g. CSV_ROW"></div>
          </div>
          <template v-else-if="block.kind === 'passive'">
            <div class="field"><label>Subscribe topic</label>
              <input v-model="block.subscribeTopic" class="inp" placeholder="Optional: content is replaced by messages on this topic"></div>
            <div class="field-row">
              <label class="check"><input type="checkbox" v-model="block.appendContent"> Append content</label>
              <label class="check"><input type="checkbox" v-model="block.splitLastLine"> Split last line</label>
            </div>
          </template>
          <div v-if="block.kind !== 'pdf'" class="field"><label>Upload file (appended)</label>
            <input type="file" accept=".txt,.csv" class="file-inp" @change="a.uploadInto(block, $event)"></div>
        </template>
      </template>

      <!-- view -->
      <template v-else>
        <div v-if="app.devMode && block.kind !== 'logs'" class="field">
          <label>Subscribe topic</label>
          <input v-model="block.subscribeTopic" class="inp" placeholder="e.g. RESULT_TOPIC; empty receives nothing">
        </div>
        <ner-view v-if="block.kind === 'ner'" :view="block"></ner-view>
        <textual-view v-else-if="block.kind === 'textual'" :view="block"></textual-view>
        <log-view v-else></log-view>
      </template>
    </div>
  </article>
  `,
};

/* ── root ────────────────────────────────────────────────────────────── */

const Root = {
  components: { BlockCard },
  setup() {
    provide('app', app);
    const importInput = ref(null);

    const rowBlocks = row => row.blocks.filter(b => app.devMode || b.visible);
    const visibleRows = computed(() => app.cfg.rows.filter(r => rowBlocks(r).length));
    const blocks = computed(() => M.allBlocks(app.cfg));
    const hasAgents = computed(() => blocks.value.some(b => b.type === 'agent'));
    const hasLogView = computed(() => blocks.value.some(b => b.type === 'view' && b.kind === 'logs'));
    const rowClasses = row => ({
      split: rowBlocks(row).length > 1,
      [`drop-${app.drag.zone}`]: app.drag.rowId === row.id && !!app.drag.zone,
    });

    /* Load dialog */
    const showOlder = ref(false);
    const loadTab = ref('mine');   // platform: mine | shared
    const summaries = computed(() => {
      void app.storedVersion; void app.modal; void app.lastSaved; void remote.list; void remote.pending;   // refresh triggers
      return allSummaries();
    });
    // "Earlier": a later version exists that this user can see.
    const hasLater = s => !!s.nextVersion && summaries.value.some(o => o.id === s.nextVersion);
    const storedList = computed(() => {
      let all = summaries.value;
      if (remote.on) all = all.filter(s => (loadTab.value === 'shared') === (s.mine === false));
      return showOlder.value ? all : all.filter(s => !hasLater(s) || s.id === app.cfg.id);
    });
    // Configurations from before the platform stored them: offered for upload.
    const localOnly = computed(() => (remote.on
      ? summaries.value.filter(s => s.local && !remote.known[s.id] && !isPending(s.id)) : []));
    // Someone else's shared configuration open now: its owner's name.
    const sharedBy = computed(() => {
      const k = remote.on && remote.known[app.cfg.id];
      return k && !k.canEdit ? (k.owner?.name || 'another user') : null;
    });
    const currentPending = computed(() => remote.on && remote.pending.includes(app.cfg.id));

    /* Version dialog */
    const versionDraft = ref('');
    const familyLabels = () => new Set(M.versionFamily(app.cfg.id, summaries.value).map(s => s.version));
    const versionError = computed(() => {
      const label = versionDraft.value.trim();
      if (!label) return 'Enter a version label.';
      if (label === app.cfg.version || familyLabels().has(label)) return `Version ${label} already exists for this configuration.`;
      return '';
    });
    const nextVersionTitle = computed(() => {
      void app.modal;
      const next = app.cfg.nextVersion && summaries.value.find(s => s.id === app.cfg.nextVersion);
      return next && !sharedBy.value ? next.version : null;
    });
    // An untouched New Config has nothing to store as a version.
    const pristine = computed(() => isPristine());
    function openVersionDialog() {
      if (app.running || pristine.value) return;
      saveCurrent();
      versionDraft.value = M.suggestNextVersion(app.cfg.version, familyLabels());
      app.modal = 'version';
    }
    function confirmVersion() {
      if (!versionError.value) actions.createVersion(versionDraft.value.trim());
    }

    /* Export dialog */
    const exportOpts = reactive({ pkg: false, results: false });
    const familySize = computed(() => M.versionFamily(app.cfg.id, summaries.value).length || 1);

    /* Environment dialog */
    const duplicateModelKeys = computed(() => {
      const seen = new Set(), dup = new Set();
      for (const m of app.env.models) { const k = M.modelKey(m); if (m.name && seen.has(k)) dup.add(k); seen.add(k); }
      return dup;
    });

    function startImport() { importInput.value?.click(); }

    return { app, a: actions, M, importInput, startImport, rowBlocks, visibleRows, hasAgents, hasLogView, rowClasses,
             showOlder, storedList, loadTab, hasLater, localOnly, sharedBy, currentPending, fmtDate, versionDraft, versionError, nextVersionTitle, openVersionDialog, confirmVersion, pristine,
             exportOpts, familySize, duplicateModelKeys, providerLabel, answerAsk };
  },
  template: `
  <div v-if="app.auth.state === 'checking'" class="loading">Loading…</div>
  <div v-else-if="app.auth.state === 'signin'" class="signin">
    <i class="ti ti-topology-star-3 logo-icon"></i>
    <h1>LLM Agents</h1>
    <p>Sign in with a pre-authorized Google account.</p>
    <div id="signin-button"></div>
    <p v-if="app.auth.error" class="signin-error">[[ app.auth.error ]]</p>
    <p><a href="/">Mundorum home</a></p>
  </div>
  <template v-else>
  <header id="topbar">
    <div class="tb-row">
      <i class="ti ti-topology-star-3 logo-icon" title="Pub/Sub Multi-Agent System"></i>
      <input id="config-title" v-model="app.cfg.title" :readonly="!app.devMode" aria-label="Configuration name"
             :style="{width: Math.min(Math.max(app.cfg.title.length + 2, 12), 60) + 'ch'}">
      <button class="icon-btn" :class="{active: app.showConfigMeta, 'has-meta': !!app.cfg.description}"
              title="Configuration description" aria-label="Configuration description"
              @click="app.showConfigMeta = !app.showConfigMeta"><i class="ti ti-info-circle"></i></button>
      <span class="version-chip" title="Configuration version"><i class="ti ti-git-branch"></i>v[[ app.cfg.version ]]</span>
      <span v-if="sharedBy" class="chip shared-chip" :title="'Shared by ' + sharedBy + ': your changes stay in this browser; Save as my copy keeps them as your own version'"><i class="ti ti-users"></i>Shared by [[ sharedBy ]]</span>
      <button class="tb-btn ghost small" :disabled="!!app.running || pristine" @click="openVersionDialog"
              :title="pristine ? 'Nothing to version yet: change or save this new configuration first'
                               : 'Store this version and continue on a new version'"><i class="ti ti-versions"></i>New version</button>
      <span class="tb-sep"></span>
      <label class="dev-toggle">Development mode <input type="checkbox" class="toggle" v-model="app.devMode"></label>
      <span v-if="app.devMode" class="sys-version" title="System version">v[[ M.SYSTEM_VERSION ]]</span>
      <button v-if="app.devMode" class="icon-btn" title="Environment configuration: models" aria-label="Environment configuration"
              @click="app.modal = 'env'"><i class="ti ti-adjustments"></i></button>
      <template v-if="app.auth.user">
        <span class="tb-divider"></span>
        <a class="icon-btn" href="/" title="Mundorum home" aria-label="Mundorum home"><i class="ti ti-apps"></i></a>
        <span class="user-chip" :title="app.auth.user.email">
          <img v-if="app.auth.user.picture" :src="app.auth.user.picture" alt="" referrerpolicy="no-referrer">
          <i v-else class="ti ti-user"></i>
        </span>
        <button class="icon-btn" title="Sign out" aria-label="Sign out" @click="a.signOut()"><i class="ti ti-logout"></i></button>
      </template>
    </div>
    <div class="tb-row toolbar">
      <button class="tb-btn ghost" :disabled="!!app.running" @click="a.newConfig()"><i class="ti ti-file-plus"></i>New Config</button>
      <button v-if="sharedBy" class="tb-btn ghost" :disabled="!!app.running" @click="a.saveAsCopy()"
              :title="'Save as a new version of your own, linked to this one; the original by ' + sharedBy + ' stays unchanged'"><i class="ti ti-copy"></i>Save as my copy</button>
      <button v-else class="tb-btn ghost" @click="a.save()" :title="app.remote.on ? 'Save to the platform' : 'Save to local storage in this browser'"><i class="ti ti-device-floppy"></i>Save Config</button>
      <button class="tb-btn ghost" :disabled="!!app.running" @click="a.openLoad()" :title="app.remote.on ? 'Load yours or a shared one from the platform' : 'Load from local storage in this browser'"><i class="ti ti-folder-open"></i>Load Config</button>
      <span class="tb-divider"></span>
      <button class="tb-btn ghost" :disabled="!!app.running" @click="startImport" title="Import a configuration or version package file"><i class="ti ti-file-import"></i>Import Config</button>
      <input ref="importInput" type="file" accept=".json,application/json" hidden @change="a.importFile($event)">
      <button class="tb-btn ghost" @click="app.modal = 'export'" title="Export to a file"><i class="ti ti-file-export"></i>Export Config</button>
      <span class="tb-sep"></span>
      <span v-if="pristine" class="saved-note" title="A new, unchanged configuration is not saved automatically; Save Config stores it">Not saved</span>
      <span v-else-if="currentPending" class="saved-note" :class="{warn: !app.remote.syncing}"
            :title="app.remote.error || 'Saved in this browser; it goes to the platform shortly'">[[ app.remote.syncing ? 'Saving…' : 'Not on the platform yet' ]]</span>
      <span v-else-if="app.lastSaved" class="saved-note"
            :title="sharedBy ? 'Saved in this browser only' : app.remote.on ? 'Saved to the platform' : 'Saved in local storage in this browser'">Saved [[ app.lastSaved.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'}) ]]</span>
      <button class="tb-btn run-all" :disabled="!!app.running || !hasAgents" @click="a.runAll()" title="Run the whole publish/subscribe composition">
        <i class="ti" :class="app.running === 'all' ? 'ti-loader-2 spin' : 'ti-player-play'"></i>[[ app.running === 'all' ? 'Running…' : 'Run all' ]]
      </button>
    </div>
  </header>

  <section v-if="app.showConfigMeta" class="config-meta">
    <div class="config-meta-inner field">
      <label>Configuration description</label>
      <textarea v-model="app.cfg.description" class="inp meta-text" rows="3" placeholder="What this configuration does, how to use it, notes…"></textarea>
    </div>
  </section>

  <main id="stack-area">
    <div class="stack">
      <div v-if="!visibleRows.length" class="empty-stack">
        <i class="ti ti-stack-2"></i>
        [[ app.devMode ? 'Empty configuration: add blocks below.' : 'Nothing to show. Turn on development mode to edit.' ]]
      </div>
      <div v-for="row in visibleRows" :key="row.id" class="stack-row" :class="rowClasses(row)"
           @dragover="a.onDragOver($event, row)" @dragleave="a.onDragLeave($event, row)" @drop="a.onDrop($event, row)">
        <block-card v-for="b in rowBlocks(row)" :key="b.id" :block="b"></block-card>
      </div>
      <div v-if="app.devMode" class="add-bar">
        <span class="add-bar-label">Add</span>
        <button class="tb-btn ghost" @click="a.addBlock('agent', 'model')"><i class="ti ti-robot"></i>Agent</button>
        <button class="tb-btn ghost" @click="a.addBlock('datasource', 'passive')"><i class="ti ti-database"></i>Data source</button>
        <button class="tb-btn ghost" @click="a.addBlock('datasource', 'pdf')"><i class="ti ti-file-type-pdf"></i>PDF</button>
        <button class="tb-btn ghost" @click="a.addBlock('view', 'textual')"><i class="ti ti-file-text"></i>Textual view</button>
        <button class="tb-btn ghost" @click="a.addBlock('view', 'ner')"><i class="ti ti-tags"></i>NER view</button>
        <button class="tb-btn ghost" :disabled="hasLogView" @click="a.addBlock('view', 'logs')"
                :title="hasLogView ? 'There is already a log view' : ''"><i class="ti ti-terminal-2"></i>Log view</button>
      </div>
    </div>
  </main>

  <!-- Load -->
  <div v-if="app.modal === 'load'" class="modal-backdrop" @click.self="app.modal = null">
    <div class="modal-card">
      <div class="modal-header">
        <div class="modal-title"><i class="ti ti-folder-open"></i>Load configuration</div>
        <button class="modal-close" @click="app.modal = null"><i class="ti ti-x"></i></button>
      </div>
      <div class="modal-body">
        <div v-if="app.remote.on" class="lib-head">
          <div class="seg">
            <button :class="{active: loadTab === 'mine'}" @click="loadTab = 'mine'">Mine</button>
            <button :class="{active: loadTab === 'shared'}" @click="loadTab = 'shared'">Shared with everyone</button>
          </div>
          <span v-if="app.remote.error" class="form-error small" :title="app.remote.error">Platform unreachable: showing this browser's copies</span>
        </div>
        <div v-if="app.remote.on && loadTab === 'mine' && localOnly.length" class="warn-box upload-box">
          [[ localOnly.length ]] configuration(s) are only in this browser.
          <button class="tb-btn small" @click="a.uploadLocal(localOnly)"><i class="ti ti-cloud-upload"></i>Send to the platform</button>
        </div>
        <label class="check"><input type="checkbox" v-model="showOlder"> Show earlier versions</label>
        <table v-if="storedList.length" class="lib-table">
          <thead><tr><th>Configuration</th><th>Version</th>
            <th v-if="app.remote.on && loadTab === 'shared'">Owner</th>
            <th v-if="app.remote.on && loadTab === 'mine'">Shared</th>
            <th>Saved</th><th></th></tr></thead>
          <tbody>
            <tr v-for="s in storedList" :key="s.id" :class="{current: s.id === app.cfg.id}">
              <td><div class="lib-name">[[ s.title ]] <span v-if="s.id === app.cfg.id" class="chip ok">open</span>
                    <span v-if="app.remote.on && s.local" class="chip" :title="app.remote.pending.includes(s.id) ? 'Goes to the platform at the next save' : 'Only in this browser'">this browser</span></div>
                  <div v-if="s.description" class="muted small">[[ s.description.length > 140 ? s.description.slice(0, 140) + '…' : s.description ]]</div></td>
              <td>v[[ s.version ]] <span v-if="hasLater(s)" class="chip" title="A later version exists">earlier</span></td>
              <td v-if="app.remote.on && loadTab === 'shared'" class="muted">[[ s.owner?.name || '?' ]]</td>
              <td v-if="app.remote.on && loadTab === 'mine'">
                <input v-if="!s.local" type="checkbox" class="toggle" :checked="s.isPublic" @change="a.toggleShare(s)"
                       :title="s.isPublic ? 'Shared with every user: click to make it private' : 'Private: click to share it with every user'"
                       :aria-label="'Share ' + s.title">
                <span v-else class="muted small" title="Send it to the platform first">—</span>
              </td>
              <td class="muted">[[ fmtDate(s.updatedAt) ]]</td>
              <td class="actions">
                <button class="tb-btn small" :disabled="s.id === app.cfg.id" @click="a.loadStored(s.id)">Open</button>
                <button v-if="s.canEdit !== false" class="lib-del" :title="app.remote.on && !s.local ? 'Delete from the platform' : 'Delete from local storage'" @click="a.deleteStored(s)"><i class="ti ti-trash"></i></button>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-else class="lib-empty">[[ !app.remote.on ? 'No configurations in local storage.'
                                         : loadTab === 'mine' ? 'You have no configurations yet.' : 'No configurations are shared yet.' ]]</div>
        <p v-if="app.remote.on" class="muted small">Configurations are stored on the platform, private until you share them.
           A shared one opens for everyone; only you can change it, others save their own copy. Your current work is saved before another one opens.</p>
        <p v-else class="muted small">Configurations live in this browser's local storage. Your current work is saved before another one opens.</p>
      </div>
    </div>
  </div>

  <!-- Version -->
  <div v-if="app.modal === 'version'" class="modal-backdrop" @click.self="app.modal = null">
    <div class="modal-card narrow">
      <div class="modal-header">
        <div class="modal-title"><i class="ti ti-versions"></i>New version</div>
        <button class="modal-close" @click="app.modal = null"><i class="ti ti-x"></i></button>
      </div>
      <div class="modal-body">
        <p v-if="sharedBy">Version <b>v[[ app.cfg.version ]]</b> belongs to [[ sharedBy ]] and stays as stored.
           The new version is your own copy, with its own ID and a link back to it.</p>
        <p v-else>Version <b>v[[ app.cfg.version ]]</b> will be stored [[ app.remote.on ? 'on the platform' : 'in local storage' ]] as it is now, with a link to the new version.
           You then continue working on the new version, a copy with its own ID.</p>
        <p v-if="nextVersionTitle" class="warn-box">This version already has a later version (v[[ nextVersionTitle ]]).
           The new version starts a branch, and this version's link will point to it.</p>
        <div class="field">
          <label>New version label</label>
          <input v-model="versionDraft" class="inp" @keyup.enter="confirmVersion" v-focus>
        </div>
        <div v-if="versionError" class="form-error">[[ versionError ]]</div>
      </div>
      <div class="modal-actions">
        <button class="tb-btn ghost" @click="app.modal = null">Cancel</button>
        <button class="tb-btn" :disabled="!!versionError" @click="confirmVersion"><i class="ti ti-git-branch"></i>Create version</button>
      </div>
    </div>
  </div>

  <!-- Export -->
  <div v-if="app.modal === 'export'" class="modal-backdrop" @click.self="app.modal = null">
    <div class="modal-card narrow">
      <div class="modal-header">
        <div class="modal-title"><i class="ti ti-file-export"></i>Export configuration</div>
        <button class="modal-close" @click="app.modal = null"><i class="ti ti-x"></i></button>
      </div>
      <div class="modal-body">
        <label class="radio-card" :class="{active: !exportOpts.pkg}">
          <input type="radio" :value="false" v-model="exportOpts.pkg">
          <span><b>This version</b> (v[[ app.cfg.version ]])<br><span class="fname">[[ M.configFileName(app.cfg) ]]</span></span>
        </label>
        <label class="radio-card" :class="{active: exportOpts.pkg}">
          <input type="radio" :value="true" v-model="exportOpts.pkg">
          <span><b>Version package</b>: all [[ familySize ]] linked version(s)<br><span class="fname">[[ M.packageFileName(app.cfg) ]]</span></span>
        </label>
        <label class="check"><input type="checkbox" v-model="exportOpts.results"> Include results (view contents, execution log)</label>
      </div>
      <div class="modal-actions">
        <button class="tb-btn ghost" @click="app.modal = null">Cancel</button>
        <button class="tb-btn" @click="a.exportConfig(exportOpts)"><i class="ti ti-download"></i>Export</button>
      </div>
    </div>
  </div>

  <!-- Environment -->
  <div v-if="app.modal === 'env'" class="modal-backdrop" @click.self="app.modal = null">
    <div class="modal-card wide">
      <div class="modal-header">
        <div class="modal-title"><i class="ti ti-adjustments"></i>Environment configuration: models</div>
        <button class="modal-close" @click="app.modal = null"><i class="ti ti-x"></i></button>
      </div>
      <div class="modal-body">
        <p class="muted">Models offered to <b>Model prompt</b> agents. <b>Internal</b> models run on this server
          (LLM through Ollama, NER through transformers); <b>external</b> models are called through a provider's API.
          This list is kept in this browser.</p>
        <table class="lib-table">
          <thead><tr><th>Model</th><th>Type</th><th>Source</th><th>Provider</th><th>Description</th><th></th></tr></thead>
          <tbody>
            <tr v-for="(m, i) in app.env.models" :key="i">
              <td><input v-model.trim="m.name" class="inp code" placeholder="model id" :style="duplicateModelKeys.has(M.modelKey(m)) ? 'border-color: var(--c-danger)' : ''"></td>
              <td><select v-model="m.type" class="inp" :disabled="m.source === 'external'">
                    <option value="llm">LLM</option><option value="ner">NER</option></select></td>
              <td><select v-model="m.source" class="inp" @change="a.onModelSourceChange(m)">
                    <option value="internal">Internal</option><option value="external">External</option></select></td>
              <td>
                <select v-if="m.source === 'external'" v-model="m.provider" class="inp">
                  <option v-for="p in app.env.providers" :key="p.name" :value="p.name">[[ p.label ]][[ p.configured ? '' : ' (no key)' ]]</option>
                </select>
                <span v-else class="muted small">[[ m.type === 'ner' ? 'transformers' : 'Ollama' ]]</span>
              </td>
              <td><input v-model="m.description" class="inp" placeholder="optional"></td>
              <td class="actions"><button class="lib-del" title="Remove model" @click="a.removeModel(i)"><i class="ti ti-trash"></i></button></td>
            </tr>
          </tbody>
        </table>
        <div v-if="duplicateModelKeys.size" class="form-error">The same model appears more than once.</div>
        <div class="field-row">
          <button class="tb-btn ghost" @click="a.addModel()"><i class="ti ti-plus"></i>Add model</button>
          <button class="tb-btn ghost" @click="a.resetModels()"><i class="ti ti-history"></i>Reset to original set</button>
        </div>
        <div class="modal-section-title">External providers</div>
        <ul class="provider-list">
          <li v-for="p in app.env.providers" :key="p.name">
            <i class="ti" :class="p.configured ? 'ti-circle-check ok' : 'ti-alert-triangle warn'"></i>
            <b>[[ p.label ]]</b>
            <span class="muted">[[ p.configured ? 'API key configured on the server' : 'no API key on the server' ]]</span>
          </li>
          <li v-if="!app.env.providers.length" class="muted">Server environment unavailable.</li>
        </ul>
        <p class="muted small">The server reads each key from <code>secrets/&lt;provider&gt;_api_key</code>
          (or <code>&lt;PROVIDER&gt;_API_KEY_FILE</code> / <code>&lt;PROVIDER&gt;_API_KEY</code>). Keys never reach the browser.</p>
      </div>
    </div>
  </div>

  <!-- Confirmation (above any open dialog) -->
  <div v-if="app.ask" class="modal-backdrop ask-backdrop" @click.self="answerAsk(false)" @keydown.esc="answerAsk(false)">
    <div class="modal-card narrow" role="alertdialog" aria-modal="true">
      <div class="modal-body"><p class="ask-msg">[[ app.ask.message ]]</p></div>
      <div class="modal-actions">
        <button class="tb-btn ghost" @click="answerAsk(false)">Cancel</button>
        <button v-if="app.ask.altLabel" class="tb-btn ghost" @click="answerAsk('alt')">[[ app.ask.altLabel ]]</button>
        <button class="tb-btn" :class="{danger: app.ask.danger}" @click="answerAsk(true)" v-focus>[[ app.ask.okLabel ]]</button>
      </div>
    </div>
  </div>

  </template>

  <div class="toasts">
    <div v-for="t in app.toasts" :key="t.id" class="toast" :class="t.kind">
      <i class="ti" :class="t.kind === 'error' ? 'ti-alert-triangle' : t.kind === 'success' ? 'ti-circle-check' : 'ti-info-circle'"></i>[[ t.msg ]]
    </div>
  </div>
  `,
};

/* ── startup ─────────────────────────────────────────────────────────── */

async function loadEnvironment() {
  let server = null;
  try {
    const response = await api('environment');
    if (response.ok) server = await response.json();
  } catch { /* offline: handled below */ }
  app.env.providers = server?.providers || [];
  app.env.defaults = (server?.defaultModels || []).map(M.normalizeModel);
  const saved = M.storage.loadEnv();
  app.env.models = (saved?.models || app.env.defaults).map(M.normalizeModel);
  if (!server) toast('Could not read the server environment: the model list may be incomplete.', 'error');
  // Persist edits from now on (the original set stays implicit until edited).
  watch(() => app.env.models, models => M.storage.saveEnv({ models }), { deep: true });
  app.env.ready = true;
}

async function start() {
  if (!(await platformSignIn())) return;
  const params = new URLSearchParams(window.location.search);
  app.devMode = !['user', 'final'].includes(params.get('mode'));   // final: 1.x name
  await loadEnvironment();
  await startPlatformStorage();

  const setupUrl = params.get('setup');
  let loaded = false;
  if (setupUrl) {
    try {
      const response = await fetch(setupUrl);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const name = decodeURIComponent(setupUrl.split('/').pop().split('?')[0]).replace(/\.json$/i, '');
      await importParsed(await response.json(), name, { confirmReplace: false });
      lastSavedSignature = null;   // saved once ready
      addLog(`Initial setup loaded from ${setupUrl}`, 'success');
      loaded = true;
    } catch (e) {
      toast(`Failed to fetch initial setup: ${e.message}`, 'error');
    }
  }
  if (!loaded) {
    const id = M.storage.getCurrentId();
    if (!(id && (store || M.storage.has(id)) && await openStored(id, { quiet: true }))) setConfig(M.newConfig(), { fresh: true });
  }
  ready = true;
  saveCurrent();

  // Keep the browser tab title in step with the configuration name.
  watch(() => app.cfg.title, t => { document.title = `${t || 'Untitled'} · Pub/Sub Agents`; }, { immediate: true });
  // Save before the page goes away (closing, reloading, switching apps on mobile).
  window.addEventListener('beforeunload', () => saveCurrent());
  window.addEventListener('pagehide', () => saveCurrent());
  // Inside the platform, also send it now: the page may not come back.
  document.addEventListener('visibilitychange', () => {
    leaving = document.visibilityState === 'hidden';
    if (leaving) { saveCurrent(); if (store && remote.pending.length) syncNow(); }
  });
  // A pressed drag handle released without dragging must not leave the block draggable.
  window.addEventListener('mouseup', () => { if (!app.drag.blockId) app.drag.armed = null; });
}

const vueApp = createApp(Root);
vueApp.config.compilerOptions.delimiters = ['[[', ']]'];
vueApp.directive('focus', { mounted: el => el.focus() });
vueApp.mount('#app');
start();
