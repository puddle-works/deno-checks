/**
 * Finds a checkout, reads its commit, and makes a temporary copy of it to run
 * checks in. Nothing here writes to the checkout.
 *
 * @module
 */
import { dirname, isAbsolute, resolve } from "jsr:@std/path@1.1.6/posix";
import { type Ended, runCommand } from "./process.ts";

/** What a run takes from the machine it runs on. */
export interface Machine {
  /** The environment the commands get. */
  env: Record<string, string>;
  /** Where temporary copies go. */
  tempDir: string;
}

/** The commit a checkout is on, and whether anything differs from it. */
export interface GitState {
  /** The full commit SHA. */
  commit: string;
  /** Whether there are changed, deleted or new files. */
  uncommitted: boolean;
  /** `git status` in full, to compare before and after. */
  status: string;
}

const GIT_LIMIT_MS = 120_000;
const PREFIX = "puddleworks-deno-checks-";
const STALE_MS = 24 * 60 * 60 * 1000;

/** The path with a leading `~` replaced by the home folder. */
export function expandHome(path: string, env: Record<string, string>): string {
  if (path !== "~" && !path.startsWith("~/")) return path;
  if (!env.HOME) throw new Error("HOME is not set, so ~ can't be used");
  return env.HOME + path.slice(1);
}

/** The folder a checkout's name or full path points at. */
export function checkoutPath(
  checkout: string,
  root: string,
  env: Record<string, string>,
): string {
  if (checkout.startsWith("/") || checkout.startsWith("~/")) {
    return expandHome(checkout, env);
  }
  if (/[/\\\0]/.test(checkout) || [".", "..", "~"].includes(checkout)) {
    throw new Error(
      `"${checkout}" is neither the name of a folder under the root nor a full path`,
    );
  }
  const base = expandHome(root, env);
  if (!base.startsWith("/")) {
    throw new Error(`The root "${root}" must be a full path or start with ~/`);
  }
  return `${base.replace(/\/+$/, "")}/${checkout}`;
}

/** Whether a path is a file (links followed). */
export async function isFile(path: string): Promise<boolean> {
  return await Deno.stat(path).then((s) => s.isFile, () => false);
}

/** Whether a path is a folder (links followed). */
export async function isFolder(path: string): Promise<boolean> {
  return await Deno.stat(path).then((s) => s.isDirectory, () => false);
}

/** The files that make a folder a Deno project, or a swamp extension repo. */
export async function projectFiles(
  dir: string,
): Promise<{ config?: string; manifest: boolean }> {
  for (const name of ["deno.json", "deno.jsonc"]) {
    if (await isFile(`${dir}/${name}`)) {
      return { config: name, manifest: await isFile(`${dir}/manifest.yaml`) };
    }
  }
  return { manifest: await isFile(`${dir}/manifest.yaml`) };
}

