/** Parser tests on real output of deno 2.9.9 and swamp, with the temp folder's name made short. */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import {
  type Outcome,
  parseCheck,
  parseFormat,
  parseLint,
  parseQuality,
  parseTests,
} from "./parse.ts";

const ROOT = "/tmp/copy/repo";
const out = (code: number, stderr: string, stdout = ""): Outcome => ({
  code,
  stdout,
  stderr,
  root: ROOT,
});

Deno.test("format: files that differ and files that don't parse", () => {
  const r = parseFormat(out(
    1,
    `
from ${ROOT}/c.ts:
1 | -const  y = 1
1 | +const y = 1;

Error checking: ${ROOT}/bad.ts
  SyntaxError: Expression expected
    |
  1 | let = ;
    |       ~
      at file://${ROOT}/bad.ts:1:7

error: Found 2 not formatted files in 4 files
`,
  ));
  assertEquals(r, {
    result: "failed",
    counts: { files: 4, problems: 2 },
    failures: [
      { file: "c.ts", message: "not formatted" },
      { file: "bad.ts", message: "SyntaxError: Expression expected" },
    ],
  });
});

Deno.test("format: one file, and a pass", () => {
  assertEquals(
    parseFormat(
      out(
        1,
        `\nfrom ${ROOT}/c.ts:\n\nerror: Found 1 not formatted file in 2 files\n`,
      ),
    ).counts,
    { files: 2, problems: 1 },
  );
  assertEquals(parseFormat(out(0, "Checked 123 files\n")), {
    result: "passed",
    counts: { files: 123, problems: 0 },
    failures: [],
  });
});

Deno.test("lint: rule, message, file and line", () => {
  const r = parseLint(out(
    1,
    `Task lint deno lint extensions/
Error linting: ${ROOT}/bad.ts
    SyntaxError: Expression expected
      |
    1 | let = ;
        at file://${ROOT}/bad.ts:1:7
error[no-unused-vars]: \`y\` is never used
 --> ${ROOT}/c.ts:1:8
  | 
1 | const  y = 1
  = hint: prefix it

error[no-explicit-any]: \`any\` type is not allowed
 --> ${ROOT}/a.ts:22:4

Found 2 problems
Checked 4 files
`,
  ));
  assertEquals(r, {
    result: "failed",
    counts: { files: 4, problems: 3 },
    failures: [
      { file: "bad.ts", message: "SyntaxError: Expression expected" },
      { file: "c.ts", line: 1, message: "`y` is never used (no-unused-vars)" },
      {
        file: "a.ts",
        line: 22,
        message: "`any` type is not allowed (no-explicit-any)",
      },
    ],
  });
});

Deno.test("format and lint with nothing to check are skipped, not failed", () => {
  const none = out(1, "error: No target files found.\n");
  assertEquals(parseLint(none).result, "skipped");
  assertEquals(parseLint(none).reason, "no files to lint");
  assertEquals(parseFormat(none).result, "skipped");
});

Deno.test("type check: two errors, one error, a syntax error, nothing to check", () => {
  const err = (line: number) =>
    `TS2322 [ERROR]: Type 'string' is not assignable to type 'number'.
export const x: number = "no";
             ^
    at file://${ROOT}/a.ts:${line}:14
`;
  assertEquals(
    parseCheck(out(
      1,
      `Check a.ts\nCheck b.ts\n${err(1)}\n${
        err(2)
      }\nFound 2 errors.\n\nerror: Type checking failed.\n`,
    )),
    {
      result: "failed",
      counts: { files: 2, problems: 2 },
      failures: [1, 2].map((line) => ({
        file: "a.ts",
        line,
        message: "Type 'string' is not assignable to type 'number'. (TS2322)",
      })),
    },
  );
  assertEquals(
    parseCheck(out(1, `Check a.ts\n${err(1)}\nerror: Type checking failed.\n`))
      .counts,
    { files: 1, problems: 1 },
  );
  assertEquals(
    parseCheck(out(
      1,
      `error: SyntaxError: Expression expected\n  |\n1 | let = ;\n    at file://${ROOT}/bad.ts:1:7\n`,
    )),
    {
      result: "failed",
      counts: { problems: 1 },
      failures: [{
        file: "bad.ts",
        line: 1,
        message: "SyntaxError: Expression expected",
      }],
    },
  );
  assertEquals(
    parseCheck(out(0, "Warning No matching files found.\n")).result,
    "skipped",
  );
  assertEquals(parseCheck(out(0, "Check a.ts\nCheck b.ts\n")), {
    result: "passed",
    counts: { files: 2, problems: 0 },
    failures: [],
  });
  // Nothing printed: the number of files isn't known, so it isn't given.
  assertEquals(parseCheck(out(0, "")).counts, { problems: 0 });
});

const FAILED_TESTS = `running 4 tests from ./b_test.ts
adds ... ok (303µs)
breaks ... FAILED (673µs)

 ERRORS 

breaks => ./b_test.ts:3:6
error: Error: boom
Deno.test("breaks", () => { throw new Error("boom"); });
    at file://${ROOT}/b_test.ts:3:35

steps ... inner => ./b_test.ts:5:43
error: AssertionError: Values are not equal.


    [Diff] Actual / Expected

-   1
+   2

 FAILURES 

breaks => ./b_test.ts:3:6
steps ... inner => ./b_test.ts:5:43

FAILED | 1 passed | 2 failed (1 step) | 1 ignored (13ms)

`;

