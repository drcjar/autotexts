// The editor's back end.
//
// The editor at /edit/ is a static page on the site; this is the only thing
// behind it. It does three jobs:
//
//   1. Signs an editor in with Google and checks the address against
//      ALLOWED_EMAILS. Nobody needs a GitHub account, and no editor ever holds
//      a credential that can write to the repository.
//   2. Checks a block before it is saved - the same rules validate.py applies,
//      so a smart quote or an unbalanced bracket is a message in the form
//      rather than a failed build twenty minutes later.
//   3. Writes the block to data/autotexts/ on main, using a GitHub App token
//      only it holds. The site rebuilds itself and the change is live in about
//      a minute.
//
// Saving commits straight to main on purpose. The pull-request version of this
// meant an edit sat unseen until someone merged it, which is the thing that
// stops a busy colleague editing at all. validate.py still runs in CI: if
// something gets past the checks here, the build fails and the site keeps
// serving the last good version.
//
// No dependencies and no build step: `wrangler deploy` uploads this file as is.
// Setup is in gateway/README.md.

const GITHUB_API = "https://api.github.com";
const SESSION_HOURS = 12;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    }

    try {
      if (url.pathname === "/auth") return startSignIn(url, env);
      if (url.pathname === "/callback") return await finishSignIn(request, url, env);
      if (url.pathname === "/") return text("Sign-in and saving for the autotexts editor.", 200);
      if (!url.pathname.startsWith("/api/")) return text("Not found", 404);

      const session = await readSession(request, env);
      if (!session) return json({ error: "Your sign-in has expired. Sign in again." }, 401, cors);

      const response = await api(url, request, session, env);
      return withHeaders(response, cors);
    } catch (err) {
      console.error(err);
      return json({ error: err.expose ? err.message : "The editor's server had a problem." },
        err.status || 500, cors);
    }
  },
};

async function api(url, request, session, env) {
  const route = `${request.method} ${url.pathname}`;

  if (route === "GET /api/me") {
    return json({ email: session.email, name: session.name, picture: session.picture });
  }
  if (route === "GET /api/block") {
    return await readBlock(url.searchParams.get("path"), url.searchParams.get("ref"), env);
  }
  if (route === "GET /api/history") {
    return await history(url.searchParams.get("path"), env);
  }
  if (route === "GET /api/changes") {
    return await history(AUTOTEXTS_DIR, env);
  }
  if (route === "POST /api/save") {
    return await save(await request.json(), session, env);
  }
  if (route === "POST /api/restore") {
    return await restore(await request.json(), session, env);
  }
  return json({ error: "Unknown request" }, 404);
}

const AUTOTEXTS_DIR = "data/autotexts";

// --- Sign in with Google ------------------------------------------------------

function startSignIn(url, env) {
  // The editor says where it wants the answer sent, and only an origin this
  // Worker is configured for is allowed to ask.
  const origin = url.searchParams.get("origin") || "";
  if (!siteOrigins(env).includes(origin)) return text("Unknown site origin", 400);

  const state = randomToken();
  const google = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  google.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${url.origin}/callback`,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  return new Response(null, {
    status: 302,
    headers: {
      Location: google.toString(),
      "Set-Cookie": `signin=${state}.${btoa(origin)}; Path=/callback; HttpOnly; Secure; ` +
        "SameSite=Lax; Max-Age=600",
    },
  });
}

async function finishSignIn(request, url, env) {
  const cookie = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)signin=([^;]+)/);
  const [state, encodedOrigin] = (cookie?.[1] || "").split(".");
  let origin = "";
  try {
    origin = atob(encodedOrigin || "");
  } catch { /* handled by the origin check below */ }

  const fail = (message) => handshakePage(origin, { error: message });

  if (!state || !siteOrigins(env).includes(origin)) {
    return fail("This sign-in window has gone stale. Close it and try again.");
  }
  if (url.searchParams.get("state") !== state) return fail("Sign-in could not be verified. Try again.");
  if (url.searchParams.get("error")) return fail("Sign-in was cancelled.");

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: url.searchParams.get("code") || "",
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${url.origin}/callback`,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenResponse.ok) return fail("Google did not accept the sign-in. Try again.");
  const { id_token: idToken } = await tokenResponse.json();

  // The ID token came straight from Google's token endpoint over TLS, so its
  // signature does not need checking (OpenID Connect Core 3.1.3.7); the claims do.
  const claims = decodeJwtPayload(idToken);
  const issuers = ["accounts.google.com", "https://accounts.google.com"];
  if (!claims || !issuers.includes(claims.iss) || claims.aud !== env.GOOGLE_CLIENT_ID ||
      claims.exp * 1000 < Date.now()) {
    return fail("Google returned an identity this gateway could not check.");
  }
  const email = String(claims.email || "").toLowerCase();
  if (!claims.email_verified) return fail(`${email} has not been verified with Google.`);
  if (!allowedEmails(env).has(email)) {
    return fail(`${email} is not on the list of editors. Ask Carl to add it.`);
  }

  const token = await signSession(env, {
    email,
    name: claims.name || email,
    picture: claims.picture || "",
    exp: Date.now() + SESSION_HOURS * 3600 * 1000,
  });
  return handshakePage(origin, { token, email, name: claims.name || email });
}

