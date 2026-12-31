import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { can } from '@/lib/permissions';
import { discardChangesThen } from '@/lib/unsavedChanges';
import { useCompanySettings } from '@/contexts/CompanySettingsContext';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { BrandMark } from '@/components/shared/brand-mark';
import { taxFormOf, taxPayload, taxStatusErrors } from '@/components/settings/tax-status';
import {
  completeOnboarding,
  companyUpdatePayload,
  isLocallySuppressed,
  markDoneLocally,
  passwordProblem,
  realCompanyName,
  shouldShowWizard,
  STEPS,
  taxStatusAnswered,
  type FiscalYearLite,
  type StepId,
  type OnboardingCompany,
} from './onboarding/onboarding-state';
import {
  CompanyStep,
  DoneStep,
  FiscalStep,
  SecurityStep,
  Stepper,
  WelcomeStep,
  type CompanyForm,
  type PasswordForm,
} from './onboarding/OnboardingSteps';

interface OnboardingWizardProps {
  /** Called once the wizard closes (finished, skipped, or failed to persist). */
  onComplete: () => void;
}

const COMPANY_KEY = ['company-settings'] as const;
const COMPANY_STEP = STEPS.findIndex((s) => s.id === 'company');
/** The profile as it is stored, a placeholder name included. */
const storedProfile = (company: OnboardingCompany) => ({
  companyName: company.companyName, address: company.address, phone: company.phone, email: company.email, taxId: company.taxId,
});

function errorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' ? data.error : fallback;
}

/**
 * First-run setup, shown only to users with settings edit while the company has no
 * `onboardedAt` (set server-side on finish or skip). `localStorage.onboardingDone` still suppresses it.
 */
const OnboardingWizard = ({ onComplete }: OnboardingWizardProps) => {
  const company = useCompanySettings() as OnboardingCompany | null;
  const [canManage] = useState(() => can('settings', 'edit'));
  const [suppressed] = useState(isLocallySuppressed);
  // Latch: once open, stay mounted until the wizard closes itself, even after
  // the cached company record gains `onboardedAt` mid-flow (password step).
  const [latched, setLatched] = useState(false);
  if (!latched && company && shouldShowWizard({ canManage, suppressed, company })) setLatched(true);

  if (!latched || !company) return null;
  return <WizardDialog company={company} onClose={onComplete} />;
};

