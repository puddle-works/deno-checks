/**
 * Reads what `deno fmt`, `deno lint`, `deno check`, `deno test` and
 * `swamp extension quality` print. The exit code decides the result; counts
 * and failures are given only when the output says them.
 *
 * @module
 */

/** One finished command, with the folder it ran in. */
export interface Outcome {
  /** The exit code. */
  code: number;
  /** What it printed. */
  stdout: string;
  /** What it printed to stderr. */
  stderr: string;
  /** The absolute folder it ran in, taken off every path. */
  root: string;
}

/** One thing that failed. */
export interface Failure {
  /** The file, relative to the checkout. */
  file?: string;
  /** The line in it. */
  line?: number;
  /** What is wrong. */
  message: string;
}

/** What one check found. */
export interface Parsed {
  /** How the check ended. */
  result: "passed" | "failed" | "skipped";
  /** Why it was skipped. */
  reason?: string;
  /** Only the counts the output gave. */
  counts: Record<string, number>;
  /** The letter grade, for extension quality. */
  grade?: string;
  /** Every failure found, in the order printed. */
  failures: Failure[];
}

const MAX_MESSAGE = 200;

/** Text without colour codes and control characters, and with paths relative to the checkout. */
function clean(text: string, root: string): string {
  const url = `file://${encodeURI(root).replace(/[?#]/g, encodeURIComponent)}/`;
  return text
    // deno-lint-ignore no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replaceAll("\r\n", "\n")
    // Control characters, and marks that change the direction of text.
    // deno-lint-ignore no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replaceAll(url, "")
    .replaceAll(`file://${root}/`, "")
    .replaceAll(`${root}/`, "");
}

/** One line, at most MAX_MESSAGE characters. */
function short(message: string): string {
  const one = message.replace(/\s+/g, " ").trim();
  return one.length > MAX_MESSAGE ? `${one.slice(0, MAX_MESSAGE - 1)}…` : one;
}