// The popup hands its answer back to the page that opened it, and to nowhere
// else: the target origin was checked against SITE_ORIGINS on the way in.
function handshakePage(origin, result) {
  const body = `<!doctype html><meta charset="utf-8"><title>Signing in</title>
<body style="font:16px/1.6 system-ui,sans-serif;max-width:30rem;margin:15vh auto;padding:0 1.5rem">
<p>${escapeHtml(result.error || "Signed in. This window will close itself.")}</p>
<script>
  var message = ${JSON.stringify({ source: "autotexts-editor", ...result })};
  var origin = ${JSON.stringify(origin)};
  if (window.opener && origin) {
    window.opener.postMessage(message, origin);
    if (!message.error) window.close();
  }
</script>`;
  return new Response(body, {
    status: result.error ? 403 : 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": "signin=; Path=/callback; Max-Age=0",
    },
  });
}

// --- Sessions -------------------------------------------------------------------

async function signSession(env, payload) {
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${body}.${await hmac(env, body)}`;
}

async function readSession(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^(token|bearer)\s+/i, "");
  const [body, sig] = token.split(".");
  if (!body || !sig || !timingSafeEqual(sig, await hmac(env, body))) return null;
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(unb64url(body)));
  } catch {
    return null;
  }
  // Checked on every request, so taking someone out of ALLOWED_EMAILS stops
  // them editing straight away rather than when their session runs out.
  if (!payload.exp || payload.exp < Date.now() || !allowedEmails(env).has(payload.email)) return null;
  return payload;
}

async function hmac(env, data) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data))));
}

// --- Reading ---------------------------------------------------------------------

function safePath(path) {
  // Everything this Worker touches is one block file, and nothing else in the
  // repository is reachable through it.
  return typeof path === "string" &&
    /^data\/autotexts\/[a-z0-9-]+\/[a-z0-9-]+\.yaml$/.test(path) &&
    !path.includes("..");
}

async function readBlock(path, ref, env) {
  if (!safePath(path)) return json({ error: "Not a block file" }, 400);
  const query = ref && /^[0-9a-f]{7,40}$/.test(ref) ? `?ref=${ref}` : "";
  const response = await github(env, `/repos/${env.GITHUB_REPO}/contents/${path}${query}`);
  if (!response.ok) return json({ error: "That block could not be read." }, response.status);
  const file = await response.json();
  return json({ path, sha: file.sha, yaml: decodeBase64(file.content) });
}

async function history(path, env) {
  if (path !== AUTOTEXTS_DIR && !safePath(path)) return json({ error: "Not a block file" }, 400);
  const response = await github(env,
    `/repos/${env.GITHUB_REPO}/commits?path=${encodeURIComponent(path)}&per_page=20`);
  if (!response.ok) return json({ error: "The history could not be read." }, response.status);
  const commits = await response.json();
  return json({
    commits: commits.map((c) => ({
      sha: c.sha,
      date: c.commit.author?.date,
      who: c.commit.author?.name,
      message: (c.commit.message || "").split("\n")[0],
    })),
  });
}

// --- Saving ----------------------------------------------------------------------

// Where a block belongs. A block that already exists keeps its file name even
// when its title is reworded, because the file name is the web address: it is
// in colleagues' bookmarks and in links from other blocks, and renaming it
// would quietly break both. Only a new block takes its name from its title.
export function pathFor(record, fromPath) {
  const stem = fromPath
    ? fromPath.split("/").pop().replace(/\.yaml$/, "")
    : slugify(record.slug || record.title);
  return `${AUTOTEXTS_DIR}/${record.topic}/${stem}.yaml`;
}

async function save(payload, session, env) {
  const { record, path: fromPath, sha, changed } = payload || {};
  if (!record || typeof record !== "object") return json({ error: "Nothing to save" }, 400);

  const taxonomy = await taxonomyOf(env);
  const problems = checkRecord(record, taxonomy);
  if (problems.length) return json({ problems }, 422);

  const path = pathFor(record, fromPath);
  if (!safePath(path)) return json({ error: "That title does not make a usable file name." }, 400);

  const moving = fromPath && fromPath !== path;
  if (moving && !safePath(fromPath)) return json({ error: "Not a block file" }, 400);

  // A new block, or one moving to another topic, must not land on an existing
  // file: that would silently overwrite somebody else's work.
  if (!fromPath || moving) {
    const existing = await github(env, `/repos/${env.GITHUB_REPO}/contents/${path}`);
    if (existing.ok) {
      return json({ problems: [{ field: "title", message:
        `There is already a block filed under ${record.topic} with this name.` }] }, 422);
    }
  }

  // The file as it stands, so the fields this edit did not touch can be kept
  // exactly as they were written. Reading it first also catches an edit based
  // on a version of the block that somebody has since changed, before anything
  // is written rather than after.
  let original = null;
  if (fromPath && safePath(fromPath)) {
    const live = await github(env, `/repos/${env.GITHUB_REPO}/contents/${fromPath}`);
    if (live.ok) {
      const file = await live.json();
      // No version to compare against is the same problem as the wrong one:
      // the edit was not made on top of what is there now.
      if (file.sha !== sha) {
        return json({ error: "Somebody else changed this block while you were editing it. " +
          "Reload the page and make your change again." }, 409);
      }
      original = decodeBase64(file.content);
    }
  }

  const yaml = original && Array.isArray(changed)
    ? mergeYaml(original, record, changed)
    : toYaml(record);
  const written = await putFile(env, path, yaml, moving ? null : sha || null,
    commitMessage(record, session, fromPath ? "Update" : "Add"), session);

  if (!written.ok) {
    const detail = await written.json().catch(() => ({}));
    if (written.status === 409 || /does not match/i.test(detail.message || "")) {
      return json({ error: "Somebody else changed this block while you were editing it. " +
        "Reload the page and make your change again." }, 409);
    }
    return json({ error: `GitHub would not save this: ${detail.message || written.status}` }, 502);
  }
  const result = await written.json();

  if (moving) {
    const removed = await github(env, `/repos/${env.GITHUB_REPO}/contents/${fromPath}`, {
      method: "DELETE",
      body: JSON.stringify({
        message: `Move ${record.title} to ${record.topic}`,
        sha,
        branch: env.BASE_BRANCH || "main",
        author: commitAuthor(session, env),
        committer: commitAuthor(session, env),
      }),
    });
    if (!removed.ok) {
      // Leaving both files behind would be a duplicate slug and a failed build,
      // so undo the copy rather than leave the repository broken.
      await github(env, `/repos/${env.GITHUB_REPO}/contents/${path}`, {
        method: "DELETE",
        body: JSON.stringify({
          message: `Undo move of ${record.title}`,
          sha: result.content.sha,
          branch: env.BASE_BRANCH || "main",
        }),
      });
      return json({ error: "The block could not be moved to the new topic. Nothing was changed." }, 502);
    }
  }

  return json({ path, sha: result.content.sha, commit: result.commit.sha, yaml });
}

// Putting a block back the way it was is a copy of some bytes, so it needs
// none of the checking above: those exact bytes were on the site before.
async function restore({ path, ref }, session, env) {
  if (!safePath(path)) return json({ error: "Not a block file" }, 400);
  if (!/^[0-9a-f]{7,40}$/.test(String(ref || ""))) return json({ error: "Not a version" }, 400);

  const old = await github(env, `/repos/${env.GITHUB_REPO}/contents/${path}?ref=${ref}`);
  if (!old.ok) return json({ error: "That version could not be read." }, old.status);
  const yaml = decodeBase64((await old.json()).content);

  const live = await github(env, `/repos/${env.GITHUB_REPO}/contents/${path}`);
  const sha = live.ok ? (await live.json()).sha : null;

  const name = path.split("/").pop().replace(/\.yaml$/, "");
  const written = await putFile(env, path, yaml, sha,
    `Restore ${name} to an earlier version\n\nRestored in the browser editor by ${session.name}.`,
    session);
  if (!written.ok) return json({ error: "That version could not be restored." }, 502);
  return json({ path, sha: (await written.json()).content.sha, yaml });
}

function commitMessage(record, session, verb) {
  return `${verb} ${record.title}\n\nEdited in the browser editor by ${session.name}.`;
}

function commitAuthor(session, env) {
  // The name says who edited; the address is deliberately not the editor's own.
  // These commits are public, and a colleague helping with a clinic template
  // has not agreed to publish their email address.
  return { name: session.name, email: env.COMMIT_EMAIL || "editor@autotexts.invalid" };
}

async function putFile(env, path, content, sha, message, session) {
  return github(env, `/repos/${env.GITHUB_REPO}/contents/${path}`, {
    method: "PUT",
    body: JSON.stringify({
      message,
      content: encodeBase64(content),
      branch: env.BASE_BRANCH || "main",
      ...(sha ? { sha } : {}),
      author: commitAuthor(session, env),
      committer: commitAuthor(session, env),
    }),
  });
}

// --- What a block must look like ---------------------------------------------------

// Characters that look right in a browser and wrong in an EPR, and their
// replacements. Kept in step with SMART in validate.py.
const SMART = {
  "\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"',
  "\u2013": "-", "\u2014": "-", "\u2026": "...", "\u00a0": " ",
};
const MARKDOWN_IN_BODY = /(\*\*|^\s*[-*+]\s+\*|\[\[)/m;
const REQUIRED = ["title", "topic", "kind", "summary", "body"];

export function checkRecord(record, { topics, kinds, trials }) {
  const problems = [];
  const say = (field, message) => problems.push({ field, message });

  for (const field of REQUIRED) {
    if (!String(record[field] || "").trim()) say(field, "This is needed.");
  }
  if (record.topic && topics.length && !topics.includes(record.topic)) {
    say("topic", `${record.topic} is not one of the site's topics.`);
  }
  if (record.kind && kinds.length && !kinds.includes(record.kind)) {
    say("kind", `${record.kind} is not one of the site's kinds.`);
  }
  if (record.title && !slugify(record.title)) {
    say("title", "A title needs some letters or numbers in it.");
  }

  const blocks = [["body", record.body]];
  (record.variants || []).forEach((variant, index) => {
    if (!String(variant?.title || "").trim()) say(`variants.${index}.title`, "A variant needs a title.");
    blocks.push([`variants.${index}.body`, variant?.body]);
  });

  for (const [field, raw] of blocks) {
    const body = String(raw || "");
    if (!body.trim() && field !== "body") {
      say(field, "A variant needs its own text.");
      continue;
    }
    for (const [char, replacement] of Object.entries(SMART)) {
      if (body.includes(char)) {
        say(field, `This contains ${char === "\u00a0" ? "a non-breaking space" : `a ${char}`} - ` +
          `use ${replacement === " " ? "an ordinary space" : `${replacement}`}. ` +
          "Electronic records mangle it.");
      }
    }
    if (MARKDOWN_IN_BODY.test(body)) {
      say(field, "Paste blocks are plain text: no **bold**, no [[trial]] links, no markdown bullets.");
    }
    if (body.includes("\t")) say(field, "This contains a tab. Use spaces - tabs break EPR alignment.");
    const unclosed = (body.match(/\[/g) || []).length - (body.match(/\]/g) || []).length;
    if (unclosed) {
      say(field, `The square brackets do not pair up (${unclosed > 0 ? unclosed + " unclosed" :
        -unclosed + " unopened"}).`);
    }
  }

  for (const [index, item] of (record.evidence || []).entries()) {
    if (!String(item?.name || "").trim()) say(`evidence.${index}.name`, "An evidence entry needs a name.");
    if (item?.url && !String(item.url).startsWith("https://")) {
      say(`evidence.${index}.url`, "A link has to start with https://");
    }
  }

  for (const [index, acronym] of (record.trials || []).entries()) {
    if (trials.length && !trials.includes(String(acronym).toUpperCase())) {
      say(`trials.${index}`, `${acronym} is not on respiratorytrials.org, so the build would fail.`);
    }
  }

  const updated = String(record.updated || "");
  if (updated) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(updated) || Number.isNaN(Date.parse(updated))) {
      say("updated", "A date, as 2026-03-01.");
    } else if (Date.parse(updated) > Date.now() + 86400000) {
      say("updated", "That date is in the future.");
    }
  }

  return problems;
}

