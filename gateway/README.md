# The editor's gateway

A Cloudflare Worker, in one file, with no dependencies. It is the only thing
behind the editor at [`/edit/`](https://autotexts.respiratorytrials.org/edit/):

- **Signs editors in with Google.** The address has to be in `ALLOWED_EMAILS`,
  and that list is checked on every request, so taking someone off it stops
  them straight away. Nobody needs a GitHub account.
- **Checks a block before it is saved** — the same rules `validate.py` applies,
  so a curly quote or an unbalanced bracket is a message in the form rather
  than a failed build twenty minutes later.
- **Writes it to `data/autotexts/` on `main`**, using a GitHub App token that
  only the Worker holds. The site rebuilds itself and the change is live in
  about a minute.

Nothing else is reachable through it: it will only read and write files
matching `data/autotexts/<topic>/<block>.yaml`.

`node gateway/test.mjs` runs its tests with Google and GitHub mocked out, and
`python3 tools/check_editor_yaml.py` checks what it would write back into every
block in the repository. CI runs both.

## Setting it up

About half an hour, once. You need a Cloudflare account (the free plan is
plenty), a Google account, and admin on the GitHub repository.

### 1. Deploy the Worker, to get its address

```bash
cd gateway
npx wrangler login
npx wrangler deploy
```

It prints an address like `https://autotexts-editor.<you>.workers.dev`. That is
the **gateway URL** below. It will not work yet — it has no secrets.

### 2. A GitHub App, to do the writing

[github.com/settings/apps/new](https://github.com/settings/apps/new):

- Name: anything, e.g. `autotexts-editor`. Homepage URL: the site.
- Webhook: untick **Active**.
- Repository permissions: **Contents** read and write. Nothing else.
- Where can it be installed: **Only on this account**.

Create it, then on its page:

- Note the **App ID**.
- **Generate a private key**. GitHub gives it in a format Workers cannot read,
  so convert it:
  `openssl pkcs8 -topk8 -nocrypt -in downloaded.pem -out key.pem`
- **Install App** → Only select repositories → `autotexts`.

### 3. A Google OAuth client, to do the signing in

In the [Google Cloud console](https://console.cloud.google.com/), in a new project:

- **APIs & Services → OAuth consent screen**: External; app name and support
  email; no extra scopes. Publish it (**In production**) — with only name and
  email requested, Google does not need to review it.
- **Credentials → Create credentials → OAuth client ID**: Web application.
  Authorised redirect URI: `<gateway URL>/callback`.

Note the **client ID** and **client secret**.

### 4. Give the Worker its secrets

From `gateway/`:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_APP_PRIVATE_KEY < key.pem
openssl rand -base64 48 | npx wrangler secret put SESSION_SECRET
npx wrangler secret put ALLOWED_EMAILS       # you@gmail.com, colleague@gmail.com
```

Then delete both `.pem` files from your machine; GitHub can issue another key
if one is ever needed.

### 5. Point the editor at it

In `data/site.yaml`, set `editor.gateway` to the gateway URL and push. Once the
site has rebuilt, `/edit/` offers **Sign in with Google**.

### 6. Protect `main` (worth doing)

Settings → Rules → add a ruleset for `main` requiring the **build** check to
pass. The gateway checks a block before writing it, but this is what stops a
block that somehow got past it from reaching the site.

## Day to day

- **Add or remove an editor:** `npx wrangler secret put ALLOWED_EMAILS` with the
  new list. Removal takes effect on their next request.
- **Sign everyone out:** set a new `SESSION_SECRET`.
- **Something went wrong:** `npx wrangler tail` shows the Worker's log live.
- **Working on the editor itself:** `SITE_ORIGINS` includes
  `http://localhost:8000`, so `python3 build.py && python3 -m http.server -d site
  8000` edits through the deployed gateway against the real repository. To work
  on it without touching the repository, point `editor.gateway` at a local
  stand-in instead.

## What it does not do

- **Delete a block.** Editors can empty a field, but removing a whole block is
  done in the repository. Deleting clinical content deserves the extra step.
- **Rename a block's web address.** Retitling changes the heading, not the file
  name: the address is in colleagues' bookmarks and in other blocks' `see_also`.
- **Edit anything but blocks.** `site.yaml`, the templates and the local layer
  are not reachable through it.
