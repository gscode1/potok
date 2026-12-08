// Run state outside the repo: folders, events and the workflow lock (design.md, Run state, Reliability).
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const stateRoot = () => join(homedir(), ".local", "state", "potok");

export interface Repo {
  root: string; // this checkout's top folder: steps run here
  key: string; // <repo>-<hash> of the main checkout, the same from any worktree; outside git, of the folder
  head: string | null;
  git: boolean;
}

export function findRepo(cwd: string): Repo {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  const keyOf = (dir: string) => `${basename(dir) || "root"}-${createHash("sha256").update(dir).digest("hex").slice(0, 6)}`;
  // Outside git the folder is the root. Any other git failure (dubious ownership, a broken .git, no git) must not
  // quietly give a repo a second key, and with it a second lock and history: git says "not a repository" for a
  // .git with an empty HEAD too, so a .git here or above means a repository.
  const noGit = (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  const hasDotGit = (d: string): boolean => existsSync(join(d, ".git")) || (dirname(d) !== d && hasDotGit(dirname(d)));
  if ((noGit || (r.status !== 0 && /not a git repository \(or any/.test(r.stderr ?? ""))) && !hasDotGit(cwd)) return { root: cwd, key: keyOf(cwd), head: null, git: false };
  if (r.status !== 0) throw new Error(`git: ${(r.stderr || r.error?.message || "failed").trim()}`);
  const [root, common] = r.stdout.trim().split("\n") as [string, string];
  const main = basename(common) === ".git" ? dirname(common) : common;
  // null in a repository without commits
  const head = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd, encoding: "utf8" }).stdout.trim() || null;
  return { root, key: keyOf(main), head, git: true };
}

export interface Event {
  type: string;
  [k: string]: unknown;
}

// One line per event; a line cut off by a crash is skipped by readers.
export function appendEvent(file: string, e: Event): void {
  appendFileSync(file, `${JSON.stringify({ v: 1, t: new Date().toISOString(), ...e })}\n`, { mode: 0o600 });
}

export function readEvents(file: string): Event[] {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  return text.split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l) as Event];
    } catch {
      return [];
    }
  });
}

// Where the run's latest session begins, its run_start or the last run_resume: a run_end after it ends the run.
export const session = (events: Event[]) => Math.max(0, events.findLastIndex((e) => e.type === "run_start" || e.type === "run_resume"));

// from pi-projects src/proc.ts: EPERM proves the pid exists; only ESRCH means gone.
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// from pi-projects src/proc.ts: start time as `ps` prints it, to detect pid reuse. In UTC: local time changes with the zone.
export function processStart(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  if (r.status !== 0 || !r.stdout) return null;
  return r.stdout.trim().replace(/\s+/g, " ") || null;
}

// from pi-projects src/proc.ts: alive and still the same process; an unverifiable start time trusts the pid alone.
export function isSameProcess(pid: number, start: string | null | undefined): boolean {
  if (!isPidAlive(pid)) return false;
  if (!start) return true;
  const now = processStart(pid);
  return now === null || now === start;
}

// Before killing, trust only a recorded start time that matches: a reused pid must never be killed.
export function isSurely(pid: unknown, start: unknown): pid is number {
  return typeof pid === "number" && typeof start === "string" && isPidAlive(pid) && processStart(pid) === start;
}

export interface Lock {
  pid: number;
  start: string | null;
  run_id: string;
}

export function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

const readLock = (file: string) => (readJson(file) as Lock | undefined) ?? null;

// from pi-projects src/home.ts: the file appears whole or not at all, and only once.
function writeOnce(file: string, value: unknown): boolean {
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  try {
    linkSync(tmp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
}

const live = (l: Lock | null): l is Lock => l !== null && isSameProcess(l.pid, l.start);

// from pi-projects src/home.ts: takes the lock or names the live holder (`busy`). A stale
// lock is removed under an exclusive `.taking` file, or two starters that both read it
// stale could each remove the other's fresh lock. `stale` is the dead holder, if any.
export function takeLock(file: string, mine: Lock): { busy?: Lock; stale?: Lock } {
  const taking = `${file}.taking`;
  let stale: Lock | undefined;
  for (let i = 0; i < 3; i++) {
    const other = readLock(file);
    if (live(other)) return { busy: other };
    if (writeOnce(file, mine)) return { stale };
    stale = other ?? stale;
    if (writeOnce(taking, mine)) {
      try {
        if (!live(readLock(file))) rmSync(file, { force: true });
      } finally {
        rmSync(taking, { force: true });
      }
    } else {
      const taker = readLock(taking);
      if (live(taker)) return { busy: taker }; // about to hold the lock
      rmSync(taking, { force: true }); // its owner died mid-takeover
    }
  }
  const last = readLock(file); // three rounds lost to racers: answer only what the lock says
  if (live(last)) return { busy: last };
  throw new Error(`could not take ${file}`);
}

export function releaseLock(file: string): void {
  if (readLock(file)?.pid === process.pid) rmSync(file, { force: true });
}