function failure(message: string, file?: string, line?: string): Failure {
  return {
    ...(file ? { file: file.replace(/^\.\//, "") } : {}),
    ...(line ? { line: Number(line) } : {}),
    message: short(message),
  };
}

/** The first line that says `error: …`, else the last line printed. */
function lastResort(o: Outcome): Failure[] {
  const all = clean(`${o.stdout}\n${o.stderr}`, o.root);
  const line = /^error: (.+)$/m.exec(all)?.[1] ??
    all.split("\n").filter((l) => l.trim() !== "").at(-1) ??
    `it ended with exit code ${o.code} and printed nothing`;
  return [failure(line)];
}

/** The result by exit code, with a failure to show whenever it failed. */
function finish(
  o: Outcome,
  counts: Record<string, number>,
  failures: Failure[],
): Parsed {
  if (o.code === 0) return { result: "passed", counts, failures: [] };
  return {
    result: "failed",
    counts,
    failures: failures.length > 0 ? failures : lastResort(o),
  };
}

function skipped(reason: string): Parsed {
  return { result: "skipped", reason, counts: {}, failures: [] };
}

const nothingToCheck = (text: string) =>
  /^error: No target files found\.?$/m.test(text);

/** Reads `deno fmt --check`. */
export function parseFormat(o: Outcome): Parsed {
  const text = clean(o.stderr, o.root);
  if (nothingToCheck(text)) return skipped("no files to format");
  const failures: Failure[] = [];
  for (
    const m of text.matchAll(
      /^(?:from (.+):|Error checking: (.+)\n\s*(.+))$/gm,
    )
  ) {
    failures.push(
      m[1] ? failure("not formatted", m[1]) : failure(m[3], m[2]),
    );
  }
  const bad = /^error: Found (\d+) not formatted files? in (\d+) files?$/m
    .exec(text);
  const good = /^Checked (\d+) files?$/m.exec(text);
  const counts: Record<string, number> = bad
    ? { files: Number(bad[2]), problems: Number(bad[1]) }
    : good
    ? { files: Number(good[1]), problems: 0 }
    : {};
  return finish(o, counts, failures);
}

/** Reads `deno lint`. */
export function parseLint(o: Outcome): Parsed {
  const text = clean(o.stderr, o.root);
  if (nothingToCheck(text)) return skipped("no files to lint");
  const failures: Failure[] = [];
  let unreadable = 0;
  for (
    const m of text.matchAll(
      /^(?:error\[([^\]\n]+)\]: (.+)\n\s*--> (.+?):(\d+):\d+|Error linting: (.+)\n\s*(.+))$/gm,
    )
  ) {
    if (m[1]) failures.push(failure(`${m[2]} (${m[1]})`, m[3], m[4]));
    else {
      unreadable++;
      failures.push(failure(m[6], m[5]));
    }
  }
  const files = /^Checked (\d+) files?$/m.exec(text);
  const problems = /^Found (\d+) problems?$/m.exec(text);
  const counts: Record<string, number> = {};
  if (files) counts.files = Number(files[1]);
  if (problems || unreadable > 0) {
    counts.problems = Number(problems?.[1] ?? 0) + unreadable;
  } else if (files && o.code === 0) counts.problems = 0;
  return finish(o, counts, failures);
}

/** The type and syntax errors in what `deno check` or `deno test` printed. */
function typeErrors(text: string): Failure[] {
  const failures: Failure[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m =
      /^(?:(TS\d+) \[ERROR\]: (.+)|error: ((?:SyntaxError|The module's source code could not be parsed).*))$/
        .exec(lines[i]);
    if (!m) continue;
    let at: RegExpExecArray | null = null;
    for (let j = i + 1; j < lines.length && !at; j++) {
      if (/^(TS\d+ \[ERROR\]|error): /.test(lines[j])) break;
      at = /^\s+at (.+?):(\d+):\d+$/.exec(lines[j]);
    }
    failures.push(
      failure(m[1] ? `${m[2]} (${m[1]})` : m[3], at?.[1], at?.[2]),
    );
  }
  return failures;
}

/** Reads `deno check`. */
export function parseCheck(o: Outcome): Parsed {
  const text = clean(o.stderr, o.root);
  if (o.code === 0 && /No matching files found/.test(text)) {
    return skipped("no files to type-check");
  }
  const failures = typeErrors(text);
  const counts: Record<string, number> = {};
  const files = text.match(/^Check \S.*$/gm)?.length ?? 0;
  if (files > 0) counts.files = files;
  const found = /^Found (\d+) errors?\.$/m.exec(text);
  if (found) counts.problems = Number(found[1]);
  else if (failures.length > 0) counts.problems = failures.length;
  else if (o.code === 0) counts.problems = 0;
  return finish(o, counts, failures);
}

/** Reads `deno test`. */
export function parseTests(o: Outcome): Parsed {
  const text = clean(o.stdout, o.root);
  const errors = clean(o.stderr, o.root);
  if (/^error: No test modules found$/m.test(errors)) {
    return skipped("no tests found");
  }
  const summary = [
    ...text.matchAll(
      /^(ok|FAILED) \| (\d+) passed(?: \([^)]*\))? \| (\d+) failed(?: \([^)]*\))?(?: \| (\d+) ignored(?: \([^)]*\))?)?/gm,
    ),
  ].at(-1);
  const counts: Record<string, number> = {};
  // A failed run that ends on "ok" printed a nested run's summary, not its own.
  if (summary && (o.code === 0 || summary[1] === "FAILED")) {
    counts.passed = Number(summary[2]);
    counts.failed = Number(summary[3]);
    counts.ignored = Number(summary[4] ?? 0);
    if (o.code === 0 && counts.passed + counts.failed + counts.ignored === 0) {
      return skipped("no tests found");
    }
  }
  const failures: Failure[] = [];
  const start = text.lastIndexOf("\n ERRORS ");
  const from = start >= 0 ? start : text.startsWith(" ERRORS ") ? 0 : -1;
  if (from >= 0) {
    const end = text.indexOf("\n FAILURES ", from);
    const block = text.slice(from, end < 0 ? undefined : end);
    for (
      const m of block.matchAll(
        /^(?:(.+) => (.+?):(\d+):\d+|(.+) \(uncaught error\))\nerror: (.+)$/gm,
      )
    ) {
      failures.push(
        m[1] ? failure(`${m[1]}: ${m[5]}`, m[2], m[3]) : failure(m[5], m[4]),
      );
    }
  }
  if (failures.length === 0) failures.push(...typeErrors(errors));
  return finish(o, counts, failures);
}

/** Reads `swamp extension quality --json`. */
export function parseQuality(o: Outcome): Parsed {
  const text = o.stdout;
  let json: Record<string, unknown> | undefined;
  for (const m of text.matchAll(/^\{/gm)) {
    try {
      json = JSON.parse(text.slice(m.index));
      break;
    } catch {
      // A line before the JSON that starts with a brace; try the next one.
    }
  }
  if (typeof json?.percentage !== "number") {
    return typeof json?.error === "string"
      ? finish(o, {}, [failure(clean(json.error, o.root))])
      : finish(o, {}, []);
  }
  const gates = Array.isArray(json.gateFailures) ? json.gateFailures : [];
  const parsed = finish(
    // A failed gate is a failure whatever the exit code says.
    { ...o, code: o.code === 0 && gates.length > 0 ? 1 : o.code },
    { score: json.percentage, gateFailures: gates.length },
    gates.map((g) =>
      failure(clean(`${g?.message ?? "failed"} (${g?.gate ?? "gate"})`, o.root))
    ),
  );
  return typeof json.grade === "string"
    ? { ...parsed, grade: json.grade }
    : parsed;
}
