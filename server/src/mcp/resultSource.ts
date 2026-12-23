// Text inside a tool result comes from people, not from Entaris: it is marked with where it came from,
// and look-alikes of the identity block or a turn marker are neutralised before the agent reads them.

import { neutralizeUserText } from '../ai/identityBlock';
import type { ToolDef } from '../ai/types';

/**
 * `luar`: may hold text written on the public form, without a login. `data_bisnis` is no promise that it
 * does not: a prospect's name lives on in every document of the Customer made from it.
 */
export type ResultSource = 'data_bisnis' | 'luar';

/**
 * Routes that answer with inquiry text (routes/public.ts stores it): inquiries, the CRM views built on
 * them, the notifications of the follow-up reminder, the audit trail (it stores the whole inquiry on every
 * change), and Customers with the search over them (a converted inquiry makes its prospect a Customer).
 */
const OUTSIDE_TEXT = /^\/api\/(audit-logs|inquiries|parties|search|crm\/(followups|activities|parties)|notifications)(\/|$)/;

export function sourceOf(tool: Pick<ToolDef, 'handler'>): ResultSource {
  return OUTSIDE_TEXT.test(tool.handler.split(' ')[1] ?? '') ? 'luar' : 'data_bisnis';
}

export function containsText(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (!value || typeof value !== 'object') return false;
  return Object.values(value).some(containsText);
}

/** A copy with every text (field names included) neutralised; other values are untouched. */
export function neutralizeDeep(value: unknown): unknown {
  if (typeof value === 'string') return neutralizeUserText(value);
  if (Array.isArray(value)) return value.map(neutralizeDeep);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [neutralizeUserText(k), neutralizeDeep(v)]));
}
