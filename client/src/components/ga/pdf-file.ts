/** Check of a PDF before it is sent (14.67): the server refuses other types, and only after the document exists. */
const MAX_PDF_BYTES = 20 * 1024 * 1024;

function readStart(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file.slice(0, 1024), 'latin1');
  });
}

/** Why this file cannot be uploaded: not a PDF (by type or by content), or too large. Null when it is fine. */
export async function pdfProblem(file: File): Promise<'notPdf' | 'tooLarge' | null> {
  if (file.type !== 'application/pdf') return 'notPdf';
  if (file.size > MAX_PDF_BYTES) return 'tooLarge';
  // A renamed file has the PDF type too, but not the PDF header.
  const start = await readStart(file).catch(() => '');
  return start.includes('%PDF-') ? null : 'notPdf';
}
