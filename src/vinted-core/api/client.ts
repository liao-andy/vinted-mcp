import { CookieFactory } from "../auth/cookie-factory";
import { EnvAuth } from "../auth/env-auth";
import { HttpAuth } from "../auth/http-auth";
import { PlaywrightAuth } from "../auth/playwright-auth";
import { ProfileAuth, hasProfile, loginHint } from "../auth/profile-auth";
import { TokenCache } from "../auth/token-cache";
import { getBaseUrl, getCountry } from "../models/country";
import {
  buildFavouriteToggleUrl,
  buildItemPageUrl,
  buildSearchUrl,
  buildUserFeedbacksUrl,
  buildUserUrl,
  buildWardrobeUrl
} from "./endpoints";
import { getEuroRates } from "./exchange-rates";
import { RateLimiter } from "./rate-limiter";
import { parseItem, parseSearchResponse, parseSeller, parseSellerProfile } from "../parsers/response-parser";
import type { AuthMode, AuthSession, ClientOptions, SearchParams, VintedLimiters } from "../types";
import { fetchAsBrowser, getBrowserHeaders, runtimeRequire } from "../auth/utils";

/** Vinted refuses the 16th item page in a minute, and all others until that minute is over. */
const ITEM_PAGE_LIMITS = { maxConcurrency: 3, maxPerWindow: 14, windowMs: 61_000, maxQueued: 42 };
/** For when Vinted says "too many" without saying how long to wait. Three times this outlasts the minute. */
const QUOTA_PAUSE_MS = 21_000;
const REQUEST_TIMEOUT_MS = 20_000;

interface RequestOptions {
  method?: string;
  body?: unknown;
  /** An item's web page instead of the API. */
  itemPage?: boolean;
}

interface Answer {
  ok: boolean;
  status: number;
  text: string;
}

export class VintedAPIClient {
  private readonly tokenCache = new TokenCache();
  private readonly httpAuth: HttpAuth;
  private readonly envAuth: EnvAuth;
  private readonly profileAuth = new ProfileAuth();
  /** Vinted counts per machine, so all clients on it should share these. */
  readonly limiters: VintedLimiters;
  private readonly maxRetries: number;
  private readonly proxies: string[];
  private readonly authMode: AuthMode;
  private readonly fixedSession: AuthSession | null;
  private cookieFactory: CookieFactory | null = null;
  private playwrightAuth: PlaywrightAuth | null;
  private consecutiveFailures = 0;
  private readonly sessionRequestCount = new Map<string, number>();
  private readonly sessionLocks = new Map<string, Promise<AuthSession>>();
  private cooldownUntil = 0;

  private static readonly MAX_CONSECUTIVE_FAILURES = 10;
  private static readonly BACKOFF_MS = 30000;
  private static readonly MAX_BACKOFF_MS = 60000;
  private static readonly LONG_COOLDOWN_MS = 5 * 60 * 1000;
  private static readonly MAX_REQUESTS_PER_SESSION = 40;

  constructor(options: ClientOptions = {}) {
    this.authMode = options.authMode || "http";
    this.fixedSession = options.session || null;
    this.proxies = options.proxies || (options.proxyUrl ? [options.proxyUrl] : []);
    this.httpAuth = new HttpAuth(this.tokenCache, this.proxies.length > 0 ? this.proxies[0] : undefined);
    this.envAuth = new EnvAuth(new TokenCache());
    this.limiters = options.limiters || {
      requests: new RateLimiter({
        maxConcurrency: options.maxConcurrency || 5,
        delayMs: options.requestDelayMs || 500,
        jitterMs: options.jitterMs || 300
      }),
      itemPages: new RateLimiter(ITEM_PAGE_LIMITS)
    };
    this.maxRetries = options.maxRetries ?? 3;

    if (this.authMode === "playwright") {
      this.cookieFactory = new CookieFactory(this.tokenCache);
    }

    this.playwrightAuth =
      this.fixedSession || this.authMode === "anonymous" ? null : new PlaywrightAuth(new TokenCache(15 * 60 * 1000));
  }

  async searchItems(params: SearchParams) {
    const url = buildSearchUrl(params);
    const data = await this.makeRequest(url, params.country);
    return parseSearchResponse(data, params.country, params.page || 1, params.perPage || 24);
  }