// The topics, kinds and trial acronyms come from the built site, which is made
// from data/site.yaml: one source, so this can never disagree with the form the
// editor shows or with what validate.py will accept.
let taxonomyCache = null;

async function taxonomyOf(env) {
  if (taxonomyCache && taxonomyCache.until > Date.now()) return taxonomyCache.value;
  const value = { topics: [], kinds: [], trials: [] };
  try {
    const origin = siteOrigins(env)[0];
    const response = await fetch(`${origin}/edit/data.json`, { cf: { cacheTtl: 60 } });
    if (response.ok) {
      const data = await response.json();
      value.topics = (data.topics || []).map((t) => t.slug);
      value.kinds = (data.kinds || []).map((k) => k.slug);
      value.trials = data.trials || [];
    }
  } catch (err) {
    // An empty taxonomy only turns off the "is this a real topic" checks; the
    // text checks that protect a pasted block still run, and validate.py is
    // still the backstop in CI.
    console.error("taxonomy unavailable", err);
  }
  taxonomyCache = { value, until: Date.now() + 5 * 60 * 1000 };
  return value;
}

// --- Writing the YAML --------------------------------------------------------------
//
// A block saved here has to come out looking like a block written by hand,
// because the git history is the record of what changed clinically. If every
// save reformatted the file, a one-word correction would arrive as a hundred
// changed lines and nobody would read it. So this follows the house style of
// the files already in data/autotexts/ exactly: key order, blank lines, where
// prose folds and at what width, and which lists are written one item to a line.

