// Turns a sentence, a tool name or a description into the concepts of toolSearchWords.ts: chat spelling,
// Indonesian and English affixes, typos, and whether a passive asks for an action or describes a state.

import { situated } from './toolSearchSituations';
import { ACTION_CONCEPTS, AHEAD, AMOUNT, CHAT_SPELLING, CONCEPTS_OF_WORD, STATE_OF_ACTION, STOP, TIME } from './toolSearchWords';

const MAX_PHRASE = 4;
/** A shorter word is not repaired: "beras" would become "berkas". */
const MIN_TYPO = 6;
/** What is left of an inflected word may be shorter, but not by much: "pembyaran" -> "byar" -> "bayar". */
const MIN_TYPO_ROOT = 4;
const MIN_ROOT = 3;

/** [suffix, letters that must remain]: "kiri" is not "kir" + i. */
const SUFFIXES: ReadonlyArray<readonly [string, number]> = [
  ['nya', 3], ['lah', 3], ['kan', 3], ['in', 4], ['an', 3], ['i', 4], ['ku', 3], ['mu', 3], ['s', 4], ['es', 4], ['ed', 3], ['led', 4], ['d', 4], ['ing', 3],
];
/** [prefix, what the root starts with once it is taken off]: "menerima" = me + (t)erima. */
const PREFIXES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['penge', ['']], ['menge', ['']], ['nge', ['']],
  ['meng', ['', 'k']], ['peng', ['', 'k']], ['meny', ['s']], ['peny', ['s']],
  ['mem', ['', 'p']], ['pem', ['', 'p']], ['men', ['', 't']], ['pen', ['', 't']],
  ['ng', ['', 'k']], ['ny', ['s']], ['n', ['t']],
  ['me', ['']], ['pe', ['']], ['diper', ['']], ['memper', ['']], ['di', ['']], ['ter', ['']], ['ber', ['']], ['per', ['']], ['ke', ['']], ['se', ['']],
];

const known = (w: string) => CONCEPTS_OF_WORD.has(w) || STOP.has(w);

const withoutSuffix = (w: string): string[] => {
  const once = SUFFIXES.filter(([s, left]) => w.endsWith(s) && w.length - s.length >= left).map(([s]) => w.slice(0, -s.length));
  const twice = once.flatMap((r) => ['kan', 'an', 'i'].filter((s) => r.endsWith(s) && r.length - s.length >= MIN_ROOT).map((s) => r.slice(0, -s.length)));
  const english = w.endsWith('ies') ? [`${w.slice(0, -3)}y`] : w.endsWith('ing') ? [`${w.slice(0, -3)}e`] : [];
  return [...once, ...twice, ...english];
};

const withoutPrefix = (w: string): string[] =>
  PREFIXES.filter(([p]) => w.startsWith(p) && w.length - p.length >= MIN_ROOT).flatMap(([p, starts]) => starts.map((s) => s + w.slice(p.length)));

/** What is left of a word without its affixes, the least cut first. */
function rootsOf(word: string): string[] {
  if (word.length <= MIN_ROOT) return [];
  const bare = withoutPrefix(word);
  return [...withoutSuffix(word), ...bare, ...bare.flatMap(withoutSuffix)];
}

/** The known word inside an inflected one. */
const rootOf = (word: string): string | undefined => rootsOf(word).find((w) => CONCEPTS_OF_WORD.has(w));

/** One letter missing, extra, wrong or swapped. */
export function oneTypoApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1 || a === b) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const [restA, restB] = [a.slice(i), b.slice(i)];
  const swapped = restA.length > 1 && restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2);
  return swapped || restA.slice(1) === restB.slice(1) || restA.slice(1) === restB || restA === restB.slice(1);
}

const SINGLE_WORDS = [...CONCEPTS_OF_WORD.keys()].filter((w) => !w.includes(' '));

/** The known word that was probably meant; the first letter is taken to be right. */
export function repaired(word: string): string | undefined {
  if (word.length < MIN_TYPO) return undefined;
  const similar = (form: string, only: (w: string) => boolean) => SINGLE_WORDS.find((w) => w[0] === form[0] && only(w) && oneTypoApart(form, w));
  const whole = similar(word, () => true);
  if (whole) return whole;
  // Of a short root only a forgotten letter is put back.
  const roots = rootsOf(word).filter((r) => r.length >= MIN_TYPO_ROOT);
  return roots.map((r) => similar(r, (w) => w.length > r.length)).find(Boolean);
}

const isAction = (concept: string) => ACTION_CONCEPTS.has(concept);
const isPassive = (word: string) => /^(di|ter)/.test(word);
const isPastTense = (word: string) => /[^e]ed$/.test(word);
/** After these a passive describes: "yang dibatalkan", "sudah ditolak", "belum dikirim". */
const DESCRIBES = new Set(['yang', 'sudah', 'belum', 'pernah']);
/** "tiap bulan" is a rhythm, not a period to look at. */
const REPEATED = new Set(['tiap', 'setiap', 'per', 'every']);
/** "siapa yang mengubah ini" asks for the audit trail, not for a change. */
const TRACED = new Set(['create', 'update', 'delete', 'cancel', 'revise']);

/** "siapa yang boleh menyetujui" asks for the rule, "siapa yang menyetujui" for what happened. */
const MAY = new Set(['boleh', 'harus', 'bisa', 'berhak', 'wajib', 'can', 'may', 'must', 'should']);

interface Token {
  /** As written, after chat spelling. */
  word: string;
  /** The form the lists know, or the word itself. */
  root: string;
}

