import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStatusBoard, statusBoardPath, STATUS_ASKS_KEPT } from './status-board.mjs';

function board(extra = {}) {
  const writes = [];
  let t = Date.parse('2026-12-15T20:00:00Z');
  const b = createStatusBoard({
    filePath: path.join(os.tmpdir(), `status-board-test-${process.pid}-${Math.random()}.json`),
    version: '0.3.6',
    now: () => (t += 1000),
    write: (file, body) => writes.push(JSON.parse(body)),
    debounceMs: 0,
    ...extra,
  });
  return { b, writes };
}

describe('status board', () => {
  it('names a client by its login host and counts its calls; non-OAuth callers are left out', () => {
    const { b, writes } = board();
    b.clientNamed('oauth:aaaa', 'chatgpt.com');
    b.clientSeen('oauth:aaaa', 'ask_bot');
    b.clientSeen('oauth:aaaa', 'cli');
    b.clientSeen('master', 'health');
    const s = writes.at(-1);
    assert.deepEqual(Object.keys(s.clients), ['oauth:aaaa']);
    assert.equal(s.clients['oauth:aaaa'].host, 'chatgpt.com');
    assert.equal(s.clients['oauth:aaaa'].calls, 2);
    assert.equal(s.clients['oauth:aaaa'].lastAction, 'cli');
    assert.equal(s.version, '0.3.6');
  });

  it('keeps one row per ask, newest first, updated in place, and a bounded list', () => {
    const { b } = board();
    b.askUpdated({ askId: 'msg_1', bot: 'Orky', client: 'oauth:a', status: 'waiting' });
    b.askUpdated({ askId: 'msg_2', bot: 'Laramie', client: 'oauth:a', status: 'waiting' });
    b.askUpdated({ askId: 'msg_1', bot: 'Orky', client: 'oauth:a', status: 'answered' });
    let s = b.snapshot();
    assert.deepEqual(s.asks.map((a) => `${a.askId}:${a.status}`), ['msg_2:waiting', 'msg_1:answered']);
    for (let i = 0; i < STATUS_ASKS_KEPT + 5; i++) b.askUpdated({ askId: `msg_x${i}`, bot: 'B', status: 'waiting' });
    s = b.snapshot();
    assert.equal(s.asks.length, STATUS_ASKS_KEPT);
  });

  it('records failed logins with the client host and the caller IP', () => {
    const { b } = board();
    b.authFailed({ host: 'grok.com', ip: '203.0.113.9' });
    const f = b.snapshot().authFailures[0];
    assert.equal(f.host, 'grok.com');
    assert.equal(f.ip, '203.0.113.9');
    assert.ok(f.at);
  });

  it('flush writes nothing when nothing changed, so a --version run never overwrites the live file', () => {
    const { b, writes } = board({ debounceMs: 60_000 });
    b.flush();
    assert.equal(writes.length, 0);
    b.clientSeen('oauth:a', 'cli');
    assert.equal(writes.length, 0, 'debounced');
    b.flush();
    assert.equal(writes.length, 1);
    b.flush();
    assert.equal(writes.length, 1);
  });

  it('carries clients, asks and failures over from the file a previous process wrote', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'status-board-')), 'status.json');
    fs.writeFileSync(file, JSON.stringify({ clients: { 'oauth:a': { host: 'claude.ai' } }, asks: [{ askId: 'msg_1' }], authFailures: [] }));
    const s = createStatusBoard({ filePath: file, write: () => {} }).snapshot();
    assert.equal(s.clients['oauth:a'].host, 'claude.ai');
    assert.equal(s.asks[0].askId, 'msg_1');
  });

  it('is on for HTTP, off for stdio, and ORCA_BRIDGE_STATUS_FILE overrides both', () => {
    assert.equal(statusBoardPath({ env: {}, stdio: false, auditDir: '/a' }), '/a/status.json');
    assert.equal(statusBoardPath({ env: {}, stdio: true, auditDir: '/a' }), null);
    assert.equal(statusBoardPath({ env: { ORCA_BRIDGE_STATUS_FILE: '/x.json' }, stdio: true, auditDir: '/a' }), '/x.json');
    assert.equal(statusBoardPath({ env: { ORCA_BRIDGE_STATUS_FILE: 'off' }, stdio: false, auditDir: '/a' }), null);
  });
});
