// The editor at /edit/.
//
// A static page: it loads the blocks from data.json, which the site build
// writes, and talks to the gateway Worker for the two things a browser cannot
// do by itself - prove who you are, and write to the repository.
//
// Deliberately framework-free and dependency-free. This gets opened on hospital
// wifi, where a blocked content delivery network is a white screen, and it has
// to keep working for longer than any front-end library stays still.

const STORE = "autotexts-editor";
const $ = (id) => document.getElementById(id);

// Same as FIELD_RE in sitelib.py: a field is a bracket pair, optionally with a
// short hint inside it, and the hint is part of the text that gets pasted.
const FIELD = /\[[^[\]\n]{0,60}\]/g;

// Characters that look right here and arrive wrong in an electronic record.
const SMART = {
  "\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"',
  "\u2013": "-", "\u2014": "-", "\u2026": "...", "\u00a0": " ",
};

const data = await (await fetch("data.json", { cache: "no-store" })).json();
const GATEWAY = (data.gateway || "").replace(/\/+$/, "");

let session = null;
let records = data.records.slice();
let current = null;          // the record on screen, with its edits
let saved = null;            // the same record as last saved, to compare against
const drafts = new Map();    // unsaved work, kept when you switch between blocks

// --- Signing in ------------------------------------------------------------

function storedSession() {
  try {
    return JSON.parse(localStorage.getItem(STORE) || "null");
  } catch {
    return null;
  }
}

async function start() {
  if (!GATEWAY) {
    show("gate");
    note("gate-note", "Editing is not switched on yet: the site has no editor address configured.");
    $("signin").disabled = true;
    return;
  }
  const stored = storedSession();
  if (stored?.token) {
    session = stored;
    const response = await fetch(`${GATEWAY}/api/me`, {
      headers: { Authorization: `token ${session.token}` },
    }).catch(() => null);
    if (response?.ok) {
      session = { ...session, ...(await response.json()) };
      return signedIn();
    }
  }
  session = null;
  localStorage.removeItem(STORE);
  show("gate");
}

function signIn() {
  const popup = window.open(
    `${GATEWAY}/auth?origin=${encodeURIComponent(location.origin)}`,
    "signin", "width=520,height=660",
  );
  if (!popup) {
    note("gate-note", "Your browser blocked the sign-in window. Allow popups for this site and try again.");
  }
}

window.addEventListener("message", (event) => {
  if (event.origin !== GATEWAY || event.data?.source !== "autotexts-editor") return;
  if (event.data.error) return note("gate-note", event.data.error);
  session = { token: event.data.token, email: event.data.email, name: event.data.name };
  localStorage.setItem(STORE, JSON.stringify(session));
  signedIn();
});

function signedIn() {
  $("who").textContent = session.name || session.email;
  $("session").hidden = false;
  show("workspace");
  renderIndex();
}

function signOut(message) {
  localStorage.removeItem(STORE);
  session = null;
  $("session").hidden = true;
  show("gate");
  if (message) note("gate-note", message);
}

function show(which) {
  $("gate").hidden = which !== "gate";
  $("workspace").hidden = which !== "workspace";
  $("savebar").hidden = which !== "workspace" || !current;
}

function note(id, message) {
  const element = $(id);
  element.textContent = message || "";
  element.hidden = !message;
}

