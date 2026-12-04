#!/usr/bin/env node
// What the deploy log shows of `wrangler deploy` (deploy log hygiene).
//
// wrangler prints a binding table that includes plain var VALUES, with their line breaks. The
// deploy step writes wrangler's stdout and stderr to a file only. This script reads that file and
// prints exactly two lines, BUILT HERE and never copied from the file:
//
//   deploy ok
//   version_id=<id>
//
// <id> is a lowercase UUID taken from a line that is, after color codes are removed, exactly
// `Current Version ID: <uuid>` (blanks around it allowed) and holds no other control character.
// Zero candidate ids, or more than one distinct id, fails closed with a fixed text. Nothing else
// of wrangler's output is ever echoed.
//
// USAGE: node deploy-log.mjs check <wrangler-output-file>
// Exit 0 ok, 1 fail closed (fixed text on stdout), 2 usage.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ANSI = /\x1b\[[0-9;]*m/g;
// Any control character (C0, DEL, C1) other than a tab, and the Unicode line/paragraph separators.
const CONTROL = new RegExp("[\\x00-\\x08\\x0a-\\x1f\\x7f-\\x9f" + String.fromCharCode(0x2028, 0x2029) + "]");
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const LINE = new RegExp(`^[ \\t]*Current Version ID: (${UUID})[ \\t]*$`);

/** The distinct candidate version ids in the text, in order of first appearance. */
export function candidateIds(text) {
  const ids = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(ANSI, "");
    if (CONTROL.test(line)) continue;
    const m = LINE.exec(line);
    if (m && !ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

function main(argv) {
  const [mode, file] = argv;
  if (mode !== "check" || !file) {
    console.error("usage: deploy-log.mjs check <wrangler-output-file>");
    return 2;
  }
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    console.log("::error::wrangler deploy output could not be read; failing closed (output withheld)");
    return 1;
  }
  const ids = candidateIds(text);
  if (ids.length !== 1) {
    console.log("::error::wrangler deploy output did not carry exactly one version id; failing closed (output withheld)");
    return 1;
  }
  console.log("deploy ok");
  console.log(`version_id=${ids[0]}`);
  return 0;
}

const here = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === here) {
  process.exit(main(process.argv.slice(2)));
}
