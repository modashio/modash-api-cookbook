import * as z from 'zod';

// Only the fields this project reads are declared. A search row or a location the tool cannot read is left out and
// counted by the caller, so one odd entry does not fail a whole page that was paid for. In an audience, a slice or a
// figure the tool cannot read is left out the same way, so one odd figure does not cost a report that was paid for.

/** A share of an audience. Anything outside 0 to 1 is not a share, so it is refused, not printed as 7000%. */
const share = z.number().min(0, 'a share under 0').max(1, 'a share over 1');

const id = z.union([z.string(), z.number()]).transform(String);

// The API reference marks `name` as required. It is read leniently: a place with no name is matched on its title.
export const locationSchema = z.object({
  id: z.number(),
  name: z.string().nullish(),
  title: z.string().min(1),
});

// The API reference marks `locations` as required. An answer without the list is not a lookup that found nothing:
// reading it as one would tell the user to fix a location that is correct. Each place is read on its own, by the caller.
export const locationsResponseSchema = z.object({
  locations: z.array(z.unknown()),
});

/** One slice of an audience: a place, a gender or an age group, with its share of the audience as `weight`. */
const sliceSchema = z.object({
  id: id.nullish(),
  code: z.string().nullish(),
  name: z.string().nullish(),
  weight: share.nullish(),
});
export type Slice = z.infer<typeof sliceSchema>;

/** A list of slices. An entry the tool cannot read, such as a share over 1, is dropped and the rest are kept. */
const slicesSchema = z
  .array(z.unknown())
  .nullish()
  .transform((slices) => (slices ?? []).flatMap((slice) => sliceSchema.safeParse(slice).data ?? []));

/** Credibility is one figure. One the tool cannot read is read as missing. */
const credibilitySchema = share.nullish().catch(null);

/** Instagram reports group subdivisions by country, each with its subdivisions as `items`. */
const subdivisionGroupSchema = z.object({
  code: z.string().nullish(),
  name: z.string().nullish(),
  items: slicesSchema,
});

const accountSchema = z.object({
  username: z.string().nullish(),
  /** YouTube only: the channel's short handle, which can differ from `username`. */
  handle: z.string().nullish(),
  url: z.string().nullish(),
  followers: z.number().nullish(),
});

/** What a search result says about the audience filters it was matched on. */
const matchedAudienceSchema = z.object({
  genders: slicesSchema,
  ages: slicesSchema,
  ageRange: sliceSchema.nullish().catch(null),
  credibility: credibilitySchema,
  geo: z
    .object({
      countries: slicesSchema,
      states: slicesSchema,
      cities: slicesSchema,
      subdivisions: slicesSchema,
    })
    .nullish(),
});
export type MatchedAudience = z.infer<typeof matchedAudienceSchema>;

export const searchRowSchema = z.object({
  userId: id.nullish(),
  profile: accountSchema.nullish(),
  match: z.object({ audience: matchedAudienceSchema.nullish() }).nullish(),
});
export type SearchRow = z.infer<typeof searchRowSchema>;

// The API reference marks all three as required. An answer without them is not a page of results, and reading it as
// an empty page would end a run as if the search had matched nobody. Each row is read on its own, by the caller.
export const searchResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  directs: z.array(z.unknown()),
  lookalikes: z.array(z.unknown()),
}).refine(({ total, directs, lookalikes }) => directs.length + lookalikes.length <= total, 'more results on one page than the search total');

const reportAudienceSchema = z.object({
  genders: slicesSchema,
  ages: slicesSchema,
  geoCountries: slicesSchema,
  /** Instagram only, in the API reference. */
  geoStates: slicesSchema,
  /** Instagram only, in the API reference. */
  geoSubdivisions: z
    .array(z.unknown())
    .nullish()
    .transform((groups) => (groups ?? []).flatMap((group) => subdivisionGroupSchema.safeParse(group).data ?? [])),
  /** Instagram only, in the API reference. */
  geoCities: slicesSchema,
  credibility: credibilitySchema,
});
export type ReportAudience = z.infer<typeof reportAudienceSchema>;

// Not a loose object: the tool keeps a copy of each report on disk, and this keeps only the fields it reads.
export const reportProfileSchema = z.object({
  audience: reportAudienceSchema.nullish(),
});
export type ReportProfile = z.infer<typeof reportProfileSchema>;

export const reportResponseSchema = z.object({
  profile: reportProfileSchema,
});

/** `GET /user/info`: only the credit balance is read. */
export const accountInfoSchema = z.object({ billing: z.object({ credits: z.number() }) });

/** The parts of an error answer the tool reads. A part of another type is read as missing. */
export const errorBodySchema = z.object({
  error: z.boolean().optional().catch(undefined),
  code: z.string().optional().catch(undefined),
  message: z.union([z.string(), z.array(z.string())]).optional().catch(undefined),
});
