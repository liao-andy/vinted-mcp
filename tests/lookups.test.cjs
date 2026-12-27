const assert = require("node:assert/strict");
const { afterEach, test } = require("node:test");

const { VintedAPIClient } = require("../dist-ts/vinted-core/api/client.js");
const { RateLimiter } = require("../dist-ts/vinted-core/api/rate-limiter.js");
const { VINTED_COUNTRIES } = require("../dist-ts/vinted-core/models/country.js");
const { handleComparePrices } = require("../dist-ts/tools/compare-prices.js");
const { handleGetSeller } = require("../dist-ts/tools/get-seller.js");

const realFetch = globalThis.fetch;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers instead of the network. Each search result costs 100 in the country's own currency. */
function stubVinted({ onSearch = () => {}, onSession = () => {}, tokenStatus = 200, wardrobeStatus = 200 } = {}) {
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === "www.ecb.europa.eu") {
      return new Response("<Cube currency='PLN' rate='4.0'/><Cube currency='GBP' rate='0.8'/>");
    }
    if (url.pathname === "/oauth/token") {
      onSession(JSON.parse(init.body));
      return Response.json({ access_token: "visitor" }, { status: tokenStatus });
    }
    if (url.pathname === "/") {
      return new Response("<html></html>", { headers: { "set-cookie": "access_token_web=visitor-of-the-home-page; Path=/" } });
    }
    if (url.pathname === "/svc-catalogue/items") {
      onSearch(url, init);
      const { currency } = Object.values(VINTED_COUNTRIES).find(({ locale }) => locale === init.headers.Locale);
      return Response.json({ items: [{ id: 1, title: "Item", price: { amount: "100.0", currency_code: currency } }] });
    }
    if (url.pathname.includes("/wardrobe/")) {
      return Response.json({ items: [] }, { status: wardrobeStatus, headers: { "retry-after": "0" } });
    }
    if (url.pathname.includes("/user_feedbacks")) {
      return Response.json({ user_feedbacks: [] });
    }
    return Response.json({ user: { id: 7, login: "seller", item_count: 3 } });
  };
}

const newClient = (options) => new VintedAPIClient({ authMode: "anonymous", requestDelayMs: 1, jitterMs: 1, ...options });

test("asks for each country's own catalogue", async () => {
  const locales = [];
  stubVinted({ onSearch: (_url, init) => locales.push(init.headers.Locale) });

  const client = newClient();
  await client.searchItems({ query: "lamp", country: "nl" });
  await client.searchItems({ query: "lamp", country: "uk" });

  assert.deepEqual(locales, ["nl-NL", "en-GB"]);
});

test("compares prices in euros", async () => {
  stubVinted();
  const result = JSON.parse(await handleComparePrices(newClient(), { query: "lamp", countries: ["fr", "pl", "uk", "fr"] }));

  assert.deepEqual(
    result.countries.map(({ country, avgPrice, avgPriceInEuro }) => [country, avgPrice, avgPriceInEuro]),
    [
      ["fr", "100 EUR", undefined],
      ["pl", "100 PLN", "25 EUR"],
      ["uk", "100 GBP", "125 EUR"]
    ]
  );
  assert.equal(result.summary.bestBuyCountry, "pl");
  assert.equal(result.summary.bestSellCountry, "uk");
});

test("says so when a seller's listings could not be read", async () => {
  stubVinted({ wardrobeStatus: 500 });
  const failed = JSON.parse(await handleGetSeller(newClient(), { sellerId: 7, country: "nl" }));
  assert.match(failed.recentItems, /did not return/);

  stubVinted();
  const empty = JSON.parse(await handleGetSeller(newClient(), { sellerId: 7, country: "nl" }));
  assert.deepEqual(empty.recentItems, []);
});

test("one visitor session serves every country", async () => {
  const sessions = [];
  const cookies = [];
  stubVinted({ onSession: (request) => sessions.push(request.grant_type), onSearch: (_url, init) => cookies.push(init.headers.Cookie) });

  await newClient().comparePrices("lamp", ["nl", "fr", "uk", "pl"]);
  assert.deepEqual(sessions, ["client_credentials"]);
  assert.deepEqual([...new Set(cookies)], ["access_token_web=visitor"]);
});

