/**
 * Chooses the command for each check and turns how it ended into an answer.
 *
 * @module
 */
import { parse as parseJsonc } from "jsr:@std/jsonc@1.0.2";
import { isFile, isFolder, projectFiles } from "./checkout.ts";
import {
  type Failure,
  type Outcome,
  parseCheck,
  type Parsed,
  parseFormat,
  parseLint,
  parseQuality,
  parseTests,
} from "./parse.ts";
import type { Ended } from "./process.ts";

/** The checks, in the order they are answered. */
export const CHECKS = [
  "format",
  "lint",
  "type check",
  "tests",
  "extension quality",
] as const;
/** One of the checks. */
export type CheckName = typeof CHECKS[number];

/** What to do for one check. */
export interface Plan {
  /** The check. */
  check: CheckName;
  /** The program to run and its arguments; none when it is skipped. */
  run?: { program: "deno" | "swamp"; args: string[] };
  /** Why it is skipped. */
  skip?: string;
  /** Something about the command the person should know. */
  note?: string;
}

/** One check's answer. */
export interface CheckItem {
  /** Tells it from the run's own item. */
  kind: "check";
  /** The check. */
  check: CheckName;
  /** How it ended. */
  result: "passed" | "failed" | "timed out" | "skipped";
  /** The command that ran; empty when skipped. */
  command: string;
  /** Why it was skipped; empty otherwise. */
  reason: string;
  /** Something about the command the person should know; empty when nothing. */
  note: string;
  /** Only the counts the output gave. */
  counts: Record<string, number>;
  /** The letter grade, for extension quality. */
  grade: string;
  /** The first failures. */
  failures: Failure[];
  /** All of it in words. */
  text: string;
}

const MAX_FAILURES = 5;
const PARSERS: Record<CheckName, (o: Outcome) => Parsed> = {
  "format": parseFormat,
  "lint": parseLint,
  "type check": parseCheck,
  "tests": parseTests,
  "extension quality": parseQuality,
};

