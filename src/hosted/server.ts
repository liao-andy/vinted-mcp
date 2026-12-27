import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { SessionEndedError, getAccountCountry } from "../vinted-core/auth/vinted-oauth";
import { likeItemTool } from "../tools/like-item";
import { VintedSignIn } from "./oauth";
import type { VintedAccount } from "./oauth";

const ACCOUNT_TOOLS = [likeItemTool.name];
const MIN_SECRET_LENGTH = 32;

export interface HostedServerOptions {
  /** The address apps use, such as https://vinted-mcp.example.com */
  publicUrl: string;
  /** Encrypts the tokens that apps hold. */
  secret: string | undefined;
  host: string;
  port: number;
  path: string;
  /** Answers one MCP request, for the signed-in account if there is one. */
  answer: (req: any, res: any, account: VintedAccount | undefined) => Promise<void>;
}

/**
 * MCP over HTTP for the open internet. Lookups need no sign-in. A tool that acts
 * for a user gets a 401 until the app sends that user's own Vinted session, which
 * makes the app show its sign-in and then try again.
 */
export async function startHostedServer(options: HostedServerOptions): Promise<() => Promise<void>> {
  const { host, port, path, answer } = options;
  const publicUrl = parsePublicUrl(options.publicUrl);
  if (!options.secret || options.secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `VINTED_MCP_PUBLIC_URL also needs VINTED_MCP_SECRET, at least ${MIN_SECRET_LENGTH} random characters. Make one with: openssl rand -hex 32`
    );
  }

  const signIn = new VintedSignIn(options.secret);
  const resourceServerUrl = new URL(path, publicUrl);
  const challenge =
    'Bearer error="invalid_token", error_description="Sign in to Vinted to use this tool", ' +
    `resource_metadata="${getOAuthProtectedResourceMetadataUrl(resourceServerUrl)}"`;

  const app: any = createMcpExpressApp({ host, allowedHosts: [publicUrl.hostname, "localhost", "127.0.0.1"] });
  // One reverse proxy in front. The SDK's rate limits then count per visitor.
  app.set("trust proxy", 1);
  app.use(
    mcpAuthRouter({
      provider: signIn,
      issuerUrl: publicUrl,
      resourceServerUrl,
      resourceName: "Vinted MCP",
      clientRegistrationOptions: { clientIdGeneration: false }
    })
  );

  app.post(path, async (req: any, res: any) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "")?.[1];
    const account = token ? signIn.openAccount(token) : undefined;

    // This has to be an HTTP 401. Apps don't start a sign-in for an error inside a tool result.
    if (callsAccountTool(req.body) && !(account && (await isSignedIn(account)))) {
      res
        .status(401)
        .set("WWW-Authenticate", challenge)
        .json({ error: "invalid_token", error_description: "Sign in to Vinted to use this tool" });
      return;
    }

    await answer(req, res, account);
  });

  // GET would open a stream for messages from the server, which has none to send.
  app.all(path, (_req: any, res: any) => {
    res.status(405).set("Allow", "POST").json(jsonRpcError(-32000, "Method not allowed"));
  });

  app.use((error: any, _req: any, res: any, next: any) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = error?.status || 500;
    if (status >= 500) {
      console.error("[vinted-mcp] Request failed:", error);
    }
    res.status(status).json(status < 500 ? jsonRpcError(-32700, "Invalid request body") : jsonRpcError(-32603, "Internal error"));
  });

  const httpServer = await new Promise<any>((resolve, reject) => {
    const listening = app.listen(port, host, (error?: Error) => (error ? reject(error) : resolve(listening)));
  });
  console.error(`[vinted-mcp] Serving ${resourceServerUrl.href} from ${host}:${httpServer.address().port}`);

  return () => new Promise<void>((resolve) => httpServer.close(() => resolve()));
}

function parsePublicUrl(value: string): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const isLocal = url?.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !isLocal) || url.href !== `${url.origin}/`) {
    throw new Error(`VINTED_MCP_PUBLIC_URL must look like https://vinted-mcp.example.com, without a path. It is: ${value}`);
  }
  return url;
}

function callsAccountTool(body: any): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((message) => message?.method === "tools/call" && ACCOUNT_TOOLS.includes(message.params?.name));
}

const runningChecks = new Map<string, Promise<boolean>>();

/** The user may have signed out at Vinted since. Likes that arrive together share one check. */
function isSignedIn({ accessToken }: VintedAccount): Promise<boolean> {
  let check = runningChecks.get(accessToken);
  if (!check) {
    check = getAccountCountry(accessToken)
      .then(
        () => true,
        // If Vinted can't be asked, let the tool report what is wrong.
        (error) => !(error instanceof SessionEndedError)
      )
      .finally(() => runningChecks.delete(accessToken));
    runningChecks.set(accessToken, check);
  }
  return check;
}

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}
