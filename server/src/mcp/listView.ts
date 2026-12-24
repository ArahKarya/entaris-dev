// What tools/list shows for a token (plan step 13, PR-13.S3a): every tool (`penuh`, as before), the
// search tools only (`ringkas`), or those plus the toolsets chosen (`toolset`). It is a view and nothing
// more: a tool outside it stays callable, and what a call may do is decided by toolPolicy and tokenLimits.

import type { McpToken } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { TOKEN_LIMITS_INVALID } from './tokenLimits';

export const LIST_VIEWS = ['penuh', 'ringkas', 'toolset'] as const;
export type ListView = (typeof LIST_VIEWS)[number];

export interface ListViewInput { listView?: ListView; listToolsets?: string[] }
type Stored = Pick<McpToken, 'listView' | 'listToolsets'>;

/** The view after a change; undefined when the request does not mention it. Toolsets only count for the view `toolset`. */
export function changedListView(before: Stored | null, { listView, listToolsets }: ListViewInput): Stored | undefined {
  if (listView === undefined && listToolsets === undefined) return undefined;
  const view = listView ?? before?.listView ?? 'penuh';
  const toolsets = view === 'toolset' ? [...new Set(listToolsets ?? before?.listToolsets ?? [])] : [];
  if (view === 'toolset' && toolsets.length === 0) throw new BusinessError('Pilih minimal satu toolset untuk ditampilkan.', TOKEN_LIMITS_INVALID);
  return { listView: view, listToolsets: toolsets };
}

export type ShownTools = { view: 'penuh' | 'ringkas' } | { view: 'toolset'; toolsets: readonly string[] };

/** The view of one request. A client that asks for the compact list gets it, whatever the token says. */
export function shownTools({ listView, listToolsets }: Stored, compact: boolean): ShownTools {
  if (compact || listView === 'ringkas') return { view: 'ringkas' };
  return listView === 'toolset' ? { view: 'toolset', toolsets: listToolsets } : { view: 'penuh' };
}
