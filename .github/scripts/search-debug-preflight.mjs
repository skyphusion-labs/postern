#!/usr/bin/env node
// Warn when a tagged deploy ships SEARCH_DEBUG or SEARCH_DEBUG_UNTIL in its wrangler vars (#1038 S3).
//
// SEARCH_DEBUG arms the operator debug route. A release made while the environment config still
// holds the armed copy would arm the new release. SEARCH_DEBUG_UNTIL bounds that to its window,
// so this is a WARNING, not a refusal: it names the variable, never the value.
//
// A config it cannot read is also a warning that says the check did not run (an absent check must
// not read like a passed one); the other preflights in deploy.yml already refuse such a config.
//
// USAGE: node search-debug-preflight.mjs <deploy-config.json(c)>
// Exit 0 always for a readable or unreadable config (warning only). Exit 2 = usage.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripJsonc, configVars } from "./forwarding-preflight.mjs";

export const SEARCH_DEBUG_NAMES = ["SEARCH_DEBUG", "SEARCH_DEBUG_UNTIL"];

/** The names from SEARCH_DEBUG_NAMES present in a vars object (null/absent = none). */
export function searchDebugVarsPresent(vars) {
  if (!vars || typeof vars !== "object") return [];
  return SEARCH_DEBUG_NAMES.filter((n) => Object.prototype.hasOwnProperty.call(vars, n));
}

function main(argv) {
  const [configPath] = argv;
  if (!configPath) {
    console.error("usage: search-debug-preflight.mjs <deploy-config.json(c)>");
    return 2;
  }
  let vars;
  try {
    vars = configVars(JSON.parse(stripJsonc(readFileSync(configPath, "utf8"))));
  } catch (e) {
    console.log(`::warning title=Search debug preflight::Could not read ${configPath} (${e.message}); whether it ships SEARCH_DEBUG is UNKNOWN.`);
    return 0;
  }
  const found = searchDebugVarsPresent(vars);
  if (found.length === 0) {
    console.log("Search debug preflight OK: neither SEARCH_DEBUG nor SEARCH_DEBUG_UNTIL is in the vars about to ship.");
    return 0;
  }
  console.log(`::warning title=Search debug preflight::The vars about to ship name ${found.join(" and ")}. If SEARCH_DEBUG is on, this release arms the operator debug route until SEARCH_DEBUG_UNTIL (at most 2h from the Worker clock; with no valid expiry it stays OFF). Remove both from the operator config unless a measurement window is intended.`);
  return 0;
}

const here = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === here) {
  process.exit(main(process.argv.slice(2)));
}