const KEY_ORDER = [
  "title", "topic", "kind", "summary", "updated", "credit",
  "body", "variants", "notes", "evidence", "trials", "see_also", "local",
];
const BLANK_LINE_BEFORE = new Set(["body", "variants", "notes", "evidence", "trials", "see_also"]);

// Prose, which is wrapped. Everything else stays on its line however long it is.
const ALWAYS_FOLDED = new Set(["summary", "notes"]);
const FOLD_IF_LONG = new Set(["credit", "note"]);
const WIDTH = 80;

// Keys that belong to the editor rather than to the file.
const NOT_CONTENT = new Set(["path", "sha", "history"]);

export function toYaml(record) {
  // Anything the form does not know about - a key added by hand in an editor
  // or by a future version of the site - is written back out untouched rather
  // than quietly lost because this code had not heard of it.
  const extras = Object.keys(record)
    .filter((key) => !KEY_ORDER.includes(key) && !NOT_CONTENT.has(key) && !key.startsWith("_"));
  const lines = [];
  for (const key of [...KEY_ORDER, ...extras]) {
    const value = record[key];
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value) && !value.length) continue;
    if (BLANK_LINE_BEFORE.has(key) && lines.length) lines.push("");
    lines.push(...emit(key, value, 0));
  }
  return lines.join("\n") + "\n";
}

