import * as z from 'zod';

// Each account field is permissive: only the fields this project reads are declared, every one may be missing, and a
// field of an unexpected type reads as missing. The call is paid for by the time its answer is read, so one odd value
// must not throw the whole answer away. The answer's shape is strict: when its counts do not agree, it is not data.

export const PLATFORMS = ['instagram', 'tiktok', 'youtube'] as const;

const optional = <T extends z.ZodType>(schema: T) =>
  schema
    .nullish()
    .catch(null)
    .transform((value) => value ?? null);

const platformSchema = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .pipe(z.enum(PLATFORMS));

const matchedUserSchema = z.object({
  platform: optional(platformSchema),
  userId: optional(z.union([z.string(), z.number()]).transform(String)),
  username: optional(z.string()),
  url: optional(z.string()),
  followers: optional(z.number()),
  isVerified: optional(z.boolean()),
});

const matchedEmailSchema = z.object({
  email: optional(z.string().transform((value) => value.trim().toLowerCase())),
  users: optional(z.array(matchedUserSchema)),
});

/**
 * One entry per matched email: the email in lower case, and its accounts on the three platforms. A match with no
 * email, and an account on another platform, are dropped here, so callers never see them.
 */
export const emailSearchResponseSchema = z
  .object({
    totalMatches: z.number(),
    matchedEmails: z.array(matchedEmailSchema).default([]),
  })
  .refine(({ totalMatches, matchedEmails }) => totalMatches === matchedEmails.length, {
    message: 'totalMatches is not the number of matchedEmails',
    path: ['totalMatches'],
  })
  .transform(({ totalMatches, matchedEmails }) => ({
    totalMatches,
    matchedEmails: matchedEmails.flatMap(({ email, users }) =>
      email ? [{ email, accounts: (users ?? []).flatMap(({ platform, ...rest }) => (platform ? [{ platform, ...rest }] : [])) }] : [],
    ),
  }));
