// Shared by the CLI tests: every run gets its own HOME, so nothing touches the real ~/.local/state/potok.
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const cli = new URL("../src/cli.ts", import.meta.url).pathname;
export const fixture = (name: string) => new URL(`fixtures/${name}`, import.meta.url).pathname;
export const example = (name: string) => new URL(`../skills/potok/examples/${name}`, import.meta.url).pathname;

// realpath: on macOS the temp dir is a /var symlink to /private/var, and git prints the real path.
export const tempDir = (prefix = "potok-") => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

export function testEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, ...extra };
}

export function potok(args: string[], o: { home: string; cwd?: string; env?: Record<string, string>; timeout?: number }) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: o.timeout ?? 20_000, cwd: o.cwd, env: testEnv(o.home, o.env) });
}

// A git repository without commits, as `git init` leaves it.
export function gitRepo(): string {
  const dir = tempDir("potok-repo-");
  spawnSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

// For commits in tests and in their steps: a fixed author, and none of the user's git config (signing, hooks).
export const gitEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
export const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv } });

// Commits everything in the repo; returns the new HEAD.
export function commitAll(repo: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c");
  return git(repo, "rev-parse", "HEAD").stdout.trim();
}

export async function waitFor(what: string, cond: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
