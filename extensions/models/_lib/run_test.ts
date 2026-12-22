/**
 * Whole runs on small throwaway repos, with the real Deno that runs these
 * tests and a stand-in for swamp.
 */
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type Item,
  model,
  ResultSchema,
  runOn,
} from "../deno_checks.ts";
import { removeTree } from "./checkout.ts";
import { type CheckItem, type CheckName, planChecks } from "./checks.ts";

interface Lab {
  /** Holds the repos. */
  root: string;
  bin: string;
  temp: string;
  env: Record<string, string>;
  repo: (name: string, files: Record<string, string>) => Promise<string>;
  run: (checkout: string, limit?: string) => Promise<Item[]>;
}

async function sh(cwd: string, script: string): Promise<string> {
  const out = await new Deno.Command("sh", {
    args: ["-ec", script],
    cwd,
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "alex",
      GIT_AUTHOR_EMAIL: "alex@example.com",
      GIT_COMMITTER_NAME: "alex",
      GIT_COMMITTER_EMAIL: "alex@example.com",
    },
    stderr: "piped",
  }).output();
  const text = new TextDecoder();
  assert(out.success, text.decode(out.stderr));
  return text.decode(out.stdout);
}

async function script(path: string, body: string) {
  await Deno.writeTextFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

const QUALITY = (gates: string) =>
  `echo '{"percentage":87,"grade":"B","gateFailures":${gates}}'`;

async function lab(body: (l: Lab) => Promise<void>) {
  const base = await Deno.realPath(await Deno.makeTempDir());
  const root = `${base}/dev`;
  const bin = `${base}/bin`;
  const temp = `${base}/temp`;
  for (const d of [root, bin, temp, `${base}/home`]) await Deno.mkdir(d);
  await Deno.symlink(Deno.execPath(), `${bin}/deno`);
  await script(`${bin}/swamp`, QUALITY("[]"));
  // The only folder on PATH, so a deno or swamp in /usr/bin can't be found.
  for (const tool of ["/usr/bin/git", "/bin/sh", "/bin/sleep"]) {
    await Deno.symlink(tool, `${bin}/${tool.slice(tool.lastIndexOf("/") + 1)}`);
  }
  const env = {
    HOME: `${base}/home`,
    PATH: bin,
    DENO_DIR: `${base}/deno-dir`,
  };
  try {
    await body({
      root,
      bin,
      temp,
      env,
      repo: async (name, files) => {
        const dir = `${root}/${name}`;
        for (const [file, text] of Object.entries(files)) {
          const path = `${dir}/${file}`;
          await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), {
            recursive: true,
          });
          await Deno.writeTextFile(path, text);
        }
        await sh(dir, "git init -q -b main; git add -A; git commit -q -m one");
        return dir;
      },
      run: async (checkout, limit = "1") => {
        const items = await runOn(
          { checkout },
          { root, timeLimitMinutes: limit },
          { env, tempDir: temp },
        );
        ResultSchema.shape.items.parse(items);
        assertEquals(await names(temp), [], "a copy was left behind");
        return items;
      },
    });
  } finally {
    await Deno.remove(base, { recursive: true });
  }
}

async function names(dir: string): Promise<string[]> {
  return (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).sort();
}

function check(items: Item[], name: CheckName): CheckItem {
  const found = items.find((i) => i.kind === "check" && i.check === name);
  assert(found?.kind === "check", `no ${name}`);
  return found;
}

const results = (items: Item[]) =>
  items.map((i) => i.kind === "check" ? i.result : i.kind);

/** Everything in a folder but .git: paths, contents and link targets. */
async function contents(dir: string, at = ""): Promise<string[]> {
  const all: string[] = [];
  for await (const e of Deno.readDir(`${dir}/${at}`)) {
    const path = at ? `${at}/${e.name}` : e.name;
    if (path === ".git") continue;
    if (e.isSymlink) {
      all.push(`${path} -> ${await Deno.readLink(`${dir}/${path}`)}`);
    } else if (e.isDirectory) all.push(...await contents(dir, path));
    else all.push(`${path}: ${await Deno.readTextFile(`${dir}/${path}`)}`);
  }
  return all.sort();
}

const CLEAN = {
  "deno.json": "{}\n",
  "manifest.yaml": "name: x\n",
  "extensions/a.ts": "export const a: number = 1;\n",
  "extensions/a_test.ts":
    'import { a } from "./a.ts";\n\nDeno.test("a is one", () => {\n  if (a !== 1) throw new Error("no");\n});\n',
};

