// Ranking of cari_tool: the concepts of a request (toolSearchText.ts) against those of each tool, weighed by
// where they occur and by how rare they are, plus whether the tool does what is asked. Reads the registry only.

import type { ToolDef } from '../ai/types';
import { TOOL_HINTS } from './toolSearchHints';
import { conceptsOf, repaired, requestOf } from './toolSearchText';
import { ACTION_CONCEPTS, CONCEPTS_OF_WORD, IMPLIED, NICHE, SUBJECT_CONCEPTS } from './toolSearchWords';

const WEIGHT = { name: 3, lead: 2, rest: 0.6 } as const;
/** A word that is in no list may be there by chance ("hasil", "sering"): it only counts fully in the name. */
const PLAIN_WEIGHT = { name: 2, lead: 0.7, rest: 0.2 } as const;
/** An action counts by itself, not by rarity: "buat" is common but decides between create and cancel. */
const ACTION_WEIGHT = { name: 5, lead: 2, rest: 0 } as const;
/** Per word in the tool name that was not asked for: pay_cancel before cdep_refund_payment_cancel. */
const EXTRA_NAME_WORD = 1.2;
const EXTRA_NICHE = 2.5;
/** Words of a name that say where the answer is shown, not what it is about. */
const PLACE: ReadonlySet<string> = new Set(['report', 'dashboard']);
/** A state or a way of working: "invoice yang masih draft" is about the invoice, so it weighs like a plain word. */
const MANNER: ReadonlySet<string> = new Set(['draft', 'bulk']);
/** Among tools that fit equally: starting or listing a document is asked more often than one detail or a total. */
const USUAL: ReadonlyArray<readonly [RegExp, number]> = [[/_create$|_record$/, 1.5], [/_list$|s$|_search$|^get_/, 1], [/_get$/, 0.6]];
/** The name does something else than was asked: "cancel" in a request for "terima pembayaran". */
const OTHER_ACTION = 5;
/** A question is answered by a tool that reads, a task by one that writes. */
const OTHER_KIND = 3;
/** The request names an action and the tool does not do it: "cetak invoice" is not a reason to create one. */
const NOT_ASKED_ACTION = 1.5;
/** Share of the weight when only the implied concept is there: "supplier" for a purchase invoice, "hapus" for a cancel. */
const IMPLIED_SHARE = 0.9;
/** What a request names first is what it is about; each next subject counts a little less. */
const LATER_SUBJECT = 0.88;
const MIN_PREFIX = 4;
/** Only this much of a request is read: the work grows with every word, and /mcp accepts 256 kB. */
export const MAX_QUERY = 500;
/** "kas_draft": who writes an underscore means a tool name, so the tools with that piece come first. */
const PIECE_OF_NAME = 50;
/** A tool that matched stays in the result, however weak. */
const MIN_SCORE = 0.01;

/** Where a concept occurs: the tool name (or its hints), the start of the description, or anywhere else. */
type Field = keyof typeof WEIGHT;
interface Profile extends Record<Field, ReadonlySet<string>> {
  /** The concepts of each word of the name, without the hints. */
  own: ReadonlyArray<readonly string[]>;
  usual: number;
  reads: boolean;
}

