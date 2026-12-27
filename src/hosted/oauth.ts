import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  AccessDeniedError,
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTokenError,
  ServerError
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { SessionEndedError, getAccountCountry, renewSession } from "../vinted-core/auth/vinted-oauth";
import type { AccountTokens } from "../vinted-core/auth/vinted-oauth";
import { renderSignInPage } from "./sign-in-page";

const crypto = require("node:crypto");
const { Buffer } = require("node:buffer");

const CODE_LIFETIME_MS = 60_000;
/** Apps get a new token this long before Vinted's own runs out. */
const EXPIRY_MARGIN_SECONDS = 60;
const MAX_REDIRECT_URIS_LENGTH = 2000;

type Kind = "client" | "access" | "refresh";

export interface VintedAccount {
  accessToken: string;
  country: string;
}

interface PendingCode {
  tokens: AccountTokens;
  country: string;
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  expiresAt: number;
}

/**
 * The OAuth sign-in that MCP apps already know how to do, used to let every app
 * bring its own user's Vinted session.
 *
 * Nothing is stored. The tokens an app receives contain its user's Vinted
 * session, encrypted with this server's key, and the app sends them back with
 * each request. Client ids work the same way. So a restart signs nobody out,
 * and changing the key signs everybody out.
 */
export class VintedSignIn implements OAuthServerProvider {
  private readonly key: unknown;
  private readonly codes = new Map<string, PendingCode>();

  constructor(secret: string) {
    this.key = crypto.createHash("sha256").update(secret).digest();
  }

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: (clientId) => {
      const client = this.open("client", clientId);
      return client && { client_id: clientId, redirect_uris: client.redirectUris, token_endpoint_auth_method: "none" };
    },

