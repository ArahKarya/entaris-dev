/**
 * The content of an AIRA request as Entaris read it: value, party, lines, effect and warnings. What the
 * agent wrote stands apart under its own label, because it is no statement of Entaris.
 */
import { AlertTriangle } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDate, formatNumber, formatUnitCost } from '@/lib/format';
import {
  agentText, exactRupiah, fieldLabel, fieldValue, referenceLabel, warningText, type AiRequestSummary, type AiSummaryLine, type AmountState,
} from './ai-request-summary';

/** Codes that only repeat the value state shown right above the warnings. */
const SAID_BY_STATE = 'nilai_tidak_diketahui';

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="break-words font-medium text-foreground">{children}</dd>
    </div>
  );
}

/** A new value of a field, under what the record holds now when that is known. */
function Change({ name, present, children }: { name: string; present: Record<string, string>; children: ReactNode }) {
  const { t } = useTranslation('approvals');
  if (!Object.hasOwn(present, name)) return <>{children}</>;
  return (
    <>
      <span className="block font-normal text-muted-foreground">{t('aiTool.now')} {present[name] === '' ? t('aiTool.empty') : fieldValue(present[name])}</span>
      <span className="block">{t('aiTool.becomes')} {children}</span>
    </>
  );
}

function LineRow({ line, index }: { line: AiSummaryLine; index: number }) {
  const { t } = useTranslation('approvals');
  const about = [
    line.pihak, line.tanggal && formatDate(line.tanggal), line.gudang && t('aiTool.warehouse', { name: line.gudang }), line.akun && t('aiTool.account', { name: line.akun }),
  ].filter(Boolean).join(' · ');
  return (
    <li className="space-y-1 px-3 py-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 break-words">
          <p className="font-medium text-foreground">{line.nama ?? t('aiTool.lineNumber', { n: index + 1 })}</p>
          {about && <p className="text-muted-foreground">{about}</p>}
        </div>
        <div className="shrink-0 text-right font-mono tabular-nums text-muted-foreground">
          {line.qty && <p>{formatNumber(line.qty, { maxDecimals: 6 })} {line.satuan ?? ''}</p>}
          {line.harga && <p>@ {formatUnitCost(line.harga)}</p>}
          {line.jumlah && <p className="font-medium text-foreground">{exactRupiah(line.jumlah)}</p>}
          {line.arah && <p className="font-sans">{t(`aiTool.direction.${line.arah}`)}</p>}
        </div>
      </div>
      {line.teks && <p className="break-words text-muted-foreground">{t('aiTool.lineText')} <q className="text-foreground">{line.teks}</q></p>}
    </li>
  );
}

function ValueBlock({ summary, amountState }: { summary: AiRequestSummary; amountState: AmountState }) {
  const { t } = useTranslation('approvals');
  return (
    <div className="space-y-1 rounded-lg border border-border bg-muted/50 p-3">
      {(summary.rincian ?? []).map((part) => (
        <p key={part.kode} className="flex justify-between gap-3">
          <span className="text-muted-foreground">{t(`aiTool.part.${part.kode}`)}</span>
          <span className="font-mono tabular-nums">{exactRupiah(part.jumlah)}</span>
        </p>
      ))}
      <p className="flex justify-between gap-3 text-sm font-semibold text-foreground">
        <span>{t('aiTool.total')}</span>
        {amountState === 'rupiah' && summary.total
          ? <span className="font-mono tabular-nums">{exactRupiah(summary.total)}</span>
          : <span className="text-right">{t(`aiTool.amountState.${amountState === 'tanpa_nilai' ? 'tanpa_nilai' : 'tidak_diketahui'}`)}</span>}
      </p>
      {amountState === 'tidak_diketahui' && <p className="text-warning-text">{t('aiTool.unknownHint')}</p>}
    </div>
  );
}

