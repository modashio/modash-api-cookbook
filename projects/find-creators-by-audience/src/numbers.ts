export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Decimal digits and places after the point, including very small shares written in exponent notation. */
function decimalParts(share: number | string) {
  const [mantissa = '', exponent = '0'] = String(share).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return { digits: BigInt(`${whole}${fraction}`), places: fraction.length - Number(exponent) };
}

/** Keep an exact decimal string only when rounding the sum to a number would change it. */
export function sumShares(shares: number[]): number | string {
  if (shares.length <= 1) {
    return shares[0] ?? 0;
  }
  const parts = shares.map(decimalParts);
  const scale = Math.max(...parts.map(({ places }) => places));
  const sum = parts.reduce((total, { digits, places }) => total + digits * 10n ** BigInt(scale - places), 0n);
  const decimal = sum.toString().padStart(scale + 1, '0');
  const text = scale === 0 ? decimal : `${decimal.slice(0, -scale)}.${decimal.slice(-scale)}`.replace(/0+$/, '').replace(/\.$/, '');
  const rounded = Number(text);
  return compareShares(text, rounded) === 0 ? rounded : text;
}

/** Compare decimal shares before rounding either side of a filter boundary. */
export function compareShares(share: number | string, floor: number): number {
  if (typeof share === 'number') {
    return Math.sign(share - floor);
  }
  const left = decimalParts(share);
  const right = decimalParts(floor);
  const places = Math.max(left.places, right.places);
  const difference = left.digits * 10n ** BigInt(places - left.places) - right.digits * 10n ** BigInt(places - right.places);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

/** A count with thousands separators: 1,234,567. */
export const number = (n: number): string => n.toLocaleString('en-US');

/** A number typed in plain decimal digits, such as 10 or 0.5. Number() alone also takes "0x10", "1e3" and "". */
export const isDecimal = (text: string): boolean => /^\d+(\.\d+)?$/.test(text.trim());

/** Shift the decimal point without rounding distinct shares to the same search description. */
export function percent(share: number | string): string {
  const { digits, places } = decimalParts(share);
  if (places <= 2) {
    return `${digits * 10n ** BigInt(2 - places)}%`;
  }
  const text = digits.toString().padStart(places - 1, '0');
  return `${text.slice(0, 2 - places)}.${text.slice(2 - places)}%`;
}