  /**
   * Vinted removed the item JSON API; the public item page is the only source
   * of detail left, so scrape it and fill the seller block from the user API,
   * which is still alive.
   */
  async getItem(id: number, country: string) {
    const item = await this.scrapeItemPage(id, country);

    if (item.seller.id) {
      try {
        const userData = await this.makeRequest(buildUserUrl(item.seller.id, country), country);
        item.seller = parseSeller(userData.user || userData, country);
      } catch (error: any) {
        console.warn(`[vinted-core] Seller lookup failed for item ${id}: ${error?.message || error}`);
        // Leave out what is unknown, rather than claiming a seller without ratings.
        item.seller = { id: item.seller.id, profileUrl: item.seller.profileUrl };
      }
    }

    return item;
  }

  async getSeller(id: number, country: string) {
    const userUrl = buildUserUrl(id, country);
    const feedbacksUrl = buildUserFeedbacksUrl(id, country);
    const wardrobeUrl = buildWardrobeUrl(id, country);

    const fetchSellerData = async (requestFn: (url: string, country: string) => Promise<any>) => {
      const [userData, feedbackData, itemsData] = await Promise.all([
        requestFn(userUrl, country),
        // null rather than an empty list: "could not be read" is not "has none".
        requestFn(feedbacksUrl, country).catch(() => null),
        requestFn(wardrobeUrl, country).catch(() => null)
      ]);

      const items = itemsData && (itemsData.items || []).map((item: any) => parseItem(item, country));

      const raw = userData.user || userData;
      const profile = parseSellerProfile(raw, country);
      const reviews = feedbackData && (feedbackData.user_feedbacks || []).map((feedback: any) => ({
        rating: feedback.rating,
        comment: feedback.feedback || "",
        createdAt: feedback.created_at_ts || null
      }));

      return { ...profile, reviews, items, scrapedAt: new Date().toISOString() };
    };

    if (this.playwrightAuth) {
      try {
        return await fetchSellerData((url, c) => this.makePlaywrightRequest(url, c));
      } catch (error: any) {
        console.warn(`[vinted-core] Playwright auth failed for seller ${id}: ${error?.message || error}`);
      }
    }

    return fetchSellerData((url, c) => this.makeRequest(url, c));
  }

  async getSellerItems(id: number, country: string, perPage = 24) {
    const data = await this.makeRequest(buildWardrobeUrl(id, country, 1, perPage), country);
    return (data.items || []).map((item: any) => parseItem(item, country));
  }

  async getTrending(query: string, country: string, perPage = 24) {
    const result = await this.searchItems({ query, country, perPage, sortBy: "relevance" });
    return result.items.sort((a: any, b: any) => (b.favouriteCount || 0) - (a.favouriteCount || 0));
  }

  async comparePrices(query: string, countries: string[], limitPerCountry = 20) {
    const comparisons: Array<{
      country: string;
      avgPrice: number;
      medianPrice: number;
      minPrice: number;
      maxPrice: number;
      itemCount: number;
      currency: string;
      /** Null when there is no exchange rate for the currency. */
      avgPriceEur: number | null;
    }> = [];

    const results = await Promise.allSettled(
      [...new Set(countries)].map(async (country) => {
        const searchResult = await this.searchItems({
          query,
          country,
          perPage: limitPerCountry,
          sortBy: "relevance"
        });

        return { country, items: searchResult.items };
      })
    );

    for (const result of results) {
      if (result.status !== "fulfilled") {
        continue;
      }

      const { country, items } = result.value;
      if (!items.length) {
        continue;
      }

      const prices = items.map((item: any) => item.price).sort((a: number, b: number) => a - b);
      const sum = prices.reduce((a: number, b: number) => a + b, 0);
      const avg = sum / prices.length;
      const median =
        prices.length % 2 === 0
          ? (prices[prices.length / 2 - 1] + prices[prices.length / 2]) / 2
          : prices[Math.floor(prices.length / 2)];

      comparisons.push({
        country,
        avgPrice: Math.round(avg * 100) / 100,
        medianPrice: Math.round(median * 100) / 100,
        minPrice: prices[0],
        maxPrice: prices[prices.length - 1],
        itemCount: items.length,
        currency: items[0].currency,
        avgPriceEur: null
      });
    }

    const rates = comparisons.some(({ currency }) => currency !== "EUR") ? await getEuroRates() : { EUR: 1 };
    for (const comparison of comparisons) {
      const rate = rates[comparison.currency];
      comparison.avgPriceEur = rate ? Math.round((comparison.avgPrice / rate) * 100) / 100 : null;
    }

    const validComparisons = comparisons.filter((comparison) => comparison.avgPriceEur > 0);

    let bestBuyCountry = validComparisons[0]?.country || "";
    let bestSellCountry = validComparisons[0]?.country || "";
    let minAvg = Number.POSITIVE_INFINITY;
    let maxAvg = 0;

    for (const comparison of validComparisons) {
      if (comparison.avgPriceEur < minAvg) {
        minAvg = comparison.avgPriceEur;
        bestBuyCountry = comparison.country;
      }
      if (comparison.avgPriceEur > maxAvg) {
        maxAvg = comparison.avgPriceEur;
        bestSellCountry = comparison.country;
      }
    }

    const spread =
      maxAvg > 0 && Number.isFinite(minAvg)
        ? Math.round((((maxAvg - minAvg) / minAvg) * 100) * 10) / 10
        : 0;

    return {
      query,
      comparisons,
      bestBuyCountry,
      bestSellCountry,
      arbitrageSpreadPct: spread
    };
  }

