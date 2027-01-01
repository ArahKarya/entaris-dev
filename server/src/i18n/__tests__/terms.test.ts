import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { listTools } from '../../ai/registry';
import { exportText } from '../../services/exports/exportText';
import { LABEL_MESSAGES } from '../messages/labels';
import { NOTIFICATION_MESSAGES } from '../messages/notifications';
import { MESSAGE_DICTIONARIES } from '../translateMessage';

/** One word for one thing (UI/UX 84), as on the screens: client/src/locales/terms.test.ts, list in docs/i18n/README.md. */
const OLD_ID = /\b(pelanggan|pemasok|draf|utang\w*|kewajiban|kadaluarsa|supir|bpb|di-void|inventori|pergerakan|equitas)\b/i;
/** Words that are also codes or field names in tool texts, so only messages are held to them. */
const OLD_ID_MESSAGE = /\b(vendor|inquiry|cut-over|audit trail|dashboard|aging|settlement|wac|statement|role)\b/i;
const OLD_EN = /\b(vendor|cut-over|audit log|wac|stts?|bpb|uang muka|accounts payable|voided)\b/i;

/** Without placeholders, tags, and the names of codes and columns. */
const plain = (text: string): string => text.replace(/\{[^}]*\}|<[^>]+>|`[^`]*`|"[^"]*"|\([a-z]\w*\)|\b\w*[a-z][A-Z]\w*|\b\w+_\w+|\bJV-\w+|=\s*[A-Za-z]+/g, ' ');
const old = (texts: readonly string[], ...words: RegExp[]): string[] => texts.filter((text) => words.some((word) => word.test(plain(text))));

const entries = [...MESSAGE_DICTIONARIES, NOTIFICATION_MESSAGES, LABEL_MESSAGES].flatMap((dictionary) => Object.entries(dictionary));

describe('words of the server', () => {
  it('Indonesian messages use the words of the menu', () => {
    expect(old(entries.map(([text]) => text), OLD_ID, OLD_ID_MESSAGE)).toEqual([]);
  });

  it('English messages use the words of the menu', () => {
    expect(old(entries.map(([, text]) => text), OLD_EN, /\b(surat jalan|delivery notes?)\b/i)).toEqual([]);
  });

  it('Excel files use the words of the screens', () => {
    const texts = (value: unknown): string[] => (typeof value === 'string' ? [value] : Object.values(value as object).flatMap(texts));
    const [id, en] = [texts(exportText('id')), texts(exportText('en'))];
    expect(old(id, OLD_ID, OLD_ID_MESSAGE, /\b(outstanding|on track)\b/i)).toEqual([]);
    expect(old(en, OLD_EN, /\bon track\b/i)).toEqual([]);
    expect(exportText('id').schedule.outstanding).toBe('Sisa Tagihan (Rp)');
    expect(exportText('en').schedule.statuses.on_track).toBe('Not due yet');
  });

  it('AIRA tools and their guides use the words of the menu', () => {
    const tools = listTools().flatMap((t) => [t.desc, ...(t.params ?? []).map((p) => p.description ?? '')]);
    expect(old(tools, OLD_ID)).toEqual([]);
    const guides = path.resolve(__dirname, '../../../../docs/ai-tools/_guides');
    const lines = fs.readdirSync(guides, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md'))
      .flatMap((f) => fs.readFileSync(path.join(guides, f), 'utf8').split('\n'));
    expect(old(lines, OLD_ID)).toEqual([]);
  });
});