function WizardDialog({ company, onClose }: { company: OnboardingCompany; onClose: () => void }) {
  const { t } = useTranslation(['shell', 'common', 'vat']);
  const queryClient = useQueryClient();
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [companyError, setCompanyError] = useState<string>();
  /** The name was found missing at a save: its error stays only while the name is still empty (screen check L5). */
  const [nameTried, setNameTried] = useState(false);
  const [passwordError, setPasswordError] = useState<string>();
  const [companyForm, setCompanyForm] = useState<CompanyForm>(() => ({
    companyName: realCompanyName(company.companyName),
    address: company.address ?? '',
    phone: company.phone ?? '',
    email: company.email ?? '',
    taxId: company.taxId ?? '',
  }));
  const [savedCompanyForm, setSavedCompanyForm] = useState(companyForm);
  const [taxForm, setTaxForm] = useState(() => taxFormOf(company));
  const [savedTax, setSavedTax] = useState(() => taxFormOf(company));
  const [taxTried, setTaxTried] = useState(false);
  const [passwordForm, setPasswordForm] = useState<PasswordForm>({
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
  });

  const stepId = STEPS[step].id;
  const bodyRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);

  // Move focus into the new step: its first field, else the primary action.
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      return;
    }
    const field = bodyRef.current?.querySelector<HTMLElement>('input, textarea');
    (field ?? primaryRef.current)?.focus();
  }, [step]);
  const { data: fiscalYears, isLoading: fiscalLoading } = useQuery<FiscalYearLite[]>({
    queryKey: ['fiscal-years'],
    queryFn: async () => (await api.get('/fiscal-years')).data,
    enabled: stepId === 'fiscal',
  });

  /** Persist done/skipped; on failure close anyway (never block) and say it will return. */
  const persist = async (): Promise<boolean> => {
    try {
      const onboardedAt = await completeOnboarding();
      queryClient.setQueryData<OnboardingCompany>(COMPANY_KEY, (old) => (old ? { ...old, onboardedAt } : old));
      markDoneLocally();
      return true;
    } catch {
      toast.error(t('onboarding.persistFailed'));
      return false;
    }
  };

  const askTaxStatus = () => {
    setTaxTried(true);
    setStep(COMPANY_STEP);
  };

  /** The stored settings in the cache: the sales forms read the tax status from it as soon as the setup closes. */
  const cacheSaved = (saved: Partial<OnboardingCompany>) =>
    queryClient.setQueryData<OnboardingCompany>(COMPANY_KEY, (old) => (old ? { ...old, ...saved } : old));

  /** The tax status alone, for a setup that is skipped; the stored profile stays. */
  const saveTaxStatus = async (): Promise<boolean> => {
    if (JSON.stringify(taxForm) === JSON.stringify(savedTax)) return true;
    try {
      const { data } = await api.put<OnboardingCompany>('/settings/company', { ...companyUpdatePayload(company, storedProfile(company)), ...taxPayload(taxForm, company) });
      cacheSaved(data);
      setSavedTax(taxForm);
      return true;
    } catch (err) {
      setCompanyError(errorMessage(err, t('onboarding.company.saveFailed')));
      setStep(COMPANY_STEP);
      return false;
    }
  };

  /** Ends the setup, finished or skipped. Without a tax status it goes to that question instead. */
  const finish = async () => {
    if (busy) return;
    if (!taxStatusAnswered(taxForm)) return askTaxStatus();
    setBusy(true);
    const saved = await saveTaxStatus();
    if (saved) await persist();
    setBusy(false);
    if (saved) onClose();
  };

  const saveCompany = async (): Promise<boolean> => {
    const nameMissing = !companyForm.companyName.trim();
    setNameTried(nameMissing);
    setCompanyError(undefined);
    setTaxTried(true);
    if (nameMissing || !taxStatusAnswered(taxForm)) return false;
    try {
      await api.put('/settings/company', { ...companyUpdatePayload(company, companyForm), ...taxPayload(taxForm, company) });
      setSavedCompanyForm(companyForm);
      setSavedTax(taxForm);
      await queryClient.invalidateQueries({ queryKey: COMPANY_KEY });
      return true;
    } catch (err) {
      setCompanyError(errorMessage(err, t('onboarding.company.saveFailed')));
      return false;
    }
  };

  /** Returns true when the wizard may advance; a successful change ends the session. */
  const changePassword = async (): Promise<boolean> => {
    const { currentPassword, newPassword, confirmPassword } = passwordForm;
    if (!currentPassword && !newPassword && !confirmPassword) return true;
    const problem = !currentPassword
      ? t('onboarding.security.currentRequired')
      : passwordProblem(newPassword) ?? (newPassword !== confirmPassword ? t('onboarding.security.mismatch') : null);
    if (problem) {
      setPasswordError(problem);
      return false;
    }
    setPasswordError(undefined);
    // The password change revokes this session, so record onboarding first.
    if (!(await persist())) return false;
    try {
      await api.put('/users/me/password', { currentPassword, newPassword });
    } catch (err) {
      setPasswordError(errorMessage(err, t('onboarding.security.failed')));
      return false;
    }
    toast.success(t('onboarding.security.changed'));
    localStorage.removeItem('user');
    queryClient.clear();
    window.location.assign('/login');
    return false;
  };

  const next = async () => {
    if (stepId === 'done') return finish();
    setBusy(true);
    let ok = true;
    if (stepId === 'company') ok = await saveCompany();
    if (stepId === 'security') ok = await changePassword();
    setBusy(false);
    if (ok) setStep((s) => Math.min(s + 1, STEPS.length - 1));
    else requestAnimationFrame(() => bodyRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
  };

  const wantsPasswordChange = Object.values(passwordForm).some(Boolean);
  const unsaved = wantsPasswordChange || JSON.stringify(companyForm) !== JSON.stringify(savedCompanyForm);
  const primaryLabel: Record<StepId, string> = {
    welcome: t('onboarding.primary.welcome'),
    company: t('onboarding.primary.company'),
    fiscal: t('onboarding.primary.fiscal'),
    security: wantsPasswordChange ? t('onboarding.primary.securityChange') : t('onboarding.primary.securitySkip'),
    done: t('onboarding.primary.done'),
  };
  const copy = {
    title: t(`onboarding.stepCopy.${stepId}.title`),
    description: t(`onboarding.stepCopy.${stepId}.description`),
  };

  return (
    <Dialog open unsaved={unsaved} onOpenChange={(open) => !open && void finish()}>
      <DialogContent
        size="md"
        hideClose
        aria-busy={busy || undefined}
        onInteractOutside={(e) => e.preventDefault()}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          primaryRef.current?.focus();
        }}
        className="gap-5"
      >
        <DialogHeader className="gap-3 pr-0">
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <BrandMark size={20} variant="auto" title="" aria-hidden />
              {t('onboarding.header')}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {t('onboarding.stepOf', { current: step + 1, total: STEPS.length })}
            </span>
          </div>
          <Stepper current={step} />
          <div className="space-y-1 pt-1">
            <DialogTitle>{copy.title}</DialogTitle>
            <DialogDescription>{copy.description}</DialogDescription>
          </div>
        </DialogHeader>

        <div ref={bodyRef}>
          {stepId === 'welcome' && <WelcomeStep />}
          {stepId === 'company' && <CompanyStep form={companyForm} onChange={setCompanyForm}
            error={nameTried && !companyForm.companyName.trim() ? t('onboarding.company.nameRequired') : companyError}
            tax={{ form: taxForm, onChange: setTaxForm, errors: taxTried ? taxStatusErrors(taxForm, true) : {} }} />}
          {stepId === 'fiscal' && <FiscalStep years={fiscalYears} loading={fiscalLoading} />}
          {stepId === 'security' && <SecurityStep form={passwordForm} onChange={setPasswordForm} error={passwordError} />}
          {stepId === 'done' && <DoneStep companyName={realCompanyName(companyForm.companyName)} />}
        </div>

        <DialogFooter className="items-stretch border-t border-border pt-4 sm:items-center sm:justify-between">
          {stepId !== 'done' ? (
            <Button variant="ghost" size="md" onClick={() => discardChangesThen(unsaved, () => void finish())} disabled={busy} className="text-muted-foreground">
              {t('onboarding.skip')}
            </Button>
          ) : (
            <span aria-hidden />
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            {step > 0 && stepId !== 'done' && (
              <Button variant="outline" onClick={() => setStep((s) => s - 1)} disabled={busy}>
                {t('common:actions.back')}
              </Button>
            )}
            <Button ref={primaryRef} onClick={() => void next()} loading={busy}>
              {primaryLabel[stepId]}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default OnboardingWizard;
