/**
 * What an HTTP bridge is doing right now, in a 0600 JSON file next to the audit
 * log, for a status bar or a script on the same host: which clients it has
 * (named by the site their login went back to), when each last called, the
 * bot questions in flight, and recent failed logins.
 *
 * A file and not an endpoint: the bridge's port is what a tunnel publishes, so
 * anything it serves without a token is served to the internet.
 * Informational only: nothing reads it back to make a decision.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomicPreservingOwner } from './store-signer.mjs';

export const STATUS_ASKS_KEPT = 20;
export const STATUS_AUTH_FAILURES_KEPT = 20;
export const STATUS_WRITE_DEBOUNCE_MS = 500;

function readExisting(filePath) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

/**
 * @param {{ filePath: string, version?: string, now?: () => number,
 *           write?: (file: string, body: string) => void, debounceMs?: number }} opts
 */
export function createStatusBoard({
  filePath,
  version = '',
  now = Date.now,
  write = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomicPreservingOwner(file, body, { mode: 0o600 });
  },
  debounceMs = STATUS_WRITE_DEBOUNCE_MS,
} = {}) {
  const iso = () => new Date(now()).toISOString();
  const previous = readExisting(filePath);
  const state = {
    version,
    pid: process.pid,
    startedAt: iso(),
    updatedAt: iso(),
    clients: previous.clients && typeof previous.clients === 'object' ? previous.clients : {},
    asks: Array.isArray(previous.asks) ? previous.asks : [],
    authFailures: Array.isArray(previous.authFailures) ? previous.authFailures : [],
  };
  let timer = null;
  let dirty = false;

  function flush() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!dirty) return;
    dirty = false;
    state.updatedAt = iso();
    try {
      write(filePath, JSON.stringify(state, null, 2));
    } catch (e) {
      console.error(`WARN: status board not written (${e?.code || e?.message || e})`);
    }
  }
  function changed() {
    dirty = true;
    if (debounceMs <= 0) return flush();
    if (!timer) {
      timer = setTimeout(flush, debounceMs);
      timer.unref?.();
    }
  }

  return {
    clientNamed(clientKey, host) {
      if (!clientKey || !host) return;
      const c = state.clients[clientKey] || (state.clients[clientKey] = { since: iso(), calls: 0 });
      c.host = host;
      changed();
    },
    clientSeen(clientKey, action) {
      if (!clientKey || !String(clientKey).startsWith('oauth:')) return;
      const c = state.clients[clientKey] || (state.clients[clientKey] = { since: iso(), calls: 0 });
      c.lastSeen = iso();
      c.lastAction = action || null;
      c.calls = (c.calls || 0) + 1;
      changed();
    },
    /** Merge what is known about who a client is; writes only when something changed. */
    clientDetails(clientKey, patch = {}) {
      if (!clientKey || !String(clientKey).startsWith('oauth:')) return;
      const c = state.clients[clientKey] || (state.clients[clientKey] = { since: iso(), calls: 0 });
      let differs = false;
      for (const [k, v] of Object.entries(patch)) {
        if (v == null || (typeof v === 'object' && !Object.keys(v).length)) continue;
        const merged = typeof v === 'object' ? { ...(c[k] || {}), ...v } : v;
        if (JSON.stringify(c[k]) !== JSON.stringify(merged)) {
          c[k] = merged;
          differs = true;
        }
      }
      if (differs) changed();
    },
    askUpdated({ askId, bot, client = null, status }) {
      if (!askId) return;
      const at = iso();
      let ask = state.asks.find((a) => a.askId === askId);
      if (!ask) {
        ask = { askId, bot, client, askedAt: at };
        state.asks.unshift(ask);
        state.asks.length = Math.min(state.asks.length, STATUS_ASKS_KEPT);
      }
      ask.status = status;
      ask.updatedAt = at;
      changed();
    },
    authFailed({ host = null, ip = null } = {}) {
      state.authFailures.unshift({ at: iso(), host, ip });
      state.authFailures.length = Math.min(state.authFailures.length, STATUS_AUTH_FAILURES_KEPT);
      changed();
    },
    /** Writes only what changed since the last write. */
    flush,
    snapshot: () => JSON.parse(JSON.stringify(state)),
  };
}

/** The board for this process: on in HTTP mode, off on stdio (several of those share one audit dir). */
export function statusBoardPath({ env = process.env, stdio = false, auditDir }) {
  const raw = env.ORCA_BRIDGE_STATUS_FILE;
  if (raw != null && String(raw).trim() !== '') {
    const v = String(raw).trim();
    return v === '0' || v.toLowerCase() === 'off' ? null : v;
  }
  return stdio ? null : path.join(auditDir, 'status.json');
}

const clip = (v, n = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** Who approved a login and from where, as Cloudflare tells the origin. */
export function approvalFromHeaders(headers = {}, at = new Date().toISOString()) {
  return compact({
    at,
    by: clip(headers['cf-access-authenticated-user-email']),
    ip: clip(headers['cf-connecting-ip'], 64),
    country: clip(headers['cf-ipcountry'], 8),
    userAgent: clip(headers['user-agent'], 300),
  });
}

/** What a client said about itself when it registered (RFC 7591). */
export function registrationSummary(body = {}) {
  return compact({
    name: clip(body.client_name, 100),
    uri: clip(body.client_uri),
    software: clip(body.software_id, 100),
    version: clip(body.software_version, 40),
  });
}

/** MCP `initialize` clientInfo. */
export function appFromClientInfo(info = {}) {
  return compact({ name: clip(info?.name, 100), title: clip(info?.title, 100), version: clip(info?.version, 40) });
}

/**
 * The account hints a provider puts in a tool call's `_meta`: ChatGPT sends an
 * anonymous, stable `openai/subject` per user, plus locale and a coarse
 * location. Only these keys are kept, whatever the vendor prefix.
 */
export function accountFromMeta(meta = {}) {
  const out = {};
  for (const [k, v] of Object.entries(meta || {})) {
    const key = k.split('/').pop();
    if (key === 'subject' || key === 'locale') out[key] = clip(String(v ?? ''), 200);
    else if (key === 'userLocation' && v && typeof v === 'object') {
      out.location = clip([v.city, v.region, v.country].filter(Boolean).join(', '), 120);
    }
  }
  return compact(out);
}
