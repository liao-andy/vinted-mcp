// The public server, used through the MCP SDK's own client and a simulated Vinted.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { after, before, beforeEach, test } = require("node:test");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { UnauthorizedError } = require("@modelcontextprotocol/sdk/client/auth.js");
const { startServer } = require("../dist-ts/index.js");
const { startHostedServer } = require("../dist-ts/hosted/server.js");
const { VintedSignIn } = require("../dist-ts/hosted/oauth.js");

const PORT = 34117;
const ORIGIN = `http://localhost:${PORT}`;
const MCP_URL = new URL(`${ORIGIN}/mcp`);
const SECRET = "a-secret-that-is-only-used-in-tests-0123456789";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const ANNA = "anna.refresh.1";
const BOB = "bob.refresh.1";

const realFetch = globalThis.fetch;
let vinted;

/** Two members and any number of visitors. Tokens look like name.kind.generation */
function resetVinted() {
  vinted = {
    likes: { anna: new Set(), bob: new Set([42]) },
    signedOut: new Set(),
    down: false,
    refuseLikes: false,
    /** User agents that get a challenge, whatever they ask. */
    challenged: new Set(),
    expiresIn: 7200,
    requests: []
  };
}

function answerAsVinted(url, init) {
  const cookie = init.headers?.Cookie || "";
  const user = cookie.match(/access_token_web=(\w+)\.access\.\d+/)?.[1];
  const signedIn = user && user in vinted.likes && !vinted.signedOut.has(user);
  vinted.requests.push({ path: url.pathname, host: url.hostname, user });

  const agent = init.headers["User-Agent"];
  vinted.agent = agent;
  if (vinted.challenged.has(agent)) {
    return new Response("Just a moment...", { status: 403, headers: { "cf-mitigated": "challenge" } });
  }
  if (vinted.down) {
    return new Response("<html>Just a moment...</html>", { status: 403 });
  }
  if (url.pathname === "/") {
    return new Response("<html></html>", { headers: { "set-cookie": "access_token_web=visitor.access.1; Path=/" } });
  }
  if (url.pathname === "/oauth/token") {
    const body = JSON.parse(init.body);
    if (body.grant_type === "client_credentials") {
      return Response.json({ access_token: "visitor.access.1", expires_in: 7200, scope: "public" });
    }
    const [name, kind, generation] = body.refresh_token.split(".");
    if (body.client_id !== "web" || kind !== "refresh" || vinted.signedOut.has(name)) {
      return Response.json({ error: "invalid_grant" }, { status: 401 });
    }
    const next = Number(generation) + 1;
    return Response.json({
      access_token: `${name}.access.${next}`,
      refresh_token: `${name}.refresh.${next}`,
      expires_in: vinted.expiresIn
    });
  }
  if (url.pathname === "/api/v2/users/current") {
    return signedIn
      ? Response.json({ user: { id: 1, login: user, email: `${user}@example.com`, country_code: "NL" } })
      : Response.json({ code: 106, message_code: "access_denied" }, { status: 403 });
  }
  if (url.pathname === "/svc-catalogue/items") {
    return Response.json({ items: [{ id: 42, title: "Lamp", price: { amount: "5.0", currency_code: "EUR" } }] });
  }
  if (url.pathname === "/items/42") {
    const liked = signedIn && vinted.likes[user].has(42);
    // The seller's is_favourite comes first here, and must not be mistaken for the item's.
    const state = `{"isLoggedIn":${Boolean(signedIn)},"seller":{"is_favourite":true,"item_id":"42"},"data":{"favourite_count":3,"is_favourite":${liked},"item_id":"42"}}`;
    return new Response(
      `<script type="application/ld+json">{"name":"Lamp"}</script><script>push("${state.replaceAll('"', '\\"')}")</script>`
    );
  }
  if (url.pathname === "/api/v2/user_favourites/toggle") {
    if (vinted.refuseLikes) {
      return new Response("<html>Just a moment...</html>", { status: 403 });
    }
    if (!signedIn || !init.headers["X-CSRF-Token"]) {
      return Response.json({ code: 21, message_code: "user_login_required" }, { status: 400 });
    }
    const [id] = JSON.parse(init.body).user_favourites;
    const likes = vinted.likes[user];
    likes.has(id) ? likes.delete(id) : likes.add(id);
    return Response.json({ code: 0 });
  }
  return new Response("not found", { status: 404 });
}

