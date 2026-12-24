/** The short answer of a group chat (option grup_ringkas): only the listed fields, whatever a route returns. */
import { describe, expect, it } from 'vitest';
import { getTool } from '../../ai/registry';
import { DELIVERY_ORDER_SORT_FIELDS } from '../../services/deliveryOrderList';
import { ITEM_SORT_FIELDS } from '../../services/inventoryItemList';
import { PURCHASE_ORDER_SORT_FIELDS } from '../../services/purchaseOrderList';
import { SALES_ORDER_SORT_FIELDS } from '../../services/salesOrderList';
import type { HandlerResult } from '../execute';
import { GROUP_TOOL_NAMES, groupAnswer, groupArgsProblem, isGroupTool } from '../groupAnswer';

const json = (data: unknown, status = 200): HandlerResult => ({ status, ok: status < 400, body: { kind: 'json', data } });
const dataOf = (tool: string, res: HandlerResult) => {
  const { body } = groupAnswer(tool, res);
  return body.kind === 'json' ? body.data : body.kind;
};

describe('groupAnswer', () => {
  it('drops every field that is not listed, at every depth, and values that changed into objects', () => {
    const row = { id: 'a', soNumber: 'SO-1', date: 'd', expectedDelivery: null, status: 'Draft', grandTotal: '9', hargaBaru: 9, customer: { name: 'x' } };
    expect(dataOf('so_list', json({ data: [row], total: 1, page: 1, limit: 50, totals: { grandTotal: 9 } })))
      .toEqual({ data: [{ id: 'a', soNumber: 'SO-1', date: 'd', expectedDelivery: null, status: 'Draft' }], total: 1, page: 1, limit: 50 });
    expect(dataOf('so_get', json({ ...row, status: { harga: 9 }, items: [{ itemName: 'Beras', quantity: '1', unit: 'kg', rate: '9', inventoryItem: { code: 'B', averageCost: '9' } }], deliveryOrders: 9 })))
      .toEqual({ id: 'a', soNumber: 'SO-1', date: 'd', expectedDelivery: null, items: [{ itemName: 'Beras', quantity: '1', unit: 'kg', inventoryItem: { code: 'B' } }] });
  });

  it('keeps the message and code of a refusal, and nothing of an answer it does not know', () => {
    expect(dataOf('po_get', json({ error: 'PO tidak ditemukan.', code: 'X', grandTotal: 9 }, 404))).toEqual({ error: 'PO tidak ditemukan.', code: 'X' });
    expect(dataOf('so_get', { status: 200, ok: true, body: { kind: 'text', data: 'total 9' } })).toBe('empty');
    expect(dataOf('je_list', json({ data: [1], total: 1 }))).toEqual({});
    for (const data of [null, 9, 'total 9']) expect(dataOf('so_get', json(data))).toBeNull();
  });

  it('lists reads of the registry only', () => {
    expect(GROUP_TOOL_NAMES).toEqual(['inv_items_list', 'so_list', 'so_get', 'po_list', 'po_get', 'do_list', 'do_get']);
    for (const name of GROUP_TOOL_NAMES) expect(isGroupTool(getTool(name)!), name).toBe(true);
    expect(isGroupTool({ name: 'so_get', risk: 'critical' })).toBe(false);
  });

  it('sorts by every field of the route except the money ones', () => {
    const refused = (tool: string, fields: readonly string[]) => fields.filter((f) => groupArgsProblem(tool, { sort: `-${f}` }));
    expect(refused('inv_items_list', ITEM_SORT_FIELDS)).toEqual(['stockValue']);
    expect(refused('so_list', SALES_ORDER_SORT_FIELDS)).toEqual(['grandTotal']);
    expect(refused('po_list', PURCHASE_ORDER_SORT_FIELDS)).toEqual(['totalEstimated']);
    expect(refused('do_list', DELIVERY_ORDER_SORT_FIELDS)).toEqual([]);
    expect(groupArgsProblem('so_list', {})).toBeUndefined();
  });
});
