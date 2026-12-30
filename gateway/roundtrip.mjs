// Reads jobs as JSON on stdin and writes back the YAML the gateway would save
// for each: {record, original, changed}. With an original and a list of the
// fields that changed it merges, as a save of an existing block does; without
// one it writes a fresh file, as a new block does.
//
// Only here so tools/check_editor_yaml.py can drive the gateway's own writer
// from Python. Nothing in production calls it.
import { toYaml, mergeYaml } from "./worker.mjs";

const input = await new Promise((resolve) => {
  let text = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { text += chunk; });
  process.stdin.on("end", () => resolve(text));
});

const written = JSON.parse(input).map(({ record, original, changed }) =>
  (original && Array.isArray(changed) ? mergeYaml(original, record, changed) : toYaml(record)));

process.stdout.write(JSON.stringify(written));
