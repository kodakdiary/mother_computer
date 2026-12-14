import assert from "node:assert/strict";
import test from "node:test";
import { formatPresentationPoints, formatRawScore } from "../dist/presentation.mjs";

test("発表用得点は整数で表示する", () => {
  const cases = [
    [40, "40"], [38.25, "38"], [38.75, "39"], [0, "0"], [86, "86"],
    [Infinity, "—"], [NaN, "—"], ["40", "—"], [null, "—"],
  ];
  for (const [value, expected] of cases) {
    assert.equal(formatPresentationPoints(value), expected);
  }
});

test("UI/UX素点は必要な小数桁を残して表示する", () => {
  const cases = [
    ["40.00", "40"],
    ["38.000000", "38"],
    ["20.000", "20"],
    ["12.5000", "12.5"],
    ["0.000", "0"],
    ["0.2500", "0.25"],
    ["001.5000", "1.5"],
    ["18.00000000000000000000000001", "18.00000000000000000000000001"],
  ];
  for (const [value, expected] of cases) {
    assert.equal(formatRawScore(value), expected);
  }
});