Deno.test("AC1: a clean repo passes every check, with counts and the commit", () =>
  lab(async (l) => {
    const dir = await l.repo("tidy.repo", CLEAN);
    const items = await l.run("tidy.repo");
    assertEquals(results(items), [
      "run",
      "passed",
      "passed",
      "passed",
      "passed",
      "passed",
    ]);
    const first = items[0];
    assert(first.kind === "run");
    const sha = (await sh(dir, "git rev-parse HEAD")).trim();
    assertEquals(first.commit, sha);
    assertEquals(first.uncommitted, false);
    assertEquals(first.changedDuringRun, false);
    assertEquals(first.deno, Deno.version.deno);
    assertEquals(
      first.text,
      `tidy.repo at ${sha}, no uncommitted changes, Deno ${Deno.version.deno}`,
    );
    assertEquals(check(items, "format").text, "Format: passed, 4 files");
    assertEquals(check(items, "lint").text, "Lint: passed, 2 files");
    assertEquals(
      check(items, "type check").text,
      "Type check: passed, 2 files",
    );
    assertEquals(
      check(items, "tests").text,
      "Tests: passed, 1 passed, 0 failed",
    );
    assertEquals(
      check(items, "extension quality").text,
      "Extension quality: passed, 87% (B)",
    );
  }));

Deno.test("AC2: failures are listed with file and message, and every other check still runs", () =>
  lab(async (l) => {
    await script(
      `${l.bin}/swamp`,
      QUALITY('[{"gate":"apps","message":"No build."}]') + "; exit 1",
    );
    await l.repo("messy", {
      ...CLEAN,
      "extensions/a.ts": 'export const a:  number = "one";\nlet b = 1;\n',
      "extensions/b_test.ts":
        'Deno.test("breaks", () => {\n  throw new Error("boom");\n});\n',
    });
    // Its type errors stop `deno test`, so give it a task that skips them.
    await Deno.writeTextFile(
      `${l.root}/messy/deno.json`,
      '{ "tasks": { "test": "deno test -A --no-check" } }\n',
    );
    const items = await l.run("messy");
    assertEquals(results(items).slice(1), Array(5).fill("failed"));
    assertEquals(check(items, "format").failures, [
      { file: "extensions/a.ts", message: "not formatted" },
    ]);
    const lint = check(items, "lint");
    assertEquals(lint.failures[0].file, "extensions/a.ts");
    assertEquals(lint.failures[0].line, 2);
    assertMatch(lint.text, /^Lint: failed, \d problems, \d files\n {2}- ext/);
    assertStringIncludes(check(items, "type check").text, "extensions/a.ts:1");
    const tests = check(items, "tests");
    assertEquals(tests.command, "deno task test");
    assertEquals(tests.counts.failed, 2);
    assertStringIncludes(
      tests.text,
      "  - extensions/b_test.ts:1: breaks: Error: boom",
    );
    assertEquals(
      check(items, "extension quality").text,
      "Extension quality: failed, 87% (B), 1 failed gate\n  - No build. (apps)",
    );
  }));

Deno.test("only the first five failures are listed, with how many more", () =>
  lab(async (l) => {
    const files: Record<string, string> = { "deno.json": "{}\n" };
    for (let i = 0; i < 8; i++) files[`f${i}.ts`] = "let  x = 1\n";
    await l.repo("many", files);
    const format = check(await l.run("many"), "format");
    assertEquals(format.failures.length, 5);
    assertEquals(format.counts, { files: 9, problems: 8 });
    assertStringIncludes(format.text, "  - and 3 more");
  }));

Deno.test("AC3: without a manifest.yaml, quality is skipped", () =>
  lab(async (l) => {
    const { "manifest.yaml": _, ...files } = CLEAN;
    await l.repo("plain", files);
    assertEquals(
      check(await l.run("plain"), "extension quality").text,
      "Extension quality: skipped, the repo has no manifest.yaml",
    );
  }));

Deno.test("AC4: a missing folder and one that is no Deno project give no items", () =>
  lab(async (l) => {
    await l.repo("notes", { "README.md": "# Notes\n" });
    assertEquals(await l.run("notes"), []);
    assertEquals(await l.run("nowhere"), []);
    assertEquals(await l.run(`${l.root}/nowhere`), []);
  }));

