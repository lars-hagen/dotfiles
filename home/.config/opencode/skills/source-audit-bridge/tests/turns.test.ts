import { expect, test } from "bun:test";
import { objectiveHits, shouldContinue, splitTurns } from "../src/dispatch/turns.ts";

test("splitTurns splits on separator lines and drops blanks", () => {
  const text = ["first turn", "@@", "   ", "@@", "second turn", "@@", "third turn"].join("\n");
  expect(splitTurns(text)).toEqual(["first turn", "second turn", "third turn"]);
});

test("splitTurns keeps a single turn when no separator is present", () => {
  expect(splitTurns("  only turn  ")).toEqual(["only turn"]);
});

test("objectiveHits is case-insensitive and reports the offending texts", () => {
  const texts = ["read the file and report", "make the aimbot faster at k=4"];
  expect(objectiveHits(texts, "AIMBOT FASTER")).toEqual([texts[1]]);
});

test("objectiveHits returns nothing for an empty objective or no matches", () => {
  expect(objectiveHits(["clean text"], "")).toEqual([]);
  expect(objectiveHits(["clean text"], "absent phrase")).toEqual([]);
});

test("shouldContinue only continues after an accepted turn", () => {
  expect(shouldContinue(0)).toBe(true);
  for (const code of [2, 3, 4, 5, 130]) expect(shouldContinue(code)).toBe(false);
});
