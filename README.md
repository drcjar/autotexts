# Respiratory Autotexts

Ready-to-paste text blocks for the respiratory clinic — consultation templates, patient
information, test explainers, results layouts and letters — each one showing the guideline or
trial it rests on.

Sister site to [respiratorytrials.org](https://respiratorytrials.org), and built the same way:
plain YAML, a Python script, no database, no server, no npm.

## Where it came from

In April 2024 Dr Angshu Bhowmik sent a new registrar at the Homerton the auto-texts he used with
his dictation software, with a note saying they were by no means perfect, that he changed them
from time to time, and that if we all helped each other out with good examples of letters this
might be a good thing.

His originals are the seed — the clerking skeleton, the bronchiectasis advice, the sputum
collection instructions, the non-attendance and discharge letters. What has been added is the
sourcing: every clinical block names the national or international guideline behind it, and where
a specific trial is the reason a sentence says what it says, that trial links to its record on
respiratorytrials.org.

## How it works

```
build.py                 generate site/ from data/ + templates/
validate.py              schema, referential integrity and paste-safety checks — CI gates on this
sitelib.py               shared loading, field parsing and defaulting
data/site.yaml           topics, kinds, navigation
data/autotexts/          one YAML file per block, filed by topic
data/local/              organisation-specific overlays (delete the directory to remove them all)
data/trials_index.json   acronym -> slug cache from respiratorytrials.org
templates/               Jinja2 templates
static/                  CSS, JS, favicon
tools/sync_trials.py     rebuild the trial index from a local respiratorytrials checkout
```

```bash
pip install -r requirements.txt
python3 validate.py && python3 build.py
python3 -m http.server -d site 8000
```

## The paste block

Square brackets are fields, left empty on purpose. The convention is Angshu's: Dragon's "Manage
auto-texts" treats `[]` as a stop you jump between with F1 and F2. Where the line does not make it
obvious what goes in the field, the hint is written inside the brackets — it is a prompt to the
person dictating and is copied along with everything else.

What the copy button puts on the clipboard is exactly the plain text in the YAML. The field
highlighting is a `<span>` around the brackets, so `textContent` is byte-identical to the source;
no citations, no attribution line, no formatting travel with it. The evidence panel is deliberately
outside the block.

## Adding a block

```yaml
title: New asthma patient
topic: asthma          # must exist in data/site.yaml
kind: consultation     # consultation | patient-info | test-info | results | letter | admin
summary: One line, shown on cards and in search.
updated: 2026-08-06    # validate warns after 18 months
body: |
  The text that gets pasted. Plain text only.
  Smoking status: []
variants:              # optional: a shorter or alternative form of the same block
  - title: ...
    body: |
      ...
notes: >-              # editorial: how to use it, and why it says what it says.
  Supports **bold** and [[TRIAL]] links.
evidence:
  - name: NICE NG245
    url: https://www.nice.org.uk/guidance/ng245
    note: What this guideline actually says that the block depends on.
trials: [SYGMA 1]      # must exist on respiratorytrials.org
see_also: [asthma-review]
```

`validate.py` fails the build on an unknown topic or kind, a duplicate slug, a trial or `see_also`
that does not exist, an evidence entry with no name, unbalanced brackets, a tab, markdown that has
crept into a paste block, or a smart quote — curly quotes and en dashes arrive in many EPRs as
replacement characters, so they are an error rather than a style preference. It warns on a clinical
block with no evidence cited, and on anything not reviewed for 18 months.

## Editing in a browser

There is an editor at [`/edit/`](https://autotexts.respiratorytrials.org/edit/), written for this
site: a block list on one side, a form on the other, and the paste block shown as it will look in
the record. It edits the YAML files in this repository directly — there is no content database.

Colleagues **sign in with a Google account**. A Cloudflare Worker in [`gateway/`](gateway/) checks
the address against a list, then does the GitHub side on their behalf with a GitHub App that only it
holds. Nobody needs a GitHub account, a token, or to know that any of this is in git.

A save **goes live**: the gateway commits to `main` and the site rebuilds itself, so the change is
in the record a minute later. This is on purpose. The first version of this put every save in a pull
request for review, which sounds right and in practice means a colleague fixes a wrong phone number,
sees "waiting for review", and the fix sits there. These are templates a clinician reads and edits
before anything reaches a patient, and the person correcting one is usually the person who found the
error in clinic. The safety net is that mistakes are cheap to undo: every block has its history in
the editor, and **Put this version back** restores any earlier one.

What stops a bad save is checking rather than reviewing. The gateway applies the same rules as
`validate.py` before it writes anything, so a curly quote, an unbalanced field bracket or a trial
acronym that is not on respiratorytrials.org comes back as a message in the form. `validate.py`
itself still runs in CI as the backstop, and with `main` protected a block that somehow got past the
gateway never reaches the site.

Saving rewrites only the fields that were edited, so a one-word correction is a one-line commit:
`tools/check_editor_yaml.py` checks that against every block in the repository.

**Adding an editor** is adding their Google address to the Worker's `ALLOWED_EMAILS` secret;
removing them takes effect on their next request. Setup from nothing is in
[`gateway/README.md`](gateway/README.md). Without `editor.gateway` set in `data/site.yaml`, `/edit/`
still loads but says that editing is not switched on.

The form is built at build time from `data/site.yaml` by `editor_data()` in `build.py` — the same
topics and kinds the site is built with, so the two cannot drift, and the gateway reads that file
too rather than keeping its own copy.

Three things the editor deliberately will not do: delete a block, change a block's web address when
it is retitled (the address is in colleagues' bookmarks and in other blocks' `see_also`), or touch
anything outside `data/autotexts/`. All three are done in the repository, where they are harder to
do by accident.


## The local layer

`data/local/*.yaml` holds organisation-specific blocks: phone numbers, booking systems, where to
drop a sample. They are facts about a building rather than about medicine, they go out of date
faster than anything else here, and they render on their own pages with a warning saying so.

Delete `data/local/` and every organisation-specific detail leaves the site in one step. Forking
this for another trust means rewriting that one directory.

## Caveats

Templates, not decisions. Nothing here is approved by any trust, college or society. A template
makes it easy to write a fluent letter about a consultation that did not happen; that risk comes
with the time it saves.

The site holds no patient data and asks for none — you copy from it, and the filling in happens in
your own record system.

Blocks go out of date the moment a guideline moves. Corrections are the most useful thing you can
send.
