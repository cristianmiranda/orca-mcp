/** Test helpers: an RSA key as Access publishes it, and Access JWTs signed with it. */
import { generateKeyPairSync, sign } from 'node:crypto';

export const TEAM = 'example-team.cloudflareaccess.com';
export const AUD = 'aud-0123456789';

export function makeKey(kid) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

export function makeJwt(key, claims = {}, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = { iss: `https://${TEAM}`, aud: [AUD], email: 'owner@example.com', sub: 'user-1', iat: now, nbf: now, exp: now + 600, ...claims };
  const signed = `${enc({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...header })}.${enc(body)}`;
  return `${signed}.${sign('RSA-SHA256', Buffer.from(signed), key.privateKey).toString('base64url')}`;
}