before(async () => {
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.hostname.includes("vinted.") ? answerAsVinted(url, init) : realFetch(input, init);
  };
  Object.assign(process.env, {
    VINTED_MCP_TRANSPORT: "http",
    VINTED_MCP_PUBLIC_URL: ORIGIN,
    VINTED_MCP_SECRET: SECRET,
    VINTED_MCP_PORT: String(PORT),
    VINTED_REQUEST_DELAY_MS: "1",
    // The owner's own session, which a public server must never use.
    VINTED_AUTH_MODE: "env",
    VINTED_AUTH_COOKIES: "access_token_web=anna.access.1"
  });
  resetVinted();
  await startServer();
});

beforeEach(resetVinted);

after(() => {
  // The server has no other way to stop in-process than the signals it listens to.
  setImmediate(() => process.exit());
});

/** Stands in for an app such as Claude: keeps its tokens, and "opens" the sign-in page. */
class App {
  constructor() {
    this.redirectUrl = CALLBACK;
    this.clientMetadata = {
      client_name: "Test app",
      redirect_uris: [CALLBACK],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    };
  }
  clientInformation() { return this.registration; }
  saveClientInformation(registration) { this.registration = registration; }
  tokens() { return this.saved; }
  saveTokens(tokens) { this.saved = tokens; }
  codeVerifier() { return this.verifier; }
  saveCodeVerifier(verifier) { this.verifier = verifier; }
  state() { return "state-123"; }
  redirectToAuthorization(url) { this.signInUrl = url; }
  invalidateCredentials() { this.saved = undefined; }

  async connect() {
    this.transport = new StreamableHTTPClientTransport(MCP_URL, { authProvider: this });
    this.client = new Client({ name: "test", version: "1" });
    await this.client.connect(this.transport);
  }

  async call(name, args) {
    const result = await this.client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    return result.isError ? { error: text } : JSON.parse(text);
  }

  /** Fills in the page the way a browser would, and returns the response. */
  async submit(form) {
    const page = await (await realFetch(this.signInUrl)).text();
    const fields = [...page.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(([, name, value]) => [
      name,
      value.replaceAll("&amp;", "&")
    ]);
    return realFetch(`${ORIGIN}/authorize`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams([...fields, ...Object.entries(form)])
    });
  }

  async signIn(cookie) {
    await assert.rejects(() => this.call("like_item", { itemId: 42 }), UnauthorizedError);
    const response = await this.submit({ cookie });
    assert.equal(response.status, 302, await response.text());
    const target = new URL(response.headers.get("location"));
    assert.equal(target.origin + target.pathname, CALLBACK);
    assert.equal(target.searchParams.get("state"), "state-123");
    this.code = target.searchParams.get("code");
    await this.transport.finishAuth(this.code);
  }
}

async function newApp() {
  const app = new App();
  await app.connect();
  return app;
}

const post = (body, headers = {}) =>
  realFetch(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
const likeRequest = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "like_item", arguments: { itemId: 42 } } };
const tokenRequest = (fields) =>
  realFetch(`${ORIGIN}/token`, { method: "POST", body: new URLSearchParams(fields) });

test("lookups work without a sign-in, one request after another, and never as the owner", async () => {
  const app = await newApp();
  for (let i = 0; i < 3; i++) {
    const { items } = await app.call("search_items", { query: "lamp", country: "nl" });
    assert.equal(items[0].title, "Lamp");
  }
  assert.equal(app.signInUrl, undefined);
  assert.deepEqual([...new Set(vinted.requests.map(({ user }) => user))].sort(), [undefined, "visitor"].sort());
});

test("a like asks for a sign-in, then acts as the user who signed in", async () => {
  const app = await newApp();
  await app.signIn(ANNA);

  const liked = await app.call("like_item", { itemId: 42, country: "fr" });
  assert.deepEqual([liked.liked, liked.changed, liked.title], [true, true, "Lamp"]);
  assert.deepEqual([...vinted.likes.anna], [42]);
  assert.equal(vinted.requests.at(-1).host, "www.vinted.nl", "stays on the user's own site");

  // The endpoint is a toggle, so asking twice must not undo it.
  assert.equal((await app.call("like_item", { itemId: 42 })).changed, false);
  assert.deepEqual([...vinted.likes.anna], [42]);

  assert.equal((await app.call("like_item", { itemId: 42, unlike: true })).liked, false);
  assert.deepEqual([...vinted.likes.anna], []);
});