  /**
   * Vinted's favourite endpoint is a toggle, so read the current state first;
   * liking an already-liked item would otherwise unlike it.
   */
  async setFavourite(itemId: number, country: string, liked: boolean) {
    // Every site shows the same items, so a signed-in user can stay on their own.
    const key = (this.fixedSession?.country ?? country).toLowerCase();
    const url = buildItemPageUrl(itemId, key);

    try {
      // The item JSON API is gone, so read the current state off the item page
      // with the logged-in session. The toggle endpoint would otherwise unlike
      // an item that is already liked.
      const html = await this.fetchItemPage(itemId, key);
      if (html.includes('\\"isLoggedIn\\":false')) {
        throw new Error("user_login_required");
      }

      // favourite_count comes first for the item; the seller has an is_favourite too.
      const likedMatch = html.match(/\\"favourite_count\\":\d+,\\"is_favourite\\":(true|false)/);
      if (!likedMatch) {
        throw new Error("Could not read the item's current favourite state from the item page");
      }

      const wasLiked = likedMatch[1] === "true";
      if (wasLiked !== liked) {
        await this.makeRequest(buildFavouriteToggleUrl(key), key, {
          method: "POST",
          body: { type: "item", user_favourites: [itemId] }
        });
      }

      const titleMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      const title = titleMatch ? (safeJsonParse(titleMatch[1])?.name ?? "") : "";

      return {
        id: itemId,
        title,
        liked,
        changed: wasLiked !== liked,
        url
      };
    } catch (error: any) {
      const message = String(error?.message || error);
      if (/API error: 40[13] \w|user_login_required/.test(message)) {
        const hint = this.fixedSession ? "Vinted did not accept the signed-in session. Sign in again." : loginHint(key);
        throw new Error(`${hint} (${message})`);
      }
      throw error;
    }
  }

  invalidateSession(country: string): void {
    this.tokenCache.invalidate(country);
    this.envAuth.invalidate(country);
  }

  clearSessions(): void {
    this.tokenCache.invalidateAll();
    this.envAuth.clear();
  }

  /** A visitor's session works on every site, so anonymous lookups share one. */
  private sessionKey(country: string): string {
    return this.authMode === "anonymous" ? "fr" : country.toLowerCase();
  }

  private async getSession(country: string): Promise<AuthSession> {
    const key = this.sessionKey(country);
    const existing = this.sessionLocks.get(key);
    if (existing) {
      return existing;
    }

    const promise = this.createSession(key).finally(() => {
      this.sessionLocks.delete(key);
    });
    this.sessionLocks.set(key, promise);
    return promise;
  }

  private async createSession(country: string): Promise<AuthSession> {
    if (this.fixedSession) {
      return this.fixedSession;
    }

    if (this.authMode === "anonymous") {
      return this.httpAuth.createSession(country);
    }

    if (this.authMode === "env") {
      return this.envAuth.createSession(country);
    }

    if (hasProfile(country)) {
      try {
        return await this.profileAuth.createSession(country);
      } catch (error: any) {
        console.warn(`[vinted-core] Profile session failed for ${country}: ${error?.message || error}`);
      }
    }

    if (this.cookieFactory) {
      try {
        return await this.cookieFactory.createSession(country);
      } catch {
        // Fallback to HTTP auth.
      }
    }

    return this.httpAuth.createSession(country);
  }