Deno.test("AC5: tests that write, delete and change files leave the checkout as it was", () =>
  lab(async (l) => {
    const dir = await l.repo("writer", {
      ...CLEAN,
      ".gitignore": "ignored/\n",
      "extensions/w_test.ts": `Deno.test("writes", () => {
  Deno.writeTextFileSync("new.ts", "let  bad = 1");
  Deno.writeTextFileSync("extensions/a.ts", "changed");
  Deno.writeTextFileSync("inside.txt", "through a link");
  Deno.writeTextFileSync("absolute.txt", "through a link");
  Deno.removeSync("deno.json");
});
`,
      "target.txt": "target\n",
    });
    await Deno.symlink("target.txt", `${dir}/inside.txt`);
    await Deno.symlink(`${dir}/target.txt`, `${dir}/absolute.txt`);
    await Deno.mkdir(`${dir}/ignored`);
    await Deno.writeTextFile(`${dir}/ignored/x`, "x");
    await Deno.writeTextFile(`${dir}/untracked.txt`, "u");
    await Deno.remove(`${dir}/target.txt`);
    await Deno.writeTextFile(`${dir}/target.txt`, "edited\n");
    // Touched but unchanged: a plain `git status` would rewrite the index.
    await Deno.utime(`${dir}/manifest.yaml`, 1_000_000_000, 1_000_000_000);
    const index = await Deno.readFile(`${dir}/.git/index`);
    const status = await sh(dir, "git --no-optional-locks status --porcelain");
    const before = await contents(dir);

    const items = await l.run("writer");
    assertEquals(check(items, "tests").result, "passed");
    // What the tests wrote is in a copy of their own.
    assertEquals(check(items, "format").result, "passed");
    const first = items[0];
    assert(first.kind === "run");
    assertEquals(first.uncommitted, true);
    assertEquals(first.changedDuringRun, false);
    assertStringIncludes(first.text, "with uncommitted changes");

    assertEquals(await Deno.readFile(`${dir}/.git/index`), index);
    assertEquals(await contents(dir), before);
    assertEquals(
      await sh(dir, "git --no-optional-locks status --porcelain"),
      status,
    );
  }));

Deno.test("the copy has new, changed, deleted, linked and oddly named files, and the same commit", () =>
  lab(async (l) => {
    const dir = await l.repo("odd", {
      "deno.json": '{ "tasks": { "test": "deno test -A odd_test.ts" } }\n',
      "gone.txt": "x",
      "old/deep.txt": "x",
      ".gitignore": "secret\n",
      "sp ace/ünï\n#?%41.txt": "odd",
      "run.sh": "#!/bin/sh\n",
      "odd_test.ts": `Deno.test("copy", async () => {
  const has = (p: string) => Deno.lstat(p).then(() => true, () => false);
  const git = async (...args: string[]) =>
    new TextDecoder().decode(
      (await new Deno.Command("git", { args }).output()).stdout,
    ).trim();
  const seen = [
    await has("gone.txt"),
    await has("secret"),
    await has("new.txt"),
    await has("sp ace/ünï\\n#?%41.txt"),
    await has("old/deep.txt"),
    Deno.readLinkSync("outside"),
    Deno.statSync("run.sh").mode! & 0o100,
    await git("rev-parse", "HEAD"),
    await git("remote"),
    await git("status", "--porcelain"),
    Deno.cwd().split("/").at(-1),
  ];
  Deno.writeTextFileSync("${l.root}/seen.json", JSON.stringify(seen));
});
`,
    });
    await sh(dir, "chmod +x run.sh; git commit -qam two");
    await Deno.remove(`${dir}/gone.txt`);
    await Deno.remove(`${dir}/old`, { recursive: true });
    await Deno.writeTextFile(`${dir}/old`, "a file now");
    await Deno.writeTextFile(`${dir}/new.txt`, "n");
    await Deno.writeTextFile(`${dir}/secret`, "s");
    await Deno.symlink("../elsewhere", `${dir}/outside`);
    const sha = (await sh(dir, "git rev-parse HEAD")).trim();
    const status = (await sh(dir, "git status --porcelain")).trim();
    assertEquals(check(await l.run("odd"), "tests").result, "passed");
    assertEquals(JSON.parse(await Deno.readTextFile(`${l.root}/seen.json`)), [
      false,
      false,
      true,
      true,
      false,
      `${l.root}/elsewhere`,
      0o100,
      sha,
      "",
      status,
      "odd",
    ]);
  }));

