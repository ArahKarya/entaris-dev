import { describe, expect, it } from 'vitest';
import { readableDates } from '../messageDates';
import { translateBody } from '../../middleware/responseLanguage';

describe('days in server messages (screen check L2)', () => {
  it('reads like the screens in each language', () => {
    expect(readableDates('Periode s.d. 2026-12-31 sudah dikunci; Invoice bertanggal 2026-12-20 tidak bisa diposting.', 'id'))
      .toBe('Periode s.d. 31 Des 2026 sudah dikunci; Invoice bertanggal 20 Des 2026 tidak bisa diposting.');
    expect(readableDates('The period up to 2026-12-31 is locked.', 'en')).toBe('The period up to Dec 31, 2026 is locked.');
  });

  it('leaves numbers, times and impossible days alone', () => {
    expect(readableDates('INV-2026-12-31 dan SJ/2026-01-05-A', 'id')).toBe('INV-2026-12-31 dan SJ/2026-01-05-A');
    expect(readableDates('2026-12-31T10:00:00Z dan 2026-02-30', 'id')).toBe('2026-12-31T10:00:00Z dan 2026-02-30');
  });

  it('the response of a screen in Indonesian gets them too; data fields are untouched', () => {
    const body = { error: 'Periode s.d. 2026-12-31 sudah dikunci; Invoice bertanggal 2026-12-20 tidak bisa diposting, diubah, atau dibatalkan. Minta pemegang hak Kunci Periode memundurkan kunci.', date: '2026-12-20' };
    expect(translateBody(body, 'id')).toEqual({ ...body, error: body.error.replace('2026-12-31', '31 Des 2026').replace('2026-12-20', '20 Des 2026') });
    expect((translateBody(body, 'en') as { error: string; date: string })).toMatchObject({ error: expect.stringMatching(/^The period up to Dec 31, 2026 is locked; .* dated Dec 20, 2026 /), date: '2026-12-20' });
  });
});
