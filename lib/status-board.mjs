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
