/** Where a row of the quick search leads. The server names the list screen; the list is opened with the record as its search. */

const firstWord = (text: string) => text.trim().split(/\s+/)[0];

export function searchResultLink({ type, title, url }: { type: string; title: string; url: string }): string {
  // The address already names the record (payment requests carry their id).
  if (!/^\/[^/?]+$/.test(url)) return url;
  // Titles of accounts and items are "number name"; their screens match the number or the name, not both together.
  if (type === 'account') return `${url}?q=${encodeURIComponent(firstWord(title))}`;
  if (type === 'item') return `${url}?tab=items&q=${encodeURIComponent(firstWord(title))}`;
  return `${url}?q=${encodeURIComponent(title)}`;
}
