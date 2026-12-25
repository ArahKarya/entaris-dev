// Procedures per job (plan step 13, PR-13.D2): short texts in docs/ai-tools/_guides/prosedur/<nn>-<id>.md,
// written by hand. What holds for every step is written once, in _umum.md, and added to each.

import type { ToolRegistry, Toolset } from '../types';

export const PROCEDURES_DIR = 'prosedur';

export interface Procedure {
  id: string;
  title: string;
  /** When to use it: the first paragraph. */
  summary: string;
  /** Tools the text names, in the order of its steps, and their toolsets. */
  tools: string[];
  toolsets: Toolset[];
  markdown: string;
}

const FILE_RE = new RegExp(`^${PROCEDURES_DIR}/\\d+-([a-z-]+)\\.md$`);

/** Every procedure in the order of its file number. `guides` holds the source texts by file name. */
export function proceduresOf({ guides, registry }: { guides: Record<string, string>; registry: ToolRegistry }): Procedure[] {
  const byName = new Map(registry.tools.map((t) => [t.name, t]));
  const everywhere = guides[`${PROCEDURES_DIR}/_umum.md`].trim();
  return Object.keys(guides).sort().flatMap((file) => {
    const id = FILE_RE.exec(file)?.[1];
    if (!id) return [];
    const text = guides[file].trim();
    const [heading, summary] = text.split('\n\n');
    const tools = [...new Set([...text.matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1]).filter((name) => byName.has(name)))];
    const toolsets = [...new Set(tools.map((name) => byName.get(name)!.toolset as Toolset))];
    return [{ id, title: heading.replace(/^# /, ''), summary: summary.replaceAll('\n', ' '), tools, toolsets, markdown: `${text}\n\n${everywhere}` }];
  });
}