test("every app acts for its own user, and lookups stay anonymous", async () => {
  const [anna, bob] = [await newApp(), await newApp()];
  await anna.signIn(ANNA);
  await bob.signIn(`anon_id=x; access_token_web=bob.access.1; refresh_token_web=${BOB}; v_uid=2`);

  await Promise.all([anna.call("like_item", { itemId: 42 }), bob.call("like_item", { itemId: 42, unlike: true })]);
  assert.deepEqual([[...vinted.likes.anna], [...vinted.likes.bob]], [[42], []]);

  vinted.requests = [];
  await anna.call("search_items", { query: "lamp" });
  assert.ok(vinted.requests.every(({ user }) => user !== "anna"));
});

test("the page explains what went wrong and gives no access", async () => {
  const app = await newApp();
  await assert.rejects(() => app.call("like_item", { itemId: 42 }), UnauthorizedError);

  const page = await realFetch(app.signInUrl);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(await page.text(), /<strong>claude\.ai<\/strong>/);

  const attempt = async (cookie) => {
    const response = await app.submit({ cookie });
    return [response.status, (await response.text()).match(/role="alert">([^<]+)/)?.[1]];
  };
  assert.deepEqual((await attempt("hello"))[0], 400);
  assert.match((await attempt("visitor.refresh.1"))[1], /signed-in session/);
  assert.match((await attempt("anna.access.1"))[1], /signed-in session/);
  vinted.down = true;
  assert.deepEqual((await attempt(ANNA))[0], 502);

  const cancelled = await app.submit({ cancel: "1" });
  assert.equal(new URL(cancelled.headers.get("location")).searchParams.get("error"), "access_denied");
});

test("an expired token is renewed without asking the user", async () => {
  vinted.expiresIn = 61;
  const app = await newApp();
  await app.signIn(ANNA);
  const first = app.saved.access_token;
  assert.equal(app.saved.expires_in, 60);

  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try {
    assert.equal((await app.call("like_item", { itemId: 42 })).liked, true);
  } finally {
    Date.now = realNow;
  }
  assert.notEqual(app.saved.access_token, first);
});

test("a challenged browser identity stops nothing: not the sign-in, the like or the renewal", async () => {
  const app = await newApp();
  const challengeCurrent = () => vinted.challenged.add(vinted.agent);

  await app.call("search_items", { query: "lamp" });
  challengeCurrent();
  await app.signIn(ANNA);
  challengeCurrent();
  assert.equal((await app.call("like_item", { itemId: 42 })).liked, true);
  challengeCurrent();
  assert.equal((await app.call("search_items", { query: "lamp" })).items.length, 1);
  challengeCurrent();
  const renewal = await tokenRequest({
    grant_type: "refresh_token",
    refresh_token: app.saved.refresh_token,
    client_id: app.registration.client_id
  });
  assert.equal(renewal.status, 200);
  assert.equal(vinted.challenged.size, 4);
});

test("signing out at Vinted ends the connection, and the app can sign in again", async () => {
  const app = await newApp();
  await app.signIn(ANNA);
  vinted.signedOut.add("anna");

  assert.equal((await app.call("search_items", { query: "lamp" })).items.length, 1, "lookups keep working");
  app.signInUrl = undefined;
  await assert.rejects(() => app.call("like_item", { itemId: 42 }), UnauthorizedError);
  assert.ok(app.signInUrl, "a new sign-in was started");
});

test("when Vinted is unreachable, the session is kept", async () => {
  const app = await newApp();
  await app.signIn(ANNA);
  vinted.down = true;

  const renewal = await tokenRequest({
    grant_type: "refresh_token",
    refresh_token: app.saved.refresh_token,
    client_id: app.registration.client_id
  });
  assert.equal(renewal.status, 500);
  assert.equal((await renewal.json()).error, "server_error");
  assert.match((await app.call("like_item", { itemId: 42 })).error, /refused to show item 42/);

  vinted.down = false;
  vinted.refuseLikes = true;
  const { error } = await app.call("like_item", { itemId: 42 });
  assert.match(error, /API error: 403/);
  assert.doesNotMatch(error, /[Ss]ign in/, "a refused request is not a dead session");
});

