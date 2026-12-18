import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccessError,
  accessClientKey,
  accessIdentity,
  createAccessGate,
  resolveAccessConfig,
  teamHost,
  verifyAccessJwt,
} from './access-jwt.mjs';
import { AUD, TEAM, makeJwt, makeKey } from './access-jwt-fixture.mjs';

const key = makeKey('k1');
const other = makeKey('k1');
const opts = { team: TEAM, auds: [AUD] };
const refuses = (token, keys, why, o = opts) =>
  assert.throws(() => verifyAccessJwt(token, keys, o), (e) => e instanceof AccessError && why.test(e.message));

describe('verifyAccessJwt', () => {
  it('accepts a token signed by the team for the app', () => {
    assert.equal(verifyAccessJwt(makeJwt(key), [key.jwk], opts).email, 'owner@example.com');
    assert.ok(verifyAccessJwt(makeJwt(key, { aud: AUD }), [key.jwk], opts));
  });
  it('refuses a bad signature, an unknown kid and another alg', () => {
    refuses(makeJwt(other), [key.jwk], /signature/);
    refuses(makeJwt(key, {}, { kid: 'k2' }), [key.jwk], /key the team does not have/);
    refuses(makeJwt(key, {}, { alg: 'HS256' }), [key.jwk], /RS256/);
    const [h, , s] = makeJwt(key).split('.');
    const forged = Buffer.from(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], exp: 9e9, email: 'x@evil' })).toString('base64url');
    refuses(`${h}.${forged}.${s}`, [key.jwk], /signature/);
    refuses('not-a-jwt', [key.jwk], /not a JWT/);
  });
  it('refuses another team or another app', () => {
    refuses(makeJwt(key, { iss: 'https://other.cloudflareaccess.com' }), [key.jwk], /another team/);
    refuses(makeJwt(key, { aud: ['someone-else'] }), [key.jwk], /another application/);
  });
  it('refuses an expired or future token, within a minute of leeway', () => {
    const now = Math.floor(Date.now() / 1000);
    refuses(makeJwt(key, { exp: now - 120 }), [key.jwk], /expired/);
    refuses(makeJwt(key, { exp: undefined }), [key.jwk], /expired/);
    refuses(makeJwt(key, { nbf: now + 120 }), [key.jwk], /not valid yet/);
    assert.ok(verifyAccessJwt(makeJwt(key, { exp: now - 30, nbf: now + 30 }), [key.jwk], opts));
  });
});

describe('createAccessGate', () => {
  const config = { team: TEAM, auds: [AUD], emails: [], certsUrl: 'https://certs' };
  it('loads the keys once, and again for an unknown kid after a minute', async () => {
    let clock = Date.now();
    let served = [key.jwk];
    let loads = 0;
    const gate = createAccessGate(config, { now: () => clock, certs: async () => { loads += 1; return served; } });
    await gate.verify({ 'cf-access-jwt-assertion': makeJwt(key) });
    await gate.verify({ 'cf-access-jwt-assertion': makeJwt(key) });
    assert.equal(loads, 1);
    const rotated = makeKey('k2');
    served = [key.jwk, rotated.jwk];
    await assert.rejects(gate.verify({ 'cf-access-jwt-assertion': makeJwt(rotated) }), /key the team/);
    clock += 61_000;
    assert.ok(await gate.verify({ 'cf-access-jwt-assertion': makeJwt(rotated) }));
    assert.equal(loads, 2);
  });
  it('answers 401 with no token and 403 for an email off the list', async () => {
    const gate = createAccessGate({ ...config, emails: ['owner@example.com'] }, { certs: async () => [key.jwk] });
    await assert.rejects(gate.verify({}), (e) => e.status === 401);
    await assert.rejects(gate.verify({ 'cf-access-jwt-assertion': makeJwt(key, { email: 'x@example.com' }) }), (e) => e.status === 403);
    assert.ok(await gate.verify({ 'cf-access-jwt-assertion': makeJwt(key, { email: 'Owner@Example.com' }) }));
  });
});

describe('config and identity', () => {
  it('is off by default and complete when on', () => {
    assert.equal(resolveAccessConfig({}), null);
    assert.equal(resolveAccessConfig({ ORCA_BRIDGE_AUTH: 'oauth' }), null);
    assert.throws(() => resolveAccessConfig({ ORCA_BRIDGE_AUTH: 'nope' }), /must be/);
    assert.throws(() => resolveAccessConfig({ ORCA_BRIDGE_AUTH: 'cloudflare-access', ORCA_BRIDGE_ACCESS_TEAM: 'x' }), /AUD/);
    const c = resolveAccessConfig({
      ORCA_BRIDGE_AUTH: 'cloudflare-access', ORCA_BRIDGE_ACCESS_TEAM: 'https://example-team.cloudflareaccess.com/',
      ORCA_BRIDGE_ACCESS_AUD: `${AUD}, b`, ORCA_BRIDGE_ACCESS_EMAILS: 'Owner@Example.com',
    });
    assert.deepEqual(c, { team: TEAM, auds: [AUD, 'b'], emails: ['owner@example.com'], certsUrl: `https://${TEAM}/cdn-cgi/access/certs` });
    assert.equal(teamHost('example-team'), TEAM);
    assert.throws(() => teamHost('evil.com'), /team domain/);
  });
  it('keys clients by person and OAuth client, else by app name', () => {
    const id = accessIdentity({ email: 'Owner@Example.com', sub: 's', country: 'AR', exp: 1 });
    assert.deepEqual(id, { email: 'owner@example.com', sub: 's', country: 'AR' });
    assert.match(accessClientKey(id), /^access:[0-9a-f]{16}$/);
    assert.notEqual(accessClientKey(id, 'ChatGPT'), accessClientKey(id, 'claude-ai'));
    const withClient = accessIdentity({ email: 'o@e.com', client_id: 'abc' });
    assert.equal(withClient.client, 'abc');
    assert.equal(accessClientKey(withClient, 'x'), accessClientKey(withClient, 'y'));
    assert.equal(accessIdentity({ email: 'o@e.com', oauth: { client_id: 'grok' } }).client, 'grok');
    assert.equal(accessIdentity({ email: 'o@e.com', oauth: {} }).client, undefined);
  });
});