Deno.test("files the tests write don't reach the other checks", () =>
  lab(async (l) => {
    const wrote = `${l.root}/wrote`;
    // The stand-in for swamp waits until the tests have written.
    await script(
      `${l.bin}/swamp`,
      `while [ ! -e '${wrote}' ]; do sleep 0.1; done
if [ -e new.txt ]; then ${QUALITY('[{"gate":"g","message":"seen"}]')}
else ${QUALITY("[]")}; fi`,
    );
    await l.repo("writer", {
      "manifest.yaml": "name: x\n",
      "w_test.ts": `Deno.test("writes", () => {
  Deno.writeTextFileSync("new.txt", "x");
  Deno.writeTextFileSync("${wrote}", "x");
});
`,
    });
    const items = await l.run("writer");
    assertEquals(check(items, "tests").result, "passed");
    assertEquals(check(items, "extension quality").result, "passed");
  }));

Deno.test("a repo's plain tasks are used; one that chains, fixes or depends on others is not", () =>
  lab(async (l) => {
    await l.repo("tasks", {
      "deno.jsonc": `{
  // Comments are fine.
  "tasks": {
    "lint": "deno lint extensions/ --fix",
    "check": { "command": "deno check extensions/a.ts" },
    "test": "deno test -A && touch done",
  },
}
`,
      "extensions/a.ts": "export const a = 1;\n",
    });
    const items = await l.run("tasks");
    assertEquals(check(items, "lint").command, "deno lint");
    assertStringIncludes(
      check(items, "lint").text,
      "the repo's own lint task was not used",
    );
    assertEquals(check(items, "type check").command, "deno task check");
    assertEquals(check(items, "type check").result, "passed");
    assertEquals(check(items, "type check").note, "");
    assertEquals(
      check(items, "tests").command,
      "deno test -A --permit-no-files",
    );
    assertEquals(check(items, "tests").result, "skipped");
    assertStringIncludes(check(items, "tests").text, "no tests found");
  }));

Deno.test("format: only extensions/ without a config, everything with one", () =>
  lab(async (l) => {
    const { "deno.json": _, ...rest } = CLEAN;
    const files = { ...rest, "README.md": "#  Badly   formatted\n\n\n\nx\n" };
    await l.repo("extension", files);
    const without = check(await l.run("extension"), "format");
    assertEquals(without.result, "passed");
    assertEquals(without.command, "deno fmt --check extensions/");
    assertStringIncludes(without.text, "only extensions/");
    await l.repo("configured", { ...files, "deno.json": "{}\n" });
    const withConfig = check(await l.run("configured"), "format");
    assertEquals(withConfig.failures[0].file, "README.md");
  }));

Deno.test("a manifest.yaml alone is a project, with nothing to format, lint, type-check or test", () =>
  lab(async (l) => {
    await l.repo("bare", { "manifest.yaml": "name: x\n" });
    const items = await l.run("bare");
    assertEquals(results(items).slice(1), [
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "passed",
    ]);
  }));

Deno.test("a check that passes its limit is timed out, with all it started, and the others finish", () =>
  lab(async (l) => {
    const pids = `${l.root}/pids`;
    await script(
      `${l.bin}/swamp`,
      `sleep 60 & echo $! >> '${pids}'; echo $$ >> '${pids}'; wait`,
    );
    await l.repo("slow", CLEAN);
    const items = await l.run("slow", "0.05");
    const quality = check(items, "extension quality");
    assertEquals(quality.result, "timed out");
    assertStringIncludes(quality.text, "stopped after 0.05 minutes");
    const started = (await Deno.readTextFile(pids)).trim().split("\n");
    assertEquals(started.length, 2);
    for (const pid of started) {
      const alive = await new Deno.Command("sh", {
        args: ["-c", `kill -0 ${pid} 2>/dev/null && ps -o stat= -p ${pid}`],
      }).output();
      const stat = new TextDecoder().decode(alive.stdout).trim();
      assert(stat === "" || stat.startsWith("Z"), `${pid} is still ${stat}`);
    }
  }));

