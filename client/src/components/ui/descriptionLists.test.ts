import { describe, expect, it } from 'vitest';
import ts from 'typescript';

// Finding 91: a screen reader pairs a name with its value only when dt and dd stand directly in the dl, or in one div inside it.

const sources = import.meta.glob<string>('../../**/*.tsx', { query: '?raw', import: 'default', eager: true });
const files = Object.entries(sources).filter(([path]) => !path.includes('.test.'));

const tagOf = (node: ts.Node): string | null =>
  ts.isJsxElement(node) ? node.openingElement.tagName.getText() : ts.isJsxSelfClosingElement(node) ? node.tagName.getText() : null;

/** Every dt/dd (and element that is no dt/dd) with the elements between it and its dl. */
function problems(path: string, text: string): string[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node, inside: readonly string[] | null) => {
    const tag = tagOf(node);
    let next = inside;
    if (tag === 'dl') next = [];
    else if (tag && inside) {
      const parents = inside.join(' > ');
      const pairPart = tag === 'dt' || tag === 'dd';
      const native = /^[a-z]/.test(tag);
      const ok = pairPart ? parents === '' || parents === 'div' : !native || (tag === 'div' && parents === '');
      if (!ok) found.push(`${path}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} dl > ${[...inside, tag].join(' > ')}`);
      // What stands inside a dt/dd is free; a component is checked in its own file.
      next = pairPart || !native ? null : [...inside, tag];
    }
    ts.forEachChild(node, (child) => visit(child, next));
  };
  visit(file, null);
  return found;
}

describe('description lists', () => {
  it('finds a pair that is nested too deep', () => {
    expect(problems('x.tsx', 'const a = <dl><div><div><dt>a</dt></div><dd>b</dd></div></dl>;')).toHaveLength(2);
    expect(problems('x.tsx', 'const a = <dl><div><dt>a <span>x</span></dt><dd><p>b</p></dd></div></dl>;')).toEqual([]);
  });

  it('keep every name beside its value', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files.filter(([, text]) => text.includes('<dl')).flatMap(([path, text]) => problems(path, text))).toEqual([]);
  });
});