function Lines({ summary }: { summary: AiRequestSummary }) {
  const { t } = useTranslation('approvals');
  if (summary.baris.length === 0) return null;
  const more = summary.barisLain ?? 0;
  return (
    <div>
      <p className="mb-1.5 font-semibold text-foreground">{t('aiTool.lines', { count: summary.baris.length + more })}</p>
      <ul className="divide-y divide-border rounded-lg border border-border" aria-label={t('aiTool.linesLabel')}>
        {summary.baris.map((line, i) => <LineRow key={i} line={line} index={i} />)}
      </ul>
      {more > 0 && <p className="mt-1 text-warning-text">{t('aiTool.moreLines', { count: more })}</p>}
    </div>
  );
}

function AgentText({ entries, present }: { entries: AiRequestSummary['teksAgen']; present: Record<string, string> }) {
  const { t } = useTranslation('approvals');
  if (entries.length === 0) return null;
  return (
    <section aria-label={t('aiTool.agentText')} className="rounded-lg border border-dashed border-border p-3">
      <p className="font-semibold text-foreground">{t('aiTool.agentText')}</p>
      <p className="mb-1.5 text-muted-foreground">{t('aiTool.agentTextNote')}</p>
      <dl className="space-y-1.5">
        {entries.map((entry, i) => <Fact key={i} label={fieldLabel(entry.kolom)}><Change name={entry.kolom} present={present}><span className="font-normal">{agentText(entry)}</span></Change></Fact>)}
      </dl>
    </section>
  );
}

interface ContentProps { summary: AiRequestSummary; amountState: AmountState; present?: Record<string, string> }

export function AiRequestContent({ summary, amountState, present = {} }: ContentProps) {
  const { t } = useTranslation('approvals');
  const warnings = summary.peringatan.filter((w) => w.code !== SAID_BY_STATE);
  return (
    <div className="space-y-3 text-xs">
      <ValueBlock summary={summary} amountState={amountState} />
      {warnings.length > 0 && (
        <ul aria-label={t('aiTool.warnings')} className="space-y-1 rounded-md border border-warning/30 bg-warning-subtle px-3 py-2 text-warning-text">
          {warnings.map((w) => (
            <li key={w.code} className="flex items-start gap-1.5"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />{warningText(w)}</li>
          ))}
        </ul>
      )}
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
        {summary.pihak && <Fact label={t('aiTool.party')}>{summary.pihak}</Fact>}
        {summary.tanggal && <Fact label={t('aiTool.date')}>{formatDate(summary.tanggal)}</Fact>}
        {(summary.akun ?? []).map((a) => <Fact key={`${a.akun} ${a.arah}`} label={t(`aiTool.cash.${a.arah}`)}>{a.akun}</Fact>)}
        {summary.efekStok && <Fact label={t('aiTool.stock')}>{t(`aiTool.stockEffect.${summary.efekStok}`)}</Fact>}
        {(summary.rujukan ?? []).map((r, i) => (
          <Fact key={i} label={referenceLabel(r.jenis)}>{r.nomor}{r.jumlah && <span className="font-normal text-muted-foreground"> · {exactRupiah(r.jumlah)}</span>}</Fact>
        ))}
        {summary.rekeningTujuan && <Fact label={t('aiTool.bankAccount')}><span className="font-mono">{summary.rekeningTujuan}</span></Fact>}
        {summary.rekeningKetikan && <Fact label={t('aiTool.typedBankAccount')}><span className="font-mono font-normal">{summary.rekeningKetikan}</span></Fact>}
        {summary.penerima && <Fact label={t('aiTool.payee')}><span className="font-normal">{summary.penerima}</span></Fact>}
        {(summary.kolom ?? []).map((k) => <Fact key={k.nama} label={fieldLabel(k.nama)}><Change name={k.nama} present={present}>{fieldValue(k.nilai)}</Change></Fact>)}
      </dl>
      <Lines summary={summary} />
      <AgentText entries={summary.teksAgen} present={present} />
    </div>
  );
}