  private async makeRequest(url: string, country: string, options: RequestOptions = {}): Promise<any> {
    const answer = await this.send(url, country, options);
    const data = parseJsonBody(answer.text);
    if (!answer.ok) {
      // Only an answer from the API itself has a code. Cloudflare's refusals don't.
      throw new Error(`Vinted API error: ${answer.status}${data?.message_code ? ` ${data.message_code}` : ""}`);
    }
    return data;
  }

  private async fetchItemPage(id: number, country: string): Promise<string> {
    const answer = await this.send(buildItemPageUrl(id, country), country, { itemPage: true });
    if (answer.status === 404) {
      throw new Error(`Vinted has no item ${id} (any more).`);
    }
    if (!answer.ok) {
      throw new Error(`Vinted refused to show item ${id} just now (${answer.status}). Trying again often works.`);
    }
    return answer.text;
  }

  /** Sends a request, and repeats it while that may help. Gives Vinted's last answer, even if that is a refusal. */
  private async send(url: string, country: string, options: RequestOptions, retryCount = 0): Promise<Answer> {
    const sessionKey = this.sessionKey(country);

    if (this.consecutiveFailures >= VintedAPIClient.MAX_CONSECUTIVE_FAILURES) {
      this.cooldownUntil = Date.now() + VintedAPIClient.LONG_COOLDOWN_MS;
      this.consecutiveFailures = 0;
      this.tokenCache.invalidate(sessionKey);
      this.sessionRequestCount.set(sessionKey, 0);
      console.warn(
        `[vinted-core] ${VintedAPIClient.MAX_CONSECUTIVE_FAILURES} consecutive failures, cooling down ${VintedAPIClient.LONG_COOLDOWN_MS}ms before retrying`
      );
    }

    if (Date.now() < this.cooldownUntil) {
      const minutes = Math.ceil((this.cooldownUntil - Date.now()) / 60_000);
      throw new Error(`Vinted keeps refusing requests from this machine. Try again in ${minutes} min.`);
    }

    const currentCount = this.sessionRequestCount.get(sessionKey) || 0;
    if (currentCount >= VintedAPIClient.MAX_REQUESTS_PER_SESSION) {
      this.tokenCache.invalidate(sessionKey);
      this.sessionRequestCount.set(sessionKey, 0);
    }

    let session: AuthSession | undefined;
    try {
      session = await this.getSession(country);
    } catch (error) {
      // Item pages are public, so they can do without.
      if (!options.itemPage) {
        throw error;
      }
    }
    this.sessionRequestCount.set(sessionKey, (this.sessionRequestCount.get(sessionKey) || 0) + 1);

    const method = options.method || "GET";
    const onlyReads = method === "GET";
    const limiter = options.itemPage ? this.limiters.itemPages : this.limiters.requests;

    let response: Response;
    let answer: Answer;
    try {
      const dispatcher = this.getProxyDispatcher();
      const attempt = (userAgent: string) =>
        this.limiters.requests.execute(() =>
          fetch(url, {
            method,
            redirect: "follow",
            headers: this.buildHeaders(userAgent, country, session, options),
            ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            ...(dispatcher ? { dispatcher } : {})
          } as RequestInit)
        );

      response = await fetchAsBrowser((userAgent) =>
        options.itemPage ? this.limiters.itemPages.execute(() => attempt(userAgent)) : attempt(userAgent)
      );
      answer = { ok: response.ok, status: response.status, text: await response.text() };
    } catch (error: any) {
      // After a lost connection nobody knows whether a change got through, so only reads are repeated.
      if (onlyReads && retryCount < this.maxRetries && isConnectionError(error)) {
        this.consecutiveFailures += 1;
        const pauseMs = this.computeBackoff(retryCount + 1);
        limiter.pause(pauseMs);
        await sleep(pauseMs);
        return this.send(url, country, options, retryCount + 1);
      }

      throw error;
    }

    if (answer.ok) {
      this.consecutiveFailures = 0;
      return answer;
    }

    const { status } = answer;
    const mayWorkLater =
      status === 429 ||
      (status >= 500 && onlyReads) ||
      // A new anonymous session may be welcome. There is no other session for a signed-in user.
      ((status === 401 || status === 403) && !this.fixedSession);
    if (!mayWorkLater || retryCount >= this.maxRetries) {
      return answer;
    }

    let pauseMs = 0;
    if (status === 429) {
      // Being asked to slow down is not a failure, so it doesn't count towards the cool-down.
      pauseMs = parseRetryAfter(response.headers.get("retry-after")) ?? QUOTA_PAUSE_MS;
    } else {
      this.tokenCache.invalidate(sessionKey);
      this.sessionRequestCount.set(sessionKey, 0);

      if (this.authMode === "env" && status === 401) {
        this.envAuth.invalidate(sessionKey);
      }

      if (status === 401 || status === 403) {
        this.profileAuth.invalidate(sessionKey);
      }

      if (status === 401) {
        // First 401 likely just an expired token; don't penalize backoff yet.
        pauseMs = retryCount === 0 ? 250 : this.computeBackoff(retryCount);
        if (retryCount > 0) {
          this.consecutiveFailures += 1;
        }
      } else {
        this.consecutiveFailures += 1;
        pauseMs = parseRetryAfter(response.headers.get("retry-after")) ?? this.computeBackoff(this.consecutiveFailures);
      }

      if (this.looksLikeCloudflare(response, answer.text) && this.cookieFactory) {
        await this.cookieFactory.createSession(sessionKey).catch(() => undefined);
      }
    }

    console.warn(`[vinted-core] ${status} from ${new URL(url).pathname}, trying again in ${pauseMs} ms`);
    limiter.pause(pauseMs);
    await sleep(pauseMs);
    return this.send(url, country, options, retryCount + 1);
  }

