export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** A count with thousands separators: 1,234,567. */
export const number = (n: number): string => n.toLocaleString('en-US');

/** A number typed in plain decimal digits, such as 10 or 0.5. Number() alone also takes "0x10", "1e3" and "". */
export const isDecimal = (text: string): boolean => /^\d+(\.\d+)?$/.test(text.trim());
