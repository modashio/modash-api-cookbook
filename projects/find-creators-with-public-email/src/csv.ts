import { renameSync, writeFileSync } from 'node:fs';

import { accountsText, type Contact, largestFollowing, platformsOf } from './contact-list.js';

const COLUMNS = ['email', 'domain', 'platforms', 'accounts', 'profile_urls', 'largest_following', 'check'];

/** In `profile_urls`, for an account whose search result had no profile link. */
export const NO_LINK = 'none';

/**
 * A cell as CSV writes it. A cell that a spreadsheet would read as a formula gets a leading quote mark, because the
 * values come from creators' profiles, and one starting with "=" would otherwise run when the file is opened.
 */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function contactsCsv(contacts: Contact[]): string {
  const rows = contacts.map((contact) => [
    contact.email,
    contact.domain,
    platformsOf(contact).join(' '),
    accountsText(contact),
    // One link per account, in the order of `accounts`, so the two columns line up when a result had no link.
    contact.accounts.map(({ url }) => url ?? NO_LINK).join(' '),
    String(largestFollowing(contact) ?? ''),
    contact.check.join('; '),
  ]);
  return [COLUMNS, ...rows].map((row) => `${row.map(csvCell).join(',')}\n`).join('');
}

/** Writes the whole file at once, so a reader never opens half a contact list. */
export function writeContactsCsv(path: string, contacts: Contact[]): void {
  writeFileSync(`${path}.tmp`, contactsCsv(contacts));
  renameSync(`${path}.tmp`, path);
}
