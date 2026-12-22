/**
 * @puddleworks/deno-checks — Run local Deno CI checks and record results
 *
 * For one local checkout, run the format check, lint, type check, tests and, when it has a manifest.yaml, swamp extension quality, and record each check's result and counts against the commit it ran on, without changing the checkout.
 *
 * Output: One record per run: the checkout, the commit SHA, whether the tree had uncommitted changes, the Deno version used, and one entry per check (format, lint, type check, tests, extension quality). Each entry says passed, failed, timed out or skipped with the reason, gives its counts (files, problems, tests passed and failed; for quality the score, grade and gate failures) and lists the first failures with file and message. A failing check does not stop the others. A directory with no deno.json, deno.jsonc or manifest.yaml is answered "No Deno project found there."
 *
 * Out of scope:
 * - Fixing anything: no deno fmt without --check, no lint --fix
 * - Comparing with a base commit by stashing or checking out (a later request)
 * - Running the repo's own CI scripts under .github/
 * - Installing Deno
 *
 * The checks run in a temporary copy of the checkout, which is deleted
 * afterwards. The repo's own tests run with full permissions, as they do by
 * hand, so only name repos whose code you trust.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  checkoutPath,
  copyCheckout,
  gitState,
  isFile,
  isFolder,
  type Machine,
  makeWorkFolder,
  projectFiles,
  removeTree,
  sweep,
} from "./_lib/checkout.ts";
import {
  type CheckItem,
  CHECKS,
  finishedItem,
  onPath,
  type Plan,
  planChecks,
  skippedItem,
} from "./_lib/checks.ts";
import { killAll, runCommand } from "./_lib/process.ts";

/** Settings fixed once per model instance by the builder, not the person running it. */
export const GlobalArgsSchema = z.object({
  root: z.string().min(1).describe(
    "The folder that holds the checkouts named by directory. Default ~/dev.",
  ),
  timeLimitMinutes: z.string().min(1).describe(
    "How long each check may take, in minutes, before it is stopped and reported as timed out. Default 10.",
  ),
});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  checkout: z.string().min(1).describe(
    "The checkout to check: a directory name under the root, such as my-extension, or a full path.",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** The first item: what was checked. */
export const RunItemSchema = z.object({
  kind: z.literal("run"),
  checkout: z.string().describe("The checkout's folder name"),
  path: z.string().describe("Its full path"),
  commit: z.string().describe("The full SHA of the commit it was on"),
  uncommitted: z.boolean().describe(
    "Whether it had changed, deleted or new files",
  ),
  deno: z.string().describe("The Deno version that ran the checks"),
  changedDuringRun: z.boolean().describe(
    "Whether the checkout's commit or git status changed while the checks ran",
  ),
  text: z.string().describe("All of it in words"),
});

/** One item per check. */
export const CheckItemSchema = z.object({
  kind: z.literal("check"),
  check: z.enum(CHECKS),
  result: z.enum(["passed", "failed", "timed out", "skipped"]),
  command: z.string().describe("The command that ran; empty when skipped"),
  reason: z.string().describe("Why it was skipped or stopped"),
  note: z.string().describe("Something to know about the command"),
  counts: z.record(z.string(), z.number()).describe(
    "Only the counts the output gave: files and problems; passed, failed and ignored tests; or score and gateFailures",
  ),
  grade: z.string().describe("The quality grade; empty for other checks"),
  failures: z.array(z.object({
    file: z.string().optional(),
    line: z.number().int().optional(),
    message: z.string(),
  })).describe("The first failures, five at most"),
  text: z.string().describe("All of it in words"),
});

/**
 * One run's result. One record per run: the checkout, the commit SHA, whether the tree had uncommitted changes, the Deno version used, and one entry per check (format, lint, type check, tests, extension quality). Each entry says passed, failed, timed out or skipped with the reason, gives its counts (files, problems, tests passed and failed; for quality the score, grade and gate failures) and lists the first failures with file and message. A failing check does not stop the others. A directory with no deno.json, deno.jsonc or manifest.yaml is answered "No Deno project found there."
 */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(
    z.discriminatedUnion("kind", [RunItemSchema, CheckItemSchema]),
  ),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** One item of a result. */
export type Item = z.infer<typeof RunItemSchema> | CheckItem;

/** The time limit in minutes, from its setting. */
function limitMinutes(setting: string): number {
  const minutes = /^\d+(\.\d+)?$/.test(setting.trim()) ? Number(setting) : 0;
  if (minutes <= 0 || minutes > 120) {
    throw new Error(
      `timeLimitMinutes is "${setting}"; it must be a number of minutes above 0, up to 120`,
    );
  }
  return minutes;
}

/** The environment without git's own variables, which would point git elsewhere. */
function machine(): Machine {
  const env = Object.fromEntries(
    Object.entries(Deno.env.toObject()).filter(([k]) => !k.startsWith("GIT_")),
  );
  return { env, tempDir: env.TMPDIR || "/tmp" };
}

/** Deno from PATH, else swamp's own copy. */
async function findDeno(env: Record<string, string>): Promise<string> {
  const found = await onPath("deno", env);
  if (found) return found;
  const swamps = `${env.HOME}/.swamp/deno/deno`;
  if (env.HOME && await isFile(swamps)) return swamps;
  throw new Error(
    "Deno was not found on PATH or in ~/.swamp/deno, and this doesn't install it",
  );
}

/** Runs one planned check in its copy. */
async function runCheck(
  plan: Plan,
  copy: string,
  deno: string,
  env: Record<string, string>,
  minutes: number,
): Promise<CheckItem> {
  if (!plan.run) return skippedItem(plan);
  const program = plan.run.program === "deno" ? deno : await onPath(
    "swamp",
    env,
  );
  if (!program) {
    return skippedItem({ ...plan, skip: "swamp was not found on PATH" });
  }
  const ended = await runCommand(program, plan.run.args, {
    cwd: copy,
    env,
    limitMs: minutes * 60_000,
  });
  return finishedItem(plan, ended, copy, minutes);
}

/**
 * Runs `body` and deletes the folder; on SIGINT or SIGTERM it cleans up first
 * and then stops as asked. `left` says that the folder could not be deleted.
 */
async function cleaningUp<T>(
  folder: string,
  body: () => Promise<T>,
): Promise<{ value: T; left: boolean }> {
  const signals: Deno.Signal[] = ["SIGINT", "SIGTERM"];
  const handlers = signals.map((signal) => {
    const handler = () => {
      killAll();
      // If it can't, a later run sweeps it.
      removeTree(folder);
      Deno.removeSignalListener(signal, handler);
      Deno.kill(Deno.pid, signal);
    };
    return { signal, handler };
  });
  for (const h of handlers) Deno.addSignalListener(h.signal, h.handler);
  let left = false;
  let value: T;
  try {
    value = await body();
  } finally {
    for (const h of handlers) Deno.removeSignalListener(h.signal, h.handler);
    left = !removeTree(folder);
  }
  return { value, left };
}

/** `run`, on a machine that tests can stand in for. */
export async function runOn(
  args: RunArgs,
  settings: GlobalArgs,
  { env, tempDir }: Machine,
): Promise<Item[]> {
  const minutes = limitMinutes(settings.timeLimitMinutes);
  const named = checkoutPath(args.checkout, settings.root, env);
  if (!await isFolder(named)) return [];
  const project = await projectFiles(named);
  if (!project.config && !project.manifest) return [];

  const dir = await Deno.realPath(named);
  const name = dir.slice(dir.lastIndexOf("/") + 1);
  const deno = await findDeno(env);
  // A task that calls `deno` gets the same one.
  const checkEnv = {
    ...env,
    PATH: `${deno.slice(0, deno.lastIndexOf("/"))}:${env.PATH ?? ""}`,
    NO_COLOR: "1",
    DENO_NO_UPDATE_CHECK: "1",
  };
  const version = await runCommand(deno, ["--version"], {
    cwd: dir,
    env: checkEnv,
    limitMs: 30_000,
  });
  const denoVersion = /^deno (\S+)/.exec(version.stdout)?.[1] ?? "unknown";
  const before = await gitState(dir, env);

  await sweep({ env, tempDir });
  const folder = await makeWorkFolder({ env, tempDir });
  const { value: checks, left } = await cleaningUp(folder, async () => {
    // The tests may write files, so they get a copy of their own.
    const copy = `${folder}/checks/${name}`;
    const testCopy = `${folder}/tests/${name}`;
    await copyCheckout(dir, copy, env);
    await copyCheckout(dir, testCopy, env);
    const plans = await planChecks(copy);
    return await Promise.all(plans.map((p) =>
      runCheck(
        p,
        p.check === "tests" ? testCopy : copy,
        deno,
        checkEnv,
        minutes,
      )
    ));
  });

  const after = await gitState(dir, env);
  const changed = after.commit !== before.commit ||
    after.status !== before.status;
  return [
    {
      kind: "run",
      checkout: name,
      path: dir,
      commit: before.commit,
      uncommitted: before.uncommitted,
      deno: denoVersion,
      changedDuringRun: changed,
      text:
        `${name} at ${before.commit}, ${
          before.uncommitted
            ? "with uncommitted changes"
            : "no uncommitted changes"
        }, Deno ${denoVersion}` +
        (changed ? ". The checkout changed while the checks ran." : "") +
        (left ? `. The temporary copy could not be deleted: ${folder}` : ""),
    },
    ...checks,
  ];
}

/**
 * For one local checkout, run the format check, lint, type check, tests and, when it has a manifest.yaml, swamp extension quality, and record each check's result and counts against the commit it ran on, without changing the checkout.
 *
 * No items means the folder is missing or is not a Deno project.
 */
export async function run(
  args: RunArgs,
  settings: GlobalArgs,
): Promise<Item[]> {
  return await runOn(args, settings, machine());
}

/** What the run method calls. Tests swap `run` here to check the wiring without the real behaviour. */
export const behaviour = { run };

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  logger?: { info: (msg: string, props: Record<string, unknown>) => void };
}

