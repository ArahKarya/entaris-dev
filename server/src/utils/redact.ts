export const REDACTED = '[REDACTED]';

// Keys whose values must never be persisted in audit logs (compared lowercase).
const SECRET_KEYS = new Set([
  'servicetoken',
  'signingsecret',
  'password',
  'passwordhash',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'apikey',
  'apitoken',
  'bottoken',
  // Telegram link code (one-time, 10 minutes) and the deep link that carries it.
  'linkcode',
  'deeplink',
  // OAuth of cloud clients (mcp/oauth). redirectTo carries the authorization code in its query.
  'redirectto',
  'codeverifier',
  'code_verifier',
  'access_token',
  'refresh_token',
]);

/**
 * An authorization code or OAuth token (prefixes in mcp/oauth/constants.ts) anywhere in a text. Told by
 * its value, because the key `code` also names accounts, warehouses and errors, which must stay readable.
 */
const OAUTH_SECRET = /ento(?:ac|at|rt)_[\w-]{20}/;

/**
 * Return a deep copy of `value` with secret-looking keys masked. Used before
 * writing request/response payloads to the audit trail. Never mutates input.
 */
export function redactSecrets(value: unknown): unknown {
  if (typeof value === 'string') return OAUTH_SECRET.test(value) ? REDACTED : value;
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  // Prisma Decimal (decimal.js) and similar value objects: serialise like
  // JSON.stringify would. Walking their own keys copies the `constructor`
  // function, which Prisma then refuses to store in a Json column.
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') return redactSecrets(toJSON.call(value));

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, v]) => [
      key,
      SECRET_KEYS.has(key.toLowerCase()) && v !== null && v !== '' ? REDACTED : redactSecrets(v),
    ]),
  );
}
