#!/usr/bin/env python3
"""Check what the editor would write back into data/autotexts/.

The editor sends a record as JSON and the gateway writes the YAML file itself,
so the gateway contains a small YAML writer. Three things have to hold, and
each one is checked here against every block in the repository:

  1. Saving a block nobody changed changes nothing at all. The history of this
     repository is the record of what changed clinically; a save that reformats
     the file buries a one-word correction in a hundred lines of noise.
  2. Editing one field rewrites that field and leaves the rest alone.
  3. Whatever is written reads back as the same block. A fold in the wrong
     place or a quote that changes meaning fails here rather than in a letter.

    python3 tools/check_editor_yaml.py
"""

import json
import pathlib
import subprocess
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

import yaml  # noqa: E402

import sitelib as lib  # noqa: E402

WRITER = lib.ROOT / "gateway" / "roundtrip.mjs"

# Blocks nobody has written yet, but somebody will: the shapes that break a
# YAML writer. A colleague typing a colon into a title, a block whose first
# line is indented, a drug name YAML would rather read as a number, and the
# words YAML turns into booleans if they are left unquoted.
AWKWARD = [
    {
        "title": "Asthma: annual review",
        "topic": "asthma",
        "kind": "consultation",
        "summary": "A summary with a colon: and a #hash, and a 'quote'.",
        "body": "  Indented first line: []\nSecond line\n\n  No tabs, actual spaces\n",
        "notes": "Two paragraphs.\n\nThe second one, with **bold** which is allowed in notes.",
        "evidence": [
            {"name": "NICE NG245", "url": "https://www.nice.org.uk/guidance/ng245",
             "note": "Says: do the test first."},
            {"name": "2026"},
        ],
        "trials": ["SYGMA 1", "CAPTAIN"],
        "see_also": ["asthma-review"],
        "variants": [
            {"title": "Short form", "note": "When time is short: use this.",
             "body": "Name: []\nPlan: []"},
        ],
        "credit": "Angshu Bhowmik",
        "updated": "2026-03-01",
    },
    {
        "title": "No",
        "topic": "clinic",
        "kind": "admin",
        "summary": "Yes",
        "body": "Dose [] mg\n100% predicted\n- a dash to start a line\n[] at the start too",
        "notes": "   leading and trailing spaces   ",
        "credit": "y",
    },
]


def as_the_site_reads_it(record):
    """The record with the fields the loader fills in, for comparing by meaning."""
    record = dict(record)
    for key in ("_path", "slug", "path", "sha", "_slug"):
        record.pop(key, None)
    record["body"] = lib.normalise_body(record.get("body") or "")
    for variant in record.get("variants") or []:
        variant["body"] = lib.normalise_body(variant.get("body") or "")
    # A date and the string of that date are the same fact to the site; the
    # editor only ever sends strings.
    if record.get("updated"):
        record["updated"] = str(record["updated"])
    return {k: v for k, v in record.items() if v not in (None, "", [], {})}


def write(jobs):
    """Run each job through the gateway's own writer."""
    return json.loads(subprocess.run(
        ["node", str(WRITER)],
        input=json.dumps(jobs),
        capture_output=True,
        text=True,
        check=True,
    ).stdout)


def differences(before, after):
    return [key for key in set(before) | set(after) if before.get(key) != after.get(key)]


def main():
    paths = sorted(lib.AUTOTEXTS_DIR.rglob("*.yaml"))
    problems = []

    # 1. An untouched save writes the file back byte for byte.
    records = [as_the_site_reads_it(lib.read_yaml(path)) for path in paths]
    for path, written in zip(paths, write([
        {"record": record, "original": path.read_text(encoding="utf-8"), "changed": []}
        for path, record in zip(paths, records)
    ])):
        if written != path.read_text(encoding="utf-8"):
            problems.append(f"{path.relative_to(lib.ROOT)}: saving it unchanged would rewrite the file")

    # 2. Editing the paste block rewrites the paste block and nothing else.
    edited = []
    for record in records:
        changed = dict(record)
        changed["body"] = f"{record['body']}\nAdded line for the test: []"
        edited.append(changed)
    for path, record, written in zip(paths, edited, write([
        {"record": record, "original": path.read_text(encoding="utf-8"), "changed": ["body"]}
        for path, record in zip(paths, edited)
    ])):
        name = path.relative_to(lib.ROOT)
        before = path.read_text(encoding="utf-8").split("\n")
        after = written.split("\n")
        touched = [line for line in after if line not in before]
        if not any("Added line for the test" in line for line in touched):
            problems.append(f"{name}: an edit to the paste block did not reach the file")
        strays = [line for line in touched if "Added line for the test" not in line]
        if strays:
            problems.append(f"{name}: editing the paste block also rewrote {len(strays)} other line(s): "
                            f"{strays[0].strip()[:60]!r}")

    # 3. Everything written reads back as the same block, including shapes no
    #    file in the repository has yet.
    cases = [(str(path.relative_to(lib.ROOT)), record) for path, record in zip(paths, records)]
    cases += [(f"awkward case {n + 1}", as_the_site_reads_it(case)) for n, case in enumerate(AWKWARD)]
    for (name, record), written in zip(cases, write([
        {"record": record, "original": None, "changed": None} for _, record in cases
    ])):
        try:
            reloaded = yaml.safe_load(written)
        except yaml.YAMLError as exc:
            problems.append(f"{name}: the editor would write YAML that does not parse: {exc}")
            continue
        before, after = as_the_site_reads_it(record), as_the_site_reads_it(reloaded)
        for key in differences(before, after):
            problems.append(f"{name}: {key} came back different\n"
                            f"    was: {before.get(key)!r}\n    now: {after.get(key)!r}")

    for problem in problems:
        print(f"error: {problem}", file=sys.stderr)
    print(f"{len(paths)} blocks and {len(AWKWARD)} awkward cases checked through the editor: "
          f"{len(problems)} problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