  private buildHeaders(
    userAgent: string,
    country: string,
    session: AuthSession | undefined,
    options: RequestOptions
  ): Record<string, string> {
    const cookie = Object.entries(session?.cookies || {})
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");

    if (options.itemPage) {
      return { "User-Agent": userAgent, Accept: "text/html,application/xhtml+xml", ...(cookie ? { Cookie: cookie } : {}) };
    }

    const baseUrl = getBaseUrl(country);
    return {
      ...getBrowserHeaders(userAgent),
      Cookie: cookie,
      "X-CSRF-Token": session?.csrfToken || "",
      // Picks the catalogue, language and currency. The hostname does not: without
      // this header Vinted answers every country as if it were France.
      Locale: getCountry(country).locale,
      Referer: `${baseUrl}/`,
      Origin: baseUrl,
      ...(session?.accessToken ? { Authorization: `Bearer ${session.accessToken}` } : {}),
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" })
    };
  }

  private computeBackoff(attempt: number): number {
    const exp = Math.min(VintedAPIClient.MAX_BACKOFF_MS, 1000 * Math.pow(2, Math.max(0, attempt)));
    const jitter = Math.floor(Math.random() * 500);
    return exp + jitter;
  }

  private looksLikeCloudflare(response: Response, body: string): boolean {
    const server = response.headers.get("server")?.toLowerCase() || "";
    if (server.includes("cloudflare")) {
      return true;
    }
    if (response.headers.get("cf-mitigated") || response.headers.get("cf-ray")) {
      return true;
    }
    return body.includes("cf-challenge") || body.includes("Just a moment") || body.includes("Attention Required");
  }

  private async makePlaywrightRequest(url: string, country: string, retryCount = 0): Promise<any> {
    if (!this.playwrightAuth) {
      throw new Error("PlaywrightAuth not available");
    }

    const session = await this.playwrightAuth.createSession(country);
    const cookieHeader = Object.entries(session.cookies)
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");

    const userAgent = this.playwrightAuth.getUserAgent(country);
    const headers: Record<string, string> = {
      "User-Agent": userAgent,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      Cookie: cookieHeader,
      "X-CSRF-Token": session.csrfToken,
      Locale: getCountry(country).locale,
      Referer: `${getBaseUrl(country)}/`,
      Origin: getBaseUrl(country)
    };

    if (session.accessToken) {
      headers.Authorization = `Bearer ${session.accessToken}`;
    }

    const response = await this.limiters.requests.execute(() =>
      fetch(url, {
        headers,
        redirect: "follow"
      })
    );

    this.playwrightAuth.incrementRequestCount(country);

    if (response.ok) {
      return response.json();
    }

    if ((response.status === 403 || response.status === 429) && retryCount < 1) {
      this.playwrightAuth = new PlaywrightAuth(new TokenCache(15 * 60 * 1000));
      return this.makePlaywrightRequest(url, country, retryCount + 1);
    }

    throw new Error(`Vinted API error (playwright): ${response.status} ${response.statusText}`);
  }

