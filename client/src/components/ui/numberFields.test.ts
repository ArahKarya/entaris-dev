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