Deno.test("tests: failures with their names, and the counts", () => {
  assertEquals(
    parseTests(out(1, "Check b_test.ts\nerror: Test failed\n", FAILED_TESTS)),
    {
      result: "failed",
      counts: { passed: 1, failed: 2, ignored: 1 },
      failures: [
        { file: "b_test.ts", line: 3, message: "breaks: Error: boom" },
        {
          file: "b_test.ts",
          line: 5,
          message: "steps ... inner: AssertionError: Values are not equal.",
        },
      ],
    },
  );
});

Deno.test("tests: a pass with steps, and an error while a file loads", () => {
  assertEquals(
    parseTests(
      out(0, "", "ok | 97 passed (377 steps) | 0 failed | 4 ignored (2s)\n"),
    ),
    {
      result: "passed",
      counts: { passed: 97, failed: 0, ignored: 4 },
      failures: [],
    },
  );
  const load = parseTests(out(
    1,
    "error: Test failed\n",
    ` ERRORS 

./a_test.ts (uncaught error)
error: (in promise) Error: at load

 FAILURES 

./a_test.ts (uncaught error)

FAILED | 0 passed | 1 failed (0ms)
`,
  ));
  assertEquals(load.failures, [{
    file: "a_test.ts",
    message: "(in promise) Error: at load",
  }]);
});

Deno.test("tests: type errors stop them before any count", () => {
  const r = parseTests(out(
    1,
    `Check a_test.ts\nTS2322 [ERROR]: Wrong.\n    at file://${ROOT}/a.ts:1:14\n\nerror: Type checking failed.\n`,
  ));
  assertEquals(r.result, "failed");
  assertEquals(r.counts, {});
  assertEquals(r.failures, [{
    file: "a.ts",
    line: 1,
    message: "Wrong. (TS2322)",
  }]);
});

Deno.test("tests: none is skipped, not passed", () => {
  for (
    const o of [
      out(0, "", "\nok | 0 passed | 0 failed (0ms)\n"),
      out(1, "error: No test modules found\n"),
    ]
  ) {
    assertEquals(parseTests(o).result, "skipped");
    assertEquals(parseTests(o).reason, "no tests found");
  }
});

Deno.test("quality: score, grade and gate failures", () => {
  const json = (gateFailures: unknown[]) =>
    "First run in this repo\n" +
    JSON.stringify({ percentage: 87, grade: "B", gateFailures }, null, 2);
  assertEquals(parseQuality(out(0, "", json([]))), {
    result: "passed",
    counts: { score: 87, gateFailures: 0 },
    grade: "B",
    failures: [],
  });
  assertEquals(
    parseQuality(out(1, "", json([{ gate: "apps", message: "No build." }]))),
    {
      result: "failed",
      counts: { score: 87, gateFailures: 1 },
      grade: "B",
      failures: [{ message: "No build. (apps)" }],
    },
  );
});

Deno.test("quality: a failed gate is a failure even when swamp exits 0", () => {
  const json = '{"percentage":87,"gateFailures":[{"gate":"g","message":"m"}]}';
  assertEquals(parseQuality(out(0, "", json)).result, "failed");
});

Deno.test("output nobody can read: the exit code decides and no count is made up", () => {
  for (
    const parse of [
      parseFormat,
      parseLint,
      parseCheck,
      parseTests,
      parseQuality,
    ]
  ) {
    const r = parse(out(3, "it went wrong\n"));
    assertEquals(r.result, "failed");
    assertEquals(r.counts, {});
    assertEquals(r.failures, [{ message: "it went wrong" }]);
  }
  assertEquals(parseTests(out(0, "all good")), {
    result: "passed",
    counts: {},
    failures: [],
  });
});

Deno.test("a test that prints a summary of its own doesn't change the result", () => {
  const r = parseTests(
    out(1, "", "ok | 9 passed | 0 failed (1ms)\n" + FAILED_TESTS),
  );
  assertEquals(r.result, "failed");
  assertEquals(r.counts, { passed: 1, failed: 2, ignored: 1 });
});

Deno.test("colour codes are removed and long messages are cut", () => {
  const r = parseLint(out(
    1,
    `\x1b[31merror[x]\x1b[39m: ${"a".repeat(900)}\n --> ${ROOT}/c.ts:1:8\n`,
  ));
  assertEquals(r.failures[0].file, "c.ts");
  assertEquals(r.failures[0].message.length <= 200, true);
});

Deno.test("tests: counts printed by a nested run that passed are left out of a failure", () => {
  const text = "ok | 1 passed | 0 failed (1ms)\n";
  assertEquals(parseTests(out(1, "", text)).counts, {});
  assertEquals(parseTests(out(1, "", text)).result, "failed");
  assertEquals(parseTests(out(0, "", text)).counts.passed, 1);
});

Deno.test("control characters and text direction marks are removed", () => {
  const got = parseQuality(
    out(
      0,
      "",
      JSON.stringify({
        percentage: 1,
        gateFailures: [{
          gate: "g",
          message: "a\u009b31m\u009db\u202ec\u2066d é 漢",
        }],
      }),
    ),
  );
  assertEquals(got.failures[0].message.startsWith("a31mbcd é 漢"), true);
});
