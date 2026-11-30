import { execFile } from "node:child_process";
import { open, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

export type Config = {
  binary: string; config: string; data: string; namespace: string;
  home: string; path: string; hints?: string; confirmSubmit?: boolean;
};
export type Task = { id: number; created: string; label: string; phase: string; exitCode?: number; references?: string[] };
export type Run = (args: string[]) => Promise<string>;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function configuration(env: NodeJS.ProcessEnv): Config | undefined {
  if (!env.PI_PUEUE_BINARY) return undefined;
  const c = {
    binary: env.PI_PUEUE_BINARY, config: env.PI_PUEUE_CONFIG ?? "", data: env.PI_PUEUE_DATA ?? "",
    namespace: env.PI_PUEUE_NAMESPACE ?? "", home: env.HOME ?? "",
    path: env.PI_PUEUE_PATH ?? "", hints: env.PI_PUEUE_HINTS,
    confirmSubmit: env.PI_PUEUE_CONFIRM_SUBMIT === "1",
  };
  if (env.PI_PUEUE_CONFIRM_SUBMIT !== undefined && !["0", "1"].includes(env.PI_PUEUE_CONFIRM_SUBMIT)) {
    throw new Error("PI_PUEUE_CONFIRM_SUBMIT must be 0 or 1");
  }
  if (![c.binary, c.config, c.data, c.home].every(isAbsolute) || !uuid.test(c.namespace)
    || !c.path || c.path.split(":").some(p => !isAbsolute(p)) || (c.hints && !isAbsolute(c.hints))) {
    throw new Error("Invalid Pueue configuration; see extensions/pueue/README.md");
  }
  return c;
}
/** The ONLY inherited values: explicitly selected non-secret paths and fixed locale.
 * Pueue add serializes this environment. Never spread process.env here. */
export function minimalEnvironment(c: Config): NodeJS.ProcessEnv {
  return { HOME: c.home, PATH: c.path, LANG: "C.UTF-8" };
}
export function runner(c: Config): Run {
  return args => new Promise((resolve, reject) => {
    execFile(c.binary, ["--config", c.config, "--color", "never", ...args], {
      env: minimalEnvironment(c), maxBuffer: 4 * 1024 * 1024,
      // No operation signal or execution timeout: cancelling Pi never cancels an admitted job.
    }, (error, stdout) => {
      // execFile errors embed argv/stdout/stderr, potentially including credentials from other tasks.
      if (error) reject(new Error("Pueue CLI failed; admission/signal outcome may be UNKNOWN. Do not retry automatically."));
      else resolve(stdout);
    });
  });
}
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
/** Project immediately; no raw task, command, envs or backend diagnostics escape this boundary. */
export function project(text: string, workspace?: string): Task[] {
  if (workspace !== undefined && !uuid.test(workspace)) throw new Error("Full workspace UUID required");
  let state: unknown;
  try { state = JSON.parse(text); } catch { throw new Error("Invalid Pueue status response"); }
  if (!object(state) || !object(state.tasks)) throw new Error("Invalid Pueue state schema");
  const tasks: Task[] = [];
  const ids = new Set<number>();
  for (const [key, raw] of Object.entries(state.tasks)) {
    // Never turn a partially parsed snapshot into apparent backend cleanup.
    // Unlabelled human tasks are valid, but malformed identities fail the whole query.
    if (!object(raw) || !Number.isSafeInteger(raw.id) || Number(raw.id) < 0
      || key !== String(raw.id) || ids.has(Number(raw.id))
      || typeof raw.created_at !== "string" || !Number.isFinite(Date.parse(raw.created_at))
      || !(raw.label === null || typeof raw.label === "string") || !object(raw.status) || Object.keys(raw.status).length !== 1) {
      throw new Error("Invalid Pueue task schema");
    }
    ids.add(Number(raw.id));
    let phase = "UNKNOWN", exitCode: number | undefined;
    for (const key of ["Stashed", "Queued", "Running", "Paused", "Locked"]) {
      if (object(raw.status[key])) phase = key.toUpperCase();
    }
    if (object(raw.status.Done)) {
      const result = raw.status.Done.result;
      if (result === "Success") { phase = "EXITED"; exitCode = 0; }
      else if (object(result) && Number.isSafeInteger(result.Failed)) {
        phase = "EXITED"; exitCode = Number(result.Failed);
      }
      else if (result === "Killed") phase = "KILLED";
      // KILLED is backend-terminal only: restore can synthesize it, so it proves
      // neither process/descendant termination nor safe retry. No exit code is inferred.
      // Other failures remain unresolved.
    }
    // Query only a KNOWN workspace UUID; never expose arbitrary UUID-shaped
    // credentials/identifiers from other commands. This finds a queued/running
    // delegate after a lost admission reply without reading its owner's session.
    const references = workspace && [raw.command, raw.original_command, raw.path].some(value => typeof value === "string" && value.includes(workspace)) ? [workspace] : [];
    tasks.push({ id: Number(raw.id), created: raw.created_at, label: raw.label ?? "", phase, ...(exitCode === undefined ? {} : { exitCode }),
      ...(references.length ? { references } : {}) });
  }
  return tasks;
}
export function quote(text: string): string {
  if (text.includes("\0")) throw new Error("NUL is not a valid argument");
  return "'" + text.replace(/'/g, "'\\''") + "'";
}
export function command(argv: string[]): string {
  if (!argv.length || !isAbsolute(argv[0]) || argv.length > 256
    || argv.some(a => a.length > 8192) || argv.join("").length > 32768) throw new Error("Use bounded literal argv with an absolute executable");
  return argv.map(quote).join(" ");
}
export class Backend {
  readonly config: Config;
  readonly run: Run;
  constructor(config: Config, run: Run = runner(config)) { this.config = config; this.run = run; }
  async check() {
    if ((await this.run(["--version"])).trim() !== "pueue 4.0.4") throw new Error("Only Pueue 4.0.4 is supported; no automatic install/start/upgrade");
  }
  async tasks(workspace?: string): Promise<Task[]> { return project(await this.run(["status", "--json"]), workspace); }
  async reserve(group: string) {
    const reply = await this.run(["group", "add", "--parallel", "1", group]);
    if (reply.trim() !== `New group "${group}" has been created`) throw new Error("Reservation refused or uncertain; no automatic retry or takeover");
  }
  /** Ordinary submissions reuse a session group; never change an existing limit
   * or status (an operator may have deliberately paused/reconfigured it). */
  async sessionGroup(group: string) { return this.ensureGroup(group, 3, "Session"); }
  /** One shared remote-delegate group, independent of initiating sessions. */
  async delegateGroup(group: string) { return this.ensureGroup(group, 2, "Delegate"); }
  private async ensureGroup(group: string, parallel: number, kind: string) {
    const inspect = async () => {
      let groups: unknown;
      try { groups = JSON.parse(await this.run(["group", "--json"])); }
      catch { throw new Error(`${kind} group state unavailable; no default-group fallback`); }
      if (!object(groups)) throw new Error("Invalid Pueue group schema");
      if (!Object.hasOwn(groups, group)) return false;
      const entry = groups[group];
      if (!object(entry) || entry.parallel_tasks !== parallel || !["Running", "Paused"].includes(String(entry.status))) {
        throw new Error(`${kind} group configuration differs; operator investigation required`);
      }
      return true;
    };
    if (await inspect()) return;
    const reply = await this.run(["group", "add", "--parallel", String(parallel), group]);
    if (reply.trim() !== `New group "${group}" has been created` || !await inspect()) {
      throw new Error(`${kind} group creation refused or uncertain; no automatic retry or default-group fallback`);
    }
  }
  async add(argv: string[], cwd: string, label: string, group: string): Promise<number> {
    if (!isAbsolute(cwd)) throw new Error("cwd must be absolute");
    const workload = command(argv);
    // Pueue already executes this through its configured POSIX shell. The helper
    // is best-effort and silent; exec preserves the workload's PID/signals/status.
    // Hint contents carry no authority (0 is just a bounded wake marker).
    const wrapped = this.config.hints
      ? `${quote(process.execPath)} ${quote(fileURLToPath(new URL("./callback.mjs", import.meta.url)))} ${quote(this.config.hints)} 0 >/dev/null 2>&1 || :; exec ${workload}`
      : workload;
    const output = await this.run(["add", "--stashed", "--print-task-id", "--working-directory", cwd,
      "--label", label, "--group", group, "--", wrapped]);
    if (!/^\d+\s*$/.test(output) || !Number.isSafeInteger(Number(output))) throw new Error("Admission UNKNOWN; reconcile the saved nonce, do not resubmit");
    return Number(output);
  }
  async enqueue(id: number) { await this.run(["enqueue", String(id)]); }
  async term(id: number) { await this.run(["kill", "--signal", "SIGTERM", String(id)]); }
  logPath(id: number) { return join(this.config.data, "task_logs", `${id}.log`); }
}
export async function privateDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error("Pueue hints directory must be owned by this user, non-symlink and mode 0700");
  }
}
/** Positional, asynchronous byte slices. Full backend-owned logs are never capped or deleted. */
export async function sliceLog(path: string, offset?: number, limit = 4096) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16384
    || (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0))) throw new Error("Invalid log slice");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Not a regular backend log");
    const start = offset ?? Math.max(0, info.size - limit);
    const buffer = Buffer.alloc(Math.min(limit, Math.max(0, info.size - start)));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    return { path, start, end: start + bytesRead, size: info.size,
      ...(start > 0 ? { omittedBefore: true as const } : {}),
      ...(start + bytesRead < info.size ? { omittedAfter: true as const } : {}),
      text: buffer.subarray(0, bytesRead).toString("utf8") };
  } finally { await file.close(); }
}
