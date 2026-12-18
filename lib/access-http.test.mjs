/**
 * ORCA_BRIDGE_AUTH=cloudflare-access over HTTP: every request needs a valid
 * Access JWT, and the bridge's own OAuth and master-token entrances are gone.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermeticEnv } from './test-env.mjs';
import { AUD, TEAM, makeJwt, makeKey } from './access-jwt-fixture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '../server.mjs');
const TOKEN = 'access-test-master-token-0123456789abcdef';
const PROTOCOL = '2025-11-25';
const key = makeKey('k1');
const stranger = makeKey('k1');

let child;
let certs;
let base;
const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-http-audit-'));
const readStatus = () => JSON.parse(fs.readFileSync(path.join(auditDir, 'status.json'), 'utf8'));
const settle = () => new Promise((r) => setTimeout(r, 800));

function startBridge(env) {
  const port = 21000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, [SERVER, '--port', String(port)], {
    env: Object.fromEntries(Object.entries({
      ...hermeticEnv(), ORCA_BRIDGE_TOKEN: TOKEN, ORCA_BRIDGE_DEBUG: '0', ORCA_BRIDGE_AUDIT_DIR: auditDir, ...env,
    }).filter(([, v]) => v !== undefined)),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stderr.on('data', (c) => { out += c; });
  const ready = new Promise((resolve) => {
    const t = setTimeout(() => resolve({ ok: false, out }), 5_000);
    proc.stdout.on('data', (c) => {
      out += c;
      if (/listening on 127\.0\.0\.1:/.test(out)) { clearTimeout(t); resolve({ ok: true, out }); }
    });
    proc.on('exit', (code) => { clearTimeout(t); resolve({ ok: false, out, code }); });
  });
  return { proc, ready, base: `http://127.0.0.1:${port}` };
}

before(async () => {
  certs = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [key.jwk] }));
  });
  await new Promise((r) => certs.listen(0, '127.0.0.1', r));
  const started = startBridge({
    ORCA_BRIDGE_TOKEN: undefined,
    ORCA_BRIDGE_AUTH: 'cloudflare-access',
    ORCA_BRIDGE_ACCESS_TEAM: TEAM,
    ORCA_BRIDGE_ACCESS_AUD: AUD,
    ORCA_BRIDGE_ACCESS_EMAILS: 'owner@example.com',
    ORCA_BRIDGE_ACCESS_CERTS_URL: `http://127.0.0.1:${certs.address().port}/cdn-cgi/access/certs`,
  });
  child = started.proc;
  base = started.base;
  const r = await started.ready;
  assert.ok(r.ok, `HTTP server did not listen: ${r.out}`);
});

after(async () => {
  child.kill('SIGTERM');
  await new Promise((r) => child.on('exit', r));
  certs.close();
});

const rpc = (headers, body) => fetch(`${base}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
  body: JSON.stringify(body),
});
const initialize = (headers, name = 'access-test') => rpc(headers, {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name, version: '0' } },
});
const jwt = (claims, k = key) => ({ 'cf-access-jwt-assertion': makeJwt(k, claims) });

describe('Cloudflare Access mode (no ORCA_BRIDGE_TOKEN set)', () => {
  it('refuses /mcp without a valid Access JWT', async () => {
    const none = await initialize({});
    assert.equal(none.status, 401);
    assert.equal(none.headers.get('www-authenticate'), null, 'Access, not the bridge, starts OAuth');
    assert.equal((await initialize(jwt({}, stranger))).status, 403);
    assert.equal((await initialize(jwt({ aud: ['other'] }))).status, 403);
    assert.equal((await initialize(jwt({ iss: 'https://x.cloudflareaccess.com' }))).status, 403);
    assert.equal((await initialize(jwt({ exp: Math.floor(Date.now() / 1000) - 600 }))).status, 403);
    assert.equal((await initialize(jwt({ email: 'someone@example.com' }))).status, 403);
  });

  it('turns off the bridge OAuth and the master token', async () => {
    assert.equal((await initialize({ authorization: `Bearer ${TOKEN}` })).status, 401);
    assert.equal((await initialize({ authorization: `Bearer ${TOKEN}`, ...jwt({}, stranger) })).status, 403);
    const viaPath = await fetch(`${base}/t/${TOKEN}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(viaPath.status, 401);
    for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp', '/register', '/token', '/authorize']) {
      const res = await fetch(`${base}${p}`, { method: p.startsWith('/.well-known') ? 'GET' : 'POST', body: p.startsWith('/.well-known') ? undefined : 'master_token=' + TOKEN });
      assert.equal(res.status, 401, p);
    }
    const signedIn = await fetch(`${base}/register`, { method: 'POST', headers: jwt({}), body: '{}' });
    assert.equal(signedIn.status, 404, 'no registration endpoint even with a JWT');
    const relay = await fetch(`${base}/worker/orch`, { method: 'POST', headers: { 'cf-ray': 'abc' }, body: '{}' });
    assert.equal(relay.status, 401, 'the worker relay is not reachable through the tunnel without a JWT');
  });

  it('lets a signed-in client in and keeps clients apart by app', async () => {
    const res = await initialize(jwt({ country: 'AR' }), 'ChatGPT');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result?.serverInfo?.name, 'orca-bridge');
    const sid = res.headers.get('mcp-session-id');
    const call = await rpc({ ...jwt({}), 'mcp-session-id': sid }, {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'orca', arguments: { action: 'guide' } },
    });
    assert.equal(call.status, 200);
    assert.equal((await rpc({ 'mcp-session-id': sid }, { jsonrpc: '2.0', id: 3, method: 'ping' })).status, 401, 'a session alone is not enough');
    assert.equal((await initialize(jwt({}), 'claude-ai')).status, 200);

    await settle();
    const clients = Object.entries(readStatus().clients);
    const keys = clients.map(([k]) => k);
    assert.equal(keys.length, 2, JSON.stringify(clients));
    assert.ok(keys.every((k) => /^access:[0-9a-f]{16}$/.test(k)));
    const chatgpt = clients.find(([, c]) => c.app?.name === 'ChatGPT')[1];
    assert.equal(chatgpt.access.email, 'owner@example.com');
    assert.equal(chatgpt.access.country, 'AR');
    assert.ok(chatgpt.calls >= 1, 'calls after initialize count for the same client');
  });
});

describe('default mode', () => {
  it('keeps the bridge OAuth when ORCA_BRIDGE_AUTH is unset', async () => {
    const started = startBridge({ ORCA_BRIDGE_AUDIT_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'access-http-default-')) });
    try {
      assert.ok((await started.ready).ok);
      const meta = await fetch(`${started.base}/.well-known/oauth-authorization-server`);
      assert.equal(meta.status, 200);
      assert.equal((await fetch(`${started.base}/register`, { method: 'POST', body: '{}' })).status, 201);
      const res = await fetch(`${started.base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...jwt({}, stranger) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(res.status, 200, 'the master token still works and the Access header is ignored');
      const denied = await fetch(`${started.base}/mcp`, { method: 'POST', body: '{}' });
      assert.match(denied.headers.get('www-authenticate') || '', /resource_metadata=/);
    } finally {
      started.proc.kill('SIGTERM');
      await new Promise((r) => started.proc.on('exit', r));
    }
  });

  it('still needs the master token outside Access mode', async () => {
    const r = await startBridge({ ORCA_BRIDGE_TOKEN: undefined }).ready;
    assert.equal(r.ok, false);
    assert.match(r.out, /FATAL: set ORCA_BRIDGE_TOKEN/);
  });

  it('refuses to start in Access mode without an AUD', async () => {
    const started = startBridge({ ORCA_BRIDGE_AUTH: 'cloudflare-access', ORCA_BRIDGE_ACCESS_TEAM: TEAM });
    const r = await started.ready;
    assert.equal(r.ok, false);
    assert.match(r.out, /FATAL: set ORCA_BRIDGE_ACCESS_AUD/);
  });
});