/** The tasks in a Deno config; none when it can't be read. */
async function readTasks(path: string): Promise<Record<string, unknown>> {
  try {
    const config = parseJsonc(await Deno.readTextFile(path));
    const tasks = (config as Record<string, unknown> | null)?.tasks;
    return typeof tasks === "object" && tasks !== null
      ? tasks as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

/** Whether a task is one plain `deno SUBCOMMAND …` that only checks. */
function isPlainTask(task: unknown, subcommand: string): boolean {
  let command = task;
  if (typeof task === "object" && task !== null) {
    const { command: c, dependencies } = task as Record<string, unknown>;
    if (Array.isArray(dependencies) && dependencies.length > 0) return false;
    command = c;
  }
  return typeof command === "string" &&
    new RegExp(`^\\s*deno\\s+${subcommand}(\\s|$)`).test(command) &&
    !/[;&|<>`$()\\'"\n]/.test(command) &&
    !/\s(--(fix|watch|watch-hmr|no-run|rules|help)|-h)(=|\s|$)/.test(command);
}

/** Decides what each check runs in this checkout. */
export async function planChecks(dir: string): Promise<Plan[]> {
  const { config, manifest } = await projectFiles(dir);
  const tasks = config ? await readTasks(`${dir}/${config}`) : {};
  const taskOr = (
    check: CheckName,
    subcommand: string,
    args: string[],
  ): Plan => {
    const plain = { program: "deno" as const, args };
    if (!Object.hasOwn(tasks, subcommand)) return { check, run: plain };
    if (isPlainTask(tasks[subcommand], subcommand)) {
      return { check, run: { program: "deno", args: ["task", subcommand] } };
    }
    return {
      check,
      run: plain,
      note:
        `the repo's own ${subcommand} task was not used, because it is more than one plain deno ${subcommand}`,
    };
  };
  let format: Plan;
  if (config) {
    format = {
      check: "format",
      run: { program: "deno", args: ["fmt", "--check"] },
    };
  } else if (await isFolder(`${dir}/extensions`)) {
    format = {
      check: "format",
      run: { program: "deno", args: ["fmt", "--check", "extensions/"] },
      note: "only extensions/, because the repo has no deno.json",
    };
  } else {
    format = {
      check: "format",
      skip: "the repo has neither a deno.json nor an extensions folder",
    };
  }
  return [
    format,
    taskOr("lint", "lint", ["lint"]),
    taskOr("type check", "check", ["check"]),
    taskOr("tests", "test", ["test", "-A", "--permit-no-files"]),
    manifest
      ? {
        check: "extension quality",
        run: {
          program: "swamp",
          args: ["extension", "quality", "manifest.yaml", "--json"],
        },
      }
      : { check: "extension quality", skip: "the repo has no manifest.yaml" },
  ];
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** The counts in words. */
function countsText(check: CheckName, item: Omit<CheckItem, "text">): string[] {
  const c = item.counts;
  const parts: string[] = [];
  if (check === "extension quality") {
    if (c.score !== undefined) {
      parts.push(`${c.score}%${item.grade ? ` (${item.grade})` : ""}`);
    }
    if (c.gateFailures) {
      parts.push(plural(c.gateFailures, "failed gate"));
    }
    return parts;
  }
  if (c.passed !== undefined) parts.push(`${c.passed} passed`);
  if (c.failed !== undefined) parts.push(`${c.failed} failed`);
  if (c.ignored) parts.push(`${c.ignored} ignored`);
  if (c.problems) parts.push(plural(c.problems, "problem"));
  if (c.files !== undefined) parts.push(plural(c.files, "file"));
  return parts;
}

function withText(item: Omit<CheckItem, "text">, total: number): CheckItem {
  const name = item.check[0].toUpperCase() + item.check.slice(1);
  const detail = [
    ...(item.reason ? [item.reason] : []),
    ...countsText(item.check, item),
  ].join(", ");
  const lines = [
    `${name}: ${item.result}${detail ? `, ${detail}` : ""}` +
    (item.note ? ` (${item.note})` : ""),
    ...item.failures.map((f) =>
      `  - ${
        f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""
      }${f.message}`
    ),
  ];
  const more = total - item.failures.length;
  if (more > 0) lines.push(`  - and ${more} more`);
  return { ...item, text: lines.join("\n") };
}

/** A check that ran nothing. */
export function skippedItem(plan: Plan): CheckItem {
  return withText({
    kind: "check",
    check: plan.check,
    result: "skipped",
    command: "",
    reason: plan.skip ?? "",
    note: "",
    counts: {},
    grade: "",
    failures: [],
  }, 0);
}

/** The answer for a check that ran in `root`. */
export function finishedItem(
  plan: Plan,
  ended: Ended,
  root: string,
  limitMinutes: number,
): CheckItem {
  const base = {
    kind: "check" as const,
    check: plan.check,
    command: plan.run ? [plan.run.program, ...plan.run.args].join(" ") : "",
    note: plan.note ?? "",
  };
  if (ended.timedOut) {
    return withText({
      ...base,
      result: "timed out",
      reason: `stopped after ${plural(limitMinutes, "minute")}`,
      counts: {},
      grade: "",
      failures: [],
    }, 0);
  }
  const parsed = PARSERS[plan.check]({ ...ended, root });
  const found = Math.max(
    parsed.failures.length,
    plan.check === "extension quality"
      ? parsed.counts.gateFailures ?? 0
      : parsed.counts.problems ?? parsed.counts.failed ?? 0,
  );
  return withText({
    ...base,
    result: parsed.result,
    reason: parsed.reason ?? "",
    counts: parsed.counts,
    grade: parsed.grade ?? "",
    failures: parsed.failures.slice(0, MAX_FAILURES),
  }, parsed.result === "failed" ? found : 0);
}

/** The first program of that name on PATH. */
export async function onPath(
  name: string,
  env: Record<string, string>,
): Promise<string | undefined> {
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!dir.startsWith("/")) continue;
    const path = `${dir.replace(/\/+$/, "")}/${name}`;
    if (!await isFile(path)) continue;
    const { mode } = await Deno.stat(path);
    if (mode === null || (mode & 0o111) !== 0) return path;
  }
}
