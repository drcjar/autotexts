// Tests for the editor's gateway, with Google and GitHub mocked out.
// Run with:  node gateway/test.mjs   (Node 20+, no dependencies)
//
// What is worth testing here is what protects the site: that only an editor on
// the list can get in, that nothing but a block file can be written, that a
// block cannot be saved in a state that would fail the build, and that saving
// changes only what was edited.
import worker, { checkRecord, mergeYaml, pathFor, toYaml } from "./worker.mjs";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const env = {
  GITHUB_REPO: "drcjar/autotexts",
  BASE_BRANCH: "main",
  SITE_ORIGINS: "https://autotexts.respiratorytrials.org,http://localhost:8000",
  GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "secret",
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: privateKey,
  SESSION_SECRET: "a-long-random-string-for-the-tests",
  ALLOWED_EMAILS: "Editor@gmail.com, other@gmail.com",
  COMMIT_EMAIL: "editor@autotexts.invalid",
};
const GW = "https://editor.example.workers.dev";
const SITE = "https://autotexts.respiratorytrials.org";

const BLOCK = `title: Asthma review
topic: asthma
kind: consultation
summary: >-
  The annual review, in the order it is done.
updated: 2026-01-02

body: |
  Control in the last four weeks: []
  Inhaler technique: []

notes: >-
  Why this block says what it says, at some length, so that the line wrapping
  here is a person's choice and not something a writer would reproduce.

evidence:
  - name: "NICE NG245 - Asthma: diagnosis and monitoring"
    url: https://www.nice.org.uk/guidance/ng245
    note: The bit this block depends on.

trials:
  - SYGMA 1
`;

const RECORD = {
  title: "Asthma review",
  topic: "asthma",
  kind: "consultation",
  summary: "The annual review, in the order it is done.",
  updated: "2026-01-02",
  body: "Control in the last four weeks: []\nInhaler technique: []\n",
  notes: "Why this block says what it says, at some length, so that the line wrapping here is " +
    "a person's choice and not something a writer would reproduce.",
  evidence: [{ name: "NICE NG245 - Asthma: diagnosis and monitoring",
    url: "https://www.nice.org.uk/guidance/ng245", note: "The bit this block depends on." }],
  trials: ["SYGMA 1"],
};
const PATH = "data/autotexts/asthma/asthma-review.yaml";
const SHA = "1".repeat(40);

// --- the world outside -----------------------------------------------------

let calls = [];
let world = {};

function reset(overrides = {}) {
  calls = [];
  world = {
    files: { [PATH]: { sha: SHA, content: BLOCK } },
    claims: {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      exp: Date.now() / 1000 + 3600,
      email: "editor@gmail.com",
      email_verified: true,
      name: "Dr Test Editor",
    },
    deleteFailsFor: null,
    ...overrides,
  };
}

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const encode = (text) => Buffer.from(text, "utf8").toString("base64");

globalThis.fetch = async (url, init = {}) => {
  const target = new URL(url);
  const body = init.body ? String(init.body) : "";
  calls.push({ method: init.method || "GET", path: target.pathname, search: target.search, body });
  const J = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

  if (target.host === "oauth2.googleapis.com") return J({ id_token: `x.${b64(world.claims)}.y` });
  if (target.host === "accounts.google.com") return J({});

  // the built site, where the gateway reads the topics and trials from
  if (target.pathname === "/edit/data.json") {
    return J({ topics: [{ slug: "asthma" }, { slug: "copd" }], kinds: [{ slug: "consultation" }],
      trials: ["SYGMA 1"] });
  }

  if (target.pathname === "/repos/drcjar/autotexts/installation") return J({ id: 9 });
  if (target.pathname === "/app/installations/9/access_tokens") {
    return J({ token: "ghs_installation", expires_at: new Date(Date.now() + 3600e3).toISOString() });
  }

  const file = target.pathname.match(/^\/repos\/drcjar\/autotexts\/contents\/(.+)$/);
  if (file) {
    const path = decodeURIComponent(file[1]);
    if (init.method === "PUT") {
      const sent = JSON.parse(body);
      world.files[path] = { sha: `new${path}`, content: Buffer.from(sent.content, "base64").toString("utf8") };
      return J({ content: { sha: `new${path}` }, commit: { sha: "c".repeat(40) } }, 201);
    }
    if (init.method === "DELETE") {
      if (world.deleteFailsFor === path) return J({ message: "nope" }, 500);
      delete world.files[path];
      return J({ commit: { sha: "d".repeat(40) } });
    }
    const held = world.files[path];
    if (!held) return J({ message: "Not Found" }, 404);
    return J({ sha: held.sha, content: encode(held.content) });
  }

  if (target.pathname === "/repos/drcjar/autotexts/commits") {
    return J([{ sha: "e".repeat(40), commit: { author: { date: "2026-01-02T09:00:00Z", name: "Carl" },
      message: "Update Asthma review\n\nbody" } }]);
  }
  return J({ message: "unexpected" }, 500);
};

