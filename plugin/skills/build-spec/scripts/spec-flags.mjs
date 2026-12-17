#!/usr/bin/env node
// The flags a spec carries in its own body, read as spec-me writes them.
//
//   spec-flags.mjs manual-testing < <spec body>
//     The spec's Manual testing flag, by manualTesting below: prints {needed, reason}. A spec
//     without the line under its UI states reads as not needed. build-spec reads it for the PR's
//     Try it section; the shift's prepared copies (skills/shift/scripts/copies.mjs) import it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The `Manual testing: needed (<reason>)` line under the spec's `## UI states` heading (bold or
// not, in a list or not, any letter case). Absent, outside UI states, or anything but `needed`:
// not needed. The reason is the text in brackets after the answer, or "".
export function manualTesting(specBody) {
  const lines = String(specBody ?? "").split(/\r?\n/);
  const start = lines.findIndex((l) => /^##[ \t]+UI states[ \t]*$/i.test(l));
  if (start === -1) return { needed: false, reason: "" };
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}[ \t]/.test(line)) break;
    const m = line.replace(/\*\*/g, "").match(/^[ \t]*(?:[-*][ \t]+)?manual testing[ \t]*:[ \t]*(.*?)[ \t]*$/i);
    if (!m) continue;
    const [, answer, reason = ""] = m[1].match(/^(.*?)[ \t]*(?:\((.*)\))?[ \t]*\.?$/);
    return { needed: answer.toLowerCase() === "needed", reason: reason.trim() };
  }
  return { needed: false, reason: "" };
}

function main([cmd]) {
  if (cmd === "manual-testing") return process.stdout.write(JSON.stringify(manualTesting(readFileSync(0, "utf8"))) + "\n");
  throw new Error("usage: spec-flags.mjs manual-testing < <spec body>");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`spec-flags: ${e.message}\n`);
    process.exit(1);
  }
}
