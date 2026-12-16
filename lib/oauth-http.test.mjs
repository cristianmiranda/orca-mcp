/**
 * OAuth over HTTP with ORCA_BRIDGE_MASTER_TOKEN_MCP=0: the master token only
 * works on the /authorize form, and a client registering the way Grok Bot does
 * (several redirect URIs, some of them not https) still gets through.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermeticEnv } from './test-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '../server.mjs');
const TOKEN = 'oauth-test-master-token-0123456789abcdef';
const GROK_REDIRECT = 'https://grok.com/connectors-oauth-exchange-code/';
const PROTOCOL = '2025-11-25';

let child;
let base;
const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-http-audit-'));
const readStatus = () => JSON.parse(fs.readFileSync(path.join(auditDir, 'status.json'), 'utf8'));
const settle = () => new Promise((r) => setTimeout(r, 800));

before(async () => {
  const port = 20000 + Math.floor(Math.random() * 1000);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [SERVER, '--port', String(port)], {
    env: {
      ...hermeticEnv(),
      ORCA_BRIDGE_TOKEN: TOKEN,
      ORCA_BRIDGE_DEBUG: '0',
      ORCA_BRIDGE_MASTER_TOKEN_MCP: '0',
      ORCA_BRIDGE_REDIRECT_ALLOW: 'https://grok.com/,https://chatgpt.com/',
      ORCA_BRIDGE_PUBLIC_ORIGIN: base,
      ORCA_BRIDGE_AUDIT_DIR: auditDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const ready = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 5_000);
    child.stdout.on('data', (c) => {
      out += c;
      if (/listening on 127\.0\.0\.1:/.test(out)) { clearTimeout(t); resolve(true); }
    });
    child.on('exit', () => { clearTimeout(t); resolve(false); });
  });
  assert.ok(ready, `HTTP server did not listen: ${out}`);
});

after(async () => {
  child.kill('SIGTERM');
  await new Promise((r) => child.on('exit', r));
});

const initialize = (headers) => fetch(`${base}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
  body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'oauth-test', version: '0' } },
  }),
});

describe('OAuth with the master token limited to /authorize', () => {
  it('refuses the master token as a bearer and as a path token', async () => {
    assert.equal((await initialize({ authorization: `Bearer ${TOKEN}` })).status, 401);
    const viaPath = await fetch(`${base}/t/${TOKEN}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(viaPath.status, 401);
  });

  it('a Grok-style client registers, authorizes with the master token and calls /mcp', async () => {
    const reg = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Grok',
        software_version: '2.1',
        redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback', 'http://localhost:8787/callback', GROK_REDIRECT],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(reg.status, 201);
    const { client_id: clientId } = await reg.json();

    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const params = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: GROK_REDIRECT,
      code_challenge: challenge, code_challenge_method: 'S256', state: 's"<x>',
    });
    const page = await fetch(`${base}/authorize?${params}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /orca-bridge → grok\.com/);
    assert.ok(!html.includes('s"<x>'), 'query values are escaped in the form');

    const wrong = await fetch(`${base}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '203.0.113.9' },
      body: new URLSearchParams({ ...Object.fromEntries(params), master_token: 'not-the-token' }),
    });
    assert.equal(wrong.status, 401);

    const denied = await fetch(`${base}/authorize?${new URLSearchParams({ ...Object.fromEntries(params), redirect_uri: 'https://evil.example/cb' })}`);
    assert.equal(denied.status, 400);

    const granted = await fetch(`${base}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'cf-access-authenticated-user-email': 'owner@example.com',
        'cf-connecting-ip': '198.51.100.7',
        'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0',
      },
      body: new URLSearchParams({ ...Object.fromEntries(params), master_token: TOKEN }),
    });
    assert.equal(granted.status, 302);
    const back = new URL(granted.headers.get('location'));
    assert.equal(`${back.origin}${back.pathname}`, GROK_REDIRECT);
    assert.equal(back.searchParams.get('state'), 's"<x>');

    const tok = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: back.searchParams.get('code'),
        redirect_uri: GROK_REDIRECT, code_verifier: verifier, client_id: clientId,
      }),
    });
    assert.equal(tok.status, 200);
    const { access_token: accessToken } = await tok.json();
    const res = await initialize({ authorization: `Bearer ${accessToken}` });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result?.serverInfo?.name, 'orca-bridge');
    const call = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json',
        authorization: `Bearer ${accessToken}`, 'mcp-session-id': res.headers.get('mcp-session-id') || '',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'orca', arguments: { action: 'guide' }, _meta: { 'openai/subject': 'v1/acct-1', 'openai/locale': 'es-AR' } },
      }),
    });
    assert.equal(call.status, 200);

    await settle();
    const status = readStatus();
    const named = Object.values(status.clients).filter((c) => c.host === 'grok.com');
    assert.equal(named.length, 1, JSON.stringify(status.clients));
    assert.equal(named[0].approval.by, 'owner@example.com');
    assert.equal(named[0].approval.ip, '198.51.100.7');
    assert.match(named[0].approval.userAgent, /Linux/);
    assert.deepEqual(named[0].registration, { name: 'Grok', version: '2.1' });
    assert.equal(named[0].app.name, 'oauth-test');
    assert.deepEqual(named[0].account, { subject: 'v1/acct-1', locale: 'es-AR' });
    assert.deepEqual(status.authFailures.map((f) => [f.host, f.ip]), [['grok.com', '203.0.113.9']]);
    assert.ok(!JSON.stringify(status).includes(TOKEN), 'no master token in the status file');
    assert.ok(!JSON.stringify(status).includes(accessToken), 'no client token in the status file');
    assert.equal((fs.statSync(path.join(auditDir, 'status.json')).mode & 0o777), 0o600);
  });
  it('a Codex-style client authorizes with a loopback redirect', async () => {
    const loopback = 'http://127.0.0.1:12345/callback';
    const params = new URLSearchParams({
      response_type: 'code', client_id: 'codex', redirect_uri: loopback,
      code_challenge: 'c', code_challenge_method: 'plain', state: 'st',
    });
    assert.equal((await fetch(`${base}/authorize?${params}`)).status, 200);
    const granted = await fetch(`${base}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...Object.fromEntries(params), master_token: TOKEN }),
    });
    assert.equal(granted.status, 302);
    const back = new URL(granted.headers.get('location'));
    assert.equal(`${back.origin}${back.pathname}`, loopback);
    assert.equal(back.searchParams.get('state'), 'st');

    for (const uri of ['http://127.0.0.1.evil.com/callback', 'http://localhost@evil.com/callback']) {
      const denied = await fetch(`${base}/authorize?${new URLSearchParams({ ...Object.fromEntries(params), redirect_uri: uri })}`);
      assert.equal(denied.status, 400, uri);
      const body = await denied.json();
      assert.ok(body.allowed_prefixes.includes('http://127.0.0.1:*/'), 'the error lists loopback');
    }
  });
});
