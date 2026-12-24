// What old payments took from the opening of a party without leaving a row (plan step 11 §9 E5-R5, PR-11.S1).
// Before PR-5.13 the remainder of a Receive or Pay lowered parties.opening_outstanding alone. Once the opening
// is used up the party looks as if it never had one, and the payment as if it had been too much. The opening
// still shows in the audit trail (a payment was answered with its party as it stood before the payment), in a
// side column the cut left behind, and in the opening journals of the party.
//
// Limit: an opening entered before the audit trail, or whose audit rows are gone, leaves no sign unless the
// ledger holds it, under the party or without one.

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { loadPartyOpeningFigures, type PartyOpeningFigures } from '../ledger/partyOpeningAudit';
import type { OpeningTrace } from './overpaymentBudget';

type Tx = Prisma.TransactionClient;

const dec = (v: { toString(): string } | null | undefined): Decimal => new Decimal(v?.toString() ?? 0);

/** Party id -> the largest opening_outstanding the audit trail shows for it. */
async function openingsSeen(tx: Tx, partyIds: readonly string[]): Promise<Map<string, Decimal>> {
  const ids = [...partyIds];
  const rows = await tx.$queryRaw<{ party_id: string; amount: string }[]>`
    SELECT s.party_id, MAX(s.value::numeric)::text AS amount
      FROM (SELECT a.entity_id AS party_id, v.value
              FROM audit_trail a
              CROSS JOIN LATERAL (VALUES (a.old_values->>'openingOutstanding'), (a.new_values->>'openingOutstanding')) v(value)
             WHERE a.entity_type IN ('parties', 'Party') AND a.entity_id = ANY(${ids}::text[])
            UNION ALL
            SELECT p.party_id, a.new_values->'party'->>'openingOutstanding'
              FROM payments p
              JOIN audit_trail a ON a.entity_type = 'payments' AND a.entity_id = p.id
             WHERE p.party_id = ANY(${ids}::text[])) s
     WHERE CASE WHEN s.value ~ '^[0-9]+([.][0-9]+)?$' THEN s.value::numeric > 0 ELSE false END
     GROUP BY s.party_id`;
  return new Map(rows.map((r) => [r.party_id, new Decimal(r.amount)]));
}

function traceOf(f: PartyOpeningFigures, seen: Decimal | undefined): OpeningTrace {
  const booked = [f.receivable, f.payable].reduce((s, side) => s.plus(Decimal.max(dec(side.journals?.amount), 0)), new Decimal(0));
  const had = Decimal.max(seen ?? 0, dec(f.openingReceivable.plus(f.openingPayable)), booked);
  const explained = Decimal.max(dec(f.openingOutstanding), 0).plus(dec(f.receivable.consumed.plus(f.payable.consumed)));
  return { taken: Decimal.max(had.minus(explained), 0), unbooked: had.minus(booked) };
}

/**
 * Party id -> its trace, both sides together: the old column had no side. A party whose ledger agrees with its
 * documents and that has no opening is left out; nothing of it can be moved either.
 */
export async function loadOpeningTraces(tx: Tx, partyIds: readonly string[]): Promise<Map<string, OpeningTrace>> {
  const seen = await openingsSeen(tx, partyIds);
  return new Map((await loadPartyOpeningFigures(tx, partyIds)).map((f) => [f.partyId, traceOf(f, seen.get(f.partyId))]));
}