// Writing a block back out, keeping every field nobody touched exactly as it
// was written. These files were written by hand, and their quoting and line
// breaks are a person's choices rather than anything a rule could reproduce.
// Regenerating the whole file would turn a one-word correction into a hundred
// changed lines, so only the fields that were actually edited are rewritten.
export function mergeYaml(original, record, changed) {
  const blocks = splitTopLevel(original);
  if (!blocks) return toYaml(record);          // not a shape we recognise: start again

  const untouched = new Map(blocks.filter((b) => !changed.includes(b.key))
    .map((b) => [b.key, b.lines.join("\n")]));
  const extras = Object.keys(record)
    .filter((key) => !KEY_ORDER.includes(key) && !NOT_CONTENT.has(key) && !key.startsWith("_"));

  const out = [];
  for (const key of [...KEY_ORDER, ...extras]) {
    const value = record[key];
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value) && !value.length) continue;
    if (untouched.has(key)) {
      out.push(untouched.get(key));
    } else {
      const fresh = emit(key, value, 0).join("\n");
      out.push(BLANK_LINE_BEFORE.has(key) && out.length ? `\n${fresh}` : fresh);
    }
  }
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

// Split a file into its top-level fields. A field starts at a line with no
// indentation; everything indented under it, and the blank line that precedes
// the next field, belongs to it. Returns null for anything that does not read
// like one of these files, in which case the caller writes a fresh file.
function splitTopLevel(text) {
  const blocks = [];
  let current = null;
  let pendingBlank = [];
  for (const line of String(text).split("\n")) {
    const key = /^([A-Za-z_][\w-]*):(\s|$)/.exec(line);
    if (key) {
      if (current) blocks.push(current);
      current = { key: key[1], lines: [...pendingBlank, line] };
      pendingBlank = [];
    } else if (!line.trim()) {
      pendingBlank.push(line);                 // may belong to the next field
    } else if (current) {
      current.lines.push(...pendingBlank, line);
      pendingBlank = [];
    } else {
      return null;                             // content before any field
    }
  }
  if (current) blocks.push(current);
  const keys = blocks.map((b) => b.key);
  if (!blocks.length || new Set(keys).size !== keys.length) return null;
  return blocks;
}