Deno.test("a process a check leaves behind doesn't hold the run up", () =>
  lab(async (l) => {
    await script(`${l.bin}/swamp`, `sleep 60 & ${QUALITY("[]")}`);
    await l.repo("leaver", { "manifest.yaml": "name: x\n" });
    const from = Date.now();
    assertEquals(
      check(await l.run("leaver"), "extension quality").result,
      "passed",
    );
    assert(Date.now() - from < 30_000);
  }));

Deno.test("Deno comes from PATH, else from swamp's own copy, else it is an error", () =>
  lab(async (l) => {
    await l.repo("tidy", {
      ...CLEAN,
      "deno.json": '{ "tasks": { "lint": "deno lint" } }\n',
      "extensions/d_test.ts": `Deno.test("starts deno by name", async () => {
  const command = new Deno.Command("deno", { args: ["--version"] });
  if (!(await command.output()).success) throw new Error("no deno");
});
`,
    });
    await Deno.remove(`${l.bin}/deno`);
    await assertRejects(() => l.run("tidy"), Error, "Deno was not found");
    await Deno.mkdir(`${l.env.HOME}/.swamp/deno`, { recursive: true });
    await Deno.symlink(Deno.execPath(), `${l.env.HOME}/.swamp/deno/deno`);
    // The repo's tests find deno too, though it isn't on the PATH of the run.
    assertEquals(
      results(await l.run("tidy")).slice(1),
      Array(5).fill("passed"),
    );
    // One on PATH wins.
    await script(
      `${l.bin}/deno`,
      '[ "$1" = --version ] && echo "deno 1.2.3 (stable)"; exit 0',
    );
    const first = (await l.run("tidy"))[0];
    assert(first.kind === "run");
    assertEquals(first.deno, "1.2.3");
  }));

Deno.test("without swamp on PATH, quality is skipped and says so", () =>
  lab(async (l) => {
    await l.repo("tidy", CLEAN);
    await Deno.remove(`${l.bin}/swamp`);
    assertStringIncludes(
      check(await l.run("tidy"), "extension quality").text,
      "skipped, swamp was not found",
    );
  }));

Deno.test("a linked worktree and a full path work; the name is the folder's", () =>
  lab(async (l) => {
    const dir = await l.repo("main-tree", CLEAN);
    await sh(dir, "git worktree add -q -b side ../side");
    await sh(
      `${l.root}/side`,
      "echo '// x' >> extensions/a.ts; git commit -qam side",
    );
    const sha = (await sh(`${l.root}/side`, "git rev-parse HEAD")).trim();
    const first = (await l.run(`${l.root}/side/`))[0];
    assert(first.kind === "run");
    assertEquals([first.checkout, first.commit], ["side", sha]);
  }));

Deno.test("a shallow clone works", () =>
  lab(async (l) => {
    const dir = await l.repo("full", CLEAN);
    await sh(dir, "git commit -q --allow-empty -m two");
    await sh(l.root, `git clone -q --depth 1 "file://${dir}" shallow`);
    assertEquals(
      results(await l.run("shallow")).slice(1),
      Array(5).fill("passed"),
    );
  }));

Deno.test("no git checkout, no commit, or a folder inside one is a clear error", () =>
  lab(async (l) => {
    await Deno.mkdir(`${l.root}/loose`);
    await Deno.writeTextFile(`${l.root}/loose/deno.json`, "{}");
    await assertRejects(() => l.run("loose"), Error, "isn't a git checkout");
    await sh(`${l.root}/loose`, "git init -q");
    await assertRejects(() => l.run("loose"), Error, "no commit yet");
    const dir = await l.repo("mono", { "pkg/deno.json": "{}\n" });
    await assertRejects(
      () => l.run(`${dir}/pkg`),
      Error,
      "inside the git checkout",
    );
  }));

Deno.test("names that leave the root and unusable settings are refused", () =>
  lab(async (l) => {
    for (const name of ["..", ".", "a/b", "../x", "~"]) {
      await assertRejects(() => l.run(name), Error, "neither the name");
    }
    for (const limit of ["ten", "0", "-1", "121", "1e9"]) {
      await assertRejects(() => l.run("x", limit), Error, "timeLimitMinutes");
    }
    await assertRejects(
      () =>
        runOn({ checkout: "x" }, { root: "dev", timeLimitMinutes: "1" }, {
          env: l.env,
          tempDir: l.temp,
        }),
      Error,
      "must be a full path",
    );
  }));

