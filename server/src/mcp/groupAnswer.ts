// What a group chat gets while the option `grup_ringkas` is on (plan step 13 §2.4): seven tools, each
// answered with number, date, status, item and quantity only. The fields below are a positive list, so a
// field a route adds later stays out. `id` stays in: so_get, po_get and do_get need it.

import type { ToolDef } from '../ai/types';
import type { HandlerResult } from './execute';

/** `true` keeps a plain value, an object keeps the fields it names; each row of an array is treated alike. */
interface Shape { readonly [field: string]: true | Shape }
interface GroupTool {
  answer: Shape;
  /** Fields of `sort`: an order by price would still tell which one costs more. */
  sort: readonly string[];
}

const list = (row: Shape): Shape => ({ data: row, total: true, page: true, limit: true });
const LINE: Shape = { itemName: true, quantity: true, unit: true };
const ITEM_LINE: Shape = { ...LINE, inventoryItem: { code: true } };
const SO: Shape = { id: true, soNumber: true, date: true, expectedDelivery: true, status: true };
const PO: Shape = {
  id: true, poNumber: true, date: true, expectedDeliveryDate: true,
  status: true, approvalStatus: true, receiptStatus: true, displayStatus: true, isOverdue: true,
};
const DELIVERY: Shape = { id: true, doNumber: true, date: true, status: true };
const DO: Shape = { ...DELIVERY, salesOrder: { id: true, soNumber: true } };

const GROUP_TOOLS: ReadonlyMap<string, GroupTool> = new Map(Object.entries({
  inv_items_list: {
    answer: list({ id: true, code: true, name: true, unit: true, currentStock: true, minimumStock: true, isActive: true, stockStatus: true }),
    sort: ['code', 'name', 'category', 'currentStock', 'minimumStock'],
  },
  so_list: { answer: list(SO), sort: ['date', 'soNumber', 'customer', 'expectedDelivery'] },
  so_get: { answer: { ...SO, items: { ...ITEM_LINE, deliveredQty: true }, deliveryOrders: { ...DELIVERY, items: LINE } }, sort: [] },
  po_list: { answer: list(PO), sort: ['date', 'poNumber', 'supplier', 'expectedDeliveryDate'] },
  po_get: { answer: { ...PO, items: { ...ITEM_LINE, qtyReceived: true }, goodsReceipts: { sttNumber: true, date: true, status: true } }, sort: [] },
  do_list: { answer: list(DO), sort: ['date', 'doNumber', 'customer'] },
  do_get: { answer: { ...DO, items: ITEM_LINE }, sort: [] },
}));

export const GROUP_TOOL_NAMES: readonly string[] = [...GROUP_TOOLS.keys()];
export const isGroupTool = (tool: Pick<ToolDef, 'name' | 'risk'>): boolean => tool.risk === 'read' && GROUP_TOOLS.has(tool.name);

/** `aira.arti` of whoami and the level line of the identity block. */
export const GROUP_MEANING = 'Di chat grup ini hanya stok dan status dokumen, tanpa harga; semua yang lain dilanjutkan di chat pribadi.';
/** Travels with every shortened answer, so an agent does not report a missing price as "no price". */
export const GROUP_NOTE = 'Diringkas untuk chat grup: harga, HPP, total, dan nama pihak tidak disertakan. Untuk melihatnya, pengguna melanjutkan di chat pribadi.';

/** Why these arguments cannot be answered in a group chat, if so. */
export function groupArgsProblem(tool: string, args: Record<string, unknown>): string | undefined {
  const allowed = GROUP_TOOLS.get(tool)?.sort ?? [];
  const sort = String(args.sort ?? '');
  if (!sort || allowed.includes(sort.replace(/^-/, ''))) return undefined;
  return `sort di chat grup hanya: ${allowed.join(' / ') || '(tidak ada)'}`;
}

function pick(value: unknown, shape: true | Shape): unknown {
  if (value === null) return null;
  if (shape === true) return typeof value === 'object' ? undefined : value;
  if (Array.isArray(value)) return value.map((row) => pick(row, shape));
  if (typeof value !== 'object') return undefined;
  const source = value as Record<string, unknown>;
  const kept = Object.entries(shape).filter(([field]) => Object.hasOwn(source, field)).map(([field, inner]) => [field, pick(source[field], inner)] as const);
  return Object.fromEntries(kept.filter(([, v]) => v !== undefined));
}

/** The answer of the route cut down for a group chat; of a refusal only its message and code. */
export function groupAnswer(tool: string, res: HandlerResult): HandlerResult {
  const shape: Shape = res.ok ? GROUP_TOOLS.get(tool)?.answer ?? {} : { error: true, code: true };
  return { ...res, body: res.body.kind === 'json' ? { kind: 'json', data: pick(res.body.data, shape) ?? null } : { kind: 'empty' } };
}
