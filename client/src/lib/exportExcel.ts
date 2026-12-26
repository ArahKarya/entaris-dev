import { toast } from 'sonner';
import api from './api';
import i18n from '../i18n';

function saveExcel(data: Blob, filename: string): void {
  const url = window.URL.createObjectURL(new Blob([data]));
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', `${filename}.xlsx`);
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.URL.revokeObjectURL(url);
}

/**
 * Downloads the Excel file the server builds from a list or report: every row matching `params`
 * (the filters and sort of the screen), without a row limit. Rejects when the server refuses.
 */
export async function downloadExcel(url: string, params: Record<string, string | number>, filename: string): Promise<void> {
  const response = await api.get(url, { params, responseType: 'blob' });
  saveExcel(response.data, filename);
}

/**
 * Export arbitrary JSON data to an Excel file via the backend.
 * The browser will trigger a download dialog automatically.
 */
export async function exportToExcel(data: object[], filename: string): Promise<void> {
  try {
    const response = await api.post(
      '/reports/export',
      { data, filename },
      { responseType: 'blob' }
    );

    saveExcel(response.data, filename);
  } catch (error) {
    console.error('Export failed:', error);
    toast.error(i18n.t('pdf:export.failed'));
  }
}
