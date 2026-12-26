// Zod 4 applies the defaults of a create schema inside partial() too: an edit that omits such a field
// would write the default over the stored value. Every update schema must replace those fields.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import * as schemas from '../schemas';

const SRC = path.resolve(__dirname, '../..');
const FOLDERS = ['routes', 'utils', 'services', 'mcp'];

const sources = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(path.join(dir, e.name));
  return e.name.endsWith('.ts') ? [path.join(dir, e.name)] : [];
});

/** The initializer of `const <name>`, up to the semicolon that ends it. */
const definitionOf = (source: string, name: string): string =>
  new RegExp(`\\bconst ${name}\\b[^=]*=([\\s\\S]*?);\\n`).exec(source)?.[1] ?? '';

/** Top-level fields with a default, through the schemas the definition is built from. */
function defaulted(source: string, definition: string): string[] {
  const own = [...definition.matchAll(/(\w+): [^\n]*\.default\(/g)].map((m) => m[1]);
  const bases = [...definition.matchAll(/\b(\w+Schema)\b/g)].flatMap((m) => defaulted(source, definitionOf(source, m[1])));
  const omitted = /\.omit\(\{([^}]*)\}\)/.exec(definition)?.[1] ?? '';
  return [...new Set([...own, ...bases])].filter((field) => !omitted.includes(`${field}:`));
}

/** `X.partial()` without a new definition for a field of X that has a default. */
function leakedDefaults(source: string): string[] {
  return [...source.matchAll(/\b(\w+)\s*\.partial\(\)([^;]*);/g)].flatMap(([, base, rest]) => {
    const extension = /^\s*\.extend\(([\s\S]*)\)/.exec(rest)?.[1] ?? '';
    const replaced = /^\w+$/.test(extension) ? definitionOf(source, extension) : extension;
    return defaulted(source, definitionOf(source, base)).filter((field) => !replaced.includes(`${field}:`)).map((field) => `${base}.${field}`);
  });
}

const SHARED = schemas as unknown as Record<string, ZodType>;
/** Top-level fields an object schema fills in itself. */
const filledIn = (schema: ZodType): string[] => Object.entries((schema as { shape?: Record<string, ZodType> }).shape ?? {})
  .filter(([, field]) => {
    const parsed = field.safeParse(undefined);
    return parsed.success && parsed.data !== undefined;
  }).map(([name]) => name);

/** Defaults in the body schema of a PUT or PATCH; a local schema built with partial() is read by leakedDefaults. */
function editDefaults(source: string): string[] {
  const handlers = source.split(/\n(?=\w*[rR]outer\.\w+\()/).filter((part) => /^\w+\.(put|patch)\(/.test(part));
  const names = new Set(handlers.flatMap((part) => [...part.matchAll(/\bvalidate(?:Ga)?Body\((\w+),/g)].map((m) => m[1])));
  return [...names].flatMap((name) => {
    const local = definitionOf(source, name);
    if (local.includes('.partial()')) return [];
    return (local ? defaulted(source, local) : SHARED[name] ? filledIn(SHARED[name]) : []).map((field) => `${name}.${field}`);
  });
}

/** Bodies of an edit that replaces the whole record (its tool says so), or of an action. */
const WHOLE_RECORD = new Set([
  'BuildingDataSchema', 'CreateDeliveryOrderSchema', 'CreateProductionRunSchema', 'CreatePurchaseOrderSchema', 'EquipmentDataSchema',
  'UpdateInquirySchema', 'UpdateProductionRunSchema', 'UpdateProformaSchema', 'UpdateQuotationSchema', 'UpdateSalesOrderSchema',
  'CancelTransferSchema', 'CompleteWoSchema',
]);

describe('update schemas', () => {
  it('the shared ones add nothing to an empty edit', () => {
    const updates = Object.entries(schemas).filter(([name]) => /^(Update|Patch)\w+Schema$/.test(name));
    expect(updates.length).toBeGreaterThan(10);
    const added = updates.flatMap(([name, schema]) => {
      const parsed = (schema as ZodType).safeParse({});
      return parsed.success ? Object.keys(parsed.data as object).map((field) => `${name}.${field}`) : [];
    });
    expect(added).toEqual([]);
  });

  it('partial() of a schema with defaults replaces them, in every source file', () => {
    const files = FOLDERS.flatMap((dir) => sources(path.join(SRC, dir)));
    const leaks = files.flatMap((file) => leakedDefaults(fs.readFileSync(file, 'utf8')).map((leak) => `${path.relative(SRC, file)}: ${leak}`));
    expect(leaks).toEqual([]);
  });

  it('an edit route validates with a schema that fills in nothing, unless it replaces the whole record', () => {
    const found = sources(path.join(SRC, 'routes')).flatMap((file) => editDefaults(fs.readFileSync(file, 'utf8')).map((field) => `${path.relative(SRC, file)}: ${field}`));
    const schemaOf = (entry: string) => /: (\w+)\./.exec(entry)?.[1] ?? '';
    expect(found.filter((entry) => !WHOLE_RECORD.has(schemaOf(entry)))).toEqual([]);
    expect([...WHOLE_RECORD].filter((name) => !found.some((entry) => schemaOf(entry) === name))).toEqual([]);
    expect(editDefaults("\nrouter.put('/:id', async (req, res) => {\n  validateBody(PaymentRequestTypeSchema, req.body, res);\n"))
      .toEqual(['requiresAttachment', 'isActive', 'sortOrder'].map((field) => `PaymentRequestTypeSchema.${field}`));
  });

  it('the check sees a default behind extend, and its replacement', () => {
    const base = "const ASchema = z.object({\n  on: z.boolean().default(true),\n});\nconst BSchema = ASchema.extend({ x: z.string() });\n";
    expect(leakedDefaults(`${base}validate(BSchema.partial(), body);\n`)).toEqual(['BSchema.on']);
    expect(leakedDefaults(`${base}const C = BSchema.partial().extend({ on: z.boolean().optional() });\n`)).toEqual([]);
    expect(leakedDefaults(`${base}const keep = { on: z.boolean().optional() };\nconst C = BSchema.partial().extend(keep);\n`)).toEqual([]);
    expect(leakedDefaults(`${base}const D = BSchema.omit({ on: true });\nD.partial();\n`)).toEqual([]);
  });
});
