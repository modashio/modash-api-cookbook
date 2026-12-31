import * as z from 'zod';

import { PLATFORMS } from './platforms.js';
import { isExpired, type Retention } from './retention.js';

const creatorSchema = z.object({
  platform: z.enum(PLATFORMS),
  userId: z.string(),
  username: z.string().nullable(),
  url: z.string().nullable(),
  followers: z.number().nullable(),
  /** The search that returned the creator, in words. */
  search: z.string(),
  /** The creator's place in that search's results, by followers. 1 is the largest. */
  rank: z.number(),
  /** The API answer the record holds: a search result, or the profile report bought after a person picked the creator. */
  source: z.enum(['search', 'report']),
  /** When that answer was captured. The record is deleted once it is older than the retention period. */
  capturedAt: z.iso.datetime(),
  /** The addresses the creator's report lists. Null when no report was bought; empty when no address is available. */
  emails: z.array(z.string()).nullable(),
  /** Email contacts in the report whose value holds no address. */
  notAnEmail: z.number(),
  /** Contacts in the report the tool could not read, such as one with no type. */
  unreadableContacts: z.number(),
  /** Why the report could not be bought, or null. */
  reportError: z.string().nullable(),
  /** The API refused the report because of the account. Later runs skip the creator. */
  reportRefused: z.literal(true).optional(),
  /** The API refused the report for a reason that is not about the account. A rerun asks again and gets the same answer until the cause is fixed. */
  reportFix: z.literal(true).optional(),
});
/** One line of the results file: one account on one platform. */
export type Creator = z.infer<typeof creatorSchema>;

export const creatorKey = ({ platform, userId }: Pick<Creator, 'platform' | 'userId'>): string => `${platform}:${userId}`;

/** The creator on a parsed results line, or undefined when the line does not hold one. */
export const creatorIn = (value: unknown): Creator | undefined => creatorSchema.safeParse(value).data;

/** Reads a results line, and takes one past the retention period as not there. */
export const currentCreator =
  (retention: Retention) =>
  (value: unknown): Creator | undefined => {
    const creator = creatorIn(value);
    return creator === undefined || isExpired(creator.capturedAt, retention) ? undefined : creator;
  };

export const handleOf = ({ username, userId }: Pick<Creator, 'username' | 'userId'>): string => `@${username ?? userId}`;
