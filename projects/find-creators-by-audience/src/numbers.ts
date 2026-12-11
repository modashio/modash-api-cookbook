export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Shares are added up as fractions, and a sum of them can pick up a stray digit far past the decimal point. */
export const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/** A count with thousands separators: 1,234,567. */
export const number = (n: number): string => n.toLocaleString('en-US');

/** A number typed in plain decimal digits, such as 10 or 0.5. Number() alone also takes "0x10", "1e3" and "". */
export const isDecimal = (text: string): boolean => /^\d+(\.\d+)?$/.test(text.trim());

/** A share from 0 to 1 as a percentage: 0.6 is "60%". */
export const percent = (share: number): string => `${round2(share * 100)}%`;
