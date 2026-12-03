// The post-deploy D1 changes() check (#1028): its verdict logic, with the engine stubbed.
// The live run is `node scripts/check-d1-changes.mjs --db <name> --remote`.

import { describe, it, expect } from "vitest";
// @ts-expect-error plain .mjs without types
import { STEPS, judge, readingsOf, main } from "./scripts/check-d1-changes.mjs";

const answer = (meta: number | null, fn: number | null) =>
  JSON.stringify([{ results: [], success: true, meta: meta === null ? {} : { changes: meta } }, { results: fn === null ? [] : [{ c: fn }], success: true, meta: {} }]);

describe("check-d1-changes verdicts", () => {
  it("passes when every reported reading equals the expectation", () => {
    expect(judge("x", 1, { status: 0, stdout: answer(1, 1) }).ok).toBe(true);
    expect(judge("x", 0, { status: 0, stdout: answer(null, 0) }).ok, "a store with only changes()").toBe(true);
    expect(judge("x", null, { status: 0, stdout: "[]" }).ok, "a step with no expectation only has to run").toBe(true);
  });
  it("fails on a wrong count, on disagreeing readings, on no reading and on a statement that did not run", () => {
    expect(judge("x", 1, { status: 0, stdout: answer(0, 0) }).ok).toBe(false);
    expect(judge("x", 1, { status: 0, stdout: answer(1, 0) }).ok).toBe(false);
    expect(judge("x", 1, { status: 0, stdout: answer(null, null) }).ok, "could not measure is a FAIL").toBe(false);
    expect(judge("x", 1, { status: 1, stdout: "" }).ok).toBe(false);
    expect(readingsOf("not json")).toEqual({ meta: null, fn: null });
  });
  it("main exits 0 against an engine that answers as the code assumes, 1 against one that does not", () => {
    const quiet = console.log;
    console.log = () => {};
    try {
      // The engine is asked the steps in order, so answer by position.
      const engine = (shift: number) => {
        let i = 0;
        return () => {
          const e = STEPS[i++ % STEPS.length][2] as number | null;
          return { status: 0, stdout: e === null ? answer(null, null) : answer(e + shift, e + shift) };
        };
      };
      const good = engine(0);
      const bad = engine(1);
      expect(main(["--db", "x", "--local"], good)).toBe(0);
      expect(main(["--db", "x", "--local"], bad)).toBe(1);
    } finally {
      console.log = quiet;
    }
  });
});
