/**
 * Type check of the whole server, tests included, in slices: one run over all of it needs more than 6 GB,
 * because most integration test files build their own PrismaClient type. First src without the tests, then the
 * test files in groups; each group is a tsc of its own that ends and gives its memory back.
 *
 * Usage (from server/): npm run typecheck, or node scripts/typecheck.mjs --slice 3 for the third group only.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
/** A file that builds its own PrismaClient costs the compiler about 40 MB more than another one. */
const CLIENT_WEIGHT = 5;
const WEIGHT_PER_SLICE = 220;
const HEAP_MB = 4096;

const isTest = (file) => /\.test\.ts$/.test(file) || /(^|\/)__tests__\//.test(file);
const testFiles = () => readdirSync(join(SERVER_DIR, 'src'), { recursive: true })
  .map((file) => `src/${file}`).filter((file) => file.endsWith('.ts') && isTest(file)).sort();
const weightOf = (file) => (readFileSync(join(SERVER_DIR, file), 'utf8').includes('new PrismaClient(') ? CLIENT_WEIGHT : 1);

/** Groups of files in order, each up to WEIGHT_PER_SLICE. */
function slicesOf(files) {
  const { slices } = files.reduce(({ slices, weight }, file) => {
    const own = weightOf(file);
    if (slices.length === 0 || weight + own > WEIGHT_PER_SLICE) return { slices: [...slices, [file]], weight: own };
    return { slices: [...slices.slice(0, -1), [...slices.at(-1), file]], weight: weight + own };
  }, { slices: [], weight: 0 });
  return slices;
}

function tsc(label, project) {
  console.log(`[TYPES] ${label}`);
  const { status, signal } = spawnSync(process.execPath, [`--max-old-space-size=${HEAP_MB}`, join(SERVER_DIR, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', project], { cwd: SERVER_DIR, stdio: 'inherit' });
  if (status !== 0) console.log(`[TYPES] ${label}: GAGAL${signal ? ` (${signal})` : ''}`);
  return status === 0;
}

function main() {
  const wanted = process.argv[2] === '--slice' ? Number(process.argv[3]) : null;
  const slices = slicesOf(testFiles());
  if (wanted !== null && !(Number.isInteger(wanted) && wanted >= 1 && wanted <= slices.length)) throw new Error(`--slice butuh angka 1 sampai ${slices.length}.`);
  // Inside server/, so that "types" and node_modules resolve as for the main configuration.
  const dir = mkdtempSync(join(SERVER_DIR, '.typecheck-'));
  try {
    const source = wanted !== null || tsc('src tanpa test', 'tsconfig.build.json');
    const passed = slices.map((files, i) => {
      if (wanted !== null && wanted !== i + 1) return true;
      const project = join(dir, `tsconfig.${i + 1}.json`);
      writeFileSync(project, JSON.stringify({ extends: '../tsconfig.json', compilerOptions: { rootDir: '../src', noEmit: true }, files: files.map((f) => relative(dir, join(SERVER_DIR, f))), include: [], exclude: [] }));
      return tsc(`test ${i + 1} dari ${slices.length}`, project);
    });
    if (!source || passed.includes(false)) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