Deno.test("~ in the root and the checkout is the home folder", () =>
  lab(async (l) => {
    await l.repo("tidy", CLEAN);
    await Deno.symlink(l.root, `${l.env.HOME}/dev`);
    const run = (checkout: string) =>
      runOn({ checkout }, { root: "~/dev", timeLimitMinutes: "1" }, {
        env: l.env,
        tempDir: l.temp,
      });
    assertEquals((await run("tidy")).length, 6);
    assertEquals((await run("~/dev/tidy")).length, 6);
  }));

Deno.test("copies older than a day are swept, newer ones and other folders are not", () =>
  lab(async (l) => {
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    for (const n of ["puddleworks-deno-checks-old", "someone-elses"]) {
      await Deno.mkdir(`${l.temp}/${n}/in`, { recursive: true });
      await Deno.writeTextFile(`${l.temp}/${n}/in/file`, "x");
      await Deno.chmod(`${l.temp}/${n}/in`, 0o555);
      await Deno.utime(`${l.temp}/${n}`, old, old);
    }
    await Deno.mkdir(`${l.temp}/puddleworks-deno-checks-new`);
    await l.repo("tidy", CLEAN);
    await runOn({ checkout: "tidy" }, { root: l.root, timeLimitMinutes: "1" }, {
      env: l.env,
      tempDir: l.temp,
    });
    assertEquals(await names(l.temp), [
      "puddleworks-deno-checks-new",
      "someone-elses",
    ]);
    await Deno.chmod(`${l.temp}/someone-elses/in`, 0o755);
  }));

Deno.test("a stopped run ends its checks and deletes its copy", () =>
  lab(async (l) => {
    const started = `${l.root}/started`;
    await script(`${l.bin}/swamp`, `echo $$ > '${started}'; sleep 60`);
    await l.repo("tidy", { "manifest.yaml": "name: x\n" });
    const code = `import { runOn } from ${
      JSON.stringify(new URL("../deno_checks.ts", import.meta.url).href)
    };
await runOn({ checkout: "tidy" }, ${
      JSON.stringify({ root: l.root, timeLimitMinutes: "1" })
    }, ${JSON.stringify({ env: l.env, tempDir: l.temp })});`;
    await Deno.writeTextFile(`${l.root}/go.ts`, code);
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "--no-check", "--no-lock", `${l.root}/go.ts`],
      stdout: "null",
      stderr: "null",
    }).spawn();
    let pid = "";
    for (let i = 0; i < 200 && pid === ""; i++) {
      await new Promise((r) => setTimeout(r, 100));
      pid = (await Deno.readTextFile(started).catch(() => "")).trim();
    }
    assert(pid !== "", "the check never started");
    child.kill("SIGTERM");
    const status = await child.status;
    assertEquals(status.signal, "SIGTERM");
    assertEquals(await names(l.temp), []);
    const left = await new Deno.Command("sh", {
      args: ["-c", `ps -o stat= -p ${pid}`],
    }).output();
    const stat = new TextDecoder().decode(left.stdout).trim();
    assert(stat === "" || stat.startsWith("Z"), `${pid} is still ${stat}`);
  }));

Deno.test("a link to the checkout's own file, spelled another way, points into the copy", () =>
  lab(async (l) => {
    const dir = await l.repo("linked", {
      "deno.json": "{}\n",
      "target.txt": "target\n",
      "w_test.ts": `Deno.test("writes", () => {
  for (const n of ["file", "round", "new", "whole/target.txt"]) {
    Deno.writeTextFileSync(n, "through a link");
  }
});
`,
    });
    await Deno.symlink(l.root, `${l.temp}-alias`);
    await Deno.symlink(`${l.temp}-alias/linked/target.txt`, `${dir}/file`);
    await Deno.symlink("../../temp-alias/linked/target.txt", `${dir}/round`);
    await Deno.symlink(`${l.temp}-alias/linked/new.txt`, `${dir}/new`);
    await Deno.symlink(`${l.temp}-alias/linked`, `${dir}/whole`);
    await sh(dir, "git add -A; git commit -q -m links");
    const items = await l.run("linked");
    assertEquals(check(items, "tests").result, "passed");
    assertEquals(await Deno.readTextFile(`${dir}/target.txt`), "target\n");
    assertEquals(await sh(dir, "git status --porcelain"), "");
  }));

