// Guard: the runtime images (Dockerfile, Dockerfile.allinone) ship server/prisma and server/dist but not
// server/src, and the container entrypoints and POST /settings/reset-data run `tsx prisma/seed.ts` there.
// A prisma/ script that imports from src/ therefore fails with ERR_MODULE_NOT_FOUND in production (empty
// database, container that does not start). Keep a literal copy in prisma/ and a parity test instead.
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const PRISMA_DIR = path.resolve(__dirname, '../../prisma');

describe('prisma/ scripts', () => {
  it('never import from src/', () => {
    const scripts = fs.readdirSync(PRISMA_DIR).filter((f) => /\.(c|m)?[jt]s$/.test(f));
    expect(scripts).toContain('seed.ts');
    const offenders = scripts.filter((f) =>
      /(from\s+|require\(\s*|import\(\s*)['"]\.\.\/src\//.test(fs.readFileSync(path.join(PRISMA_DIR, f), 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
