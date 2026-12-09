/** Fixed demo exchange rates from USD. Amounts are integers in each currency's minor unit. */
export interface Currency {
  readonly code: string;
  readonly perUsd: number;
  readonly decimals: 0 | 2;
  readonly symbol: string;
}

export const CURRENCIES: readonly Currency[] = [
  { code: 'USD', perUsd: 1, decimals: 2, symbol: '$' },
  { code: 'SGD', perUsd: 1.34, decimals: 2, symbol: 'S$' },
  { code: 'EUR', perUsd: 0.92, decimals: 2, symbol: '€' },
  { code: 'GBP', perUsd: 0.79, decimals: 2, symbol: '£' },
  { code: 'CAD', perUsd: 1.38, decimals: 2, symbol: 'C$' },
  { code: 'AUD', perUsd: 1.52, decimals: 2, symbol: 'A$' },
  { code: 'NOK', perUsd: 10.9, decimals: 2, symbol: 'kr ' },
  { code: 'INR', perUsd: 84, decimals: 2, symbol: '₹' },
  { code: 'BRL', perUsd: 5.6, decimals: 2, symbol: 'R$' },
  { code: 'JPY', perUsd: 151, decimals: 0, symbol: '¥' },
];

export function currency(code: string): Currency {
  const found = CURRENCIES.find((c) => c.code === code);
  if (found === undefined) throw new Error(`unknown currency ${code}`);
  return found;
}

/** USD cents to the minor unit of `code`, rounded half up. */
export function fromUsdCents(usdCents: number, code: string): number {
  const c = currency(code);
  const major = (usdCents / 100) * c.perUsd;
  return Math.round(major * 10 ** c.decimals);
}

/** For people: "S$3,698.40". Never used by the oracle. */
export function formatMoney(minor: number, code: string): string {
  const c = currency(code);
  const major = minor / 10 ** c.decimals;
  return c.symbol + major.toLocaleString('en-US', { minimumFractionDigits: c.decimals, maximumFractionDigits: c.decimals });
}