  /**
   * Structured fields come from the page's <script type="application/ld+json">
   * block. The rest (seller id, favourite count, catalog id, brand id, size)
   * only exist inside the React Server Component payload, which is JSON
   * embedded as an escaped JS string literal, so its quotes appear in the raw
   * HTML as \" - hence the backslash-escaped patterns below.
   */
  private async scrapeItemPage(id: number, country: string): Promise<any> {
    const baseUrl = getBaseUrl(country);
    const html = await this.fetchItemPage(id, country);

    const ldJsonMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    const ldJson = ldJsonMatch ? safeJsonParse(ldJsonMatch[1]) : null;

    const sellerIdMatch = html.match(/\\"seller_id\\":\\"?(\d+)\\"?/);
    const favouriteMatch = html.match(/\\"favourite_count\\":(\d+)/);
    const categoryIdMatch = html.match(/\\"catalog_id\\":\\?"?(\d+)\\?"?/);
    const brandIdMatch = html.match(/\\"code\\":\\"summary_brand\\",\\"id\\":\\"(\d+)\\"/);
    const sizeMatch = html.match(/\\"code\\":\\"size\\",\\"data\\":\{\\"id\\":\d+,\\"title\\":\\"[^"]*?\\",\\"value\\":\\"([^"]+?)\\"/);

    const photos: string[] = [];
    for (const match of html.matchAll(/\\"url\\":\\"(https:\/\/images1\.vinted\.net\/[^"\\]*\/f800\/[^"\\]+)\\"/g)) {
      if (!photos.includes(match[1])) {
        photos.push(match[1]);
      }
    }

    const sellerId = sellerIdMatch ? parseInt(sellerIdMatch[1], 10) : 0;

    return {
      id,
      url: ldJson?.offers?.url || buildItemPageUrl(id, country),
      title: ldJson?.name || "",
      description: ldJson?.description || "",
      price: Number(ldJson?.offers?.price || 0),
      currency: ldJson?.offers?.priceCurrency || "EUR",
      originalPrice: null,
      country,
      brand: ldJson?.brand?.name || null,
      brandId: brandIdMatch ? parseInt(brandIdMatch[1], 10) : null,
      category: ldJson?.category || null,
      categoryId: categoryIdMatch ? parseInt(categoryIdMatch[1], 10) : null,
      size: sizeMatch?.[1] || null,
      condition: ldJson?.offers?.itemCondition?.replace("Condition", "") || null,
      color: ldJson?.color || null,
      photos: photos.length > 0 ? photos : ldJson?.image ? [ldJson.image] : [],
      favouriteCount: favouriteMatch ? parseInt(favouriteMatch[1], 10) : 0,
      // ponytail: the item page no longer carries view count or timestamps.
      viewCount: 0,
      isSold: ldJson?.offers?.availability === "OutOfStock",
      soldAt: null,
      createdAt: "",
      updatedAt: "",
      seller: {
        id: sellerId,
        username: "",
        rating: null,
        ratingCount: 0,
        itemCount: 0,
        followerCount: 0,
        lastSeenAt: null,
        country,
        profileUrl: sellerId ? `${baseUrl}/member/${sellerId}` : ""
      },
      scrapedAt: new Date().toISOString()
    };
  }

  private getProxyDispatcher(): unknown {
    if (!this.proxies || this.proxies.length === 0) {
      return undefined;
    }

    const proxy = this.proxies[Math.floor(Math.random() * this.proxies.length)];

    try {
      const undici = runtimeRequire("undici") as { ProxyAgent?: new (url: string) => unknown };
      if (undici.ProxyAgent) {
        return new undici.ProxyAgent(proxy);
      }
    } catch {
      return undefined;
    }

    return undefined;
  }
}

function safeJsonParse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseJsonBody(text: string): any {
  if (!text) {
    return {};
  }

  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isConnectionError(error: any): boolean {
  return error instanceof TypeError || error?.name === "TimeoutError" || ["ECONNRESET", "ETIMEDOUT"].includes(error?.code);
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) {
    return null;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(120_000, Math.round(seconds * 1000));
  }
  const date = Date.parse(header);
  if (!Number.isNaN(date)) {
    return Math.max(0, Math.min(120_000, date - Date.now()));
  }
  return null;
}
