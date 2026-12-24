/** A stored file and its row belong together: a file without a row goes, a row never loses its file. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { prismaMock, storage } = vi.hoisted(() => ({
  prismaMock: { $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn('tx')) },
  storage: { saveAttachment: vi.fn(), deleteAttachment: vi.fn() },
}));
vi.mock('../../lib/prisma', () => ({ prisma: prismaMock }));
vi.mock('../../lib/logger', () => ({ logger: { error: vi.fn() } }));
vi.mock('../../utils/fileStorage', () => ({ ATTACHMENT_MIME: [], detectMimeFromMagicBytes: vi.fn(), getFullPath: vi.fn(), ...storage }));

import { storeAndRecord, StoreOutcomeUnknownError } from '../paymentRequestAttachments';

const file = { buffer: Buffer.from('x'), originalname: 'n.pdf', mimetype: 'application/pdf' };

const absent = vi.fn(async () => null);
const failing = async () => { throw new Error('db'); };

describe('storeAndRecord', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storage.saveAttachment.mockResolvedValue({ storedName: 's.pdf', filePath: 'x/s.pdf', fileSize: 1, mimeType: 'application/pdf' });
  });

  it('records the file, with its audit row in the same transaction', async () => {
    const audit = vi.fn(async () => undefined);
    expect(await storeAndRecord(file, async (db, saved) => ({ db, path: saved.filePath }), absent, audit)).toEqual({ db: 'tx', path: 'x/s.pdf' });
    expect(audit).toHaveBeenCalledWith('tx', { db: 'tx', path: 'x/s.pdf' });
    expect(storage.deleteAttachment).not.toHaveBeenCalled();
  });

  it('removes the file when its row or its audit row cannot be written', async () => {
    await expect(storeAndRecord(file, failing, absent)).rejects.toThrow('db');
    await expect(storeAndRecord(file, async () => 'row', absent, failing)).rejects.toThrow('db');
    expect(storage.deleteAttachment.mock.calls).toEqual([['x/s.pdf'], ['x/s.pdf']]);
  });

  it('answers with the row when it was written although the database reported an error', async () => {
    const find = vi.fn(async () => 'row');
    expect(await storeAndRecord<string>(file, failing, find)).toBe('row');
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ storedName: 's.pdf' }));
    expect(storage.deleteAttachment).not.toHaveBeenCalled();
  });

  it('keeps the file when nobody can tell whether the row was written', async () => {
    await expect(storeAndRecord(file, failing, failing)).rejects.toBeInstanceOf(StoreOutcomeUnknownError);
    expect(storage.deleteAttachment).not.toHaveBeenCalled();
  });
});
