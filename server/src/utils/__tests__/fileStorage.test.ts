/** What saveAttachment names a file it cannot compress, and when it stores nothing at all. */
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/file-storage-${process.pid}`;
  process.env.UPLOAD_DIR = path;
  return path;
});
vi.mock('../../lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

import { saveAttachment, UndecodableImageError } from '../fileStorage';

const FAKE = Buffer.from('RIFF0000WEBP<script>1</script>');
const clean = () => rmSync(dir, { recursive: true, force: true });
beforeEach(clean);
afterAll(clean);

describe('saveAttachment', () => {
  it.each([['image/webp', 'webp'], ['image/jpeg', 'jpg'], ['image/png', 'png'], ['application/pdf', 'pdf']])('a %s it cannot compress is stored as .%s, a name of our own making', async (mime, ext) => {
    expect((await saveAttachment(FAKE, mime)).storedName).toMatch(new RegExp(`^[0-9a-f-]{36}\\.${ext}$`));
  });

  it('mustDecode: an image that is none is refused and leaves no file', async () => {
    await expect(saveAttachment(FAKE, 'image/webp', { mustDecode: true })).rejects.toBeInstanceOf(UndecodableImageError);
    expect(existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()) : []).toEqual([]);
  });
});
