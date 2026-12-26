import { documentLink } from '@/lib/documentLink';

interface LinkedItem {
  /** The id, or `<kind>:<id>`. */
  key: string;
  kind: string;
  /** The document number, some with a name after it ("FA-0001 Mesin giling"). */
  label: string;
}

/** The screen where an open item of the close checklist or the month check is handled. */
export const closeCheckLink = (item: LinkedItem): string | null =>
  documentLink({ type: item.kind, id: item.key.split(':')[1] ?? item.key, number: item.label.split(' ')[0] });
