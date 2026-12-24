// Ranking of cari_tool: whole words, turned into concepts (toolSearchWords.ts), weighed by where they
// occur in the tool and by how rare they are. Reads the registry only.

import type { ToolDef } from '../ai/types';
import { ACTION_CONCEPTS, CONCEPTS_OF_WORD, IMPLIED, STOP } from './toolSearchWords';

const MAX_PHRASE = 4;
const WEIGHT = { name: 3, lead: 2, rest: 0.8 } as const;
/** An action counts by itself, not by rarity: "buat" is common but decides between create and cancel. */
const ACTION_WEIGHT = { name: 5, lead: 2, rest: 0 } as const;
/** Per word in the tool name that was not asked for: pay_cancel before cdep_refund_payment_cancel. */
const EXTRA_NAME_WORD = 0.8;
/** Without an action in the request, the tools that start or list a document come first. */
const DEFAULT_ACTIONS: Record<string, number> = { create: 1.5, read: 1 };
/** The name does something else than was asked: "cancel" in a request for "terima pembayaran". */
const OTHER_ACTION = 5;
/** Share of the weight when only the implied concept is there: "supplier" for a purchase invoice, "hapus" for a cancel. */
const IMPLIED_SHARE = 0.9;
/** What a request names first is what it is about; each next subject counts a little less. */
const LATER_SUBJECT = 0.85;
const MIN_PREFIX = 4;
/** Only this much of a request is read: the work grows with every word, and /mcp accepts 256 kB. */
export const MAX_QUERY = 500;
/** A tool that matched stays in the result, however weak. */
const MIN_SCORE = 0.01;

/** Where a concept occurs: the tool name, the start of the description, or anywhere else. */
type Field = keyof typeof WEIGHT;
type Profile = Record<Field, ReadonlySet<string>>;

/** The start of a description ends here; what follows is detail. */
const LEAD_END = /[.:;(]/;
const SUFFIXES = /(?:nya|kan|lah)$/;

/** Longest known phrase first; a word without a concept stands for itself. */
export function conceptsOf(text: string): string[] {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < words.length; ) {
    const n = phraseLength(words, i);
    out.push(...lookup(words.slice(i, i + n).join(' ')));
    i += n;
  }
  return [...new Set(out)];
}

function phraseLength(words: string[], at: number): number {
  for (let n = Math.min(MAX_PHRASE, words.length - at); n > 1; n--) {
    const phrase = words.slice(at, at + n).join(' ');
    if (CONCEPTS_OF_WORD.has(phrase) || STOP.has(phrase)) return n;
  }
  return 1;
}

function lookup(word: string): string[] {
  if (STOP.has(word)) return [];
  const forms = [word, word.replace(SUFFIXES, ''), word.replace(/s$/, ''), word.replace(/es$/, ''), word.replace(/ies$/, 'y')];
  const known = forms.find((f) => CONCEPTS_OF_WORD.has(f));
  if (known) return CONCEPTS_OF_WORD.get(known)!;
  return [word.length > MIN_PREFIX ? forms[1].replace(/s$/, '') : word];
}

function profileOf(tool: ToolDef): Profile {
  const lead = tool.desc.split(LEAD_END)[0];
  const rest = `${tool.desc.slice(lead.length)} ${tool.module} ${tool.group} ${tool.toolset ?? ''}`;
  return { name: new Set(conceptsOf(tool.name)), lead: new Set(conceptsOf(lead)), rest: new Set(conceptsOf(rest)) };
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

const isAction = (concept: string) => ACTION_CONCEPTS.has(concept);

const fieldOf = (p: Profile, concept: string): Field | undefined =>
  (['name', 'lead', 'rest'] as const).find((f) => p[f].has(concept));

/** Half a word still finds something when nothing has it whole ("penyusut", "deprec"). */
function completions(word: string, vocabulary: ReadonlySet<string>): string[] {
  if (word.length < MIN_PREFIX) return [];
  const known = [...CONCEPTS_OF_WORD].filter(([w]) => w.startsWith(word)).flatMap(([, concepts]) => concepts);
  return [...known, ...[...vocabulary].filter((v) => v.startsWith(word))];
}

export interface Ranked<T> {
  item: T;
  score: number;
}

/** Best first; an empty request keeps every tool, in name order. */
export function rankTools<T extends { tool: ToolDef }>(items: T[], query: string): Ranked<T>[] {
  const byName = (x: Ranked<T>, y: Ranked<T>) => y.score - x.score || x.item.tool.name.localeCompare(y.item.tool.name);
  if (!query.trim()) return items.map((item) => ({ item, score: 1 })).sort(byName);

  const request = query.slice(0, MAX_QUERY);
  const entries = items.map((item) => ({ item, profile: cachedProfile(item.tool) }));
  const vocabulary = new Set(entries.flatMap(({ profile }) => [...profile.name, ...profile.lead, ...profile.rest]));
  const wanted = [...new Set(conceptsOf(request).flatMap((c) => (vocabulary.has(c) ? [c] : completions(c, vocabulary))))];
  const factors = factorsOf(wanted, entries.map((e) => e.profile));
  const exact = request.toLowerCase().trim();

  return entries
    .map(({ item, profile }) => ({ item, score: item.tool.name === exact ? Infinity : scoreOf(profile, wanted, factors) }))
    .filter((x) => x.score > 0)
    .sort(byName);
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
  const weight = isAction(concept) ? ACTION_WEIGHT : WEIGHT;
  const field = fieldOf(profile, concept);
  const implied = profile.name.has(IMPLIED[concept]) ? weight.name * IMPLIED_SHARE : 0;
  return Math.max(field ? weight[field] : 0, implied);
}

function scoreOf(profile: Profile, wanted: string[], factors: Map<string, number>): number {
  const score = wanted.reduce((sum, c) => sum + factors.get(c)! * weightOf(profile, c), 0);
  if (score === 0) return 0;
  const extra = [...profile.name].filter((c) => !wanted.includes(c));
  const extraActions = extra.filter(isAction);
  const unasked = extraActions.filter((c) => !wanted.some((w) => IMPLIED[w] === c));
  const asked = wanted.some(isAction);
  const usual = asked ? 0 : Math.max(0, ...extraActions.map((c) => DEFAULT_ACTIONS[c] ?? 0));
  const other = unasked.some((c) => !(c in DEFAULT_ACTIONS)) ? OTHER_ACTION : 0;
  return Math.max(MIN_SCORE, score + usual - other - EXTRA_NAME_WORD * (extra.length - extraActions.length));
}