function emit(key, value, indent) {
  const pad = " ".repeat(indent);

  if (Array.isArray(value)) {
    const lines = [`${pad}${key}:`];
    for (const item of value) {
      if (item === null || typeof item !== "object") {
        lines.push(`${pad}  - ${scalar(String(item))}`);
        continue;
      }
      const entries = Object.entries(item).filter(([, v]) =>
        v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && !v.length));
      entries.forEach(([k, v], index) => {
        const emitted = emit(k, v, indent + 4);
        // The first key of a map in a list carries the dash.
        if (index === 0) emitted[0] = `${pad}  - ${emitted[0].slice(indent + 4)}`;
        lines.push(...emitted);
      });
    }
    return lines;
  }

  const string = String(value);
  if (key === "body") return literal(key, normaliseBody(string), indent, "clip");
  if (string.includes("\n")) return literal(key, string, indent, "exact");

  const oneLine = `${pad}${key}: ${scalar(string)}`;
  const wants = ALWAYS_FOLDED.has(key) || (FOLD_IF_LONG.has(key) && oneLine.length > WIDTH);
  // Folding joins the lines back with single spaces, so it can only be used
  // where that gives the same string. Otherwise the text would come back
  // quietly different from the one that was saved.
  const survivesFolding = string === string.trim().replace(/\s+/g, " ");
  if (wants && survivesFolding) return [`${pad}${key}: >-`, ...fold(string, indent + 2)];
  return [oneLine];
}

// A literal block keeps the text exactly, which means saying what to do with
// the line endings. A paste block is written `|` like the ones already in the
// repository - the site strips the trailing newline when it reads it either
// way - and anything else is written so it comes back byte for byte.
function literal(key, text, indent, mode) {
  const pad = " ".repeat(indent);
  const trailing = mode === "clip" ? 1 : (text.match(/\n*$/) || [""])[0].length;
  const chomp = mode === "clip" ? "" : (trailing === 0 ? "-" : trailing === 1 ? "" : "+");
  const body = mode === "clip" ? text : (trailing ? text.slice(0, text.length - trailing) : text);
  const lines = body.split("\n").map((line) => (line ? " ".repeat(indent + 2) + line : ""));
  for (let extra = 1; extra < trailing; extra += 1) lines.push("");
  // An indented first line would otherwise be read as the block's indentation.
  const indicator = /^[ \t]/.test(body) ? "2" : "";
  return [`${pad}${key}: |${indicator}${chomp}`, ...lines];
}

