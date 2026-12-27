import type { RateLimiter } from "./api/rate-limiter";

export interface AuthSession {
  accessToken: string;
  cookies: Record<string, string>;
  csrfToken: string;
  country: string;
  expiresAt: number;
  userId?: number;
  username?: string;
}

/** "anonymous" is for public servers: it never uses cookies from .env or a saved browser profile. */
export type AuthMode = "http" | "playwright" | "env" | "anonymous";

export interface VintedLimiters {
  /** Every request, item pages included. */
  requests: RateLimiter;
  /** Item pages, which have a much lower quota at Vinted. */
  itemPages: RateLimiter;
}

export interface ClientOptions {
  authMode?: AuthMode;
  /** Send every request with this signed-in session, whatever authMode says. */
  session?: AuthSession;
  /** The limiters of another client, to share them. */
  limiters?: VintedLimiters;
  maxConcurrency?: number;
  requestDelayMs?: number;
  jitterMs?: number;
  maxRetries?: number;
  proxyUrl?: string;
  proxies?: string[];
}

export interface SearchParams {
  query?: string;
  country: string;
  categoryId?: number;
  brandIds?: number[];
  sizeIds?: number[];
  priceMin?: number;
  priceMax?: number;
  condition?: Array<"new_with_tags" | "new_without_tags" | "very_good" | "good" | "satisfactory">;
  sortBy?: "relevance" | "price_low_to_high" | "price_high_to_low" | "newest_first";
  page?: number;
  perPage?: number;
}
