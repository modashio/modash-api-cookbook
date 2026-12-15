export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Decimal digits and places after the point, including very small shares written in exponent notation. */
function decimalParts(share: number) {
  const [mantissa = '', exponent = '0'] = String(share).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return { digits: BigInt(`${whole}${fraction}`), places: fraction.length - Number(exponent) };
}

/** Add the reported decimal shares before converting the total back to a number, so 0.1 + 0.2 is exactly 0.3. */
export function sumShares(shares: number[]): number {
  if (shares.length <= 1) {
    return shares[0] ?? 0;
  }
  const parts = shares.map(decimalParts);
  const scale = Math.max(...parts.map(({ places }) => places));
  const sum = parts.reduce((total, { digits, places }) => total + digits * 10n ** BigInt(scale - places), 0n);
  return Number(`${sum}e-${scale}`);
}

/** A count with thousands separators: 1,234,567. */
export const number = (n: number): string => n.toLocaleString('en-US');

/** A number typed in plain decimal digits, such as 10 or 0.5. Number() alone also takes "0x10", "1e3" and "". */
export const isDecimal = (text: string): boolean => /^\d+(\.\d+)?$/.test(text.trim());

/** Shift the decimal point without rounding distinct shares to the same search description. */
export function percent(share: number): string {
  const { digits, places } = decimalParts(share);
  if (places <= 2) {
    return `${digits * 10n ** BigInt(2 - places)}%`;
  }
  const text = digits.toString().padStart(places - 1, '0');
  return `${text.slice(0, 2 - places)}.${text.slice(2 - places)}%`;
}
