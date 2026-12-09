/*
 * Configuration storage in the Mundorum platform database. Pure JavaScript,
 * no Vue: app.js decides when to sync and what to show.
 *
 * Used only inside the platform (GET platform reports `configsApi`). Local
 * storage stays the working copy and the cache: every save writes it first
 * (synchronous, so saving on page exit still works), and marks the config
 * "pending". Pending configs are sent to the platform (PUT) soon after, and
 * at the next visit if the page closed first.
 *
 * Server API (agents/server/agents_app/configs.py in the platform):
 *   GET    <base>              {configs: [summary]}
 *   GET    <base><id>/         {config: summary, document}
 *   PUT    <base><id>/         {document, revision} → {config} | 409 {config?} | 403
 *   DELETE <base><id>/         204
 *   POST   <base><id>/share/   {public} → {config}
 * summary = {id, title, version, description, previousVersion, nextVersion,
 *            createdAt, updatedAt, owner: {name, email}, isPublic, mine,
 *            canEdit, revision}
 *
 * Local storage (besides the configs themselves, see configmodel.js):
 *   pubsub-agents:pending   [id]: saved here, not yet on the platform
 *   pubsub-agents:platform  {id: summary}: last state seen on the platform
 */

const PENDING_KEY = 'pubsub-agents:pending';
const KNOWN_KEY = 'pubsub-agents:platform';

function readJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback; } catch { return fallback; }
}

export class PlatformError extends Error {
  constructor(message, status, body = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/* `request(url, options)` is the app's api(): fetch with the platform token. */
export function createPlatformStore(request, base) {
  async function call(path, options = {}) {
    const response = await request(base + path, options);
    if (response.status === 204) return { status: 204 };
    const body = await response.json().catch(() => ({}));
    return { status: response.status, ok: response.ok, body };
  }
  const json = body => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const fail = (r, what) => new PlatformError(r.body?.detail || `${what} failed (HTTP ${r.status})`, r.status, r.body);
  const path = id => `${encodeURIComponent(id)}/`;

  return {
    async list() {
      const r = await call('');
      if (!r.ok) throw fail(r, 'Listing configurations');
      return r.body.configs || [];
    },
    /* {config, document}, or null when it does not exist or is not visible. */
    async get(id) {
      const r = await call(path(id));
      if (r.status === 404) return null;
      if (!r.ok) throw fail(r, 'Loading the configuration');
      return r.body;
    },
    /* → {config} on success; throws PlatformError (409 conflict with
       body.config = the stored summary, 409 without it = id taken by a
       private config, 403 = not yours). */
    async put(doc, revision, { keepalive = false } = {}) {
      const options = { method: 'PUT', ...json({ document: doc, revision }) };
      // keepalive lets the request finish after the page is gone, but
      // browsers cap such bodies at 64 KiB.
      if (keepalive && options.body.length < 60000) options.keepalive = true;
      const r = await call(path(doc.id), options);
      if (!r.ok) throw fail(r, 'Saving to the platform');
      return r.body;
    },
    async remove(id) {
      const r = await call(path(id), { method: 'DELETE' });
      if (r.status !== 204 && r.status !== 404) throw fail(r, 'Deleting');
    },
    async share(id, isPublic) {
      const r = await call(`${path(id)}share/`, { method: 'POST', ...json({ public: isPublic }) });
      if (!r.ok) throw fail(r, 'Sharing');
      return r.body.config;
    },
  };
}

/* JSON with sorted keys: the platform stores documents as jsonb, which
   does not keep key order, so equal documents may serialize differently. */
export function canonicalJson(value) {
  const sort = v => (Array.isArray(v) ? v.map(sort)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v);
  return JSON.stringify(sort(value));
}

/* Bookkeeping kept in local storage, so it survives reloads. */
export const tracking = {
  pending: () => new Set(readJson(PENDING_KEY, [])),
  setPending(ids) { localStorage.setItem(PENDING_KEY, JSON.stringify([...ids])); },
  known: () => readJson(KNOWN_KEY, {}),
  setKnown(map) { localStorage.setItem(KNOWN_KEY, JSON.stringify(map)); },
};
