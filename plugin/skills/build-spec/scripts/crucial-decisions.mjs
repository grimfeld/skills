#!/usr/bin/env node
// A project's own crucial-decision kinds, from its docs/agents/shipping.md.
// build-spec, pr-review and spec-me read it, as references/crucial-decisions.md says.
//
//   node crucial-decisions.mjs < shipping.md
//     Reads the optional line `Crucial decisions also: <item>, <item>, …`
//     (bold and a list marker allowed, label in any case; the first such line wins).
//     Prints {"also": [<item>, …]}: the items trimmed, in order, without duplicates
//     or a trailing period; [] when the line is missing or its list is empty.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const clean = (line) => line.replace(/\*\*/g, "").replace(/^\s*[-*]\s*/, "").trim();

export function parseCrucialAlso(shippingMd = "") {
  for (const raw of shippingMd.split("\n")) {
    const m = clean(raw).match(/^Crucial decisions also:\s*(.*)$/i);
    if (!m) continue;
    const items = m[1].trim().replace(/\.$/, "").split(",").map((s) => s.trim()).filter(Boolean);
    return [...new Set(items)];
  }
  return [];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(JSON.stringify({ also: parseCrucialAlso(readFileSync(0, "utf8")) }) + "\n");
  } catch (e) {
    process.stderr.write(`crucial-decisions: ${e.message}\n`);
    process.exit(1);
  }
}
