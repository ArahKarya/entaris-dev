/**
 * Makes a PDF in the browser. The PDF engine is by far the largest part of the app, so it and the
 * document templates are loaded here, when somebody asks for a PDF, and never with a page.
 */
import type { ReactElement } from 'react';
import { loadPdfStrings } from './pdfFormat';

/** Builds the document; import the template inside it: `const { default: X } = await import('./X')`. */
export type BuildPdf = () => ReactElement | Promise<ReactElement>;

export async function renderPdfBlob(build: BuildPdf): Promise<Blob> {
  const [{ pdf }] = await Promise.all([import('@react-pdf/renderer'), loadPdfStrings()]);
  const doc = await build();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the renderer wants its own DocumentProps type
  return pdf(doc as ReactElement<any>).toBlob();
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
