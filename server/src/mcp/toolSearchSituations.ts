// What a whole request means when its words mislead one by one. A synonym list reads "bu Rina minta file
// invoice lewat WA" as contacts, and "10 ton gabah jadi 6 ton beras" as goods. Each rule below looks at the
// concepts together and corrects them. Keep them few and about a kind of request, never about one sentence;
// a word that is only missing belongs in toolSearchWords.ts.

import { ACTION_CONCEPTS, AHEAD, MONTHS, SUBJECT_CONCEPTS, TIME } from './toolSearchWords';

export interface Reading {
  /** The request in lower case. */
  text: string;
  /** Its words after chat spelling. */
  words: readonly string[];
  concepts: readonly string[];
}

type Rule = (r: Reading) => readonly string[];

const ASKS: ReadonlySet<string> = new Set('siapa apa mana berapa kenapa which who what why how'.split(' '));
const setOf = (words: string): ReadonlySet<string> => new Set(words.split(' '));
const without = (concepts: readonly string[], gone: ReadonlySet<string>) => concepts.filter((c) => !gone.has(c));
const hasAny = (list: readonly string[], wanted: ReadonlySet<string>) => list.some((x) => wanted.has(x));

/** What the registry keeps a card of; everything told after it is a field of that card. */
const MASTERS = setOf('customer supplier goods warehouse machine asset vehicle building account service_item branch location');
const DETAILS = setOf('phone contact activity address tax_id tax price sales cost value location low stock category bank_account user single employee followup');
const NEW_RECORD = setOf('baru new tambah tambahkan daftarkan daftarin add register');

/** On a paper only these are fields: its price and its goods say what kind of paper it is. */
const NEW_PAPERS = setOf('invoice order quotation delivery_note proforma purchase sales');
const CONTACT_DETAILS = setOf('phone contact activity address tax_id');

/** "tambah pelanggan baru, telepon ..., alamat ...": the phone number is a field, not the subject. */
const detailsOfNewRecord: Rule = ({ words, concepts }) => {
  const subject = concepts.find((c) => !ACTION_CONCEPTS.has(c));
  if (!subject || !concepts.includes('create')) return concepts;
  if (NEW_PAPERS.has(subject)) return without(concepts, CONTACT_DETAILS);
  if (!MASTERS.has(subject) || !hasAny(words, NEW_RECORD)) return concepts;
  return concepts.filter((c) => c === subject || !DETAILS.has(c));
};

const DECIDED = new Map([['approved', 'approve'], ['approve', 'approve'], ['rejected', 'reject'], ['reject', 'reject']]);
/** "penawaran yang ditolak pelanggan" asks which ones. */
const DESCRIBED = /\b(?:yang (?:sudah|belum|di\w+)|that|which)\b/;
const OURS = setOf('kita kami our');
const OTHER_PAPERS = setOf('invoice delivery_note order purchase supplier request payment production return approval');

/** "customer keberatan dengan harganya": what a customer decides on is a quotation, and the task is to note it. */
const customerDecides: Rule = ({ text, words, concepts }) => {
  const decision = concepts.map((c) => DECIDED.get(c)).find(Boolean);
  const ourPrice = concepts.includes('price') && hasAny(words, OURS);
  if (!decision || !(ourPrice || concepts.includes('customer')) || DESCRIBED.test(text) || hasAny(words, ASKS)) return concepts;
  const about = ourPrice || concepts.includes('quotation') || !hasAny(concepts, OTHER_PAPERS);
  return about ? [decision, 'quotation', ...without(concepts, setOf('price read submit request approval'))] : concepts;
};

const PAPERS = setOf('invoice delivery_note quotation order proforma payment report profit_loss balance_sheet return stock_card receive document');
const FILE_WORDS = setOf('file filenya pdf pdfnya softcopy soft salinan salinannya berkas berkasnya copy copynya dokumen dokumennya');
const PASS_ON = setOf('teruskan diteruskan terusin forward share bagikan');
const CHANNELS = setOf('wa whatsapp email surel telegram');
const HAND_OVER = setOf('minta kirim kirimkan kirimin dikirim butuh kasih dikasih kasihkan send need');
const NOT_ABOUT_THE_PAPER = setOf('phone contact activity followup attachment request send sent create document');

