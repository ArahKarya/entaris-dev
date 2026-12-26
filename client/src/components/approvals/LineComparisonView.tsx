/** The lines of a document now and as a waiting AIRA request wants them (server: mcp/lineComparison.ts). */
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { formatNumber, formatUnitCost } from '@/lib/format';
import { fieldLabel } from './ai-request-summary';

interface ComparedLine {
  nama?: string;
  qty?: string;
  satuan?: string;
  harga?: string;
  diskon?: string;
  ppn?: string;
  pph?: string;
  gudang?: string;
  keterangan?: string;
  /** No line on the other side holds the same. */
  differs?: boolean;
}

export interface LineComparison {
  lines?: { now: ComparedLine[]; next: ComparedLine[]; nowMore?: number; nextMore?: number };
  /** Lists of the request whose present content is not shown. */
  notCompared: string[];
}

function Line({ line, index }: { line: ComparedLine; index: number }) {
  const { t } = useTranslation('approvals');
  const about = [
    line.gudang && t('aiTool.warehouse', { name: line.gudang }),
    line.diskon && t('aiTool.compare.discount', { value: formatNumber(line.diskon, { maxDecimals: 2 }) }),
    line.ppn && t('aiTool.compare.vat', { value: formatNumber(line.ppn, { maxDecimals: 2 }) }),
    line.pph && t('aiTool.compare.pph', { value: formatNumber(line.pph, { maxDecimals: 2 }) }),
    line.keterangan,
  ].filter(Boolean).join(' · ');
  return (
    <li className="flex items-start justify-between gap-3 px-3 py-2">
      <div className="min-w-0 break-words">
        <p className="font-medium text-foreground">
          {line.nama ?? t('aiTool.lineNumber', { n: index + 1 })} {line.differs && <Badge variant="warning">{t('aiTool.compare.differs')}</Badge>}
        </p>
        {about && <p className="text-muted-foreground">{about}</p>}
      </div>
      <div className="shrink-0 text-right font-mono tabular-nums text-muted-foreground">
        {line.qty && <p>{formatNumber(line.qty, { maxDecimals: 6 })} {line.satuan ?? ''}</p>}
        {line.harga && <p>@ {formatUnitCost(line.harga)}</p>}
      </div>
    </li>
  );
}

function Side({ title, lines, more = 0 }: { title: string; lines: ComparedLine[]; more?: number }) {
  const { t } = useTranslation('approvals');
  return (
    <div>
      <p className="mb-1.5 font-semibold text-foreground">{title}</p>
      {lines.length === 0
        ? <p className="rounded-lg border border-border px-3 py-2 text-muted-foreground">{t('aiTool.compare.none')}</p>
        : <ul className="divide-y divide-border rounded-lg border border-border" aria-label={title}>{lines.map((line, i) => <Line key={i} line={line} index={i} />)}</ul>}
      {more > 0 && <p className="mt-1 text-warning-text">{t('aiTool.compare.more', { count: more })}</p>}
    </div>
  );
}

export function LineComparisonView({ comparison: { lines, notCompared } }: { comparison: LineComparison }) {
  const { t } = useTranslation('approvals');
  if (!lines && notCompared.length === 0) return null;
  return (
    <div className="space-y-3 text-xs">
      {lines && (
        <>
          <Side title={t('aiTool.compare.now')} lines={lines.now} more={lines.nowMore} />
          <Side title={t('aiTool.compare.next')} lines={lines.next} more={lines.nextMore} />
          <p className="text-muted-foreground">{t('aiTool.compare.note')}</p>
        </>
      )}
      {notCompared.length > 0 && (
        <p className="rounded-md border border-warning/30 bg-warning-subtle px-3 py-2 text-warning-text">
          {t('aiTool.compare.notCompared', { fields: notCompared.map(fieldLabel).join(', ') })}
        </p>
      )}
    </div>
  );
}
