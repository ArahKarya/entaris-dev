import { describe, expect, it } from 'vitest';
import { inAppNotice } from './notificationText';

describe('inAppNotice (85)', () => {
  it('leaves out the bell and the closing address, and keeps the rest', () => {
    const notice = { id: 'n1', title: '🔔 Persetujuan: Permintaan AIRA', message: 'Baris satu\n⚠️ Stok minus\n\n🔗 Buka & proses: https://uji.contoh.id/approvals?request=1' };
    expect(inAppNotice(notice)).toEqual({ id: 'n1', title: 'Persetujuan: Permintaan AIRA', message: 'Baris satu\n⚠️ Stok minus' });
    expect(inAppNotice({ title: 'A', message: 'x\n\n🔗 Open: http://10.0.0.1:3000/approvals' }).message).toBe('x');
  });

  it('keeps an address that belongs to the message', () => {
    const notice = { title: 'Harga 🔔', message: 'Lihat https://contoh.id/x untuk syarat\nTerima kasih' };
    expect(inAppNotice(notice)).toEqual(notice);
  });
});