// --- helpers ---------------------------------------------------------------

const call = (path, init = {}) => worker.fetch(new Request(GW + path, init), env);

async function signIn(claims) {
  reset(claims ? { claims: { ...world.claims, ...claims } } : {});
  const started = await call(`/auth?origin=${encodeURIComponent(SITE)}`);
  const cookie = started.headers.get("Set-Cookie").split(";")[0];
  const state = new URL(started.headers.get("Location")).searchParams.get("state");
  const back = await call(`/callback?code=x&state=${state}`, { headers: { Cookie: cookie } });
  const page = await back.text();
  const message = page.match(/var message = (\{.*?\});/)?.[1];
  return { status: back.status, page, result: message ? JSON.parse(message) : null };
}

const as = (token, extra = {}) => ({ Authorization: `token ${token}`, Origin: SITE, ...extra });

// --- signing in ------------------------------------------------------------

reset();
{
  const refused = await call("/auth?origin=https://evil.example");
  assert.equal(refused.status, 400, "an unknown site origin cannot start a sign-in");

  const started = await call(`/auth?origin=${encodeURIComponent(SITE)}`);
  assert.equal(started.status, 302);
  assert.ok(started.headers.get("Location").startsWith("https://accounts.google.com/"));

  // a reply that does not match the cookie is not a sign-in
  const cookie = started.headers.get("Set-Cookie").split(";")[0];
  const wrongState = await call("/callback?code=x&state=not-the-state", { headers: { Cookie: cookie } });
  assert.equal(wrongState.status, 403);
}

const { result: signedIn, page } = await signIn();
assert.ok(signedIn.token, "an allowed address gets a session");
assert.equal(signedIn.name, "Dr Test Editor");
assert.ok(page.includes(JSON.stringify(SITE)), "the token is posted only to the site that asked");

for (const [what, claims] of [
  ["an address that is not on the list", { email: "stranger@gmail.com" }],
  ["an address Google has not verified", { email_verified: false }],
  ["a token minted for another application", { aud: "someone-else" }],
  ["a token that has expired", { exp: Date.now() / 1000 - 10 }],
]) {
  const { status } = await signIn(claims);
  assert.equal(status, 403, `${what} is refused`);
}

// --- sessions --------------------------------------------------------------

reset();
const TOKEN = (await signIn()).result.token;

assert.equal((await call("/api/me")).status, 401, "no token, no access");
assert.equal((await call("/api/me", { headers: as(`${TOKEN.slice(0, -2)}xx`) })).status, 401,
  "a tampered token is refused");
{
  const me = await call("/api/me", { headers: as(TOKEN) });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).email, "editor@gmail.com");
}
{
  // taking someone off the list stops them at once, without waiting for the
  // session they already hold to run out
  const removed = { ...env, ALLOWED_EMAILS: "other@gmail.com" };
  const response = await worker.fetch(new Request(`${GW}/api/me`, { headers: as(TOKEN) }), removed);
  assert.equal(response.status, 401);
}

// --- what may be reached ---------------------------------------------------

for (const path of ["../../.github/workflows/deploy.yml", "data/site.yaml",
  "data/autotexts/asthma/../../../build.py", "build.py"]) {
  const response = await call(`/api/block?path=${encodeURIComponent(path)}`, { headers: as(TOKEN) });
  assert.equal(response.status, 400, `${path} is not a block file`);
}
{
  const response = await call(`/api/block?path=${PATH}`, { headers: as(TOKEN) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).yaml, BLOCK);
}