Deno.test("another default remote name in the user's git config is fine", () =>
  lab(async (l) => {
    await l.repo("tidy", CLEAN);
    await Deno.writeTextFile(
      `${l.env.HOME}/.gitconfig`,
      "[clone]\n\tdefaultRemoteName = upstream\n",
    );
    assertEquals((await l.run("tidy")).length, 6);
  }));

Deno.test("a read-only folder left by a test is deleted with the copy", () =>
  lab(async (l) => {
    await l.repo("locked", {
      "deno.json": "{}\n",
      "l_test.ts": `Deno.test("locks", () => {
  Deno.mkdirSync("a/b", { recursive: true });
  Deno.writeTextFileSync("a/b/c", "x");
  Deno.chmodSync("a/b", 0o555);
  Deno.chmodSync("a", 0o000);
});
`,
    });
    // l.run checks that no copy is left.
    assertEquals(check(await l.run("locked"), "tests").result, "passed");
  }));

Deno.test("removing a copy leaves what its links point at alone, and says when it can't", async () => {
  const base = await Deno.makeTempDir();
  await Deno.mkdir(`${base}/outside`);
  await Deno.chmod(`${base}/outside`, 0o555);
  await Deno.mkdir(`${base}/copy/locked`, { recursive: true });
  await Deno.symlink(`${base}/outside`, `${base}/copy/locked/link`);
  await Deno.chmod(`${base}/copy/locked`, 0o555);
  assertEquals(removeTree(`${base}/copy`), true);
  assertEquals((await Deno.stat(`${base}/outside`)).mode! & 0o777, 0o555);
  assertEquals(removeTree(`${base}/copy`), true, "already gone is fine");
  // The folder above is read-only, and that one isn't ours to change.
  await Deno.mkdir(`${base}/above/copy`, { recursive: true });
  await Deno.chmod(`${base}/above`, 0o555);
  assertEquals(removeTree(`${base}/above/copy`), false);
  await Deno.chmod(`${base}/above`, 0o755);
  await Deno.remove(base, { recursive: true });
});

Deno.test("only a plain task that really checks is used", async () => {
  const dir = await Deno.makeTempDir();
  const uses = async (name: string, task: string) => {
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      JSON.stringify({ tasks: { [name]: task } }),
    );
    return (await planChecks(dir)).some((p) => p.run?.args[0] === "task");
  };
  for (
    const [name, task] of [
      ["test", "deno test --no-run"],
      ["test", "deno test --help"],
      ["test", "deno test -h"],
      ["test", "deno test --watch"],
      ["lint", "deno lint '--fix'"],
      ["lint", 'deno lint "--fix"'],
      ["lint", "deno lint --f\\ix"],
      ["lint", "deno lint --rules"],
      ["check", "deno check a.ts; rm b"],
    ]
  ) assertEquals(await uses(name, task), false, task);
  for (
    const [name, task] of [
      ["test", "deno test -A --no-check"],
      ["test", "deno test --allow-read=a,b tests/"],
      ["lint", "deno lint extensions/"],
      ["check", "deno check **/*.ts"],
    ]
  ) assertEquals(await uses(name, task), true, task);
  await Deno.remove(dir, { recursive: true });
});

Deno.test("a run logs when it starts and when it is done", async () => {
  const lines: string[] = [];
  using _run = stub(behaviour, "run", () => Promise.resolve([]));
  await model.methods.run.execute({ checkout: "tidy" }, {
    globalArgs: { root: "/r", timeLimitMinutes: "1" },
    writeResource: (_spec, name) => Promise.resolve({ name }),
    logger: { info: (m, p) => lines.push(`${m} ${JSON.stringify(p)}`) },
  });
  assertEquals(lines.length, 2);
  for (const line of lines) assertStringIncludes(line, '"checkout":"tidy"');
});

Deno.test("a copy that can't be deleted is named in the answer", () =>
  lab(async (l) => {
    await l.repo("stuck", {
      "deno.json": "{}\n",
      "s_test.ts": `Deno.test("locks the temp folder", () => {
  Deno.chmodSync("../../..", 0o555);
});
`,
    });
    const items = await runOn({ checkout: "stuck" }, {
      root: l.root,
      timeLimitMinutes: "1",
    }, { env: l.env, tempDir: l.temp });
    await Deno.chmod(l.temp, 0o755);
    const [left] = await names(l.temp);
    assertStringIncludes(
      items[0].text,
      `could not be deleted: ${l.temp}/${left}`,
    );
  }));
