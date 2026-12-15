/**
 * ask_bot end to end over stdio against a fake `orca`: the question is mailed
 * once from the bridge's sender, the answer is read from the sender's inbox,
 * a retry with the same requestId never mails the bot again, and an empty
 * window is a `waiting` checkpoint.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermeticEnv } from './test-env.mjs';
import { botAskRetryRequestId } from './bot-ask.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '../server.mjs');
const TOKEN = 'stdio-test-token-0123456789abcdef';
const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const dir = process.env.FAKE_DIR;
fs.appendFileSync(dir + '/argv.log', JSON.stringify({ args, session: process.env.ORCA_AGENT_SESSION_ID || null }) + '\\n');
const out = (o) => { process.stdout.write(JSON.stringify(o) + '\\n'); process.exit(0); };
const j = args.join(' ');
if (args[0] === 'status') out({ ok: true, result: { runtime: 'running', version: '1.4.310' } });
if (j.startsWith('terminal show')) {
  if (fs.existsSync(dir + '/closed')) out({ ok: true, result: { terminal: { handle: 'term_coord', connected: false, orphaned: true, exitCause: { kind: 'operator_close' } } } });
  out({ ok: true, result: { terminal: { handle: 'term_coord', title: 'coord', connected: true } } });
}
if (j.startsWith('bot chats')) out({ ok: true, result: { bot: 'Laramie', chats: [
  { id: 'chat-home', title: 'Home', home: true, lastAsked: 'x', lastSaid: 'older' },
  { id: 'chat-ask', title: 'Firma digital', lastAsked: '──── From: TERM_COORD (term_coord) (question)', lastSaid: 'No pude devolverle el análisis' },
] } });
if (j.startsWith('orchestration send')) out({ ok: true, result: { messageId: 'msg_ask1', next: 'Orky answers you by mail' } });
if (j.startsWith('orchestration inbox')) {
  let messages = [];
  try { messages = JSON.parse(fs.readFileSync(dir + '/inbox.json', 'utf8')); } catch {}
  out({ ok: true, result: { messages, count: messages.length } });
}
out({ ok: true, result: {} });
`;

let tmp;
let fakeOrca;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-askbot-'));
  fakeOrca = path.join(tmp, 'orca');
  fs.writeFileSync(fakeOrca, FAKE, { mode: 0o755 });
});
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function startBridge(envExtra = {}) {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const fakeDir = fs.mkdtempSync(path.join(tmp, 'fake-'));
  const child = spawn(process.execPath, [SERVER, '--stdio'], {
    env: {
      ...hermeticEnv(),
      HOME: home,
      FAKE_DIR: fakeDir,
      ORCA_BRIDGE_TOKEN: TOKEN,
      ORCA_BRIDGE_DEBUG: '0',
      ORCA_BRIDGE_STORE_SIGNER_KEY: KEY,
      ORCA_BRIDGE_STORE_SIGNER_SOCKET: '',
      ORCA_BRIDGE_STORE_SIGNER: '',
      ORCA_BRIDGE_SENDER_TERMINAL: 'term_coord',
      ORCA_CLI_COMMAND: fakeOrca,
      ...envExtra,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const got = new Map();
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  createInterface({ input: child.stdout }).on('line', (l) => {
    try { const m = JSON.parse(l); got.set(m.id, m); } catch { /* ignore */ }
  });
  const send = (o) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  const wait = async (id, ms = 20_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (got.has(id)) return got.get(id);
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timeout waiting for ${id}; stderr: ${stderr.slice(-600)}`);
  };
  const exited = new Promise((r) => child.on('exit', r));
  return {
    inbox: (rows) => fs.writeFileSync(path.join(fakeDir, 'inbox.json'), JSON.stringify(rows)),
    closeAskerTab: () => fs.writeFileSync(path.join(fakeDir, 'closed'), ''),
    calls: () => fs.readFileSync(path.join(fakeDir, 'argv.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    async init() {
      send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
      await wait('init');
      send({ method: 'notifications/initialized', params: {} });
    },
    async call(id, args) {
      send({ id, method: 'tools/call', params: { name: 'orca', arguments: args } });
      const r = await wait(id);
      const text = r.result?.content?.[0]?.text;
      return { isError: r.result?.isError, body: text && text.startsWith('{') ? JSON.parse(text) : r };
    },
    async close() {
      child.stdin.end();
      const t = setTimeout(() => child.kill('SIGKILL'), 15_000);
      const code = await exited;
      clearTimeout(t);
      return code;
    },
  };
}

const ANSWER = {
  id: 'msg_answer',
  from_handle: 'orca_session_id:chat1',
  to_handle: 'term_coord',
  type: 'status',
  thread_id: 'msg_ask1',
  payload: JSON.stringify({ requestId: 'msg_ask1', botAnswer: { from: 'Orky' } }),
  sequence: 10,
  created_at: '2026-12-15T19:46:54Z',
  body: 'pong',
};
const isSend = (c) => c.args[0] === 'orchestration' && c.args[1] === 'send';
const isInbox = (c) => c.args[0] === 'orchestration' && c.args[1] === 'inbox';

describe('ask_bot over stdio', () => {
  it('mails the question once from the sender and returns the answer text first', async () => {
    const statusFile = path.join(tmp, `status-${Date.now()}.json`);
    const b = startBridge({ ORCA_AGENT_SESSION_ID: 'caller-session', ORCA_BRIDGE_STATUS_FILE: statusFile });
    await b.init();
    b.inbox([ANSWER]);
    const args = { action: 'ask_bot', bot: 'Orky', chat: 'new', message: 'Reply with pong.', requestId: 'r1', waitMs: 5000 };
    const first = await b.call(1, args);
    assert.equal(first.isError, false);
    assert.equal(Object.keys(first.body)[0], 'text');
    assert.equal(first.body.text, 'pong');
    assert.equal(first.body.status, 'answered');
    assert.equal(first.body.askId, 'msg_ask1');

    const again = await b.call(2, args);
    assert.equal(again.body.askId, 'msg_ask1');
    assert.equal(again.body.text, 'pong');

    const sends = b.calls().filter(isSend);
    assert.equal(sends.length, 1, 'a retry with the same requestId does not mail the bot again');
    const argv = sends[0].args;
    assert.deepEqual(argv.slice(argv.indexOf('--to'), argv.indexOf('--to') + 2), ['--to', 'bot:Orky']);
    assert.equal(argv[argv.indexOf('--type') + 1], 'question');
    assert.equal(argv[argv.indexOf('--chat') + 1], 'new');
    assert.equal(argv[argv.indexOf('--from') + 1], 'term_coord');
    assert.equal(
      argv[argv.indexOf('--retry-request') + 1],
      botAskRetryRequestId({ clientKey: 'master', bot: 'Orky', requestId: 'r1' }),
    );
    const inbox = b.calls().find(isInbox).args;
    assert.equal(inbox[inbox.indexOf('--terminal') + 1], 'term_coord');
    assert.ok(b.calls().every((c) => c.session === null), 'orca children never carry the caller agent session');
    assert.equal(await b.close(), 0);
    const asks = JSON.parse(fs.readFileSync(statusFile, 'utf8')).asks;
    assert.deepEqual(asks.map((a) => [a.askId, a.bot, a.status]), [['msg_ask1', 'Orky', 'answered']]);
  });

  it('an empty window is a waiting checkpoint; askId resumes without sending', async () => {
    const b = startBridge();
    await b.init();
    const w = await b.call(1, { action: 'ask_bot', bot: 'Orky', message: 'Anything?', waitMs: 0 });
    assert.equal(w.isError, false);
    assert.equal(w.body.status, 'waiting');
    assert.equal(w.body.askId, 'msg_ask1');
    assert.equal(w.body.next.action, 'ask_bot');

    b.inbox([ANSWER]);
    const r = await b.call(2, { action: 'ask_bot', bot: 'Orky', askId: 'msg_ask1', waitMs: 0 });
    assert.equal(r.body.status, 'answered');
    assert.equal(b.calls().filter(isSend).length, 1);
    assert.equal(await b.close(), 0);
  });

  it('surfaces a question the bot asks back', async () => {
    const b = startBridge();
    await b.init();
    b.inbox([{ id: 'msg_q', type: 'question', from_handle: 'orca_session_id:chat9', thread_id: 'msg_q', sequence: 11, created_at: '2999-01-01T00:00:00Z', body: 'Which repository?' }]);
    const r = await b.call(1, { action: 'ask_bot', bot: 'Orky', message: 'Fix the bug', waitMs: 5000 });
    assert.equal(r.body.status, 'question');
    assert.equal(r.body.text, 'Which repository?');
    assert.equal(r.body.question.id, 'msg_q');
    assert.equal(await b.close(), 0);
  });

  it('stops waiting when the asking tab is closed, and says where the answer is', async () => {
    const b = startBridge();
    await b.init();
    const w = await b.call(1, { action: 'ask_bot', bot: 'Laramie', message: 'Analizá la firma digital', waitMs: 0 });
    assert.equal(w.body.status, 'waiting');
    b.closeAskerTab();
    const started = Date.now();
    const r = await b.call(2, { action: 'ask_bot', bot: 'Laramie', askId: w.body.askId, waitMs: 20000 });
    assert.ok(Date.now() - started < 10000, 'did not sit out the whole window');
    assert.equal(r.isError, false);
    assert.equal(r.body.status, 'undelivered');
    assert.equal(r.body.chat.id, 'chat-ask');
    assert.match(r.body.text, /No pude devolverle el análisis/);
    assert.equal(await b.close(), 0);
  });

  it('is a dispatch-tier action', async () => {
    const b = startBridge({ ORCA_BRIDGE_TOOLSETS: 'status' });
    await b.init();
    const r = await b.call(1, { action: 'ask_bot', bot: 'Orky', message: 'hi', waitMs: 0 });
    assert.equal(r.body.error, 'toolset_denied');
    assert.equal(r.body.required_tier, 'dispatch');
    assert.equal((() => { try { return b.calls().filter(isSend).length; } catch { return 0; } })(), 0);
    assert.equal(await b.close(), 0);
  });
});
