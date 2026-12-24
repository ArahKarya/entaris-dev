import { describe, it, expect, beforeEach } from 'vitest';
import {
  FILE_TICKET_TTL_SEC,
  buildDownloadUrl,
  buildUploadUrl,
  consumeJti,
  fileTicketSecret,
  releaseJti,
  resetUsedJtiForTests,
  signFileTicket,
  signUploadTicket,
  verifyFileTicket,
  verifyUploadTicket,
} from '../fileTicket';

const SECRET = 'test-secret';
const base = { uid: 'u1', kind: 'attachment' as const, ref: 'att-1', fn: 'nota.pdf' };

describe('fileTicket', () => {
  beforeEach(() => resetUsedJtiForTests());

  it('tiket valid diverifikasi dan membawa payload', () => {
    const t = signFileTicket(SECRET, base, 1000);
    const p = verifyFileTicket(SECRET, t, 1001);
    expect(p).toMatchObject({ v: 1, uid: 'u1', kind: 'attachment', ref: 'att-1', fn: 'nota.pdf', exp: 1000 + FILE_TICKET_TTL_SEC });
    expect(p?.jti.length).toBeGreaterThan(8);
  });

  it('kedaluwarsa ditolak', () => {
    const t = signFileTicket(SECRET, base, 1000);
    expect(verifyFileTicket(SECRET, t, 1000 + FILE_TICKET_TTL_SEC + 1)).toBeNull();
  });

  it('rahasia salah ditolak', () => {
    const t = signFileTicket(SECRET, base, 1000);
    expect(verifyFileTicket('lain', t, 1001)).toBeNull();
  });

  it('payload dimanipulasi ditolak', () => {
    const t = signFileTicket(SECRET, base, 1000);
    const [b64, sig] = t.split('.');
    const forged = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    forged.uid = 'penyerang';
    const b64f = Buffer.from(JSON.stringify(forged)).toString('base64url');
    expect(verifyFileTicket(SECRET, `${b64f}.${sig}`, 1001)).toBeNull();
  });

  it('format salah ditolak', () => {
    expect(verifyFileTicket(SECRET, 'abc', 1)).toBeNull();
    expect(verifyFileTicket(SECRET, 'a.b.c', 1)).toBeNull();
    expect(verifyFileTicket(SECRET, '.', 1)).toBeNull();
  });

  it('jenis tiket tak dikenal ditolak walau tanda tangan benar', () => {
    const t = signFileTicket(SECRET, { ...base, kind: 'lain' as never }, 1000);
    expect(verifyFileTicket(SECRET, t, 1001)).toBeNull();
  });

  it('tiket unggah membawa token, dokumen, jenis dan ukuran; tidak berlaku untuk unduh, dan sebaliknya', () => {
    const input = { uid: 'u1', tokenId: 't1', channel: null, refType: 'journal', ref: 'j1', fn: 'nota.jpg', mime: 'image/jpeg', max: 100 };
    const up = signUploadTicket(SECRET, input, 1000);
    expect(verifyUploadTicket(SECRET, up, 1001)).toMatchObject({ ...input, kind: 'upload', exp: 1000 + FILE_TICKET_TTL_SEC });
    expect(verifyUploadTicket(SECRET, up, 1000 + FILE_TICKET_TTL_SEC + 1)).toBeNull();
    expect(verifyUploadTicket('lain', up, 1001)).toBeNull();
    expect(verifyFileTicket(SECRET, up, 1001)).toBeNull();
    expect(verifyUploadTicket(SECRET, signFileTicket(SECRET, base, 1000), 1001)).toBeNull();
    expect(buildUploadUrl('T', { PUBLIC_BASE_URL: 'https://erp.contoh.id/' } as NodeJS.ProcessEnv).url).toBe('https://erp.contoh.id/api/files/ul/T');
  });

  it('jti yang dilepas bisa dipakai lagi', () => {
    expect(consumeJti('j1', 2000, 1000)).toBe(true);
    releaseJti('j1');
    expect(consumeJti('j1', 2000, 1000)).toBe(true);
  });

  it('jti hanya bisa dipakai sekali', () => {
    expect(consumeJti('j1', 2000, 1000)).toBe(true);
    expect(consumeJti('j1', 2000, 1001)).toBe(false);
    expect(consumeJti('j2', 2000, 1001)).toBe(true);
  });

  it('jti kedaluwarsa dibersihkan', () => {
    expect(consumeJti('j1', 1100, 1000)).toBe(true);
    expect(consumeJti('j1', 1100, 1200)).toBe(true);
  });

  it('dua tiket untuk objek yang sama punya jti berbeda', () => {
    const a = verifyFileTicket(SECRET, signFileTicket(SECRET, base, 1000), 1001);
    const b = verifyFileTicket(SECRET, signFileTicket(SECRET, base, 1000), 1001);
    expect(a?.jti).not.toBe(b?.jti);
  });

  it('buildDownloadUrl memakai PUBLIC_BASE_URL (tanpa garis miring akhir)', () => {
    expect(buildDownloadUrl('T', { PUBLIC_BASE_URL: 'https://erp.contoh.id/' } as NodeJS.ProcessEnv)).toEqual({
      url: 'https://erp.contoh.id/api/files/dl/T',
      absolute: true,
    });
  });

  it('buildDownloadUrl tanpa PUBLIC_BASE_URL memakai APP_BASE_URL', () => {
    const url = 'https://app.contoh.id/api/files/dl/T';
    // docker-compose passes an unset name as an empty string, not as undefined.
    for (const PUBLIC_BASE_URL of [undefined, '', '  ']) {
      expect(buildDownloadUrl('T', { PUBLIC_BASE_URL, APP_BASE_URL: 'https://app.contoh.id/' } as NodeJS.ProcessEnv)).toEqual({ url, absolute: true });
    }
    expect(buildDownloadUrl('T', { PUBLIC_BASE_URL: 'https://erp.contoh.id', APP_BASE_URL: 'https://app.contoh.id' } as NodeJS.ProcessEnv).url).toBe(
      'https://erp.contoh.id/api/files/dl/T',
    );
  });

  it('buildDownloadUrl tanpa PUBLIC_BASE_URL dan APP_BASE_URL → path relatif', () => {
    expect(buildDownloadUrl('T', {} as NodeJS.ProcessEnv)).toEqual({ url: '/api/files/dl/T', absolute: false });
    expect(buildDownloadUrl('T', { PUBLIC_BASE_URL: '', APP_BASE_URL: '' } as NodeJS.ProcessEnv)).toEqual({ url: '/api/files/dl/T', absolute: false });
  });

  it('buildDownloadUrl menganggap alamat contoh bawaan sebagai kosong: tiket tidak boleh terkirim ke domain orang lain', () => {
    const relative = { url: '/api/files/dl/T', absolute: false };
    for (const APP_BASE_URL of ['https://entaris.yourdomain.com', 'https://keuangan.yourdomain.com/', 'http://YourDomain.com:3001', 'entaris.yourdomain.com']) {
      expect(buildDownloadUrl('T', { APP_BASE_URL } as NodeJS.ProcessEnv), APP_BASE_URL).toEqual(relative);
      expect(buildDownloadUrl('T', { PUBLIC_BASE_URL: 'http://10.0.0.5:3001', APP_BASE_URL } as NodeJS.ProcessEnv).absolute).toBe(true);
    }
    for (const APP_BASE_URL of ['https://notyourdomain.com', 'https://yourdomain.com.contoh.id', 'https://erp.contoh.id/yourdomain.com']) {
      expect(buildDownloadUrl('T', { APP_BASE_URL } as NodeJS.ProcessEnv)).toEqual({ url: `${APP_BASE_URL}/api/files/dl/T`, absolute: true });
    }
  });

  it('fileTicketSecret butuh rahasia dan berbeda dari rahasia mentah', () => {
    expect(() => fileTicketSecret({} as NodeJS.ProcessEnv)).toThrow();
    const s = fileTicketSecret({ JWT_SECRET: 'abc' } as NodeJS.ProcessEnv);
    expect(s).not.toBe('abc');
    expect(s).toHaveLength(64);
  });
});