function tokensOf(text: string): Token[] {
  // "hasn't" -> "has not", "di-acc" -> "diacc"
  const plain = text.toLowerCase().replace(/n['’]t\b/g, ' not').replace(/\bdi-(?=\p{L})/gu, 'di');
  const words = plain.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((w) => CHAT_SPELLING.get(w) ?? w);
  return words.map((word) => ({ word, root: known(word) ? word : rootOf(word) ?? word }));
}

/** "surat jalannya" is "surat jalan", though "jalan" alone is in no list. */
const POSSESSIVE = /(?<=\p{L}{3})(?:nya|ku|mu)$/u;

/** The longest known phrase that starts here, by its words as written or by their roots. */
function phraseIn(tokens: Token[], at: number): { end: number; text: string } | undefined {
  for (let length = Math.min(MAX_PHRASE, tokens.length - at); length > 1; length--) {
    const part = tokens.slice(at, at + length);
    const text = [part.map((t) => t.word), part.map((t) => t.word.replace(POSSESSIVE, '')), part.map((t) => t.root)].map((w) => w.join(' ')).find(known);
    if (text) return { end: at + length, text };
  }
  return undefined;
}

/** Also across filler words: "belum juga dibayar" is "belum bayar". */
function phraseAcross(tokens: Token[], at: number): { end: number; text: string } | undefined {
  if (STOP.has(tokens[at].word)) return undefined;
  const next = tokens.map((token, index) => ({ token, index })).slice(at, at + 2 * MAX_PHRASE).filter(({ token }) => !STOP.has(token.word));
  const phrase = phraseIn(next.map(({ token }) => token), 0);
  return phrase && { end: next[phrase.end - 1].index + 1, text: phrase.text };
}

const asksWhoIn = (before: Token[]) => before.slice(-4).some((t) => t.word === 'siapa' || t.word === 'who');

function meaning(token: Token, before: Token[]): string[] {
  if (STOP.has(token.root)) return [];
  const previous = before[before.length - 1]?.word ?? '';
  if (/^\d+$/.test(token.word)) return [];
  const root = previous === 'be' ? rootOf(token.word) ?? token.root : token.root;
  const concepts = CONCEPTS_OF_WORD.get(root);
  if (!concepts) return [root];
  // "cetak invoice buat pelanggan": after another task, "buat" is "for".
  if (token.word === 'buat' && before.some((t) => CONCEPTS_OF_WORD.get(t.root)?.some((c) => isAction(c) && c !== 'read'))) return [];
  const asksWho = asksWhoIn(before);
  if (asksWho && concepts.some((c) => TRACED.has(c))) return ['audit'];
  if (asksWho && concepts.includes('approve')) return MAY.has(previous) ? ['approval', 'rule'] : ['approval', 'audit'];
  if (token.word === token.root) return concepts;
  const states = concepts.flatMap((c) => STATE_OF_ACTION[c] ?? []);
  if (isPassive(token.word)) {
    // Without "yang" or "sudah" it can be either: "pengajuan disetujui" is approved, or must be.
    return DESCRIBES.has(previous) ? [...concepts.filter((c) => !isAction(c)), ...states] : [...concepts, ...states];
  }
  return isPastTense(token.word) && previous !== 'be' ? [...concepts.filter((c) => !isAction(c)), ...states] : concepts;
}

function meaningOfPhrase(text: string, before: Token[]): string[] {
  const concepts = CONCEPTS_OF_WORD.get(text) ?? [];
  return asksWhoIn(before) && concepts.every((c) => TRACED.has(c)) && concepts.length > 0 ? ['audit'] : concepts;
}

/** The concepts in order of appearance; a word without a concept stands for itself. */
function conceptsIn(tokens: Token[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const phrase = phraseIn(tokens, i) ?? phraseAcross(tokens, i);
    out.push(...(phrase ? meaningOfPhrase(phrase.text, tokens.slice(0, i)) : meaning(tokens[i], tokens.slice(0, i))));
    i = phrase?.end ?? i + 1;
  }
  return [...new Set(out)];
}

/** What a tool name, a description or a hint is about. */
export const conceptsOf = (text: string): string[] => conceptsIn(tokensOf(text));

/** What a request asks for: its concepts, the task when it leaves the verb out, and what they mean together. */
export function requestOf(text: string): string[] {
  const tokens = tokensOf(text);
  const words = tokens.map((t) => t.word);
  return situated({ text: words.join(' '), words, concepts: withTask(text, tokens) });
}

function withTask(text: string, tokens: Token[]): string[] {
  const all = conceptsIn(tokens);
  // "salah catat pembayaran, hapus": what went wrong is not the task.
  const undone = all.includes('mistake') && (all.includes('delete') || all.includes('cancel'));
  const concepts = all.filter((c) => c !== 'mistake' && !(undone && c === 'create'));
  const first = concepts[0];
  if (concepts.some(isAction)) {
    // Opens with a task and stays one: "kirim pesanan yang belum terkirim".
    const isTask = isAction(first) && first !== 'read' && first !== 'check';
    return isTask ? concepts.filter((c) => c !== 'read') : concepts;
  }
  if (concepts.length === 0) return [];
  return [...concepts, ...(concepts.length < all.length ? ['update', 'cancel'] : unspokenTask(text, tokens))];
}

/** "8 ton" is something to record, "bulan ini" something to look at. */
function unspokenTask(text: string, tokens: Token[]): string[] {
  if (AMOUNT.test(text.toLowerCase())) return ['create'];
  const period = tokens.some((t, i) => TIME.has(t.word) && !REPEATED.has(tokens[i - 1]?.word ?? ''));
  return period && !tokens.some((t) => AHEAD.has(t.word)) ? ['read'] : [];
}