    registerClient: (client) => {
      const redirectUris = client.redirect_uris;
      if (!redirectUris.length || !redirectUris.every(isSafeRedirect)) {
        throw new InvalidClientMetadataError("redirect_uris must use https, http on localhost, or the app's own scheme.");
      }
      if (JSON.stringify(redirectUris).length > MAX_REDIRECT_URIS_LENGTH) {
        throw new InvalidClientMetadataError("redirect_uris are too long.");
      }
      return {
        ...client,
        client_id: this.seal("client", { redirectUris }),
        token_endpoint_auth_method: "none",
        client_secret: undefined,
        client_secret_expires_at: undefined
      };
    }
  };

  /** Called for GET /authorize, which shows the page, and for the POST that the page sends. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: any): Promise<void> {
    const form = res.req.method === "POST" ? res.req.body : {};
    if (form.cancel) {
      throw new AccessDeniedError("The user cancelled the sign-in.");
    }

    const app = describeApp(params.redirectUri);
    const showPage = (status: number, problem?: string) => {
      const fields: Record<string, string> = {
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: params.redirectUri,
        code_challenge: params.codeChallenge,
        code_challenge_method: "S256",
        ...(params.state ? { state: params.state } : {}),
        ...(params.scopes?.length ? { scope: params.scopes.join(" ") } : {}),
        ...(params.resource ? { resource: params.resource.href } : {})
      };
      res
        .status(status)
        // No form-action here: Chrome would also apply it to the redirect back to the app.
        .set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'")
        .set("Referrer-Policy", "no-referrer")
        .type("html")
        .send(renderSignInPage({ app, fields, problem }));
    };

    if (form.cookie === undefined) {
      showPage(200);
      return;
    }

    const refreshToken = findRefreshToken(String(form.cookie));
    if (!refreshToken) {
      showPage(400, "That is not the cookie's value. It is one long text with two dots in it and no spaces.");
      return;
    }

    let tokens: AccountTokens;
    let country: string;
    try {
      tokens = await renewSession(refreshToken);
      country = await getAccountCountry(tokens.accessToken);
    } catch (error: any) {
      console.warn(`[vinted-mcp] Sign-in for ${app} failed: ${error?.message || error}`);
      if (error instanceof SessionEndedError) {
        showPage(400, "Vinted doesn't accept this as a signed-in session. Sign in to Vinted, then copy refresh_token_web again.");
      } else {
        showPage(502, "Vinted refused to answer just now, which says nothing about your cookie. Paste it again and press Connect.");
      }
      return;
    }

    const now = Date.now();
    for (const [code, pending] of this.codes) {
      if (pending.expiresAt <= now) {
        this.codes.delete(code);
      }
    }
    const code = crypto.randomBytes(32).toString("base64url");
    this.codes.set(code, {
      tokens,
      country,
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      expiresAt: now + CODE_LIFETIME_MS
    });
    console.error(`[vinted-mcp] Connected a Vinted account for ${app}`);

    const target = new URL(params.redirectUri);
    target.searchParams.set("code", code);
    if (params.state) {
      target.searchParams.set("state", params.state);
    }
    res.redirect(302, target.href);
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.findCode(client, code).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string
  ): Promise<OAuthTokens> {
    const pending = this.findCode(client, code);
    this.codes.delete(code);
    if (redirectUri !== undefined && redirectUri !== pending.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the sign-in.");
    }
    return this.issueTokens(client, pending.tokens, pending.country);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const grant = this.open("refresh", refreshToken);
    if (!grant || grant.client !== fingerprint(client.client_id)) {
      throw new InvalidGrantError("Sign in again.");
    }

    try {
      return this.issueTokens(client, await renewSession(grant.refreshToken), grant.country);
    } catch (error: any) {
      console.warn(`[vinted-mcp] Renewing a session failed: ${error?.message || error}`);
      if (error instanceof SessionEndedError) {
        throw new InvalidGrantError("The Vinted session has ended. Sign in again.");
      }
      // Not invalid_grant: that would make the app throw away a session that still works.
      throw new ServerError("Vinted refused to answer just now. Try again.");
    }
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const account = this.openAccount(token);
    if (!account) {
      throw new InvalidTokenError("Sign in again.");
    }
    return { token, clientId: "", scopes: [], extra: { ...account } };
  }

  /** The Vinted session inside an access token, or undefined if the token is not valid (any more). */
  openAccount(token: string): VintedAccount | undefined {
    const grant = this.open("access", token);
    return grant && grant.expiresAt > Date.now() ? { accessToken: grant.accessToken, country: grant.country } : undefined;
  }

  private findCode(client: OAuthClientInformationFull, code: string): PendingCode {
    const pending = this.codes.get(code);
    if (!pending || pending.expiresAt <= Date.now() || pending.clientId !== client.client_id) {
      throw new InvalidGrantError("The code has expired or was used already. Connect again.");
    }
    return pending;
  }

  private issueTokens(client: OAuthClientInformationFull, tokens: AccountTokens, country: string): OAuthTokens {
    const lifetime = Math.max(tokens.expiresInSeconds - EXPIRY_MARGIN_SECONDS, EXPIRY_MARGIN_SECONDS);
    return {
      access_token: this.seal("access", {
        accessToken: tokens.accessToken,
        country,
        expiresAt: Date.now() + lifetime * 1000
      }),
      token_type: "Bearer",
      expires_in: lifetime,
      refresh_token: this.seal("refresh", {
        refreshToken: tokens.refreshToken,
        country,
        client: fingerprint(client.client_id)
      })
    };
  }

  /** AES-256-GCM. The kind is authenticated too, so one kind of token can't pass for another. */
  private seal(kind: Kind, value: unknown): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv, { authTagLength: 16 }).setAAD(Buffer.from(kind));
    const sealed = [iv, cipher.update(JSON.stringify(value), "utf8"), cipher.final(), cipher.getAuthTag()];
    return Buffer.concat(sealed).toString("base64url");
  }

  private open(kind: Kind, sealed: string): any {
    try {
      const bytes = Buffer.from(sealed, "base64url");
      const decipher = crypto
        .createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12), { authTagLength: 16 })
        .setAAD(Buffer.from(kind))
        .setAuthTag(bytes.subarray(-16));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8"));
    } catch {
      return undefined;
    }
  }
}

/** The SDK has already refused javascript:, data: and vbscript:. */
function isSafeRedirect(redirectUri: string): boolean {
  const { protocol, hostname } = new URL(redirectUri);
  return protocol !== "http:" || ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

function describeApp(redirectUri: string): string {
  const { protocol, host } = new URL(redirectUri);
  if (protocol === "https:") {
    return host;
  }
  return protocol === "http:" ? `an app on this computer (${host})` : `the app that opens ${protocol} links`;
}

/** Accepts the bare value as well as a whole Cookie header. */
function findRefreshToken(input: string): string | undefined {
  const jwt = "[\\w-]+\\.[\\w-]+\\.[\\w-]+";
  const match =
    input.match(new RegExp(`refresh_token_web["'\\s:=]+(${jwt})`)) || input.match(new RegExp(`^["'\\s]*(${jwt})["'\\s]*$`));
  return match?.[1];
}

function fingerprint(clientId: string): string {
  return crypto.createHash("sha256").update(clientId).digest("base64url");
}
