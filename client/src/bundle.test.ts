/** What the browser downloads with a page. The build does not fail on these, so the source is checked. */
import { describe, expect, it } from 'vitest';

const sources = import.meta.glob<string>(['./**/*.{ts,tsx}', '!./**/*.test.{ts,tsx}'], { query: '?raw', import: 'default', eager: true });
const styles = import.meta.glob<string>('./index.css', { query: '?raw', import: 'default', eager: true });

/** Modules that contain the PDF engine: the templates themselves and the server's PDF bundle. */
const PDF_CODE = /^\.\/(lib\/pdf\/|pdf-server\/|components\/invoice-detail\/buildInvoicePdf\.tsx$)/;
const ENGINE = /^import (?!type )[^;]*? from '(@react-pdf\/renderer|pdf-lib|[^']*\/(\w*PDF|mergePdfWithAttachments|buildInvoicePdf))';/gm;

describe('what a page loads', () => {
  it('no page or drawer loads the PDF engine before somebody asks for a PDF', () => {
    const found = Object.entries(sources)
      .filter(([file]) => !PDF_CODE.test(file))
      .flatMap(([file, text]) => [...text.matchAll(ENGINE)].filter((m) => !m[2]?.startsWith('useCompany')).map((m) => `${file}: ${m[1]}`));
    expect(found).toEqual([]);
  });

  it('font styles are not joined into index.css, where their font files get lost', () => {
    expect(Object.values(styles).join()).not.toMatch(/@import[^;]*fontsource/);
    expect(sources['./main.tsx']).toMatch(/import '@fontsource-variable\/inter/);
  });
});