/** The start of a description ends here; what follows is detail. */
const LEAD_END = /[.:;(]/;

const isAction = (concept: string) => ACTION_CONCEPTS.has(concept);

function profileOf(tool: ToolDef): Profile {
  const lead = tool.desc.split(LEAD_END)[0];
  const rest = `${tool.desc.slice(lead.length)} ${tool.module} ${tool.group} ${tool.toolset ?? ''}`;
  const reads = tool.risk === 'read';
  const own = tool.name.split('_').map(conceptsOf);
  return {
    own,
    name: new Set([...conceptsOf(tool.name), ...conceptsOf(TOOL_HINTS[tool.name] ?? ''), ...(reads ? ['read'] : [])]),
    lead: new Set(conceptsOf(lead)),
    rest: new Set(conceptsOf(rest)),
    usual: USUAL.find(([end]) => end.test(tool.name))?.[1] ?? 0,
    reads,
  };
}

/** The registry does not change while the server runs; the description is compared to be safe. */
const profiles = new Map<string, { desc: string; profile: Profile }>();

function cachedProfile(tool: ToolDef): Profile {
  const hit = profiles.get(tool.name);
  if (hit?.desc === tool.desc) return hit.profile;
  const profile = profileOf(tool);
  profiles.set(tool.name, { desc: tool.desc, profile });
  return profile;
}

const fieldOf = (p: Profile, concept: string): Field | undefined =>
  (['name', 'lead', 'rest'] as const).find((f) => p[f].has(concept));

/** A word that no tool has: half of a known word ("penyusut", "deprec"), else a known word with a typo. */
function closest(word: string, vocabulary: ReadonlySet<string>): string[] {
  if (word.length < MIN_PREFIX) return [];
  const longer = [...CONCEPTS_OF_WORD].filter(([w]) => w.startsWith(word)).flatMap(([, concepts]) => concepts);
  const found = [...longer, ...[...vocabulary].filter((v) => v.startsWith(word))];
  return found.length > 0 ? found : CONCEPTS_OF_WORD.get(repaired(word) ?? '') ?? [];
}

export interface Ranked<T> {
  item: T;
  score: number;
}

const pieceOfName = (tool: ToolDef, exact: string) => (exact.includes('_') && `_${tool.name}`.includes(`_${exact}`) ? PIECE_OF_NAME : 0);

/** One word of a tool name that means nothing by itself: "flow", "sheet". */
const hasInName = (tool: ToolDef, word: string) => tool.name.split('_').includes(word);

/** Best first; an empty request keeps every tool, in name order. */
export function rankTools<T extends { tool: ToolDef }>(items: T[], query: string): Ranked<T>[] {
  const byName = (x: Ranked<T>, y: Ranked<T>) => y.score - x.score || x.item.tool.name.localeCompare(y.item.tool.name);
  if (!query.trim()) return items.map((item) => ({ item, score: 1 })).sort(byName);

  const request = query.slice(0, MAX_QUERY);
  const entries = items.map((item) => ({ item, profile: cachedProfile(item.tool) }));
  const vocabulary = new Set(entries.flatMap(({ profile }) => [...profile.name, ...profile.lead, ...profile.rest]));
  const wanted = [...new Set(requestOf(request).flatMap((c) => (vocabulary.has(c) ? [c] : closest(c, vocabulary))))];
  const factors = factorsOf(wanted, entries.map((e) => e.profile));
  const exact = request.toLowerCase().trim();

  const found = entries
    .map(({ item, profile }) => ({ item, score: item.tool.name === exact ? Infinity : scoreOf(profile, wanted, factors) + pieceOfName(item.tool, exact) }))
    .filter((x) => x.score > 0);
  const ranked = found.length > 0 ? found : items.filter(({ tool }) => hasInName(tool, exact)).map((item) => ({ item, score: MIN_SCORE }));
  return ranked.sort(byName);
}

/** How much each wanted concept counts: a subject by its rarity and its place in the request, an action always 1. */
function factorsOf(wanted: string[], tools: Profile[]): Map<string, number> {
  const subjects = wanted.filter((c) => !isAction(c)).map((c, place): [string, number] => {
    const holders = tools.filter((p) => p.name.has(c) || p.lead.has(c)).length;
    return [c, LATER_SUBJECT ** place * Math.log(1 + tools.length / (1 + holders))];
  });
  return new Map([...wanted.filter(isAction).map((c): [string, number] => [c, 1]), ...subjects]);
}

function weightOf(profile: Profile, concept: string): number {
  const weight = isAction(concept) ? ACTION_WEIGHT : SUBJECT_CONCEPTS.has(concept) && !MANNER.has(concept) ? WEIGHT : PLAIN_WEIGHT;
  const field = fieldOf(profile, concept);
  const implied = profile.name.has(IMPLIED[concept]) ? weight.name * IMPLIED_SHARE : 0;
  return Math.max(field ? weight[field] : 0, implied);
}

/** What counts against a tool: words of its name that nobody asked for, and doing something else. */
function mismatch(profile: Profile, wanted: string[]): number {
  // "draft" alone names no subject and no task, so no tool with that word is about something else.
  if (wanted.every((c) => MANNER.has(c))) return 0;
  const isAsked = (c: string) => wanted.includes(c) || wanted.some((w) => IMPLIED[w] === c);
  // A word with two meanings ("party" = customer or supplier) is asked for by either of them.
  const extra = profile.own.filter((concepts) => concepts.length > 0 && !concepts.some(isAsked));
  const names = extra.filter((concepts) => !concepts.every((c) => isAction(c) || PLACE.has(c) || MANNER.has(c)))
    .reduce((sum, concepts) => sum + (concepts.some((c) => NICHE.has(c)) ? EXTRA_NICHE : EXTRA_NAME_WORD), 0);
  const other = extra.flat().some((c) => isAction(c) && c !== 'create' && c !== 'read') ? OTHER_ACTION : 0;
  const asked = wanted.filter(isAction);
  const does = asked.some((c) => profile.name.has(c) || profile.name.has(IMPLIED[c]));
  if (asked.length === 0 || does) return names + other;
  const kind = asked.every((c) => (c === 'read') !== profile.reads) ? OTHER_KIND : 0;
  return names + other + kind + NOT_ASKED_ACTION;
}

function scoreOf(profile: Profile, wanted: string[], factors: Map<string, number>): number {
  const score = wanted.reduce((sum, c) => sum + factors.get(c)! * weightOf(profile, c), 0);
  if (score === 0) return 0;
  return Math.max(MIN_SCORE, score + profile.usual - mismatch(profile, wanted));
}
