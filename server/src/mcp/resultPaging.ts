// Follow-up arguments for a list the size limit cut short. An agent that repeats its call with
// `ulangi_dengan` reads every row once: the next page starts right after the last row it was shown.

import type { ToolDef } from '../ai/types';

/** The call a result answers; without it a cut result carries no follow-up arguments. */
export interface ResultCall {
  tool: Pick<ToolDef, 'name' | 'risk' | 'handler' | 'params'>;
  args: Record<string, unknown>;
}

export interface PageMeta {
  page: number;
  limit: number;
  total: number;
}

export type FollowUpArgs = Record<string, unknown>;

export interface CutPlan {
  /** Rows to show, at most the number that fits. */
  rows: number;
  /** Arguments that read on; absent when the tool cannot read further. */
  next?: FollowUpArgs;
  /** The follow-up call starts again at rows shown here. */
  repeats?: boolean;
}

interface CursorList {
  /** Response field the cursor pages through. */
  rows: string;
  /** Response field with the cursor of the next page; null on the last one. */
  next: string;
  cursor: string;
  limit: string;
}

/** Lists paged by a cursor instead of page numbers. */
export const CURSOR_LISTS: Readonly<Record<string, CursorList>> = {
  recon_get: { rows: 'unmatchedLedgerEntries', next: 'unmatchedNextCursor', cursor: 'cursor', limit: 'limit' },
  recon_suggest: { rows: 'items', next: 'nextCursor', cursor: 'cursor', limit: 'limit' },
  rpt_ledger_detail: { rows: 'entries', next: 'nextCursor', cursor: 'cursor', limit: 'limit' },
  rpt_ledger_book: { rows: 'accounts', next: 'nextAccountCursor', cursor: 'accountCursor', limit: 'accountLimit' },
};

/** Parameters that page, order or shape an answer rather than narrow it. */
const NOT_A_FILTER = new Set(['page', 'limit', 'sort', 'cursor', 'accountCursor', 'accountLimit', 'lineLimit', 'paginated', 'thumb']);

const paramOf = (tool: ResultCall['tool'], name: string) => tool.params?.find((p) => p.name === name);

/** The number in the type the tool publishes for that parameter (some lists take page and limit as text). */
function numberArg(tool: ResultCall['tool'], name: string, value: number): string | number {
  return paramOf(tool, name)?.type === 'string' ? String(value) : value;
}

export function pageArgs(tool: ResultCall['tool'], page: number, limit: number): FollowUpArgs {
  return { page: numberArg(tool, 'page', page), limit: numberArg(tool, 'limit', limit) };
}

/** Arguments for the page after a whole page of a cursor list; undefined on its last page. */
export function cursorArgs({ tool, args }: ResultCall, data: unknown): FollowUpArgs | undefined {
  const list = CURSOR_LISTS[tool.name];
  const next = list && data && typeof data === 'object' ? (data as Record<string, unknown>)[list.next] : undefined;
  if (typeof next !== 'string' || next === '') return undefined;
  const limit = args[list.limit];
  return { [list.cursor]: next, ...(limit ? { [list.limit]: limit } : {}) };
}

/**
 * How many of the `fit` rows to show, and the page and size that start at the row after them. A page
 * can only start at a multiple of its size, so a few rows may be held back for the next call.
 */
export function splitPage(offset: number, fit: number): { rows: number; page: number; limit: number } {
  const smallest = Math.ceil(fit / 2);
  for (let rows = fit; rows > 1; rows -= 1) {
    const end = offset + rows;
    for (let limit = fit; limit >= smallest; limit -= 1) {
      if (end % limit === 0) return { rows, page: end / limit + 1, limit };
    }
  }
  return { rows: 1, page: offset + 2, limit: 1 };
}

/** What to show of a cut list, given that `fit` rows of response field `key` fit in the answer. */
export function planCut(call: ResultCall, key: string | null, fit: number, meta: PageMeta | undefined): CutPlan {
  const { tool, args } = call;
  if (tool.risk !== 'read') return { rows: fit };
  if (meta && Number.isInteger(meta.page) && meta.page >= 1 && Number.isInteger(meta.limit)) {
    const { rows, page, limit } = splitPage((meta.page - 1) * meta.limit, fit);
    return { rows, next: pageArgs(tool, page, limit) };
  }
  const list = CURSOR_LISTS[tool.name];
  if (list) {
    if (list.rows !== key) return { rows: fit };
    const cursor = args[list.cursor];
    return { rows: fit, repeats: true, next: { ...(cursor ? { [list.cursor]: cursor } : {}), [list.limit]: numberArg(tool, list.limit, fit) } };
  }
  if (paramOf(tool, 'page') && paramOf(tool, 'limit')) {
    // Without page and limit these lists answer in another order, so counting on from the rows shown
    // could skip some: start again at page 1 with a size that fits.
    return { rows: fit, repeats: true, next: { ...pageArgs(tool, 1, fit), ...(paramOf(tool, 'paginated') ? { paginated: '1' } : {}) } };
  }
  return { rows: fit };
}

/** One sentence on how to read the rest of a cut answer, naming only what the tool really offers. */
export function cutAdvice(call: ResultCall, plan?: CutPlan): string {
  if (call.tool.risk !== 'read') return 'Jangan ulangi panggilan ini; baca sisanya lewat tool baca.';
  if (plan?.next) {
    const readOn = 'Belum lengkap: ulangi dengan argumen yang sama ditambah isi ulangi_dengan, bukan halaman atau cursor lain dari jawaban ini.';
    return plan.repeats ? `${readOn} Baris di jawaban ini akan muncul lagi; jangan dihitung dua kali.` : readOn;
  }
  const filters = [...new Set((call.tool.params ?? []).filter((p) => p.in !== 'path' && !p.required && !NOT_A_FILTER.has(p.name)).map((p) => p.name))];
  return filters.length
    ? `Tool ini tidak berhalaman; persempit dengan filter: ${filters.join(', ')}.`
    : 'Bagian ini tidak punya halaman maupun filter; sisanya tidak bisa dibaca lewat tool ini.';
}
