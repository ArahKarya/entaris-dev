// What an AIRA request does (server mcp/requestSummary.ts), short enough for the chat. What the agent
// wrote stands apart under its own label. Everything is plain text. The person runs the request from this
// alone, so every field of the summary is here.

import { useTranslation } from 'react-i18next';
import { formatDate, formatNumber, formatRupiah, formatUnitCost } from '@/lib/format';
import type { RunSummaryDto, RunSummaryLine } from './types';

const LINES = 5;
const QTY_DECIMALS = 6;

export function RunSummary({ summary }: { summary: RunSummaryDto }) {
  const { t } = useTranslation('aira');
  const { baris, barisLain = 0, rincian = [], akun = [], rujukan = [], kolom = [], teksAgen, peringatan } = summary;
  const lineText = (l: RunSummaryLine): string => [
    l.tanggal && formatDate(l.tanggal),
    l.nama,
    l.pihak,
    l.akun,
    l.qty && `${formatNumber(l.qty, { maxDecimals: QTY_DECIMALS })} ${l.satuan ?? ''}`.trim(),
    l.harga && `@ ${formatUnitCost(l.harga)}`,
    l.gudang,
    l.jumlah && formatRupiah(l.jumlah),
    l.arah && t(`run.direction.${l.arah}`),
  ].filter(Boolean).join(' · ');
  const named: [string, string | undefined][] = [
    ['party', summary.pihak], ['date', summary.tanggal && formatDate(summary.tanggal)], ['value', summary.total && formatRupiah(summary.total)],
    ...rincian.map((r): [string, string] => [`parts.${r.kode}`, formatRupiah(r.jumlah)]),
    ['toAccount', summary.rekeningTujuan], ['stock', summary.efekStok && t(`run.direction.${summary.efekStok}`)],
    ['accounts', akun.map((a) => `${a.akun} (${t(`run.direction.${a.arah}`)})`).join(', ')],
    ['attachments', summary.lampiran === undefined ? undefined : formatNumber(summary.lampiran)],
  ];
  const facts = named.flatMap(([key, value]): [string, string][] => (value ? [[t(`run.${key}` as 'run.party'), value]] : []));
  const shown: [string, string][] = [
    ...facts,
    ...rujukan.map((r): [string, string] => [r.jenis, r.jumlah ? `${r.nomor}, ${formatRupiah(r.jumlah)}` : r.nomor]),
    ...kolom.map((k): [string, string] => [k.nama, k.nilai]),
  ];
  const written = [
    ...(summary.rekeningKetikan ? [{ kolom: t('run.typedAccount'), isi: summary.rekeningKetikan }] : []),
    ...(summary.penerima ? [{ kolom: t('run.payee'), isi: summary.penerima }] : []),
    ...baris.flatMap((l) => (l.teks ? [{ kolom: t('run.line'), isi: l.teks }] : [])),
    ...teksAgen,
  ];
  const more = Math.max(0, baris.length - LINES) + barisLain;
  return (
    <div className="space-y-2 text-xs">
      {shown.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          {shown.map(([label, value], i) => (
            <div key={`${label}-${i}`} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="min-w-0 break-words tabular-nums text-foreground">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {baris.length > 0 && (
        <ul className="space-y-0.5 text-foreground">
          {baris.slice(0, LINES).map((l, i) => <li key={i} className="break-words tabular-nums">{lineText(l)}</li>)}
          {more > 0 && <li className="text-muted-foreground">{t('run.moreLines', { count: more })}</li>}
        </ul>
      )}
      {written.length > 0 && (
        <div className="space-y-0.5 rounded-md bg-muted px-2.5 py-1.5 text-muted-foreground">
          <p className="font-medium">{t('run.byAgent')}</p>
          {written.map((w, i) => <p key={i} className="break-words">{w.kolom}: {w.isi}</p>)}
        </div>
      )}
      {peringatan.map((p) => (
        <p key={p.code} className="rounded-md border border-warning/30 bg-warning-subtle px-2.5 py-1.5 text-warning-text">{p.message}</p>
      ))}
    </div>
  );
}