async function api(path, options = {}) {
  const response = await fetch(GATEWAY + path, {
    ...options,
    headers: {
      Authorization: `token ${session.token}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  if (response.status === 401) {
    signOut("Your sign-in has expired. Sign in again - nothing you typed has been lost.");
    throw new Error("signed out");
  }
  return response;
}

// --- The list of blocks ----------------------------------------------------

function keyOf(record) {
  return record.path || "new";
}

function renderIndex() {
  const query = $("search").value.trim().toLowerCase();
  const matches = (record) => !query ||
    [record.title, record.summary, record.body, record.notes]
      .filter(Boolean).join(" ").toLowerCase().includes(query);

  const index = $("index");
  index.textContent = "";
  for (const topic of data.topics) {
    const inTopic = records.filter((r) => r.topic === topic.slug && matches(r))
      .sort((a, b) => a.title.localeCompare(b.title));
    if (!inTopic.length) continue;

    const section = document.createElement("section");
    const heading = document.createElement("h2");
    heading.textContent = topic.name;
    section.append(heading);

    for (const record of inTopic) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ed-item" + (current && keyOf(current) === keyOf(record) ? " is-on" : "");
      button.textContent = record.title;
      if (drafts.has(keyOf(record))) {
        const dot = document.createElement("span");
        dot.className = "ed-dot";
        dot.title = "Unsaved changes";
        button.append(dot);
      }
      button.addEventListener("click", () => select(record));
      section.append(button);
    }
    index.append(section);
  }
  if (!index.children.length) {
    const empty = document.createElement("p");
    empty.className = "ed-small";
    empty.textContent = "No block matches that.";
    index.append(empty);
  }
}

function select(record) {
  saved = record;
  current = structuredClone(drafts.get(keyOf(record)) || record);
  $("empty").hidden = true;
  $("editor").hidden = false;
  $("savebar").hidden = false;
  fillForm(current);
  renderIndex();
  window.scrollTo(0, 0);
}

function newBlock() {
  const record = {
    title: "", topic: data.topics[0].slug, kind: data.kinds[0].slug,
    summary: "", body: "", updated: today(),
  };
  saved = null;
  current = drafts.get("new") || record;
  $("empty").hidden = true;
  $("editor").hidden = false;
  $("savebar").hidden = false;
  fillForm(current);
  renderIndex();
}

const today = () => new Date().toISOString().slice(0, 10);

// --- The form --------------------------------------------------------------

function fillForm(record) {
  $("editing-title").textContent = record.path ? record.title : "New block";
  $("f-title").value = record.title || "";
  $("f-topic").value = record.topic || data.topics[0].slug;
  $("f-kind").value = record.kind || data.kinds[0].slug;
  $("f-summary").value = record.summary || "";
  $("f-body").value = record.body || "";
  $("f-notes").value = record.notes || "";
  $("f-trials").value = (record.trials || []).join(", ");
  $("f-see-also").value = (record.see_also || []).join(", ");
  $("f-credit").value = record.credit || "";
  $("f-updated").value = record.updated || "";

  renderRows("evidence", record.evidence || [], [
    { key: "name", label: "Name", type: "text", placeholder: "NICE NG245" },
    { key: "url", label: "Link", type: "url", placeholder: "https://" },
    { key: "note", label: "What it says that this block depends on", type: "textarea" },
  ]);
  renderRows("variants", record.variants || [], [
    { key: "title", label: "Title", type: "text" },
    { key: "note", label: "When to use it", type: "text" },
    { key: "body", label: "The paste block", type: "textarea", rows: 8, mono: true },
  ]);

  const live = $("view-live");
  live.hidden = !record.path;
  if (record.path) live.href = `/t/${record._slug}/`;

  $("history-wrap").hidden = !record.path;
  $("history").hidden = true;
  $("history").textContent = "";
  note("status", "");
  showProblems([]);
  updatePreview();
  autosize();
}

function readForm() {
  const list = (value) => value.split(",").map((v) => v.trim()).filter(Boolean);
  const record = {
    ...current,                       // keeps path, sha and any field the form does not know
    title: $("f-title").value.trim(),
    topic: $("f-topic").value,
    kind: $("f-kind").value,
    summary: $("f-summary").value.trim(),
    body: $("f-body").value,
    notes: $("f-notes").value.trim(),
    trials: list($("f-trials").value),
    see_also: list($("f-see-also").value),
    credit: $("f-credit").value.trim(),
    updated: $("f-updated").value,
    evidence: readRows("evidence", ["name", "url", "note"]),
    variants: readRows("variants", ["title", "note", "body"]),
  };
  for (const [key, value] of Object.entries(record)) {
    if (value === "" || (Array.isArray(value) && !value.length)) delete record[key];
  }
  return record;
}

function renderRows(name, items, fields) {
  const host = $(name);
  host.textContent = "";
  items.forEach((item) => host.append(row(name, item, fields)));
  if (!items.length) host.append(row(name, {}, fields));
}

function row(name, item, fields) {
  const wrap = document.createElement("div");
  wrap.className = "ed-sub";
  wrap.dataset.row = name;

  for (const field of fields) {
    const label = document.createElement("label");
    label.textContent = field.label;
    const input = document.createElement(field.type === "textarea" ? "textarea" : "input");
    if (field.type !== "textarea") input.type = field.type;
    if (field.rows) input.rows = field.rows;
    if (field.placeholder) input.placeholder = field.placeholder;
    if (field.mono) input.className = "ed-mono";
    input.dataset.key = field.key;
    input.value = item[field.key] || "";
    label.append(input);
    wrap.append(label);
  }

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "ed-link ed-remove";
  remove.textContent = "Remove";
  remove.addEventListener("click", () => {
    wrap.remove();
    touched();
  });
  wrap.append(remove);
  return wrap;
}

function readRows(name, keys) {
  return [...$(name).querySelectorAll(`[data-row="${name}"]`)].map((wrap) => {
    const item = {};
    for (const key of keys) {
      const value = wrap.querySelector(`[data-key="${key}"]`).value.trim();
      if (value) item[key] = value;
    }
    return item;
  }).filter((item) => Object.keys(item).length);
}

// --- Live feedback ---------------------------------------------------------

const escapeHtml = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

function updatePreview() {
  const body = $("f-body").value;
  $("preview").innerHTML = escapeHtml(body)
    .replace(FIELD, (match) => `<span class="f">${match}</span>`);
  const count = (body.match(FIELD) || []).length;
  $("field-count").textContent = count ? `${count} field${count === 1 ? "" : "s"}` : "no fields";
}

// The quick checks, for the typos worth catching as they happen. The gateway
// checks everything again when you save, and is the one that decides.
function liveProblems(record) {
  const problems = [];
  const blocks = [["body", record.body || ""],
    ...(record.variants || []).map((v, i) => [`variants.${i}.body`, v.body || ""])];

  for (const [field, body] of blocks) {
    const unclosed = (body.match(/\[/g) || []).length - (body.match(/\]/g) || []).length;
    if (unclosed) {
      problems.push({ field, message: `The square brackets do not pair up (${
        unclosed > 0 ? `${unclosed} not closed` : `${-unclosed} not opened`}).` });
    }
    if (body.includes("\t")) {
      problems.push({ field, message: "There is a tab in here. Use spaces: tabs break alignment in an EPR." });
    }
    const smart = Object.keys(SMART).filter((c) => body.includes(c));
    if (smart.length) {
      problems.push({ field, fixable: true, message:
        "There are curly quotes, long dashes or non-breaking spaces in here. " +
        "They arrive in a letter as question marks." });
    }
  }
  return problems;
}

function showProblems(problems) {
  const host = $("problems");
  host.textContent = "";
  host.hidden = !problems.length;
  document.querySelectorAll(".is-wrong").forEach((el) => el.classList.remove("is-wrong"));

  for (const problem of problems) {
    const line = document.createElement("p");
    line.textContent = problem.message;
    if (problem.fixable) {
      const fix = document.createElement("button");
      fix.type = "button";
      fix.className = "ed-link";
      fix.textContent = "Straighten them";
      fix.addEventListener("click", straightenAll);
      line.append(" ", fix);
    }
    host.append(line);
    const element = fieldElement(problem.field);
    if (element) element.classList.add("is-wrong");
  }
}

// The gateway names the field a problem is in the way the record is shaped -
// "summary", or "evidence.1.name". Turn that into the thing on screen.
function fieldElement(field) {
  if (!field) return null;
  const simple = { title: "f-title", topic: "f-topic", kind: "f-kind", summary: "f-summary",
    body: "f-body", notes: "f-notes", credit: "f-credit", updated: "f-updated" }[field];
  if (simple) return $(simple);

  const [name, index, key] = field.split(".");
  if (name === "trials") return $("f-trials");
  if (name === "see_also") return $("f-see-also");
  if (name !== "evidence" && name !== "variants") return null;
  const wrap = $(name).querySelectorAll(`[data-row="${name}"]`)[Number(index)];
  return (key && wrap?.querySelector(`[data-key="${key}"]`)) || wrap || null;
}

const straighten = (text) =>
  text.replace(/[\u2018\u2019\u201c\u201d\u2013\u2014\u2026\u00a0]/g, (c) => SMART[c]);

function straightenAll() {
  for (const element of document.querySelectorAll("textarea, input[type=text]")) {
    const fixed = straighten(element.value);
    if (fixed !== element.value) element.value = fixed;
  }
  touched();
}

// Word and web pages are full of curly quotes, and a clinician pasting a
// paragraph in should not have to know that. Straighten on the way in.
function catchPaste(element) {
  element.addEventListener("paste", (event) => {
    const text = event.clipboardData?.getData("text");
    if (!text) return;
    const clean = straighten(text).replace(/\r\n/g, "\n").replace(/\t/g, "  ");
    event.preventDefault();
    if (!document.execCommand("insertText", false, clean)) {
      const { selectionStart: from, selectionEnd: to, value } = element;
      element.value = value.slice(0, from) + clean + value.slice(to);
      element.selectionStart = element.selectionEnd = from + clean.length;
    }
    if (clean !== text) note("status", "Straightened the quotes and dashes in what you pasted.");
    touched();
  });
}

function autosize(only) {
  for (const area of only ? [only] : document.querySelectorAll("textarea")) {
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight + 2, 900)}px`;
  }
}

function touched() {
  current = readForm();
  const first = !drafts.has(keyOf(current));
  drafts.set(keyOf(current), current);
  updatePreview();
  showProblems(liveProblems(current));
  note("status", "Not saved yet.");
  // The list only changes the first time a block is touched, when it gains its
  // unsaved-work dot. Rebuilding it on every keystroke would be wasted work.
  if (first) renderIndex();
}

// --- Saving ----------------------------------------------------------------

async function save() {
  const record = readForm();
  const problems = liveProblems(record);
  if (problems.length) {
    showProblems(problems);
    note("status", "Fix the above first.");
    return;
  }

  $("save").disabled = true;
  note("status", "Saving…");
  try {
    const { path, sha, ...content } = record;
    const response = await api("/api/save", {
      method: "POST",
      body: JSON.stringify({
        path: path || null,
        sha: sha || null,
        record: content,
        // Which fields this edit actually touched. Everything else is left in
        // the file exactly as it was written, so the change that shows up in
        // the history is the change that was made.
        changed: changedFields(content, saved),
      }),
    });
    const result = await response.json();

    if (response.status === 422) {
      showProblems(result.problems || []);
      note("status", "Not saved.");
      return;
    }
    if (!response.ok) {
      showProblems([{ message: result.error || "The editor's server would not save that." }]);
      note("status", "Not saved.");
      return;
    }

    const kept = { ...content, path: result.path, sha: result.sha };
    const existing = records.findIndex((r) => r.path === path || r.path === result.path);
    if (existing >= 0) records[existing] = kept; else records.push(kept);
    drafts.delete(keyOf(record));
    drafts.delete("new");
    select(kept);
    note("status", "Saved. It will be on the site in about a minute.");
  } catch (error) {
    if (error.message !== "signed out") {
      showProblems([{ message: "Could not reach the editor's server. Check your connection and try again." }]);
      note("status", "Not saved.");
    }
  } finally {
    $("save").disabled = false;
  }
}

// A field counts as changed when its value is not identical to the one this
// block was loaded with. Both sides come from the same JSON, so comparing them
// as JSON is exact: no field is reported unchanged because of how it looks.
function changedFields(content, base) {
  const ignore = (key) => key === "path" || key === "sha" || key.startsWith("_");
  const keys = new Set([...Object.keys(content), ...Object.keys(base || {})].filter((k) => !ignore(k)));
  return [...keys].filter((key) =>
    JSON.stringify(content[key] ?? null) !== JSON.stringify((base || {})[key] ?? null));
}

// --- Earlier versions ------------------------------------------------------

async function openHistory() {
  const host = $("history");
  host.hidden = false;
  host.textContent = "Loading…";
  const response = await api(`/api/history?path=${encodeURIComponent(current.path)}`);
  const { commits = [] } = await response.json();

  host.textContent = "";
  const earlier = commits.slice(1);
  if (!earlier.length) host.textContent = "This block has not been changed since it was written.";
  for (const commit of earlier) {
    const line = document.createElement("p");
    line.className = "ed-version";
    const when = new Date(commit.date);
    line.textContent = `${when.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}` +
      ` — ${commit.who}`;

    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "ed-link";
    restore.textContent = "Put this version back";
    restore.addEventListener("click", async () => {
      restore.disabled = true;
      restore.textContent = "Restoring…";
      const put = await api("/api/restore", {
        method: "POST",
        body: JSON.stringify({ path: current.path, ref: commit.sha }),
      });
      note("status", put.ok
        ? "Put back. Reload this page in a minute to edit the restored version."
        : "That version could not be restored.");
      restore.textContent = "Put this version back";
      restore.disabled = false;
    });
    line.append(" ", restore);
    host.append(line);
  }
}

async function openChanges() {
  $("changes").hidden = false;
  const host = $("changes-body");
  host.textContent = "Loading…";
  const response = await api("/api/changes");
  const { commits = [] } = await response.json();
  host.textContent = "";
  for (const commit of commits) {
    const line = document.createElement("p");
    const when = new Date(commit.date);
    line.innerHTML = `<strong>${escapeHtml(commit.message)}</strong><br>` +
      `<span class="ed-small">${escapeHtml(commit.who || "")} — ` +
      `${when.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}</span>`;
    host.append(line);
  }
  if (!commits.length) host.textContent = "Nothing yet.";
}

// --- Wiring ----------------------------------------------------------------

for (const topic of data.topics) {
  $("f-topic").append(new Option(topic.name, topic.slug));
}
for (const kind of data.kinds) {
  $("f-kind").append(new Option(kind.name, kind.slug));
}
for (const acronym of data.trials || []) {
  $("trial-list").append(new Option(acronym));
}
for (const record of records) {
  $("slug-list").append(new Option(record._slug));
}

$("signin").addEventListener("click", signIn);
$("signout").addEventListener("click", () => signOut());
$("search").addEventListener("input", renderIndex);
$("new-block").addEventListener("click", newBlock);
$("save").addEventListener("click", save);
$("history-open").addEventListener("click", openHistory);
$("changes-open").addEventListener("click", openChanges);
$("changes-close").addEventListener("click", () => { $("changes").hidden = true; });
$("checked-today").addEventListener("click", () => { $("f-updated").value = today(); touched(); });

$("form").addEventListener("input", (event) => {
  if (event.target.tagName === "TEXTAREA") autosize(event.target);
  touched();
});
$("form").addEventListener("submit", (event) => event.preventDefault());

for (const element of document.querySelectorAll("textarea, input[type=text]")) catchPaste(element);
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "s") {
    event.preventDefault();
    if (current) save();
  }
});
window.addEventListener("beforeunload", (event) => {
  if (!drafts.size) return;
  event.preventDefault();
  event.returnValue = "";
});

// A row added after the form was built needs its own paste handling.
for (const button of document.querySelectorAll("[data-add]")) {
  button.addEventListener("click", () => {
    const name = button.dataset.add;
    const fields = name === "evidence"
      ? [{ key: "name", label: "Name", type: "text", placeholder: "NICE NG245" },
         { key: "url", label: "Link", type: "url", placeholder: "https://" },
         { key: "note", label: "What it says that this block depends on", type: "textarea" }]
      : [{ key: "title", label: "Title", type: "text" },
         { key: "note", label: "When to use it", type: "text" },
         { key: "body", label: "The paste block", type: "textarea", rows: 8, mono: true }];
    const added = row(name, {}, fields);
    $(name).append(added);
    added.querySelectorAll("textarea, input[type=text]").forEach(catchPaste);
    added.querySelector("input, textarea").focus();
  });
}

await start();
