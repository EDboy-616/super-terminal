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

test("preserves C1 CSI sequences and restores their foreground", () => {
  const output = colorizeSignedNumbers("\u009b31m+1.20\u009b0m -2.30");
  assert.ok(output.includes("\u009b31m"));
  assert.ok(output.includes(`${POSITIVE}+1.20\u001b[31m`));
  assert.ok(output.includes(`${NEGATIVE}-2.30\u001b[39m`));
});

test("does not color numeric payloads inside OSC image protocols", () => {
  const input = "\u001b]1337;File=inline=1;width=80;height=40:MTIzNDU2Nzg5MA==\u0007+1.25";
  const output = colorizeSignedNumbers(input);
  assert.ok(output.startsWith("\u001b]1337;File=inline=1;width=80;height=40:MTIzNDU2Nzg5MA==\u0007"));
  assert.ok(output.includes(`${POSITIVE}+1.25`));
});

test("does not color numeric payloads inside DCS SIXEL sequences", () => {
  const input = "\u001bP0;1;0q#0;2;100;100;100#1~+1.25\u001b\\-2.50";
  const output = colorizeSignedNumbers(input);
  assert.ok(output.startsWith("\u001bP0;1;0q#0;2;100;100;100#1~+1.25\u001b\\"));
  assert.ok(output.includes(`${NEGATIVE}-2.50`));
});

test("buffers incomplete DCS sequences across output chunks", () => {
  const colorizer = new TerminalNumberColorizer();
  assert.equal(colorizer.write("before\u001bP0;1;0q#0;2;100"), "before");
  const output = colorizer.write(";100;100#1~\u001b\\+1.25");
  assert.ok(output.startsWith("\u001bP0;1;0q#0;2;100;100;100#1~\u001b\\"));
  assert.ok(output.includes(`${POSITIVE}+1.25`));
});

test("caps unbounded incomplete ANSI buffering", () => {
  const colorizer = new TerminalNumberColorizer();
  const output = colorizer.write(`\u001b]${"x".repeat(100_000)}`);
  assert.ok(output.length <= 64 * 1024);
  assert.equal(colorizer.write("\u0007+1.25").includes(`${POSITIVE}+1.25`), true);
});
