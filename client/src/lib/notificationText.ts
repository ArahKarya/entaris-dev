// Notifications are written for Telegram too: a bell in the title and the address of the page at the end.
// In the app the row itself opens that page, so both are left out here; Telegram keeps them.

const BELL = /^\s*\u{1F514}\s*/u;
/** The last line of a message: the link sign, a word or two and one address. */
const LINK_LINE = /\s*\n\s*\u{1F517}[^\n]*https?:\/\/\S+\s*$/u;

export function inAppNotice<T extends { title: string; message: string }>(notice: T): T {
  return { ...notice, title: notice.title.replace(BELL, ''), message: notice.message.replace(LINK_LINE, '') };
}
