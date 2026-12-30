import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./save-hours.sh", import.meta.url));

/** A remote with one saved hour and a checkout of it, made once and copied for every test. */
let template: string;
let root: string;
let remote: string;
let data: string;
let fresh: string;

/** Runs a command the same way on every machine: no personal git settings, and a `sleep` that only writes down how long. */
function run(command: string, args: string[], cwd: string, more: Record<string, string> = {}) {
  const env = { PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...more };
  const { status, stdout, stderr } = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  return { status, output: stdout + stderr };
}

const TESTER = { GIT_AUTHOR_NAME: "Tester", GIT_AUTHOR_EMAIL: "tester@example.com", GIT_COMMITTER_NAME: "Tester", GIT_COMMITTER_EMAIL: "tester@example.com" };

function git(cwd: string, ...args: string[]): string {
  const { status, output } = run("git", args, cwd, TESTER);
  if (status !== 0) throw new Error(`git ${args.join(" ")}: ${output}`);
  return output.trim();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const save = () => run("bash", [SCRIPT, fresh, data], root);
const pauses = () => (existsSync(join(root, "slept")) ? readFileSync(join(root, "slept"), "utf8").trim().split("\n").map(Number) : []);
const pushed = (path: string) => git(remote, "show", `keeper-data:${path}`);
const commits = () => Number(git(remote, "rev-list", "--count", "keeper-data"));

/** Makes the remote refuse the first `times` pushes. */
function refusePushes(times: number): void {
  const hook = join(remote, "hooks", "pre-receive");
  write(hook, `#!/bin/sh\necho x >> "$HOME/tries"\n[ "$(wc -l < "$HOME/tries")" -gt ${times} ]\n`);
  chmodSync(hook, 0o755);
}

beforeAll(() => {
  template = root = mkdtempSync(join(tmpdir(), "save-hours-template-"));
  const start = join(root, "start");
  git(root, "init", "--quiet", "--initial-branch=keeper-data", start);
  write(join(start, "README.md"), "Saved hours\n");
  write(join(start, "usdc/2026-12-30/499607.json"), "the first one\n");
  git(start, "add", ".");
  git(start, "commit", "--quiet", "-m", "Start");
  git(root, "clone", "--quiet", "--bare", start, "remote.git");
  // Like the checkout on GitHub: only the newest commit.
  git(root, "clone", "--quiet", "--depth=1", "--branch=keeper-data", `file://${join(root, "remote.git")}`, "data");
  write(join(root, "bin", "sleep"), '#!/bin/sh\necho "$1" >> "$HOME/slept"\n');
  chmodSync(join(root, "bin", "sleep"), 0o755);
});

afterAll(() => rmSync(template, { recursive: true, force: true }));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "save-hours-"));
  remote = join(root, "remote.git");
  data = join(root, "data");
  fresh = join(root, "new");
  mkdirSync(fresh);
  for (const name of ["remote.git", "data", "bin"]) cpSync(join(template, name), join(root, name), { recursive: true });
  git(data, "remote", "set-url", "origin", `file://${remote}`);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it("saves new hours in one commit of its own", () => {
  write(join(fresh, "usdc/2026-12-30/499608.json"), "a\n");
  write(join(fresh, "usdc/2026-12-31/499632.json"), "b\n");
  expect(save()).toEqual({ status: 0, output: "Files added: 2\n" });
  expect(pushed("usdc/2026-12-30/499608.json")).toBe("a");
  expect(pushed("usdc/2026-12-31/499632.json")).toBe("b");
  expect(commits()).toBe(2);
  expect(git(remote, "log", "-1", "--format=%an|%cn|%s", "keeper-data")).toBe("github-actions[bot]|github-actions[bot]|Files added: 2");
  expect(git(remote, "diff", "--name-status", "keeper-data~1", "keeper-data")).toBe("A\tusdc/2026-12-30/499608.json\nA\tusdc/2026-12-31/499632.json");
  expect(pauses()).toEqual([0]);
});

it("never replaces an hour that is already saved", () => {
  write(join(fresh, "usdc/2026-12-30/499607.json"), "another one\n");
  write(join(fresh, "usdc/2026-12-30/499608.json"), "a\n");
  expect(save()).toEqual({ status: 0, output: "Files added: 1\n" });
  expect(pushed("usdc/2026-12-30/499607.json")).toBe("the first one");
  expect(pushed("usdc/2026-12-30/499608.json")).toBe("a");
});

