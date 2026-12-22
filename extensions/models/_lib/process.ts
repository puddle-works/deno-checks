/**
 * Runs a command in a process group of its own, so a time limit or a stop
 * ends everything it started.
 *
 * @module
 */

/** How a command ended. */
export interface Ended {
  /** The exit code. */
  code: number;
  /** What it printed. */
  stdout: string;
  /** What it printed to stderr. */
  stderr: string;
  /** Whether it was stopped at the time limit. */
  timedOut: boolean;
}

/** What is kept of each stream: enough for the first failures and the summary at the end. */
const KEEP = 4 * 1024 * 1024;
/** How long to wait for a stream that something else still holds open. */
const GRACE_MS = 2_000;

const groups = new Set<number>();

function killGroup(pid: number) {
  try {
    Deno.kill(-pid, "SIGKILL");
  } catch {
    // Nothing of the group is left.
  }
}

/** Stops every command still running. */
export function killAll() {
  for (const pid of groups) killGroup(pid);
}

/** Collects a stream, keeping its start and its end when it is very long. */
function collect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const head: Uint8Array[] = [];
  let tail: Uint8Array[] = [];
  let headSize = 0;
  let tailSize = 0;
  const done = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      if (headSize < KEEP) {
        head.push(value);
        headSize += value.length;
        continue;
      }
      tail.push(value);
      tailSize += value.length;
      while (tailSize - tail[0].length > KEEP) {
        tailSize -= tail[0].length;
        tail = tail.slice(1);
      }
    }
  })().catch(() => {});
  return {
    done,
    stop: () => reader.cancel().catch(() => {}),
    text: async () => await new Blob([...head, ...tail] as BlobPart[]).text(),
  };
}

/** Runs one command to its end or its time limit, whichever comes first. */
export async function runCommand(
  cmd: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; limitMs: number },
): Promise<Ended> {
  // swamp-quality-ignore deno-command: running deno, git and swamp is what this extension does; arguments are passed as a list, never through a shell
  const child = new Deno.Command(cmd, {
    args,
    cwd: options.cwd,
    env: options.env,
    clearEnv: true,
    detached: true,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  groups.add(child.pid);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(child.pid);
  }, options.limitMs);
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  try {
    const { code } = await child.status;
    // Whatever it left running goes too, and lets go of the streams.
    killGroup(child.pid);
    let grace: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([stdout.done, stderr.done]),
      new Promise((r) => grace = setTimeout(r, GRACE_MS)),
    ]);
    clearTimeout(grace);
    await Promise.all([stdout.stop(), stderr.stop()]);
    return {
      code,
      stdout: await stdout.text(),
      stderr: await stderr.text(),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    groups.delete(child.pid);
  }
}
