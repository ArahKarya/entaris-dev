import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const sources = import.meta.glob<string>(['/src/**/*.{ts,tsx}', '!/src/**/*.test.{ts,tsx}'], { eager: true, query: '?raw', import: 'default' });
const files = Object.entries(sources);

/** One field and one reader for numbers (ui/number-input.tsx, lib/numberText.ts); these are the ways around it. */
const WAYS_AROUND: ReadonlyArray<[string, RegExp]> = [
  // The browser reads the dot as the decimal mark: 1.500 becomes 1.5.
  ['<input type="number">', /<(?:Input|input)\b(?:(?!\/>)[\s\S])*?\btype=(?:"number"|\{'number'\})/],
  ['a comma turned into a dot by hand', /\.replace\((?:'|")?,(?:'|")?, ?(?:'|")\.(?:'|")\)/],
  ['typed text reduced to its digits', /target\.value\.replace\(\/(?:\\D|\[\^0-9[^\]]*\])/],
];

describe('number fields', () => {
  it('sees the source files', () => {
    expect(files.length).toBeGreaterThan(300);
  });
  it.each(WAYS_AROUND)('no file uses %s', (_name, pattern) => {
    expect(files.filter(([, text]) => pattern.test(text)).map(([path]) => path)).toEqual([]);
  });
});

const FIELD = /^(?:FormNumberInput|NumberInput|MoneyInput|RupiahField)$/;

/** Class text of the elements that hold a number field directly. */
function parentClasses(path: string, text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node, parent: string) => {
    if (ts.isJsxSelfClosingElement(node) && FIELD.test(node.tagName.getText())) found.push(parent);
    const own = ts.isJsxElement(node)
      ? node.openingElement.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText() === 'className')?.getText() ?? ''
      : parent;
    ts.forEachChild(node, (child) => visit(child, own));
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), '');
  return found;
}

describe('the error under a number field', () => {
  // It takes a whole line (order-last w-full); in a row that cannot wrap it squeezes the fields beside it.
  it('no field stands directly in a flex row that cannot wrap', () => {
    const rows = files.filter(([path, text]) => path.endsWith('.tsx') && /<(?:Form)?(?:NumberInput|MoneyInput|RupiahField)/.test(text))
      .flatMap(([path, text]) => parentClasses(path, text).map((classes) => ({ path, classes })));
    expect(rows.length).toBeGreaterThan(100);
    const squeezed = ({ classes }: { classes: string }) =>
      /(?<![\w-])(?:inline-)?flex(?![\w-])/.test(classes) && !/(?<![\w:-])flex-(?:wrap|col)(?![\w-])/.test(classes);
    expect(rows.filter((row) => squeezed(row) || /flex-nowrap/.test(row.classes))).toEqual([]);
  });
});
