import * as z from 'zod';

// Only the fields this project reads are declared. A search row or a location the tool cannot read is left out and
// counted by the caller, so one odd entry does not fail a whole page that was paid for.

const id = z.union([z.string(), z.number()]).transform(String);

export const locationSchema = z.object({
  id: z.number(),
  title: z.string().min(1),
});

// The API reference marks `locations` as required. An answer without it is not a list of places, and reading it as an
// empty one would say the place is missing.
export const locationsResponseSchema = z.object({
  locations: z.array(z.unknown()),
});

const accountSchema = z.object({
  username: z.string().nullish(),
  /** YouTube only: the channel's short handle, which can differ from `username`. */
  handle: z.string().nullish(),
  url: z.string().nullish(),
  followers: z.number().nullish(),
});

export const searchRowSchema = z.object({
  userId: id.nullish(),
  profile: accountSchema.nullish(),
});
export type SearchRow = z.infer<typeof searchRowSchema>;

// The API reference marks all three as required. An answer without them is not a page of results, and reading it as
// an empty page would end a run as if the search had matched nobody. Each row is read on its own, by the caller.
export const searchResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  directs: z.array(z.unknown()),
  lookalikes: z.array(z.unknown()),
});

/** One contact the creator lists. The API reference lists many types; the tool keeps only `email`, in any case. */
const contactSchema = z.object({ type: z.string().transform((type) => type.toLowerCase()), value: z.unknown() });

/**
 * The email contacts of a report, and how many contacts the tool could not read: one with no type, or an email
 * contact whose value is not text. A contact of another type is dropped, so the copy kept on disk holds the email
 * contacts and nothing else. A kept copy reads back to itself, with its count.
 */
const contactsShape = {
  contacts: z.array(z.unknown()).nullish(),
  /** Not in the API's answer: the count a kept copy carries. */
  unreadableContacts: z.number().int().nonnegative().optional(),
};

function emailContacts({ contacts, unreadableContacts = 0 }: { contacts?: unknown[] | null; unreadableContacts?: number }) {
  const emails: { type: 'email'; value: string }[] = [];
  let unreadable = unreadableContacts;
  for (const entry of contacts ?? []) {
    const contact = contactSchema.safeParse(entry).data;
    if (contact === undefined || (contact.type === 'email' && typeof contact.value !== 'string')) {
      unreadable += 1;
    } else if (contact.type === 'email' && typeof contact.value === 'string') {
      emails.push({ type: 'email', value: contact.value });
    }
  }
  return { contacts: emails, unreadableContacts: unreadable };
}

export const reportProfileSchema = z.object(contactsShape).transform(emailContacts);
export type ReportProfile = z.infer<typeof reportProfileSchema>;

// The API reference marks `profile.userId` as required. An answer without it is not a report, and reading it as one
// would store "no email" for a creator and never ask again.
export const reportResponseSchema = z.object({
  profile: z.object({ userId: id, ...contactsShape }).transform(emailContacts),
});

/** `GET /user/info`. Any answer means the API took the token. Only the credit balance is read, and it may be absent. */
export const accountResponseSchema = z.object({
  billing: z.object({ credits: z.number().optional().catch(undefined) }).optional().catch(undefined),
});

/** The parts of an error answer the tool reads. A part of another type is read as missing. */
export const errorBodySchema = z.object({
  error: z.boolean().optional().catch(undefined),
  code: z.string().optional().catch(undefined),
  message: z.union([z.string(), z.array(z.string())]).optional().catch(undefined),
});
