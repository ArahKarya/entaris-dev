import { describe, it, expect } from 'vitest';
import { redactForStorage, redactSecrets, REDACTED } from '../redact';

describe('redactForStorage', () => {
  it('masks the ticket of a file link wherever it stands, and secrets as before; the answer keeps the link', () => {
    const body = { url: 'https://erp.contoh.id/api/files/ul/abc.def', list: ['lihat /api/files/dl/x-y_z.123 ya'], path: '/api/filesystem/ul/x', token: 't' };
    expect(redactForStorage(body)).toEqual({
      url: `https://erp.contoh.id/api/files/ul/${REDACTED}`, list: [`lihat /api/files/dl/${REDACTED} ya`], path: '/api/filesystem/ul/x', token: REDACTED,
    });
    expect(redactSecrets(body)).toEqual({ ...body, token: REDACTED });
  });
});

describe('redactSecrets', () => {
  it('masks secret keys at any depth, case-insensitively', () => {
    const input = {
      id: 'x',
      serviceToken: 'abc',
      nested: { PasswordHash: 'h', list: [{ apiKey: 'k', name: 'ok' }] },
    };
    expect(redactSecrets(input)).toEqual({
      id: 'x',
      serviceToken: REDACTED,
      nested: { PasswordHash: REDACTED, list: [{ apiKey: REDACTED, name: 'ok' }] },
    });
  });

  it('does not mutate the input', () => {
    const input = { serviceToken: 'abc', inner: { secret: 's' } };
    redactSecrets(input);
    expect(input).toEqual({ serviceToken: 'abc', inner: { secret: 's' } });
  });

  it('keeps null/empty secrets as-is and passes primitives through', () => {
    expect(redactSecrets({ serviceToken: null })).toEqual({ serviceToken: null });
    expect(redactSecrets('plain')).toBe('plain');
    expect(redactSecrets(null)).toBeNull();
    expect(redactSecrets([1, 2])).toEqual([1, 2]);
  });

  it('leaves Date values intact', () => {
    const d = new Date('2026-10-03T00:00:00Z');
    expect(redactSecrets({ updatedAt: d })).toEqual({ updatedAt: d });
  });

  it('serialises Decimal-like value objects instead of copying their internals', () => {
    const dec = { s: 1, e: 0, d: [1, 5000000], constructor: function Decimal() {}, toJSON: () => '1.5' };
    expect(redactSecrets({ amount: dec, list: [{ qty: dec }] })).toEqual({ amount: '1.5', list: [{ qty: '1.5' }] });
  });

  it('masks the OAuth fields by key', () => {
    expect(redactSecrets({ redirectTo: 'https://a.test/cb?code=x', code_verifier: 'v', access_token: 'a', refresh_token: 'r' })).toEqual({
      redirectTo: REDACTED, code_verifier: REDACTED, access_token: REDACTED, refresh_token: REDACTED,
    });
  });

  it('never masks a value for what it says: whoever writes a text could blank it', () => {
    const input = {
      address: `Transfer ke BCA 1234567890 a.n. Budi entoac_${'a'.repeat(43)}`, notes: [`entoat_${'a'.repeat(43)}`, `entort_${'a'.repeat(43)}`],
      account: { code: '1-1000' }, warehouse: { code: `entoac_${'a'.repeat(43)}` }, error: { code: 'PERIOD_LOCKED' },
    };
    expect(redactSecrets(input)).toEqual(input);
  });
});
