/** The recipe's tag: the phrases it answers, and those it leaves alone. */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";

const file = new URL(
  "../../../workflows/workflow-deno-checks-recipe.yaml",
  import.meta.url,
);
const tag = JSON.parse(
  (parse(await Deno.readTextFile(file)) as {
    tags: { puddlerouterRecipe: string };
  }).tags.puddlerouterRecipe,
);
// As @puddleworks/recipes compiles it.
const pattern = new RegExp(`^(?:${tag.pattern})$`, "i");
const named = (phrase: string) =>
  pattern.exec(phrase)?.[tag.inputs.checkout.capture];

Deno.test("both agreed phrases match, with and without closing punctuation", () => {
  for (const end of ["", ".", "?", "!", " ?", "..."]) {
    assertEquals(
      named(`run deno checks in puddleworks-capture${end}`),
      "puddleworks-capture",
    );
    assertEquals(
      named(`deno checks for puddleworks-desk${end}`),
      "puddleworks-desk",
    );
  }
});

Deno.test("the other wordings and names with dots match", () => {
  assertEquals(named("deno checks in my.repo.js"), "my.repo.js");
  assertEquals(named("Run Deno checks for x."), "x");
});

Deno.test("near misses are left alone", () => {
  for (
    const phrase of [
      "run deno checks",
      "run deno checks in",
      "run deno checks in a b",
      "run deno checks in ../x",
      "run deno checks in a/b",
      "run deno checks in ..",
      "please run deno checks in x",
      "fix deno checks in x",
      `run deno checks in ${"x".repeat(65)}`,
    ]
  ) assertEquals(named(phrase), undefined, phrase);
});

Deno.test("the answer for no items is the agreed one", () => {
  assertEquals(tag.empty, "No Deno project found there.");
  assert(tag.each.path === "items" && tag.each.line === "{text}");
});