test("falls back to the home page when there is no visitor token to be had", async () => {
  const cookies = [];
  stubVinted({ tokenStatus: 500, onSearch: (_url, init) => cookies.push(init.headers.Cookie) });
  const answer = globalThis.fetch;
  globalThis.fetch = async (input, init) =>
    new URL(input).pathname === "/oauth/token" ? new Response("", { status: 500 }) : answer(input, init);

  await newClient().searchItems({ query: "lamp", country: "nl" });
  assert.deepEqual(cookies, ["access_token_web=visitor-of-the-home-page"]);
});

test("an anonymous client ignores the owner's cookies", async () => {
  const cookies = [];
  stubVinted({ onSearch: (_url, init) => cookies.push(init.headers.Cookie) });
  process.env.VINTED_AUTH_COOKIES = "access_token_web=owner";
  try {
    await newClient().searchItems({ query: "lamp", country: "nl" });
  } finally {
    delete process.env.VINTED_AUTH_COOKIES;
  }
  assert.deepEqual(cookies, ["access_token_web=visitor"]);
});

/** Lets the first answers to some requests be something else than what Vinted would say. */
function interrupt(matches, ...answers) {
  const answer = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (input, init = {}) => {
    if (!matches(new URL(input).pathname)) {
      return answer(input, init);
    }
    seen.push(init.headers["User-Agent"]);
    const next = answers.shift();
    if (next instanceof Error) {
      throw next;
    }
    return next ?? answer(input, init);
  };
  return seen;
}
const challenge = () => new Response("Just a moment...", { status: 403, headers: { "cf-mitigated": "challenge" } });
const tooMany = () => new Response("You are rate limited", { status: 429, headers: { "retry-after": "0" } });
const isSearch = (path) => path === "/svc-catalogue/items";

test("switches to another browser identity when Vinted challenges one, and keeps it", async () => {
  stubVinted();
  const client = newClient({ maxRetries: 0 });
  const agents = interrupt(isSearch, undefined, challenge());

  await client.searchItems({ query: "lamp", country: "nl" });
  await client.searchItems({ query: "lamp", country: "nl" });
  await client.searchItems({ query: "lamp", country: "nl" });

  const [first, challenged, second, third] = agents;
  assert.equal(challenged, first, "no switching without a reason");
  assert.notEqual(second, first);
  assert.equal(third, second);
});

test("gives up on a request that every identity is challenged for", async () => {
  stubVinted();
  const agents = interrupt(isSearch, ...Array.from({ length: 9 }, challenge));
  await assert.rejects(() => newClient({ maxRetries: 0 }).searchItems({ query: "lamp", country: "nl" }), /API error: 403/);
  assert.equal(new Set(agents).size, 3);
});

test("waits and asks again when Vinted says too many requests, also for item pages", async () => {
  stubVinted();
  const searches = interrupt(isSearch, tooMany(), tooMany());
  const { items } = await newClient().searchItems({ query: "lamp", country: "nl" });
  assert.equal(items.length, 1);
  assert.equal(searches.length, 3);

  const page = '<script type="application/ld+json">{"name":"Lamp"}</script>';
  const pages = interrupt((path) => path === "/items/1", tooMany(), new TypeError("terminated"), new Response(page));
  const client = newClient();
  // A lost connection doesn't say how long to wait, so keep that wait out of the test.
  client.computeBackoff = () => 0;
  assert.equal((await client.getItem(1, "nl")).title, "Lamp");
  assert.equal(pages.length, 3);
});

test("a like is repeated when it was refused, but not when it may have got through", async () => {
  const page = '<script>push("{\\"favourite_count\\":3,\\"is_favourite\\":false}")</script>';
  const like = async (...answers) => {
    globalThis.fetch = async (input) => (new URL(input).pathname === "/items/1" ? new Response(page) : Response.json({}));
    const toggles = interrupt((path) => path.endsWith("/toggle"), ...answers);
    const session = { accessToken: "a", cookies: { access_token_web: "a" }, csrfToken: "c", country: "nl", expiresAt: Infinity };
    const result = await newClient({ session }).setFavourite(1, "nl", true).then(({ liked }) => liked, (error) => error.message);
    return [result, toggles.length];
  };

  assert.deepEqual(await like(), [true, 1]);
  assert.deepEqual(await like(challenge()), [true, 2]);
  assert.deepEqual(await like(tooMany()), [true, 2]);
  assert.deepEqual(await like(new TypeError("fetch failed")), ["fetch failed", 1]);
  assert.deepEqual(await like(new Response("", { status: 502 })), ["Vinted API error: 502", 1]);
});

