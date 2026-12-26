// What a record holds now, next to what a waiting AIRA request wants to put there (UI/UX 44). Read when
// the request is opened, for a reader who may open the record, and never stored: the approver compares
// with today's value, not with that of the day it was asked.

import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { getTool } from '../ai/registry';
import type { ToolDef } from '../ai/types';
import { can } from '../services/permissionService';
import { businessDayOf } from '../utils/businessDate';
import { labelArgs, resourceOf, sourceFor } from './docLabels';
import { oneLine } from './requestFamilies';

/**
 * Resources whose update writes each argument to the column of the same name. Not payment requests (their
 * own rule says who may read one), nor GA vehicles, buildings and equipment (their fields are in another table).
 */
export const COMPARABLE_RESOURCES: ReadonlySet<string> = new Set([
  'parties', 'inventory/items', 'inventory/movements', 'inventory/machines', 'inventory/production-processes', 'inventory/production-cost-standards',
  'warehouses', 'coa', 'service-items', 'tax/config', 'payment-request-types', 'fixed-assets', 'crm/contacts', 'recurring',
  'purchase/invoices', 'sales/invoices', 'purchase-orders', 'sales-orders', 'delivery-orders', 'stock-transfers', 'quotations', 'proforma-invoices', 'inquiries',
  'ga/assets', 'ga/documents', 'ga/inventory/items', 'ga/master/branches', 'ga/master/cost-centers', 'ga/master/locations',
  'ga/master/asset-categories', 'ga/master/document-types', 'ga/master/inventory-categories',
]);
/** Only a plain update of the record itself: `/:id/cancel` and the like change something else. */
const UPDATES_RECORD = /^(PUT|PATCH) \/api\/[a-z0-9-]+(\/[a-z0-9-]+)*\/:id$/;

function plain(value: unknown): string | undefined {
  if (value === null) return '';
  if (typeof value === 'boolean') return value ? 'ya' : 'tidak';
  if (value instanceof Date) return businessDayOf(value);
  if (typeof value === 'string') return oneLine(value);
  if (typeof value === 'number') return String(value);
  // Decimal; for the lines of a document see lineComparison.ts, other lists and objects are not compared.
  return typeof value === 'object' && 'toFixed' in value ? String(value) : undefined;
}

export interface Call { tool?: unknown; args?: unknown }

type Delegate = { findUnique(a: unknown): Promise<Record<string, unknown> | null> };
export interface UpdateCall {
  tool: ToolDef;
  args: Record<string, unknown>;
  id: string;
  resource: string;
  /** The model of a comparable resource. */
  delegate: Delegate;
}

/** The call, when it is a plain update of one record; whether that record may be compared is up to mayCompare. */
export function updateCall(payload: Call | null): UpdateCall | null {
  const tool = typeof payload?.tool === 'string' ? getTool(payload.tool) : undefined;
  const args = (payload?.args ?? {}) as Record<string, unknown>;
  const resource = resourceOf(tool?.handler);
  if (!tool || !resource || !UPDATES_RECORD.test(tool.handler) || typeof args.id !== 'string') return null;
  const model = sourceFor(resource, 'id')?.model ?? '';
  return { tool, args, id: args.id, resource, delegate: (prisma as unknown as Record<string, Delegate>)[model] };
}

export const mayCompare = async ({ tool, resource }: UpdateCall, reader: { role: string }): Promise<boolean> =>
  COMPARABLE_RESOURCES.has(resource) && can(reader.role, tool.module, 'view');

/** Per argument of the request the present value ('' = empty); {} when there is nothing to compare with. */
export async function presentValues(payload: Call | null, reader: { role: string }): Promise<Record<string, string>> {
  const call = updateCall(payload);
  if (!call || !(await mayCompare(call, reader))) return {};
  const { tool, args, id, delegate } = call;
  try {
    const record = await delegate.findUnique({ where: { id } });
    if (!record) return {};
    const names = (tool.params ?? []).map((p) => p.name).filter((name) => name !== 'id' && Object.hasOwn(record, name) && Object.hasOwn(args, name));
    const labels = await labelArgs(tool.handler, Object.fromEntries(names.map((name) => [name, record[name]])));
    return Object.fromEntries(names.flatMap((name) => {
      const value = labels[name]?.label ?? plain(record[name]);
      return value === undefined ? [] : [[name, value]];
    }));
  } catch (error) {
    logger.warn({ error, tool: tool.name }, 'Nilai saat ini untuk permintaan AIRA tidak terbaca');
    return {};
  }
}
