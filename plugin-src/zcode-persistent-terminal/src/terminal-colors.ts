const POSITIVE = "\u001b[38;2;255;59;48m";
const NEGATIVE = "\u001b[38;2;99;214;139m";
const DEFAULT_FOREGROUND = "39";
const MAX_PENDING_ANSI_BYTES = 64 * 1024;

const ANSI_SEQUENCE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c)|(?:\u001b[PX^_]|\u0090|\u0098|\u009e|\u009f)[\s\S]*?(?:\u001b\\|\u009c)/g;
const NUMBER_TOKEN = /(?<![\w.:-])([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(%?)(?![\w.:])/g;

function updateForeground(current: string, sequence: string): string {
  const csi = sequence.startsWith("\u001b[") || sequence.startsWith("\u009b");
  if (!csi || !sequence.endsWith("m")) return current;
  const body = sequence.slice(sequence.startsWith("\u001b[") ? 2 : 1, -1);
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

function findCsiEnd(text: string, start: number): number {
  for (let index = start; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0x40 && code <= 0x7e) return index + 1;
    if (code < 0x20 || code > 0x3f) return -1;
  }
  return -1;
}

function findStringEnd(text: string, start: number, allowBell: boolean): number {
  for (let index = start; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (allowBell && code === 0x07) return index + 1;
    if (code === 0x9c) return index + 1;
    if (code === 0x1b && text[index + 1] === "\\") return index + 2;
  }
  return -1;
}

function incompleteAnsiIndex(text: string): number {
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === 0x1b) {
      if (index + 1 >= text.length) return index;
      const next = text[index + 1];
      if (next === "[") {
        const end = findCsiEnd(text, index + 2);
        if (end < 0) return index;
        index = end;
        continue;
      }
      if (next === "]" || next === "P" || next === "X" || next === "^" || next === "_") {
        const end = findStringEnd(text, index + 2, next === "]");
        if (end < 0) return index;
        index = end;
        continue;
      }
      index += 2;
      continue;
    }
    if (code === 0x9b) {
      const end = findCsiEnd(text, index + 1);
      if (end < 0) return index;
      index = end;
      continue;
    }
    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      const end = findStringEnd(text, index + 1, code === 0x9d);
      if (end < 0) return index;
      index = end;
      continue;
    }
    index += 1;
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
      const pending = combined.slice(incomplete);
      if (pending.length > MAX_PENDING_ANSI_BYTES) {
        this.pending = "";
        return colorizeSignedNumbers(combined.slice(0, incomplete)) + pending.slice(-MAX_PENDING_ANSI_BYTES);
      }
      this.pending = pending;
      return colorizeSignedNumbers(combined.slice(0, incomplete));
    }
    return colorizeSignedNumbers(combined);
  }

  reset(): void {
    this.pending = "";
  }
}
