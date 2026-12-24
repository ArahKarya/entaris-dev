// What old payments took from the opening of a party without leaving a row (plan step 11 §9 E5-R5, PR-11.S1).
// Before PR-5.13 the remainder of a Receive or Pay lowered parties.opening_outstanding alone. Once the opening
// is used up the party looks as if it never had one, and the payment as if it had been too much. The opening
// still shows in the audit trail (a payment was answered with its party as it stood before the payment), in a
// side column the cut left behind, and in the opening journals of the party.
//
// Limit: an opening entered before the audit trail, or whose audit rows are gone, leaves no sign unless the
// ledger holds it, under the party or without one.

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { loadPartyOpeningFigures, type PartyOpeningFigures } from '../ledger/partyOpeningAudit';
import { unassignedCountsOn } from '../ledger/partyOpeningConsumption';
import { legacyUnassignedOf, type PartySide } from '../ledger/partySides';
import type { OpeningTrace } from './overpaymentBudget';

type Tx = Prisma.TransactionClient;

const dec = (v: { toString(): string } | null | undefined): Decimal => new Decimal(v?.toString() ?? 0);

/** An amount in the audit JSON `s.party`; null when it is not there or below zero. Only for the constant names below. */
const amountSql = (field: string): Prisma.Sql =>
  Prisma.raw(`CASE WHEN s.party->>'${field}' ~ '^[0-9]+([.][0-9]+)?$' THEN (s.party->>'${field}')::numeric END`);
const COLUMNS: Readonly<Record<PartySide, string>> = { RECEIVABLE: 'openingReceivable', PAYABLE: 'openingPayable' };

/**
 * Party id -> the largest opening on `side` the audit trail shows for it. A row older than the side columns has
 * only the total: for a Both party it counts on either side, since nothing says whose it was.
 */
async function openingsSeen(tx: Tx, partyIds: readonly string[], side: PartySide): Promise<Map<string, Decimal>> {
  const ids = [...partyIds];
  const [own, other] = [COLUMNS[side], COLUMNS[side === 'RECEIVABLE' ? 'PAYABLE' : 'RECEIVABLE']].map(amountSql);
  const rows = await tx.$queryRaw<{ party_id: string; amount: string }[]>`
    SELECT s.party_id, MAX(s.amount)::text AS amount
      FROM (SELECT s.party_id, GREATEST(${amountSql('openingOutstanding')} - CASE WHEN p."partyType" = 'Both' THEN COALESCE(${other}, 0) ELSE 0 END, ${own}) AS amount
              FROM (SELECT a.entity_id AS party_id, v.party
                      FROM audit_trail a
                      CROSS JOIN LATERAL (VALUES (a.old_values), (a.new_values)) v(party)
                     WHERE a.entity_type IN ('parties', 'Party') AND a.entity_id = ANY(${ids}::text[])
                    UNION ALL
                    SELECT p.party_id, a.new_values->'party'
                      FROM payments p
                      JOIN audit_trail a ON a.entity_type = 'payments' AND a.entity_id = p.id
                     WHERE p.party_id = ANY(${ids}::text[])) s
              JOIN parties p ON p.id = s.party_id) s
     WHERE s.amount > 0
     GROUP BY s.party_id`;
  return new Map(rows.map((r) => [r.party_id, new Decimal(r.amount)]));
}

/** Only what is on `side` explains an opening there: one on the other side came or stayed for reasons of its own. */
function traceOf(f: PartyOpeningFigures, side: PartySide, seen: Decimal | undefined): OpeningTrace {
  const [figures, column] = side === 'RECEIVABLE' ? [f.receivable, f.openingReceivable] : [f.payable, f.openingPayable];
  const left = dec(unassignedCountsOn(f.partyType, side) ? column.plus(legacyUnassignedOf(f)) : column);
  const booked = Decimal.max(dec(figures.journals?.amount), 0);
  const had = Decimal.max(seen ?? 0, dec(column), left, booked);
  return { taken: Decimal.max(had.minus(Decimal.max(left, 0)).minus(dec(figures.consumed)), 0), unbooked: had.minus(booked) };
}

/**
 * Party id -> its trace on `side`. A party whose ledger agrees with its documents and that has no opening is
 * left out; nothing of it can be moved either.
 */
export async function loadOpeningTraces(tx: Tx, partyIds: readonly string[], side: PartySide): Promise<Map<string, OpeningTrace>> {
  const seen = await openingsSeen(tx, partyIds, side);
  return new Map((await loadPartyOpeningFigures(tx, partyIds)).map((f) => [f.partyId, traceOf(f, side, seen.get(f.partyId))]));
}
