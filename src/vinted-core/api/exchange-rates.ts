const ECB_DAILY_RATES = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
const MAX_AGE_MS = 12 * 60 * 60 * 1000;

let cached: { rates: Record<string, number>; fetchedAt: number } | null = null;

/** How much one euro is worth in each currency, from the European Central Bank. */
export async function getEuroRates(): Promise<Record<string, number>> {
  if (cached && Date.now() - cached.fetchedAt < MAX_AGE_MS) {
    return cached.rates;
  }

  try {
    const response = await fetch(ECB_DAILY_RATES, { signal: AbortSignal.timeout(10_000) });
    const rates: Record<string, number> = { EUR: 1 };
    for (const [, currency, rate] of (await response.text()).matchAll(/currency='([A-Z]{3})' rate='([\d.]+)'/g)) {
      rates[currency] = Number(rate);
    }
    if (Object.keys(rates).length === 1) {
      throw new Error(`no rates in the response (${response.status})`);
    }
    cached = { rates, fetchedAt: Date.now() };
    return rates;
  } catch (error: any) {
    console.warn(`[vinted-core] Could not fetch exchange rates: ${error?.message || error}`);
    // Without rates, only the euro countries can be compared with each other.
    return cached?.rates ?? { EUR: 1 };
  }
}