/** "minta file invoice, mau saya WA": the paper is wanted, the person and the channel are only where it goes. */
const paperToPassOn: Rule = ({ words, concepts }) => {
  const byChannel = hasAny(words, CHANNELS) && hasAny(words, HAND_OVER);
  const asFile = hasAny(words, FILE_WORDS) && (hasAny(words, HAND_OVER) || hasAny(words, CHANNELS));
  if (!hasAny(words, PASS_ON) && !byChannel && !asFile) return concepts;
  if (!hasAny(concepts, PAPERS) || concepts.includes('upload')) return concepts;
  const send = concepts.includes('quotation') && concepts.includes('send') ? ['send'] : [];
  return ['download', 'document', ...without(concepts, NOT_ABOUT_THE_PAPER), ...send];
};

const OBLIGED = setOf('harus mesti wajib perlu kudu bakal akan kewajiban must need have should coming upcoming mendatang due butuh kebutuhan');
const COMING = /\b(?:akan datang|mendatang|coming|upcoming|(?:sebelum|before|by) (?:tanggal|akhir|the|\d+))\b/;
const MONEY_MOVES = setOf('payment invoice liability');
const MONEY_WORDS = setOf('payment invoice liability cash cash_flow receive transfer read customer supplier due sales purchase unpaid payable receivable pending');
const MONEY = /\d\s*(?:juta|jt|ribu|rb|miliar|million)\b/;

/** "minggu depan harus bayar siapa saja": not payments that were made, but what falls due. */
const obligationsAhead: Rule = ({ text, words, concepts }) => {
  const ahead = COMING.test(text) || words.some((w) => AHEAD.has(w));
  const asked = ahead || concepts.includes('read') || words.some((w) => TIME.has(w));
  const moves = hasAny(concepts, MONEY_MOVES) || (ahead && concepts.some((c) => c === 'cash' || c === 'transfer'));
  const elsewhere = concepts.some((c) => SUBJECT_CONCEPTS.has(c) && !MONEY_WORDS.has(c));
  if (!moves || !asked || elsewhere || !hasAny(words, OBLIGED) || MONEY.test(text)) return concepts;
  const theirs = concepts.includes('customer');
  return ['due', theirs ? 'receivable' : 'payable', 'schedule', 'read', ...concepts.filter((c) => c === 'customer' || c === 'supplier' || c === 'invoice')];
};

const QUANTITY = /\d\s*(?:tons?|kg|kilo|kilos|kuintal|kwintal|karung|sak|sacks?|bags?|liter|dus|pcs)\b/g;
const BECOMES = /\b(?:jadi|menjadi|dapat|dapet|hasil\w*|menghasilkan|keluar|got|gave|into|made|became)\b/;
/** "100 kg bahan jadi berapa kg", "berapa persen gabah jadi beras". */
const YIELD = /\b(?:jadi|menjadi) berapa (?:tons?|kg|kilo|sak|karung)\b|\bberapa persen .*\b(?:jadi|menjadi)\b/;
const TRADED = setOf('purchase sales order transfer send return count warehouse payment');

/** "10 ton gabah jadi 6 ton beras": goods that become other goods are a production run. */
const madeFromGoods: Rule = ({ text, words, concepts }) => {
  if (YIELD.test(text) && concepts.includes('goods') && !hasAny(concepts, TRADED)) return ['yield', 'production', 'read'];
  const amounts = text.match(QUANTITY) ?? [];
  const becomes = BECOMES.test(text) || concepts.includes('production');
  if (amounts.length < 2 || !becomes || hasAny(concepts, TRADED)) return concepts;
  return ['production', hasAny(words, ASKS) ? 'read' : 'create', ...concepts.filter((c) => c === 'draft' || c === 'machine')];
};