/** The `@puddleworks/deno-checks` model: one `run` method that writes one result. */
export const model = {
  type: "@puddleworks/deno-checks",
  version: "2026.12.22.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        'One record per run: the checkout, the commit SHA, whether the tree had uncommitted changes, the Deno version used, and one entry per check (format, lint, type check, tests, extension quality). Each entry says passed, failed, timed out or skipped with the reason, gives its counts (files, problems, tests passed and failed; for quality the score, grade and gate failures) and lists the first failures with file and message. A failing check does not stop the others. A directory with no deno.json, deno.jsonc or manifest.yaml is answered "No Deno project found there."',
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 500,
    },
  },
  methods: {
    run: {
      description:
        "For one local checkout, run the format check, lint, type check, tests and, when it has a manifest.yaml, swamp extension quality, and record each check's result and counts against the commit it ran on, without changing the checkout.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        context.logger?.info("Checking {checkout}", {
          checkout: args.checkout,
        });
        const items = await behaviour.run(args, context.globalArgs);
        const result: Result = { args, items, ranAt: new Date().toISOString() };
        const handle = await context.writeResource("result", "result", result);
        const failed =
          items.filter((i) =>
            i.kind === "check" && i.result !== "passed" &&
            i.result !== "skipped"
          ).length;
        context.logger?.info(
          "Checked {checkout}: {checks} checks, {failed} failed or timed out",
          {
            checkout: args.checkout,
            checks: items.filter((i) => i.kind === "check").length,
            failed,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