test("tokens hide the session and can't be forged, swapped, or used by another app", async () => {
  const [app, other] = [await newApp(), await newApp()];
  await app.signIn(ANNA);
  await other.signIn(BOB);
  const { access_token: access, refresh_token: refresh } = app.saved;

  for (const token of [access, refresh, app.registration.client_id]) {
    assert.doesNotMatch(Buffer.from(token, "base64url").toString("latin1"), /anna|refresh|claude/);
  }

  assert.equal(new VintedSignIn(SECRET).openAccount(access).country, "nl", "a restart signs nobody out");

  const forged = new VintedSignIn("another-secret-another-secret-another").issueTokens(
    { client_id: "x" },
    { accessToken: "anna.access.2", refreshToken: ANNA, expiresInSeconds: 7200 },
    "nl"
  );
  const flipped = access.slice(0, 40) + (access[40] === "A" ? "B" : "A") + access.slice(41);
  for (const token of ["", "x", refresh, forged.access_token, flipped, "anna.access.2"]) {
    const response = await post(likeRequest, { authorization: `Bearer ${token}` });
    assert.equal(response.status, 401, token.slice(0, 20));
    assert.match(response.headers.get("www-authenticate"), /resource_metadata="http:\/\/localhost:34117\/\.well-known\/oauth-protected-resource\/mcp"/);
  }

  const stolen = await tokenRequest({ grant_type: "refresh_token", refresh_token: refresh, client_id: other.registration.client_id });
  assert.equal((await stolen.json()).error, "invalid_grant");
  const swapped = await tokenRequest({ grant_type: "refresh_token", refresh_token: access, client_id: app.registration.client_id });
  assert.equal((await swapped.json()).error, "invalid_grant");
  assert.deepEqual([...vinted.likes.anna], []);
});

test("a code works once, for the app it was made for, with the right verifier", async () => {
  const app = await newApp();
  await app.signIn(ANNA);
  const reuse = await tokenRequest({
    grant_type: "authorization_code",
    code: app.code,
    code_verifier: app.verifier,
    client_id: app.registration.client_id,
    redirect_uri: CALLBACK
  });
  assert.equal((await reuse.json()).error, "invalid_grant");

  const other = await newApp();
  await assert.rejects(() => other.call("like_item", { itemId: 42 }), UnauthorizedError);
  const code = new URL((await other.submit({ cookie: ANNA })).headers.get("location")).searchParams.get("code");
  const redeem = (fields) =>
    tokenRequest({ grant_type: "authorization_code", code, code_verifier: other.verifier, client_id: other.registration.client_id, redirect_uri: CALLBACK, ...fields });
  assert.equal((await (await redeem({ client_id: app.registration.client_id })).json()).error, "invalid_grant");
  assert.equal((await (await redeem({ code_verifier: "wrong".repeat(10) })).json()).error, "invalid_grant");
  assert.equal((await redeem({})).status, 200);
});

test("apps can only register and use safe return addresses", async () => {
  const register = async (...redirect_uris) =>
    (await realFetch(`${ORIGIN}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris })
    })).json();

  for (const uri of ["http://evil.example/cb", "javascript:alert(1)", `https://a.example/${"x".repeat(2100)}`]) {
    assert.equal((await register(uri)).error, "invalid_client_metadata", uri.slice(0, 40));
  }
  assert.equal((await register()).error, "invalid_client_metadata");
  const { client_id, client_secret } = await register("http://localhost/callback");
  assert.equal(client_secret, undefined);

  const authorize = (redirect_uri) =>
    realFetch(`${ORIGIN}/authorize?${new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri,
      code_challenge: createHash("sha256").update("v").digest("base64url"),
      code_challenge_method: "S256"
    })}`, { redirect: "manual" });
  assert.match(await (await authorize("http://localhost:3118/callback")).text(), /an app on this computer \(localhost:3118\)/);
  assert.equal((await authorize("https://evil.example/callback")).status, 400);
});

test("handles unusual requests like an HTTP server should", async () => {
  assert.equal((await realFetch(MCP_URL)).status, 405);
  assert.equal((await post("{not json")).status, 400);
  assert.equal((await post([likeRequest])).status, 401, "also inside a batch");
  assert.equal((await realFetch(`${ORIGIN}/somewhere-else`)).status, 404);

  const { request } = require("node:http");
  const status = await new Promise((resolve) =>
    request({ port: PORT, host: "localhost", path: "/mcp", method: "POST", headers: { host: "evil.example" } }, (res) =>
      resolve(res.statusCode)
    ).end()
  );
  assert.equal(status, 403, "refuses other host names");
});

test("refuses to start without a proper address and secret", async () => {
  const start = (publicUrl, secret) => startHostedServer({ publicUrl, secret, host: "127.0.0.1", port: 0, path: "/mcp" });
  await assert.rejects(() => start("https://vinted-mcp.example.com", undefined), /VINTED_MCP_SECRET/);
  await assert.rejects(() => start("https://vinted-mcp.example.com", "short"), /VINTED_MCP_SECRET/);
  await assert.rejects(() => start("http://vinted-mcp.example.com", SECRET), /must look like/);
  await assert.rejects(() => start("https://vinted-mcp.example.com/mcp", SECRET), /must look like/);
});