// --- cross-origin ----------------------------------------------------------

{
  const allowed = await call("/api/me", { method: "OPTIONS", headers: { Origin: SITE } });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), SITE);
  const refused = await call("/api/me", { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
  assert.equal(refused.status, 403);
}

// --- what a block has to be ------------------------------------------------

const taxonomy = { topics: ["asthma", "copd"], kinds: ["consultation"], trials: ["SYGMA 1"] };
// Which fields were complained about; one field can earn more than one
// complaint, and only the set of them matters here.
const problemsFor = (changes) =>
  [...new Set(checkRecord({ ...RECORD, ...changes }, taxonomy).map((p) => p.field))];

assert.deepEqual(problemsFor({ title: "" }), ["title"]);
assert.deepEqual(problemsFor({ topic: "cardiology" }), ["topic"]);
assert.deepEqual(problemsFor({ kind: "poem" }), ["kind"]);
assert.deepEqual(problemsFor({ body: "Smoking status: \u201cnever\u201d" }), ["body"], "a curly quote");
assert.deepEqual(problemsFor({ body: "Plan: [" }), ["body"], "an unbalanced bracket");
assert.deepEqual(problemsFor({ body: "Plan:\tyes" }), ["body"], "a tab");
assert.deepEqual(problemsFor({ body: "**Plan**: []" }), ["body"], "markdown in a paste block");
assert.deepEqual(problemsFor({ trials: ["NOT-A-TRIAL"] }), ["trials.0"]);
assert.deepEqual(problemsFor({ evidence: [{ name: "", url: "http://x" }] }),
  ["evidence.0.name", "evidence.0.url"]);
assert.deepEqual(problemsFor({ updated: "last Tuesday" }), ["updated"]);
assert.deepEqual(problemsFor({ updated: "2099-01-01" }), ["updated"]);
assert.deepEqual(problemsFor({ variants: [{ title: "", body: "x" }] }), ["variants.0.title"]);
assert.deepEqual(problemsFor({}), [], "the block as it stands is fine");
// Notes are editorial and are allowed the markup a paste block is not.
assert.deepEqual(problemsFor({ notes: "**bold** and [[SYGMA 1]]" }), []);

// --- where a block is filed ------------------------------------------------

assert.equal(pathFor({ ...RECORD, title: "A completely new title" }, PATH), PATH,
  "renaming a block keeps its file name, because the file name is its web address");
assert.equal(pathFor({ ...RECORD, topic: "copd" }, PATH), "data/autotexts/copd/asthma-review.yaml",
  "moving a block to another topic keeps its file name");
assert.equal(pathFor({ title: "Something quite new", topic: "copd" }, null),
  "data/autotexts/copd/something-quite-new.yaml", "a new block is named after its title");

// --- saving ----------------------------------------------------------------

const save = (payload) => call("/api/save", {
  method: "POST", headers: as(TOKEN, { "Content-Type": "application/json" }),
  body: JSON.stringify(payload),
});

reset();
{
  const response = await save({ path: PATH, sha: SHA, changed: ["body"],
    record: { ...RECORD, body: "Control in the last four weeks: [good, partial or poor]" } });
  assert.equal(response.status, 200);
  const written = world.files[PATH].content;
  assert.ok(written.includes("[good, partial or poor]"), "the edit is in the file");
  assert.ok(written.includes("notes: >-\n  Why this block says what it says, at some length, so that the line wrapping\n"),
    "a field nobody touched is left exactly as it was written");
  assert.ok(written.includes('- name: "NICE NG245 - Asthma: diagnosis and monitoring"'),
    "including its quoting");

  const put = calls.find((c) => c.method === "PUT");
  const sent = JSON.parse(put.body);
  assert.equal(sent.branch, "main", "saved straight to the branch the site is built from");
  assert.equal(sent.author.name, "Dr Test Editor", "the commit says who edited");
  assert.equal(sent.author.email, "editor@autotexts.invalid",
    "but not their address: these commits are public and they did not agree to publish it");
  assert.match(sent.message, /^Update Asthma review/);
}

reset();
{
  const stale = await save({ path: PATH, sha: "0".repeat(40), changed: ["body"], record: RECORD });
  assert.equal(stale.status, 409, "an edit based on a version somebody has since changed is refused");
  assert.ok(!calls.some((c) => c.method === "PUT"), "and nothing is written");
}

reset();
{
  const bad = await save({ path: PATH, sha: SHA, changed: ["body"],
    record: { ...RECORD, body: "Plan: [unclosed" } });
  assert.equal(bad.status, 422);
  assert.deepEqual((await bad.json()).problems.map((p) => p.field), ["body"]);
  assert.ok(!calls.some((c) => c.method === "PUT"), "a block that would fail the build is never written");
}

reset();
{
  const clash = await save({ path: null, sha: null, changed: null,
    record: { ...RECORD, title: "Asthma review" } });
  assert.equal(clash.status, 422, "a new block cannot land on one that already exists");
  assert.ok(!calls.some((c) => c.method === "PUT"));
}

reset();
{
  const moved = await save({ path: PATH, sha: SHA, changed: ["topic"],
    record: { ...RECORD, topic: "copd" } });
  assert.equal(moved.status, 200);
  assert.ok(world.files["data/autotexts/copd/asthma-review.yaml"], "the block is in its new topic");
  assert.ok(!world.files[PATH], "and not left behind in the old one");
}

reset({ deleteFailsFor: PATH });
{
  const moved = await save({ path: PATH, sha: SHA, changed: ["topic"],
    record: { ...RECORD, topic: "copd" } });
  assert.equal(moved.status, 502);
  assert.ok(!world.files["data/autotexts/copd/asthma-review.yaml"],
    "a move that only half worked is undone: two copies would be a duplicate slug and a failed build");
}

// --- putting a version back ------------------------------------------------

reset();
{
  const response = await call("/api/restore", {
    method: "POST", headers: as(TOKEN, { "Content-Type": "application/json" }),
    body: JSON.stringify({ path: PATH, ref: "e".repeat(40) }),
  });
  assert.equal(response.status, 200);
  assert.equal(world.files[PATH].content, BLOCK);
  assert.match(JSON.parse(calls.find((c) => c.method === "PUT").body).message, /^Restore asthma-review/);

  const nonsense = await call("/api/restore", {
    method: "POST", headers: as(TOKEN, { "Content-Type": "application/json" }),
    body: JSON.stringify({ path: "build.py", ref: "e".repeat(40) }),
  });
  assert.equal(nonsense.status, 400);
}

// --- the YAML it writes ----------------------------------------------------

{
  // A record with no original to merge into is written from scratch, in the
  // same shape as the files already in the repository.
  const fresh = toYaml({ title: "A new block", topic: "copd", kind: "consultation",
    summary: "Short.", body: "Line one: []", updated: "2026-02-01" });
  assert.equal(fresh, `title: A new block
topic: copd
kind: consultation
summary: >-
  Short.
updated: 2026-02-01

body: |
  Line one: []
`);

  // Changing nothing changes nothing.
  assert.equal(mergeYaml(BLOCK, RECORD, []), BLOCK);

  // A field that is emptied is taken out of the file.
  assert.ok(!mergeYaml(BLOCK, { ...RECORD, notes: undefined }, ["notes"]).includes("notes:"));

  // Text that would not survive folding is quoted instead of quietly changed.
  const spaced = toYaml({ title: "T", topic: "a", kind: "b", summary: "  keep   me  ", body: "x" });
  assert.ok(spaced.includes('summary: "  keep   me  "'));
}


// An edit sent without saying which version it was made against is the same
// problem as one made against the wrong version.
reset();
{
  const response = await call("/api/save", {
    method: "POST", headers: as(TOKEN, { "Content-Type": "application/json" }),
    body: JSON.stringify({ path: PATH, sha: null, changed: ["body"], record: RECORD }),
  });
  assert.equal(response.status, 409);
  assert.ok(!calls.some((c) => c.method === "PUT"));
}

console.log("all gateway tests passed");
