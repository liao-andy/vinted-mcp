import { VINTED_COUNTRIES, getBaseUrl } from "../models/country";
import type { AuthSession } from "../types";
import { fetchAsBrowser, getBrowserHeaders } from "./utils";

// Accounts work on every Vinted site, so any site can renew or check a session.
const BASE_URL = getBaseUrl("fr");
const TIMEOUT_MS = 8000;

/** Vinted's website sends this same value for everyone. It is written out in its scripts. */
const WEB_CSRF_TOKEN = "75f6c9fa-dc8e-4e52-a000-e09dd4084b3e";

export interface AccountTokens {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

/** The session is over, or never belonged to a signed-in user. Trying again won't help. */
export class SessionEndedError extends Error {}

/** What a visitor who is not signed in gets. Works on every Vinted site. */
export async function getVisitorToken(dispatcher?: unknown): Promise<string> {
  const { status, data } = await askForTokens({ grant_type: "client_credentials", scope: "public" }, dispatcher);
  if (!data?.access_token) {
    throw new Error(`Vinted answered ${status} instead of a visitor token.`);
  }
  return data.access_token;
}

/** Trades a refresh_token_web cookie for new tokens, as the browser does when they run out. */
export async function renewSession(refreshToken: string): Promise<AccountTokens> {
  const { status, data } = await askForTokens({ grant_type: "refresh_token", refresh_token: refreshToken });

  if (data?.error === "invalid_grant") {
    throw new SessionEndedError("Vinted does not accept this session.");
  }
  if (!data?.access_token || !data.refresh_token) {
    throw new Error(`Vinted answered ${status} instead of renewing the session.`);
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresInSeconds: data.expires_in || 3600
  };
}

/** The country of the account that is signed in with this token. */
export async function getAccountCountry(accessToken: string): Promise<string> {
  const { status, data } = await callVinted("/api/v2/users/current", {
    headers: { Cookie: `access_token_web=${accessToken}` }
  });

  if (data?.user?.id) {
    const country = String(data.user.country_code).toLowerCase();
    return VINTED_COUNTRIES[country] ? country : "fr";
  }
  // Visitors have a session too, and get a 403 here. A 403 without JSON is
  // Cloudflare's, which says nothing about the session.
  if (data && (status === 401 || status === 403)) {
    throw new SessionEndedError("This Vinted session is not signed in.");
  }
  throw new Error(`Vinted answered ${status} when asked which account is signed in.`);
}

export function createAccountSession(accessToken: string, country: string): AuthSession {
  return {
    accessToken,
    cookies: { access_token_web: accessToken },
    csrfToken: WEB_CSRF_TOKEN,
    country,
    expiresAt: Number.POSITIVE_INFINITY
  };
}

function askForTokens(request: Record<string, string>, dispatcher?: unknown) {
  return callVinted("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: "web", ...request }),
    ...(dispatcher ? { dispatcher } : {})
  });
}

async function callVinted(path: string, init: RequestInit): Promise<{ status: number; data: any }> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetchAsBrowser((userAgent) =>
    fetch(`${BASE_URL}${path}`, {
      ...init,
      headers: { ...getBrowserHeaders(userAgent), ...(init.headers as Record<string, string>) },
      signal
    })
  );
  return { status: response.status, data: await response.json().catch(() => null) };
}