test("stops asking for a while after repeated refusals, without hanging", async () => {
  let requests = 0;
  stubVinted();
  const answer = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (new URL(input).pathname !== "/svc-catalogue/items") {
      return answer(input, init);
    }
    requests += 1;
    return new Response("blocked", { status: 403 });
  };

  const client = newClient({ maxRetries: 0 });
  client.consecutiveFailures = 10;
  await assert.rejects(() => client.searchItems({ query: "lamp", country: "nl" }), /Try again in 5 min/);
  await assert.rejects(() => client.searchItems({ query: "lamp", country: "nl" }), /Try again in 5 min/);
  assert.equal(requests, 0);
});

test("a seller that can't be read is an error, not a nameless one without ratings", async () => {
  globalThis.fetch = async () => Response.json({ message_code: "access_denied" }, { status: 403 });
  await assert.rejects(() => newClient({ maxRetries: 0 }).getSeller(7, "nl"), /403 access_denied/);
});

test("an item that can't be read is an error, not a blank item that costs nothing", async () => {
  stubVinted();
  const answer = globalThis.fetch;
  const itemPage = (status) => async (input, init) =>
    new URL(input).pathname.startsWith("/items/")
      ? new Response("", { status, headers: { "retry-after": "0" } })
      : answer(input, init);

  globalThis.fetch = itemPage(404);
  await assert.rejects(() => newClient().getItem(1, "nl"), /no item 1/);
  globalThis.fetch = itemPage(403);
  await assert.rejects(() => newClient().getItem(1, "nl"), /refused to show item 1 just now \(403\)/);
});

test("the rate limiter spaces requests and caps how many run at once", async () => {
  const limiter = new RateLimiter({ maxConcurrency: 2, delayMs: 20, jitterMs: 1 });
  const starts = [];
  let running = 0;
  let peak = 0;
  const begin = performance.now();

  await Promise.all(
    Array.from({ length: 8 }, () =>
      limiter.execute(async () => {
        starts.push(performance.now());
        peak = Math.max(peak, ++running);
        await sleep(60);
        running -= 1;
      })
    )
  );

  assert.equal(peak, 2);
  // A busy machine can start a request late, but none may start before its turn.
  starts.forEach((start, index) => {
    assert.ok(start - begin >= index * 20, `request ${index} started after ${start - begin} ms`);
  });
});

test("the rate limiter keeps to a quota in every stretch of time", async () => {
  const limiter = new RateLimiter({ maxConcurrency: 3, maxPerWindow: 4, windowMs: 100 });
  const starts = [];
  const begin = performance.now();
  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      limiter.execute(async () => {
        // Some leave later than their turn, as item pages do when other requests are in the way.
        await sleep((index * 7) % 40);
        starts.push(performance.now() - begin);
      })
    )
  );

  assert.ok(starts[3] < 95, "the first ones don't have to wait for the window");
  starts.slice(4).forEach((start, index) => {
    assert.ok(start - starts[index] >= 100, `5 starts within ${start - starts[index]} ms`);
  });
});

test("the rate limiter does not mind when the system clock is set back", async () => {
  const limiter = new RateLimiter({ maxConcurrency: 1, delayMs: 1, maxPerWindow: 2, windowMs: 1 });
  const realNow = Date.now;
  await limiter.execute(async () => {});
  Date.now = () => realNow() - 3_600_000;
  try {
    const begin = performance.now();
    await limiter.execute(async () => {});
    assert.ok(performance.now() - begin < 1000);
  } finally {
    Date.now = realNow;
  }
});

test("a pause also holds back requests that were waiting for their turn", async () => {
  const limiter = new RateLimiter({ maxConcurrency: 2, delayMs: 20 });
  const begin = performance.now();
  await limiter.execute(async () => {});
  const second = limiter.execute(async () => performance.now() - begin);
  limiter.pause(80);
  assert.ok((await second) >= 80);
});

test("the rate limiter refuses work when the queue is full, then recovers", async () => {
  const limiter = new RateLimiter({ maxConcurrency: 1, maxQueued: 1 });
  const first = limiter.execute(() => sleep(20));
  const second = limiter.execute(async () => "second");
  await assert.rejects(() => limiter.execute(async () => "third"), /waiting already/);
  await first;
  assert.equal(await second, "second");
  assert.equal(await limiter.execute(async () => "fourth"), "fourth");
});
