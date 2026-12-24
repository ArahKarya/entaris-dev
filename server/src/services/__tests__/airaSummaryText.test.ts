import { describe, expect, it } from 'vitest';
import { appText, controlSection, section, telegramText, totalsSection } from '../airaSummaryText';

const many = (n: number, text: (i: number) => string) => Array.from({ length: n }, (_, i) => text(i));
const kept = (n: number, text: (i: number) => string, keep = (i: number) => i) => many(n, text).map((t, i) => ({ text: t, keep: keep(i) }));

describe('airaSummaryText', () => {
  it('a busy day: complete in the app; on Telegram every section keeps its heading and lines, and no total is lost', () => {
    const sections = [
      controlSection('KENDALI', kept(20, (i) => `kendali ${i} ${'k'.repeat(80)}`)),
      section('PERSETUJUAN', many(12, (i) => `keputusan ${i} ${'p'.repeat(100)}`)),
      section('BELUM PASTI', many(3, (i) => `terbuka ${i}`)),
      section('KOSONG', []),
      totalsSection('DIPOSTING', kept(16, (i) => `total ${i} Rp 1.000.000`)),
    ];
    const app = appText('kepala', sections);
    for (const s of sections) for (const l of s.lines) expect(app).toContain(l.text);
    expect(app).not.toMatch(/lainnya|dipersingkat|KOSONG/);

    const telegram = telegramText('kepala', sections);
    expect(telegram.length).toBeLessThanOrEqual(3_700);
    for (const title of ['KENDALI (20)', 'PERSETUJUAN (12)', 'BELUM PASTI (3)', 'DIPOSTING (16)']) expect(telegram).toContain(title);
    for (let i = 0; i < 16; i += 1) expect(telegram).toContain(`total ${i} Rp`);
    expect(telegram.match(/- kendali/g)!.length).toBeGreaterThanOrEqual(8);
    expect(telegram).toContain('- keputusan 11 '); // the newest
    expect(telegram).toContain('pesan lengkapnya di Entaris');
  });

  it('a short summary is the same text on Telegram', () => {
    const sections = [section('A', ['satu'])];
    expect(telegramText('kepala', sections)).toBe('kepala\n\nA (1)\n- satu');
  });

  it('fits whatever the sections hold; a line is cut, the lines to keep stay in reading order', () => {
    const long = 'x'.repeat(5_000);
    const sections = [
      controlSection('K', kept(300, (i) => `kendali-${i}. ${long}`, (i) => -i)),
      ...many(4, (n) => `S${n}`).map((t) => section(t, many(300, () => long))),
      ...many(3, (n) => `T${n}`).map((t) => totalsSection(t, kept(300, () => long))),
    ];
    const telegram = telegramText('kepala', sections);
    expect(telegram.length).toBeLessThanOrEqual(3_700);
    for (const s of sections) expect(telegram).toContain(`${s.title} (300)\n- `);
    expect(telegram).toContain('- kendali-299. ');
    const app = appText('kepala', sections);
    expect(app).toMatch(/- kendali-298\. x+\.\.\.\n- kendali-299\. x+\.\.\.\n- dan 200 lainnya/);
    expect(app).not.toContain('kendali-199.');
  });
});