// Folded scalars join their lines with a space, so this is only ever a line
// wrap: the string that comes back out is the string that went in. A colon or
// a quote needs no escaping inside one, which is why the long prose fields can
// be folded rather than quoted.
function fold(text, indent) {
  const pad = " ".repeat(indent);
  const lines = [];
  let line = "";
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (line && `${pad}${line} ${word}`.length > WIDTH) {
      lines.push(pad + line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(pad + line);
  return lines;
}

// Plain where YAML would read it back as the same string, double-quoted where
// it would not. The cases that have to be quoted are the ones that would come
// back as a different type, as a map, or truncated at a comment.
const INDICATORS = /^[-?:,[\]{}#&*!|>'"%@`]/;
const RESERVED = /^(y|yes|n|no|true|false|on|off|null|none|~)$/i;
const NUMBER = /^[-+]?(\d[\d_]*(\.\d*)?([eE][-+]?\d+)?|\.\d+|0x[0-9a-fA-F]+|0o?[0-7]+)$/;

function scalar(value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value; // a date, written as one
  const plain = value.length > 0 &&
    !INDICATORS.test(value) &&
    !RESERVED.test(value) &&
    !NUMBER.test(value) &&
    !value.includes(": ") && !value.endsWith(":") &&
    !value.includes(" #") &&
    !/^\s|\s$/.test(value) &&
    !/[\n\r\t]/.test(value);
  return plain ? value : JSON.stringify(value);
}

// The same tidy-up sitelib.normalise_body does, so what is written is what the
// site will read back: no trailing spaces, no blank lines top or bottom.
export function normaliseBody(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""));
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\n");
}

// The same rule as sitelib.slugify, because the file name it produces is the
// block's address on the site.
export function slugify(value) {
  return String(value || "").toLowerCase().normalize("NFKD")
    .replace(/[^\w\s-]/g, "").replace(/[\s_-]+/g, "-").replace(/^-+|-+$/g, "");
}

// --- GitHub App --------------------------------------------------------------------

let installationToken = null; // reused across requests while it lasts

async function github(env, path, { method = "GET", headers = {}, body } = {}) {
  return fetch(GITHUB_API + path, {
    method,
    body,
    headers: {
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      ...headers,
      Authorization: `Bearer ${await appToken(env)}`,
      "User-Agent": "autotexts-editor",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
}

async function appToken(env) {
  if (installationToken && installationToken.expires - Date.now() > 5 * 60 * 1000) {
    return installationToken.token;
  }
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${await appJwt(env)}`,
    "User-Agent": "autotexts-editor",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const install = await fetch(`${GITHUB_API}/repos/${env.GITHUB_REPO}/installation`, { headers });
  if (!install.ok) throw exposed(`The GitHub App is not installed on ${env.GITHUB_REPO}`, 502);
  const { id } = await install.json();

  // Narrower than the App itself: this repository, and only what saving needs.
  const minted = await fetch(`${GITHUB_API}/app/installations/${id}/access_tokens`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      repositories: [env.GITHUB_REPO.split("/")[1]],
      permissions: { contents: "write", metadata: "read" },
    }),
  });
  if (!minted.ok) throw exposed("GitHub would not issue a token for the editor", 502);
  const { token, expires_at: expiresAt } = await minted.json();
  installationToken = { token, expires: Date.parse(expiresAt) };
  return token;
}

async function appJwt(env) {
  const pem = env.GITHUB_APP_PRIVATE_KEY || "";
  if (!pem.includes("BEGIN PRIVATE KEY")) {
    throw exposed("GITHUB_APP_PRIVATE_KEY must be PKCS#8 - see gateway/README.md", 500);
  }
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const encode = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.` +
    `${encode({ iat: now - 60, exp: now + 540, iss: env.GITHUB_APP_ID })}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(sig))}`;
}

// --- Helpers ---------------------------------------------------------------------

function siteOrigins(env) {
  return (env.SITE_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean);
}

function allowedEmails(env) {
  return new Set((env.ALLOWED_EMAILS || "").split(/[\s,]+/).map((e) => e.trim().toLowerCase()).filter(Boolean));
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin || !siteOrigins(env).includes(origin)) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function withHeaders(response, extra) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extra || {})) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers });
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...(headers || {}) },
  });
}

function text(body, status) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

function exposed(message, status) {
  return Object.assign(new Error(message), { expose: true, status });
}

function decodeJwtPayload(jwt) {
  try {
    return JSON.parse(new TextDecoder().decode(unb64url(String(jwt).split(".")[1])));
  } catch {
    return null;
  }
}

function encodeBase64(string) {
  const bytes = new TextEncoder().encode(string);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(base64) {
  const binary = atob(String(base64).replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

function randomToken() {
  return b64url(crypto.getRandomValues(new Uint8Array(24)));
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(s) {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
