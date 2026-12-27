const SOURCE_URL = "https://github.com/liao-andy/vinted-mcp";

export interface SignInPage {
  /** Who gets the access: the only thing known for sure about an app is where it returns to. */
  app: string;
  /** The OAuth request, sent along again with the form. */
  fields: Record<string, string>;
  problem?: string;
}

export function renderSignInPage({ app, fields, problem }: SignInPage): string {
  const hidden = Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect your Vinted account</title>
<style>
  :root { color-scheme: light dark; --edge: #8888; --accent: #007782; --on-accent: #fff; --bad: #b00020; }
  @media (prefers-color-scheme: dark) { :root { --accent: #5cc4cd; --on-accent: #111; --bad: #ff8a9a; } }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 2rem auto; padding: 0 1rem; }
  h1 { font-size: 1.5rem; line-height: 1.25; }
  li { margin-bottom: .4rem; }
  code { font-size: .95em; overflow-wrap: anywhere; }
  label { display: block; font-weight: 600; margin-top: 1rem; }
  textarea { width: 100%; box-sizing: border-box; font: .85rem/1.4 ui-monospace, monospace; padding: .6rem; margin: .3rem 0 1rem; border: 1px solid var(--edge); border-radius: .4rem; }
  button { font: inherit; padding: .6rem 1.2rem; border-radius: .4rem; border: 1px solid var(--accent); background: var(--accent); color: var(--on-accent); cursor: pointer; }
  button.secondary { background: none; color: inherit; border-color: var(--edge); }
  .problem { color: var(--bad); font-weight: 600; }
  .small { font-size: .875rem; opacity: .8; }
</style>
</head>
<body>
<h1>Connect your Vinted account</h1>
<p>This lets <strong>${escapeHtml(app)}</strong> add items to your Vinted favourites and remove them. Searching works without it.</p>
<p>Only continue if you just asked that app to do this.</p>
<form method="post" action="/authorize">
${hidden}
<ol>
<li>On a computer, open a private window and sign in to Vinted there.</li>
<li>Press F12 (on a Mac: ⌥⌘I). Open <b>Application</b>, or <b>Storage</b> in Firefox, then <b>Cookies</b>, then the Vinted site.</li>
<li>Copy the value of <code>refresh_token_web</code> and paste it below.</li>
<li>Close the private window without signing out. Signing out would end this connection too.</li>
</ol>
<label for="cookie">Value of refresh_token_web</label>
<textarea id="cookie" name="cookie" rows="5" required autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
${problem ? `<p class="problem" role="alert">${escapeHtml(problem)}</p>` : ""}
<button type="submit">Connect</button>
<button type="submit" name="cancel" value="1" class="secondary" formnovalidate>Cancel</button>
</form>
<p class="small">This cookie gives access to your whole Vinted account, so only paste it on a server you trust. This server doesn't store it. The app keeps it, encrypted so that only this server can read it, and sends it along with each request.</p>
<p class="small">Unofficial: not made by or connected to Vinted. <a href="${SOURCE_URL}">Source code</a></p>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return text.replace(/[&<>"']/g, (character) => entities[character]);
}
