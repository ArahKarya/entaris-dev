import api from './api';
import i18n from '@/i18n';

export type AttachmentRefType = 'payment' | 'journal';

export const ATTACHMENT_MAX_SIZE = 5 * 1024 * 1024; // 5MB
export const ATTACHMENT_VALID_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
];

export interface PickedFiles {
  accepted: File[];
  /** One sentence per refused file, or per kind of problem; empty when every file is taken. */
  problems: string[];
}

/**
 * Splits picked files into the ones that can be attached and the reasons for the others: a wrong file
 * next to good ones never drops the good ones. `room` is how many files still fit.
 */
export function pickAttachments(files: readonly File[], room = 5): PickedFiles {
  const say = (key: 'badType' | 'tooLarge' | 'noRoom', params: { names: string; size?: string }) => i18n.t(`common:attachments.${key}`, params);
  const names = (list: readonly File[]) => list.map((f) => `"${f.name}"`).join(', ');
  const badType = files.filter((f) => !ATTACHMENT_VALID_TYPES.includes(f.type));
  const tooLarge = files.filter((f) => !badType.includes(f) && f.size > ATTACHMENT_MAX_SIZE);
  const good = files.filter((f) => !badType.includes(f) && !tooLarge.includes(f));
  const accepted = good.slice(0, Math.max(0, room));
  const left = good.slice(accepted.length);
  return {
    accepted,
    problems: [
      ...(badType.length ? [say('badType', { names: names(badType) })] : []),
      ...(tooLarge.length ? [say('tooLarge', { names: names(tooLarge), size: '5 MB' })] : []),
      ...(left.length ? [say('noRoom', { names: names(left) })] : []),
    ],
  };
}

/**
 * Upload one or more files as attachments to a reference entity.
 * Used by both AttachmentUpload component and BulkExpenseModal.
 */
export async function uploadAttachments(
  referenceType: AttachmentRefType,
  referenceId: string,
  files: File[],
): Promise<void> {
  if (files.length === 0) return;
  const formData = new FormData();
  formData.append('referenceType', referenceType);
  formData.append('referenceId', referenceId);
  for (const file of files) {
    formData.append('files', file);
  }
  await api.post('/attachments/upload', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
}
