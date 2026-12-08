import assert from "node:assert/strict";
import test from "node:test";
import { TerminalNumberColorizer, colorizeSignedNumbers } from "../src/terminal-colors.ts";

const POSITIVE = "\u001b[38;2;255;59;48m";
const NEGATIVE = "\u001b[38;2;99;214;139m";

test("colors signed and fractional numbers with China-market conventions", () => {
  const output = colorizeSignedNumbers("+1.25 -2.50 0 42 3.5% +7 -8");
  assert.ok(output.includes(`${POSITIVE}+1.25`));
  assert.ok(output.includes(`${NEGATIVE}-2.50`));
  assert.ok(output.includes(`${POSITIVE}3.5%`));
  assert.ok(output.includes(`${POSITIVE}+7`));
  assert.ok(output.includes(`${NEGATIVE}-8`));
  assert.ok(!output.includes(`${POSITIVE}0`));
  assert.ok(!output.includes(`${POSITIVE}42`));
});

test("does not color version, time, path, or identifier numbers", () => {
  const input = "v1.2.3 12:41:02 terminal-1 D:\\project2 file.ts";
  assert.equal(colorizeSignedNumbers(input), input);
});

test("preserves ANSI sequences and restores the previous foreground", () => {
  const output = colorizeSignedNumbers("\u001b[31m+1.20\u001b[0m -2.30");
  assert.ok(output.includes("\u001b[31m"));
  assert.ok(output.includes(`${POSITIVE}+1.20\u001b[31m`));
  assert.ok(output.includes("\u001b[0m"));
  assert.ok(output.includes(`${NEGATIVE}-2.30\u001b[39m`));
});

test("buffers incomplete ANSI sequences across output chunks", () => {
  const colorizer = new TerminalNumberColorizer();
  assert.equal(colorizer.write("\u001b[31"), "");
  const output = colorizer.write("m+1.20");
  assert.ok(output.includes("\u001b[31m"));
  assert.ok(output.includes(`${POSITIVE}+1.20\u001b[31m`));
});