const NO_LONGER = /(?<!yang )\b(?:sudah|udah) (?:tidak|bangkrut|dibuang|hilang)\b|\btidak (?:\S+ ){0,4}lagi\b|\bno longer\b|\bnot (?:\S+ ){0,4}anymore\b/;
const CARDS = new Set([...MASTERS, 'contact', 'user']);
/** What is no longer used or offered. Not "sudah tidak ada" (sold out) and not "tidak bisa dipakai" (broken). */
const OUT_OF_USE = new RegExp(
  '\\b(?:bangkrut|dibuang|hilang)\\b|\\b(?:tidak|no longer|not) (?:(?!bisa |can )\\S+ ){0,3}' +
  '(?:dipakai|pakai|digunakan|berlaku|aktif|beroperasi|jual|dijual|ditawarkan|kerja sama|kerjasama|di daftar|used|use|active|valid|sell|sold|work with|buy from)\\b',
);
/** Questions about what somebody stopped doing: "siapa yang tidak pesan lagi". */
const HABITS = setOf('order reorder payment unpaid');

/** "sudah tidak dipakai, jangan ada di daftar lagi": take it out, also when no verb says so. */
const offTheBooks: Rule = ({ text, words, concepts }) => {
  if (hasAny(words, ASKS) || !NO_LONGER.test(text) || !OUT_OF_USE.test(text)) return concepts;
  if (!hasAny(concepts, CARDS) || hasAny(concepts, HABITS)) return concepts;
  // Goods that got lost are a stock movement; the item stays.
  if (concepts.includes('goods') && words.includes('hilang')) return concepts;
  if (concepts.some((c) => ACTION_CONCEPTS.has(c) && c !== 'read' && c !== 'apply')) return concepts;
  return ['delete', 'update', ...without(concepts, setOf('read apply'))];
};

const CHANGE = '(?:di|meng|me|nge|ng)?(?:ubah|rubah|edit|hapus|ganti|koreksi|revisi|utak|otak)\\w*|changed?|edit(?:ed)?|deleted?|modif(?:y|ied)|touch(?:ed)?';
const ENTRY = '(?:di|meng|me|nge|ng)?(?:input|catat|posting|tambah)\\w*|transaksi baru|post|add|record|enter';
/** The forbidding word must be about changing: "jangan diposting dulu" only says how to save. */
const FORBIDS_CHANGE = new RegExp(`\\b(?:jangan|tidak (?:boleh|bisa)|must not|cannot|nobody|no one) (?:\\S+ ){0,5}(?:${CHANGE})\\b`);
/** Entering is forbidden to everybody or not at all: "jangan ada yang input". */
const FORBIDS_ENTRY = new RegExp(`\\b(?:jangan ada|tidak boleh ada|nobody|no one) (?:\\S+ ){0,5}(?:${ENTRY})\\b`);
/** "tidak bisa diubah" is a complaint, unless it is what somebody wants: "supaya tidak bisa diubah". */
const FAILS = /\b(?:tidak bisa|cannot)\b/;
const PURPOSE = /\b(?:supaya|agar|biar|jangan|so that)\b/;
const WHY = setOf('kenapa mengapa kok why');

/** "data bulan lalu jangan diubah lagi": the period must be locked. */
const frozenPeriod: Rule = ({ text, words, concepts }) => {
  const past = words.some((w) => TIME.has(w) || MONTHS.has(w));
  if (!past || !(FORBIDS_CHANGE.test(text) || FORBIDS_ENTRY.test(text))) return concepts;
  if (hasAny(words, WHY) || concepts.includes('draft') || (FAILS.test(text) && !PURPOSE.test(text))) return concepts;
  return hasAny(concepts, MASTERS) ? concepts : ['lock', 'period', 'update'];
};

/** "ganti jumlah barang": in a task that writes, "jumlah" is a quantity and no summary. */
const quantityToWrite: Rule = ({ concepts }) =>
  concepts.some((c) => ['create', 'update', 'cancel', 'revise', 'adjust'].includes(c)) && !concepts.includes('read') ? without(concepts, setOf('summary')) : concepts;

const RULES: readonly Rule[] = [frozenPeriod, quantityToWrite, detailsOfNewRecord, customerDecides, paperToPassOn, obligationsAhead, madeFromGoods, offTheBooks];

/** The concepts of a request after every rule has looked at them. */
export const situated = (reading: Reading): string[] =>
  [...new Set(RULES.reduce<readonly string[]>((concepts, rule) => rule({ ...reading, concepts }), reading.concepts))];
