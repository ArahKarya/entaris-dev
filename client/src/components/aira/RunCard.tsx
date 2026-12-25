// A request of this conversation that waits for the user's own press (server services/chat/runCard.ts):
// what it does, from Entaris itself, and Jalankan. Without an answer from the server it is the plain card
// with its link to the Approvals menu.

import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/shared/status-badge';
import { OriginWarnings } from '@/components/approvals/OriginNotice';
import { OwnConfirmNote } from '@/components/approvals/OwnConfirmNote';
import { decisionAccess, decisionViewer } from '@/components/approvals/decision-access';
import { CardPartView } from './CardParts';
import { RunSummary } from './RunSummary';
import { fetchRunRequest, pressRun } from './chatApi';
import { useExpired } from './useExpired';
import type { CardPart, RunRequest } from './types';

const FOLLOW_MS = { Executing: 3_000, Pending: 30_000 } as const; // it may also be pressed on Telegram or in the menu

/** An expired request stays Pending, but nobody can press it any more. */
const lapsed = ({ status, expiresAt }: RunRequest): boolean => status === 'Pending' && !!expiresAt && Date.parse(expiresAt) <= Date.now();

const errorOf = (e: unknown): string | undefined => (e as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;

export function RunCard({ card, requestId, sessionId }: { card: CardPart; requestId: string; sessionId: string }) {
  const queryKey = ['aira', 'run', sessionId, requestId];
  const { data: request } = useQuery({
    queryKey,
    queryFn: () => fetchRunRequest(sessionId, requestId),
    staleTime: 0,
    refetchInterval: ({ state: { data } }) => (data && !lapsed(data) && FOLLOW_MS[data.status as keyof typeof FOLLOW_MS]) || false,
  });
  return request ? <OpenRunCard request={request} sessionId={sessionId} queryKey={queryKey} /> : <CardPartView card={card} />;
}

function OpenRunCard({ request, sessionId, queryKey }: { request: RunRequest; sessionId: string; queryKey: string[] }) {
  const { t } = useTranslation(['aira', 'approvals']);
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: () => pressRun(sessionId, request.id),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey }), qc.invalidateQueries({ queryKey: ['approval-requests'] })]),
  });
  const waiting = request.status === 'Pending';
  useExpired(request.expiresAt ?? '', !waiting); // renders again when the time to press has passed
  const access = waiting ? decisionAccess(request, decisionViewer()) : null;
  const { confirm, summary, lastError } = request.payload;
  const mayPress = access?.kind === 'run' && !access.expired;
  // The screen shows the arguments as they are; this card only what could be summarised.
  const readFirst = request.amountState !== 'rupiah' && request.amountState !== 'tanpa_nilai';
  // The answer to this press comes before the stored reason of an earlier run, which a refusal leaves as it was.
  const refusal = run.isError ? errorOf(run.error) : undefined;
  const failure = refusal ?? [run.isError && t('run.failed'), lastError && `${t('approvals:aiTool.lastError')} ${lastError}`].filter(Boolean).join(' ');
  return (
    <section aria-label={t('run.label')} className="w-full max-w-md space-y-2 rounded-lg border border-border bg-card p-3 text-sm shadow-[var(--shadow-1)]">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 basis-48 break-words font-medium text-foreground">{confirm}</p>
        <StatusBadge status={request.status} docType="approval" label={request.status === 'Approved' ? t('run.done') : undefined} />
      </div>
      {summary && <RunSummary summary={summary} />}
      {waiting ? (
        <>
          <OwnConfirmNote request={request} access={access} className="text-xs text-muted-foreground" />
          <OriginWarnings request={request} />
          {access?.kind === 'none' && <p className="text-xs text-warning-text">{t('run.noRight')}</p>}
          {mayPress && readFirst && <p className="text-xs text-warning-text">{t('run.readFirst')}</p>}
          {failure && <p role="alert" className="break-words text-xs text-danger-text">{failure}</p>}
        </>
      ) : <Outcome request={request} />}
      <div className="flex flex-wrap items-center gap-3">
        {mayPress && !readFirst && (
          <Button type="button" size="sm" onClick={() => run.mutate()} disabled={run.isPending || request.originHeld} loading={run.isPending}>
            {!run.isPending && <Play aria-hidden />} {t('approvals:actions.run')}
          </Button>
        )}
        <Link
          to={`/approvals?request=${request.payload.result?.approvalId ?? request.id}`}
          className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t('run.open')}
          <ArrowRight className="size-3.5" aria-hidden />
        </Link>
      </div>
    </section>
  );
}

const OUTCOMES = { Executing: 'running', NeedsCheck: 'needsCheck', Rejected: 'rejected', Withdrawn: 'withdrawn' } as const;

/** What became of the request, whoever pressed it and wherever. */
function Outcome({ request }: { request: RunRequest }) {
  const { t } = useTranslation('aira');
  const key = request.status === 'Approved'
    ? request.payload.result?.approvalId ? 'forwarded' : 'ran'
    : OUTCOMES[request.status as keyof typeof OUTCOMES];
  if (!key) return null;
  return <p role="status" className="text-xs text-muted-foreground">{t(`run.${key}`, { number: request.documentNumber ? ` (${request.documentNumber})` : '' })}</p>;
}
