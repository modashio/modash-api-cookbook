import { countBy, groupBy, maxBy, uniq } from 'lodash-es';

import { type Creator, handleOf } from './creators.js';
import { domainOf } from './emails.js';
import type { Platform } from './platforms.js';

type Account = Pick<Creator, 'platform' | 'userId' | 'username' | 'url' | 'followers' | 'capturedAt'>;

/** One row of the contact list: one address, with every account whose report lists it. */
export interface Contact {
  email: string;
  domain: string;
  accounts: Account[];
  /** Why a person should look at the address before using it. Empty when nothing stands out. */
  check: string[];
}

/**
 * One row per address. Accounts on several platforms that list the same address become one row. Rows keep the order in which their address was first found.
 */
export function buildContactList(creators: Creator[]): Contact[] {
  const listings = creators.flatMap((creator) => (creator.emails ?? []).map((email) => ({ email, account: accountOf(creator) })));
  return Object.entries(groupBy(listings, 'email')).map(([email, rows]) => {
    const accounts = rows.map(({ account }) => account);
    return { email, domain: domainOf(email), accounts, check: checksOf(accounts) };
  });
}

const accountOf = ({ platform, userId, username, url, followers, capturedAt }: Creator): Account => ({ platform, userId, username, url, followers, capturedAt });

/**
 * What the contact list can see and a person should judge: several accounts on one platform list the address, or
 * the accounts that list it go by different handles. Either can mean an inbox that more than one creator uses.
 */
function checksOf(accounts: Account[]): string[] {
  const perPlatform = Object.entries(countBy(accounts, 'platform')).flatMap(([platform, n]) => (n > 1 ? [`listed by ${n} ${platform} accounts`] : []));
  // An account with no username has only an id, which says nothing about its handle, so it is not compared.
  const handles = uniq(accounts.flatMap(({ username }) => (username === null ? [] : [username.toLowerCase()])));
  const differentHandles = handles.length > 1 && perPlatform.length === 0 ? ['listed by accounts with different handles'] : [];
  return [...perPlatform, ...differentHandles];
}

export const platformsOf = (contact: Contact): Platform[] => uniq(contact.accounts.map(({ platform }) => platform));

export const largestFollowing = (contact: Contact): number | null => maxBy(contact.accounts, 'followers')?.followers ?? null;

/** When the oldest report behind the address was captured. The address is no fresher than that. */
export const capturedAt = (contact: Contact): string => contact.accounts.map((account) => account.capturedAt).sort()[0] ?? '';

export const accountsText = (contact: Contact): string => contact.accounts.map((account) => `${account.platform} ${handleOf(account)}`).join('; ');
