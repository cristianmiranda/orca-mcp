/**
 * Cloudflare Access mode (ORCA_BRIDGE_AUTH=cloudflare-access): Access, with
 * Managed OAuth, is the only login, and every request must carry the JWT it
 * adds (`Cf-Access-Jwt-Assertion`), verified here against the team's keys.
 * Mirrors bc-box's agents.services.cloudflare.verify_jwt and agents.web.access.
 */

import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';

export const ACCESS_MODE = 'cloudflare-access';
export const LEEWAY_S = 60;
export const CERTS_TTL_MS = 3_600_000;
export const CERTS_RETRY_MS = 60_000;
const TEAM = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
const CLIENT_CLAIMS = ['client_id', 'oauth_client_id', 'azp', 'common_name'];

export class AccessError extends Error {
  constructor(message, status = 403) {
    super(message);
    this.status = status;
  }
}

/** A team domain as people paste it (`name`, `name.cloudflareaccess.com`, a URL) as its host. */
export function teamHost(team) {
  const clean = String(team || '').trim().toLowerCase().replace(/^https:\/\//, '').split('/')[0];
  const host = clean.includes('.') ? clean : `${clean}.cloudflareaccess.com`;
  if (!TEAM.test(host)) throw new Error(`${JSON.stringify(team)} is not a Cloudflare Access team domain (name.cloudflareaccess.com)`);
  return host;
}

export const certsUrl = (team) => `https://${team}/cdn-cgi/access/certs`;

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

/** null when the mode is off; throws when it is on but incomplete. */
export function resolveAccessConfig(env = process.env) {
  const mode = String(env.ORCA_BRIDGE_AUTH || '').trim().toLowerCase();
  if (!mode || mode === 'oauth') return null;
  if (mode !== ACCESS_MODE) throw new Error(`ORCA_BRIDGE_AUTH must be oauth or ${ACCESS_MODE}, not ${JSON.stringify(mode)}`);
  const team = teamHost(env.ORCA_BRIDGE_ACCESS_TEAM);
  const auds = list(env.ORCA_BRIDGE_ACCESS_AUD);
  if (!auds.length) throw new Error('set ORCA_BRIDGE_ACCESS_AUD to the Access application\'s AUD tag');
  return {
    team,
    auds,
    emails: list(env.ORCA_BRIDGE_ACCESS_EMAILS).map((e) => e.toLowerCase()),
    certsUrl: String(env.ORCA_BRIDGE_ACCESS_CERTS_URL || '').trim() || certsUrl(team),
  };
}

const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

export function jwtParts(token) {
  const parts = String(token || '').split('.');
  let header;
  let claims;
  try {
    if (parts.length !== 3) throw new Error();
    header = b64json(parts[0]);
    claims = b64json(parts[1]);
  } catch {
    throw new AccessError('the Access token is not a JWT');
  }
  if (!header || typeof header !== 'object' || !claims || typeof claims !== 'object') {
    throw new AccessError('the Access token is not a JWT');
  }
  return { header, claims, signed: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], 'base64url') };
}

/** The claims of an Access JWT signed by one of the team's keys, for one of the AUDs, in date; AccessError otherwise. */
export function verifyAccessJwt(token, keys, { team, auds, now = Date.now() }) {
  const { header, claims, signed, signature } = jwtParts(token);
  if (header.alg !== 'RS256') throw new AccessError('the Access token is not signed with RS256');
  const jwk = (keys || []).find((k) => k.kid === header.kid && k.kty === 'RSA');
  if (!jwk) throw new AccessError('the Access token is signed with a key the team does not have');
  let ok = false;
  try {
    const key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    ok = verifySignature('RSA-SHA256', Buffer.from(signed), key, signature);
  } catch { /* malformed key */ }
  if (!ok) throw new AccessError('the Access token\'s signature does not hold');
  if (claims.iss !== `https://${team}`) throw new AccessError('the Access token is from another team');
  const audiences = typeof claims.aud === 'string' ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
  if (!audiences.some((a) => auds.includes(a))) throw new AccessError('the Access token is for another application');
  const at = now / 1000;
  if (typeof claims.exp !== 'number' || claims.exp + LEEWAY_S < at) throw new AccessError('the Access token expired');
  if (typeof claims.nbf === 'number' && claims.nbf - LEEWAY_S > at) throw new AccessError('the Access token is not valid yet');
  return claims;
}

async function fetchCerts(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  const keys = res.ok ? (await res.json())?.keys : null;
  if (!Array.isArray(keys) || !keys.length) throw new Error(`${url} answered ${res.status} with no keys`);
  return keys;
}

/** Verifies a request's headers; keeps the team's keys an hour, and reloads them for an unknown kid at most once a minute. */
export function createAccessGate(config, { certs = fetchCerts, now = Date.now } = {}) {
  let keys = [];
  let loadedAt = -Infinity;

  async function teamKeys(kid) {
    const age = now() - loadedAt;
    const unknown = !keys.some((k) => k.kid === kid);
    if (age > CERTS_TTL_MS || (unknown && age > CERTS_RETRY_MS)) {
      try {
        keys = await certs(config.certsUrl);
        loadedAt = now();
      } catch { /* keep the keys we have */ }
    }
    return keys;
  }

  return {
    async verify(headers = {}) {
      const raw = headers['cf-access-jwt-assertion'];
      const token = Array.isArray(raw) ? raw[0] : raw;
      if (!token) throw new AccessError('the request carries no Cloudflare Access token', 401);
      const keysNow = await teamKeys(String(jwtParts(token).header.kid || ''));
      const claims = verifyAccessJwt(token, keysNow, { team: config.team, auds: config.auds, now: now() });
      const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
      if (config.emails.length && !config.emails.includes(email)) {
        throw new AccessError(`${email || 'this login'} may not use this bridge`);
      }
      return claims;
    },
  };
}

const clip = (v, n = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);

/** Who a verified token belongs to: the person, and the OAuth client when Access names one (Managed OAuth logins carry an `oauth` claim). */
export function accessIdentity(claims = {}) {
  const oauth = claims.oauth && typeof claims.oauth === 'object' ? claims.oauth : {};
  const client = [claims, oauth].flatMap((o) => CLIENT_CLAIMS.map((k) => clip(o[k]))).find(Boolean);
  return Object.fromEntries(Object.entries({
    email: clip(claims.email)?.toLowerCase(),
    sub: clip(claims.sub),
    client,
    country: clip(claims.country, 8),
  }).filter(([, v]) => v !== undefined));
}

/**
 * Stable per-client key: the person plus the OAuth client Access names, or
 * else the app name the MCP client gave on initialize.
 */
export function accessClientKey(identity = {}, appName = '') {
  const who = identity.email || identity.sub || 'unknown';
  const what = identity.client || clip(appName, 100) || '';
  return `access:${createHash('sha256').update(`${who}\n${what}`).digest('hex').slice(0, 16)}`;
}
