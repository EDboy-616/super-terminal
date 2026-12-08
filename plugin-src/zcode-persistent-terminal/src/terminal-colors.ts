const POSITIVE = "\u001b[38;2;255;59;48m";
const NEGATIVE = "\u001b[38;2;99;214;139m";
const DEFAULT_FOREGROUND = "39";

const ANSI_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
const NUMBER_TOKEN = /(?<![\w.:-])([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(%?)(?![\w.:])/g;

function updateForeground(current: string, sequence: string): string {
  if (!sequence.startsWith("\u001b[") || !sequence.endsWith("m")) return current;
  const body = sequence.slice(2, -1);
  if (!body) return DEFAULT_FOREGROUND;
  const params = body.split(";").map((part) => part === "" ? 0 : Number(part));
  let foreground = current;

  for (let index = 0; index < params.length; index += 1) {
    const code = params[index];
    if (code === 0) {
      foreground = DEFAULT_FOREGROUND;
    } else if (code === 39) {
      foreground = DEFAULT_FOREGROUND;
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      foreground = String(code);
    } else if (code === 38 && params[index + 1] === 5 && Number.isInteger(params[index + 2])) {
      foreground = `38;5;${params[index + 2]}`;
      index += 2;
    } else if (
      code === 38
      && params[index + 1] === 2
      && Number.isInteger(params[index + 2])
      && Number.isInteger(params[index + 3])
      && Number.isInteger(params[index + 4])
    ) {
      foreground = `38;2;${params[index + 2]};${params[index + 3]};${params[index + 4]}`;
      index += 4;
    }
  }

  return foreground;
}

function colorizeSegment(segment: string, foreground: string): string {
  return segment.replace(NUMBER_TOKEN, (token, raw: string, suffix: string) => {
    const explicitSign = raw.startsWith("+") || raw.startsWith("-");
    const fractional = raw.includes(".") || raw.includes(",");
    if (!explicitSign && !fractional && suffix !== "%") return token;

    const value = Number(raw.replaceAll(",", ""));
    if (!Number.isFinite(value) || value === 0) return token;

    const color = value > 0 ? POSITIVE : NEGATIVE;
    const restore = foreground === DEFAULT_FOREGROUND ? "\u001b[39m" : `\u001b[${foreground}m`;
    return `${color}${token}${restore}`;
  });
}

function incompleteAnsiIndex(text: string): number {
  if (text.endsWith("\u001b")) return text.length - 1;

  const csi = /\u001b\[[0-?]*[ -/]*$/.exec(text);
  if (csi) return csi.index;

  const oscStart = text.lastIndexOf("\u001b]");
  if (oscStart >= 0) {
    const rest = text.slice(oscStart + 2);
    if (!rest.includes("\u0007") && !rest.includes("\u001b\\")) return oscStart;
  }

  return -1;
}

export function colorizeSignedNumbers(input: string): string {
  let output = "";
  let cursor = 0;
  let foreground = DEFAULT_FOREGROUND;

  for (const match of input.matchAll(ANSI_SEQUENCE)) {
    const index = match.index ?? 0;
    output += colorizeSegment(input.slice(cursor, index), foreground);
    output += match[0];
    foreground = updateForeground(foreground, match[0]);
    cursor = index + match[0].length;
  }

  output += colorizeSegment(input.slice(cursor), foreground);
  return output;
}

export class TerminalNumberColorizer {
  private pending = "";

  write(input: string): string {
    const combined = this.pending + input;
    this.pending = "";
    const incomplete = incompleteAnsiIndex(combined);
    if (incomplete >= 0) {
      this.pending = combined.slice(incomplete);
      return colorizeSignedNumbers(combined.slice(0, incomplete));
    }
    return colorizeSignedNumbers(combined);
  }

  reset(): void {
    this.pending = "";
  }
}
