/** A stored file and its row belong together: when the row or its audit row fails, the file goes too. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { prismaMock, storage } = vi.hoisted(() => ({
  prismaMock: { $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn('tx')) },
  storage: { saveAttachment: vi.fn(), deleteAttachment: vi.fn() },
}));
vi.mock('../../lib/prisma', () => ({ prisma: prismaMock }));
vi.mock('../../utils/fileStorage', () => ({ ATTACHMENT_MIME: [], detectMimeFromMagicBytes: vi.fn(), getFullPath: vi.fn(), ...storage }));

import { storeAndRecord } from '../paymentRequestAttachments';

const file = { buffer: Buffer.from('x'), originalname: 'n.pdf', mimetype: 'application/pdf' };

describe('storeAndRecord', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storage.saveAttachment.mockResolvedValue({ storedName: 's.pdf', filePath: 'x/s.pdf', fileSize: 1, mimeType: 'application/pdf' });
  });

  it('records the file, with its audit row in the same transaction', async () => {
    const audit = vi.fn(async () => undefined);
    expect(await storeAndRecord(file, async (db, saved) => ({ db, path: saved.filePath }), audit)).toEqual({ db: 'tx', path: 'x/s.pdf' });
    expect(audit).toHaveBeenCalledWith('tx', { db: 'tx', path: 'x/s.pdf' });
    expect(storage.deleteAttachment).not.toHaveBeenCalled();
  });

  it('removes the file when its row or its audit row cannot be written', async () => {
    const failing = async () => { throw new Error('db'); };
    await expect(storeAndRecord(file, failing)).rejects.toThrow('db');
    await expect(storeAndRecord(file, async () => 'row', failing)).rejects.toThrow('db');
    expect(storage.deleteAttachment.mock.calls).toEqual([['x/s.pdf'], ['x/s.pdf']]);
  });
});