/** Runs git so that it writes nothing in the checkout, not even its index. */
async function git(
  dir: string,
  args: string[],
  env: Record<string, string>,
): Promise<Ended> {
  return await runCommand(
    "git",
    ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
    {
      cwd: dir,
      env: { ...env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
      limitMs: GIT_LIMIT_MS,
    },
  );
}

async function gitOrThrow(
  dir: string,
  args: string[],
  env: Record<string, string>,
): Promise<string> {
  const r = await git(dir, args, env);
  if (r.timedOut) throw new Error(`git ${args[0]} took too long`);
  if (r.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${r.stderr.trim().slice(0, 300)}`);
  }
  return r.stdout;
}

/** The commit and status of a checkout; an error when it has none. */
export async function gitState(
  dir: string,
  env: Record<string, string>,
): Promise<GitState> {
  const top = await git(dir, ["rev-parse", "--show-toplevel"], env);
  if (top.code !== 0) {
    if (/not a git repository/.test(top.stderr)) {
      throw new Error(
        "It isn't a git checkout, so there is no commit to record results against",
      );
    }
    throw new Error(`git rev-parse failed: ${top.stderr.trim().slice(0, 300)}`);
  }
  const topDir = top.stdout.replace(/\n$/, "");
  if (await Deno.realPath(topDir) !== await Deno.realPath(dir)) {
    throw new Error(
      `It is a folder inside the git checkout ${topDir}; name that one instead`,
    );
  }
  const head = await git(dir, ["rev-parse", "--verify", "-q", "HEAD"], env);
  if (head.code !== 0) {
    throw new Error("It has no commit yet to record results against");
  }
  const status = await gitOrThrow(
    dir,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    env,
  );
  return {
    commit: head.stdout.trim(),
    uncommitted: status !== "",
    status,
  };
}

/** A path with its links followed, as far as it exists. */
async function followed(path: string): Promise<string> {
  try {
    return await Deno.realPath(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    const name = path.slice(parent === "/" ? 1 : parent.length + 1);
    return `${(await followed(parent)).replace(/\/$/, "")}/${name}`;
  }
}

/**
 * Where a link in the copy points: into the copy for the checkout's own files,
 * else where it did. Another spelling of the checkout's path, such as one
 * through a linked folder, is still the checkout.
 */
async function linkTarget(
  target: string,
  linkDir: string,
  from: string,
  to: string,
): Promise<string> {
  const inside = (path: string) => path === from || path.startsWith(`${from}/`);
  const path = resolve(linkDir, target);
  if (inside(path)) {
    return isAbsolute(target) ? to + path.slice(from.length) : target;
  }
  const real = await followed(path);
  if (inside(real)) return to + real.slice(from.length);
  return isAbsolute(target) ? target : path;
}

/**
 * Copies a checkout, with its uncommitted and new files but not its ignored
 * ones, into a new folder. The copy is on the same commit and has no remote.
 */
export async function copyCheckout(
  from: string,
  to: string,
  env: Record<string, string>,
): Promise<void> {
  const source = await Deno.realPath(from);
  const parent = dirname(to);
  await Deno.mkdir(parent, { recursive: true });
  await gitOrThrow(parent, [
    "clone",
    "--quiet",
    "--shared",
    "--no-checkout",
    // The user's git config may name it something else.
    "--origin",
    "origin",
    "--",
    source,
    to,
  ], env);
  // Nothing run in the copy can push back to the checkout.
  await gitOrThrow(to, ["remote", "remove", "origin"], env);
  await gitOrThrow(to, ["reset", "--quiet"], env);
  const listed = await gitOrThrow(source, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ], env);
  const names = [...new Set(listed.split("\0"))]
    // A nested repo is listed as a folder; a submodule is one too.
    .filter((n) => n !== "" && !n.endsWith("/"));
  const folders = new Map<string, Promise<boolean>>();
  const ready = (folder: string): Promise<boolean> => {
    if (folder === ".") return Promise.resolve(true);
    let made = folders.get(folder);
    if (!made) {
      made = makeFolder(folder, source, to, ready);
      folders.set(folder, made);
    }
    return made;
  };
  const queue = names.values();
  await Promise.all(Array.from({ length: 32 }, async () => {
    for (const name of queue) {
      if (await ready(dirname(name))) await copyOne(name, source, to);
    }
  }));
}

/** Makes a folder in the copy; false when it is no longer a real folder in the checkout. */
async function makeFolder(
  folder: string,
  source: string,
  to: string,
  ready: (folder: string) => Promise<boolean>,
): Promise<boolean> {
  if (!await ready(dirname(folder))) return false;
  const info = await Deno.lstat(`${source}/${folder}`).catch(() => null);
  if (!info?.isDirectory) return false;
  await Deno.mkdir(`${to}/${folder}`, { recursive: true });
  return true;
}

async function copyOne(name: string, source: string, to: string) {
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(`${source}/${name}`);
  } catch (e) {
    // Deleted but not committed: it is missing from the copy too.
    if (e instanceof Deno.errors.NotFound) return;
    throw e;
  }
  if (info.isSymlink) {
    const target = await Deno.readLink(`${source}/${name}`);
    await Deno.symlink(
      await linkTarget(target, dirname(`${source}/${name}`), source, to),
      `${to}/${name}`,
    );
  } else if (info.isFile) {
    await Deno.copyFile(`${source}/${name}`, `${to}/${name}`);
  }
}

/** A new folder for one run's copies. */
export async function makeWorkFolder(machine: Machine): Promise<string> {
  return await Deno.realPath(
    await Deno.makeTempDir({ dir: machine.tempDir, prefix: PREFIX }),
  );
}

/**
 * Deletes a folder with all in it, also where a test left folders read-only.
 * Links are deleted, not followed. False when something is left.
 */
export function removeTree(path: string): boolean {
  const remove = () => {
    try {
      Deno.removeSync(path, { recursive: true });
      return true;
    } catch (e) {
      return e instanceof Deno.errors.NotFound;
    }
  };
  if (remove()) return true;
  try {
    openFolders(path);
  } catch {
    // Removing it below tells whether that mattered.
  }
  return remove();
}

/** Makes a folder and those in it writable, so that they can be emptied. */
function openFolders(folder: string) {
  Deno.chmodSync(folder, 0o700);
  for (const e of Deno.readDirSync(folder)) {
    if (e.isDirectory) openFolders(`${folder}/${e.name}`);
  }
}

/** Deletes copies that earlier runs left behind more than a day ago. */
export async function sweep(machine: Machine): Promise<void> {
  try {
    for await (const e of Deno.readDir(machine.tempDir)) {
      if (!e.isDirectory || !e.name.startsWith(PREFIX)) continue;
      const path = `${machine.tempDir}/${e.name}`;
      const { mtime } = await Deno.lstat(path);
      if (mtime && Date.now() - mtime.getTime() > STALE_MS) {
        removeTree(path);
      }
    }
  } catch {
    // Leftovers never stop a run.
  }
}
