/** How long saved reports and results are kept, and the clock that dates them. */
export interface Retention {
  days: number;
  now: () => Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A record with no date was saved by an earlier version of this tool. Its age is unknown, so it counts as expired. */
export const isExpired = (capturedAt: unknown, { days, now }: Retention): boolean =>
  !(typeof capturedAt === 'string' && Date.parse(capturedAt) + days * DAY_MS > now().getTime());