it("saves a note about an hour in the same way, and the hour itself when it comes later", () => {
  write(join(fresh, "usdc/2026-12-30/499608.disagreed"), "a and b disagree\n");
  expect(save()).toEqual({ status: 0, output: "Files added: 1\n" });
  write(join(fresh, "usdc/2026-12-30/499608.disagreed"), "a and c disagree\n");
  write(join(fresh, "usdc/2026-12-30/499608.json"), "a\n");
  expect(save()).toEqual({ status: 0, output: "Files added: 1\n" });
  expect(pushed("usdc/2026-12-30/499608.disagreed")).toBe("a and b disagree");
  expect(pushed("usdc/2026-12-30/499608.json")).toBe("a");
});

it.each([
  ["nothing was read", () => {}],
  ["everything is saved already", () => write(join(fresh, "usdc/2026-12-30/499607.json"), "another one\n")],
])("changes nothing when %s", (_, prepare) => {
  prepare();
  expect(save()).toEqual({ status: 0, output: "Nothing new to save.\n" });
  expect(commits()).toBe(1);
});

it.each([
  "vercel.json",
  "web/app/vercel.json",
  ".github/workflows/evil.yml",
  "usdc/499608.json",
  "usdc/2026-12-30/499608.json.sh",
  "usdc/2026-12-30/499608.disagreed.json",
  "usdc/2026-12-30/499608_disagreed",
  "usdc/2026-12-30/deeper/499608.json",
  "usdc/2026-12-30/x499608.json",
  "usdc/2026-12-30/.json",
  "usdc/26-12-30/499608.json",
  "USDC/2026-12-30/499608.json",
  "usd c/2026-12-30/499608.json",
  ".git/2026-12-30/499608.json",
  "usdc/2026-12-30/499608.json\n",
])("saves nothing at all when there is a file named %j", (name) => {
  write(join(fresh, "good/2026-12-30/499608.json"), "a\n");
  write(join(fresh, name), "b\n");
  const { status, output } = save();
  expect(status).toBe(1);
  expect(output).toMatch(/^::error::Nothing was saved, because this is not an hour file: .+\n$/);
  expect(commits()).toBe(1);
  expect(existsSync(join(data, "good"))).toBe(false);
});

it("does not follow links", () => {
  write(join(root, "secret"), "s\n");
  mkdirSync(join(fresh, "usdc/2026-12-30"), { recursive: true });
  symlinkSync(join(root, "secret"), join(fresh, "usdc/2026-12-30/499608.json"));
  expect(save().status).toBe(1);
  expect(commits()).toBe(1);
});

it.each([
  [8192, 0],
  [8193, 1],
])("with a file of %i bytes ends with %i", (size, status) => {
  write(join(fresh, "usdc/2026-12-30/499608.json"), "x".repeat(size));
  expect(save().status).toBe(status);
  expect(commits()).toBe(status === 0 ? 2 : 1);
});

it("tries again when a push fails", () => {
  refusePushes(2);
  write(join(fresh, "usdc/2026-12-30/499608.json"), "a\n");
  const { status, output } = save();
  expect(status).toBe(0);
  expect(output).toMatch(/^Files added: 1\n/);
  expect(pushed("usdc/2026-12-30/499608.json")).toBe("a");
  expect(pauses()).toEqual([0, 5, 20]);
});

it("gives up after the third push", () => {
  refusePushes(3);
  write(join(fresh, "usdc/2026-12-30/499608.json"), "a\n");
  const { status, output } = save();
  expect(status).toBe(1);
  expect(output).toMatch(/^::error::The new hours could not be pushed\. The next run reads them again\.\n/);
  expect(commits()).toBe(1);
});

it("leaves the branch alone when somebody else has pushed in between", () => {
  const other = join(root, "other");
  git(root, "clone", "--quiet", "--branch=keeper-data", remote, other);
  write(join(other, "note.md"), "hello\n");
  git(other, "add", ".");
  git(other, "commit", "--quiet", "-m", "A note");
  git(other, "push", "--quiet", "origin", "keeper-data");
  write(join(fresh, "usdc/2026-12-30/499608.json"), "a\n");
  expect(save().status).toBe(1);
  expect(git(remote, "log", "--format=%s", "keeper-data")).toBe("A note\nStart");
});

it("says so when a folder is missing", () => {
  rmSync(fresh, { recursive: true });
  expect(save()).toEqual({ status: 1, output: "::error::There is no folder with new hours.\n" });
  mkdirSync(fresh);
  rmSync(join(data, ".git"), { recursive: true });
  expect(save()).toEqual({ status: 1, output: "::error::There is no checkout of the keeper-data branch.\n" });
});
