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
// USAGE: node search-debug-preflight.mjs <deploy-config.json(c)> [<secrets.json> <http-status>]
// With the secret list it also warns when SEARCH_DEBUG or SEARCH_DEBUG_UNTIL is a Worker secret (names only).
// Exit 0 always for a readable or unreadable config (warning only). Exit 2 = usage.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripJsonc, configVars, parseFailureText, statusText } from "./forwarding-preflight.mjs";

export const SEARCH_DEBUG_NAMES = ["SEARCH_DEBUG", "SEARCH_DEBUG_UNTIL"];

/** The names from SEARCH_DEBUG_NAMES present in a vars object (null/absent = none). */
export function searchDebugVarsPresent(vars) {
  if (!vars || typeof vars !== "object") return [];
  return SEARCH_DEBUG_NAMES.filter((n) => Object.prototype.hasOwnProperty.call(vars, n));
}

const UNKNOWN_SUFFIX = "whether it ships SEARCH_DEBUG is UNKNOWN.";

function unknown(what) {
  console.log(`::warning title=Search debug preflight::${what}; ${UNKNOWN_SUFFIX}`);
  return 0;
}

/** Names (never values) from a Cloudflare secret-list body that match SEARCH_DEBUG_NAMES; null = unreadable. */
export function searchDebugSecretNames(body) {
  const list = Array.isArray(body) ? body : body && Array.isArray(body.result) ? body.result : null;
  if (list === null || (body && body.success === false)) return null;
  const names = list.map((x) => (x && typeof x === "object" ? x.name : undefined));
  return SEARCH_DEBUG_NAMES.filter((n) => names.includes(n));
}

function main(argv) {
  const [configPath, secretsPath, statusRaw] = argv;
  if (!configPath) {
    console.error("usage: search-debug-preflight.mjs <deploy-config.json(c)> [<secrets.json> <http-status>]");
    return 2;
  }
  let config;
  try {
    config = JSON.parse(stripJsonc(readFileSync(configPath, "utf8")));
  } catch (e) {
    // Fixed text: the parser message quotes the text it choked on, which can be a config value.
    return unknown(`Could not read ${configPath} (${parseFailureText(e)})`);
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return unknown(`The deploy config ${configPath} is not a JSON object`);
  }
  const vars = configVars(config);
  if (vars === null) return unknown(`The deploy config ${configPath} has a vars key that is not an object`);
  const found = searchDebugVarsPresent(vars);

  let secretsFound = [];
  let secretsUnknown = "";
  if (secretsPath !== undefined) {
    const status = String(statusRaw);
    if (status === "404") {
      secretsFound = []; // no Worker yet, so no secrets
    } else if (status !== "200") {
      secretsUnknown = `The Worker secret list could not be read (HTTP ${statusText(statusRaw)})`;
    } else {
      try {
        const names = searchDebugSecretNames(JSON.parse(readFileSync(secretsPath, "utf8")));
        if (names === null) secretsUnknown = "The Worker secret list carried no result array";
        else secretsFound = names;
      } catch (e) {
        secretsUnknown = `The Worker secret list ${parseFailureText(e)}`;
      }
    }
  }

  if (secretsFound.length > 0) {
    console.log(`::warning title=Search debug preflight::The Worker secret list names ${secretsFound.join(" and ")}. A secret survives every deploy and this release does not clear it. If SEARCH_DEBUG is on, the route is armed until SEARCH_DEBUG_UNTIL (at most 2h). Delete the secret unless a measurement window is intended.`);
  }
  if (found.length > 0) {
    console.log(`::warning title=Search debug preflight::The vars about to ship name ${found.join(" and ")}. If SEARCH_DEBUG is on, this release arms the operator debug route until SEARCH_DEBUG_UNTIL (at most 2h from the Worker clock; with no valid expiry it stays OFF). Remove both from the operator config unless a measurement window is intended.`);
  }
  if (secretsUnknown) return unknown(secretsUnknown + " (the vars were checked)");
  if (found.length === 0 && secretsFound.length === 0) {
    console.log("Search debug preflight OK: neither SEARCH_DEBUG nor SEARCH_DEBUG_UNTIL is in the vars about to ship" + (secretsPath !== undefined ? " or the Worker secret list." : "."));
  }
  return 0;
}

const here = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === here) {
  process.exit(main(process.argv.slice(2)));
}
