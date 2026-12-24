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
  // OAuth of cloud clients (mcp/oauth). redirectTo carries the authorization code in its query; the key
  // `code` also names accounts, warehouses and errors, so no answer under /api may carry a code in it.
  'redirectto',
  'codeverifier',
  'code_verifier',
  'access_token',
  'refresh_token',
]);

/**
 * Return a deep copy of `value` with secret-looking keys masked. Used before
 * writing request/response payloads to the audit trail. Never mutates input.
 * Goes by key only: a rule on what a text says would let its author blank it in the audit trail.
 */
export function redactSecrets(value: unknown): unknown {
  return redact(value, (text) => text);
}

/** Signed file links (services/fileTicket.ts): whoever reads one can use it until it expires. */
const FILE_TICKET = /(\/api\/files\/(?:dl|ul)\/)[^\s"'?#]+/g;
export const maskFileTickets = (text: string): string => text.replace(FILE_TICKET, `$1${REDACTED}`);

/** redactSecrets for a copy that outlives the answer (audit trail, stored answers): no file ticket either. */
export function redactForStorage(value: unknown): unknown {
  return redact(value, maskFileTickets);
}

function redact(value: unknown, onText: (text: string) => string): unknown {
  if (typeof value === 'string') return onText(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, onText));
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  // Prisma Decimal (decimal.js) and similar value objects: serialise like
  // JSON.stringify would. Walking their own keys copies the `constructor`
  // function, which Prisma then refuses to store in a Json column.
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') return redact(toJSON.call(value), onText);

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, v]) => [
      key,
      SECRET_KEYS.has(key.toLowerCase()) && v !== null && v !== '' ? REDACTED : redact(v, onText),
    ]),
  );
}
