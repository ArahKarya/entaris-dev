/**
 * Report attribute fields of the account form (E2-R22): report group and cash flow category, each
 * "inherit" or a value that fits the root type. The hint under each shows the effective value the
 * server resolved and where it comes from (own, inherited from an ancestor, or the seed pattern),
 * or, for a new account, what it inherits from the chosen parent.
 */
import { useTranslation } from 'react-i18next';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Field } from '@/components/shared';
import {
  cashFlowCategoriesFor, INHERIT, isCashFlowCategory, isReportGroup, reportGroupsFor,
} from '@/lib/accountRules';
import type { CoaAccount, ResolvedAttribute } from './coa-tree';

type ReportAttributes = NonNullable<CoaAccount['reportAttributes']>;

interface ReportAttributeFieldsProps {
  rootType: string;
  reportGroup: string;
  cashFlowCategory: string;
  onReportGroupChange: (value: string) => void;
  onCashFlowCategoryChange: (value: string) => void;
  /** Edit: the account's effective attributes. Create: the parent's (null = no parent). */
  effective: ReportAttributes | null | undefined;
  mode: 'create' | 'edit';
}

export function ReportAttributeFields(props: ReportAttributeFieldsProps) {
  const { t } = useTranslation('finance');
  const { rootType, mode, effective } = props;

  const groupLabel = (v: string) => (isReportGroup(v) ? t(`accountFormDialog.reportGroups.${v}`) : v);
  const categoryLabel = (v: string) => (isCashFlowCategory(v) ? t(`accountFormDialog.cashFlowCategories.${v}`) : v);

  const hint = (attr: ResolvedAttribute | undefined, labelOf: (v: string) => string) => {
    if (mode === 'create' && effective === null) return t('accountFormDialog.reportAttributes.noParent');
    if (!attr || attr.value === null) return t('accountFormDialog.reportAttributes.unclassified');
    const label = labelOf(attr.value);
    if (mode === 'create') {
      return attr.source === 'PATTERN'
        ? t('accountFormDialog.reportAttributes.willPattern', { label, from: attr.from })
        : t('accountFormDialog.reportAttributes.willInherit', { label, from: attr.from });
    }
    if (attr.source === 'OWN') return t('accountFormDialog.reportAttributes.own', { label });
    if (attr.source === 'PATTERN') return t('accountFormDialog.reportAttributes.pattern', { label, from: attr.from });
    return t('accountFormDialog.reportAttributes.inherited', { label, from: attr.from });
  };

  const fields = [
    {
      key: 'reportGroup',
      label: t('accountFormDialog.reportGroup'),
      value: props.reportGroup,
      onChange: props.onReportGroupChange,
      options: reportGroupsFor(rootType),
      labelOf: groupLabel,
      attr: effective?.reportGroup,
    },
    {
      key: 'cashFlowCategory',
      label: t('accountFormDialog.cashFlowCategory'),
      value: props.cashFlowCategory,
      onChange: props.onCashFlowCategoryChange,
      options: cashFlowCategoriesFor(rootType),
      labelOf: categoryLabel,
      attr: effective?.cashFlowCategory,
    },
  ];

  return (
    <div className="grid grid-cols-2 gap-3">
      {fields.map((f) => (
        <Field key={f.key} label={f.label} hint={hint(f.attr, f.labelOf)}>
          {(ctl) => (
            <Select value={f.value} onValueChange={f.onChange}>
              <SelectTrigger {...ctl}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={INHERIT}>{t('accountFormDialog.reportAttributes.inherit')}</SelectItem>
                {f.options.map((o) => (
                  <SelectItem key={o} value={o}>
                    {f.labelOf(o)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      ))}
    </div>
  );
}
