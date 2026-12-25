import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { getEventsConfig } from '../chat/config';

describe('getEventsConfig', () => {
  const of = (AIRA_EVENTS_URL?: string, AIRA_ENGINE_TURN_SECRET = 'rahasia') => getEventsConfig({ AIRA_EVENTS_URL, AIRA_ENGINE_TURN_SECRET } as NodeJS.ProcessEnv);

  it('is off without an address and never on without the secret', () => {
    expect([of(), of('  '), of('http://10.0.0.2:9000/x', ' ')].map((c) => c.state)).toEqual(['mati', 'mati', 'tanpa_rahasia']);
    expect(of('http://10.0.0.2:9000/x')).toEqual({ state: 'aktif', url: 'http://10.0.0.2:9000/x', secret: 'rahasia' });
  });

  it.each(['10.0.0.2/x', 'ftp://10.0.0.2/x', 'file:///etc/passwd', 'https://a:b@contoh.com', 'https://a@contoh.com', 'https://contoh.com/?t=1', 'https://contoh.com/#t'])('refuses %s', (url) => {
    expect(of(url)).toEqual({ state: 'alamat_salah' });
  });
});

/**
 * Every place that writes an approval request outside its creation, and why the engine hears of it or
 * not. A new place must decide: recordRequestEvent in the same transaction, or a reason here.
 */
const WRITERS: Record<string, [writes: number, events: number, why: string]> = {
  'mcp/approve.ts': [3, 2, 'the claim (Executing) is no outcome'],
  'mcp/needsCheck.ts': [3, 3, ''],
  'mcp/ownConfirm.ts': [1, 0, 'the time to press ends early; the request does not move'],
  'services/approvalClaim.ts': [1, 1, 'every decision and the end of the wait'],
  'services/approvalDecision.ts': [1, 0, 'document id and number after the claim'],
  'services/approvalResubmit.ts': [1, 0, 'the requester submits it again'],
  'services/approvalWithdraw.ts': [2, 1, 'closeInTx uses the claim; the two writes change the note only'],
  'services/piApprovalAmountRepair.ts': [1, 0, 'amount only'],
  'services/purchaseOrderSubmit.ts': [1, 1, ''],
};

it('every write that moves an approval request is known here', () => {
  const src = path.resolve(__dirname, '../..');
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.includes('__tests__'));
  const found = Object.fromEntries(files.flatMap((file) => {
    const text = fs.readFileSync(path.join(src, file), 'utf8');
    const writes = text.match(/approvalRequest\.(update|updateMany|upsert)\(|UPDATE "?approval_requests/g)?.length ?? 0;
    return writes ? [[file, [writes, text.match(/await recordRequestEvent\(/g)?.length ?? 0]]] : [];
  }));
  expect(found).toEqual(Object.fromEntries(Object.entries(WRITERS).map(([file, [writes, events]]) => [file, [writes, events]])));
});
