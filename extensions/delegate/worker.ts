import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeFrom, json, save, writable, envFor, workerOutputDirectory } from "./core.mjs";
import { appendFile } from "node:fs/promises";
import { observeMetrics, metricsLine } from "./metrics.mjs";
import { toolSummary } from "./progress.mjs";
import { observeInvalidTools, INVALID_TOOL_ARTIFACT } from "./invalid-tools.mjs";
import { assertTaskEnvironment, assertTool, readable, workerTools } from "./environments.mjs";
import { validatePolicy } from "./prepared.mjs";
import { createCheckClient } from "./check-client.mjs";

const exec = promisify(execFile);
export default async function (pi: ExtensionAPI) {
  const runtimePath = process.env.PI_DELEGATE_RUNTIME, id = process.env.PI_DELEGATE_TASK, attempt = process.env.PI_DELEGATE_ATTEMPT;
  // Print mode only emits the final answer on stdout. Mirror progress on stderr
  // so Pueue/Pui can follow it without changing report.md or exposing thinking.
  let atLineStart = true;
  const progress = (text: string, marker = false) => new Promise<void>((resolve, reject) => {
    if (marker && !atLineStart) text = "\n" + text;
    if (text) atLineStart = text.endsWith("\n");
    process.stderr.write(text, error => error ? reject(error) : resolve());
  });
  observeInvalidTools(pi, async (record: object) => {
    // Nonzero even if persisting the marker fails or abort is graceful in Pi.
    process.exitCode = 1;
    try {
      const { runtime, task } = await context();
      await save(join(workerOutputDirectory(task, runtime, attempt), INVALID_TOOL_ARTIFACT), record);
    } finally {
      await progress("[delegate] Stopping worker: invalid-tool-limit (3 unavailable tool calls). Retain work/logs; no automatic retry.\n", true);
    }
  });
  observeMetrics(pi, async (record: object) => {
    const { runtime, task } = await context();
    await appendFile(join(workerOutputDirectory(task, runtime, attempt), "metrics.jsonl"),
      JSON.stringify({ schemaVersion: 1, timestamp: new Date().toISOString(), ...record }) + "\n", { mode: 0o600 });
    await progress(metricsLine(record), true);
  });
  pi.on("message_update", async event => {
    const update = event.assistantMessageEvent;
    if (update.type === "text_delta") await progress(update.delta);
    if (update.type === "text_end") await progress("\n");
  });
  let nextCall = 0;
  const activeCalls = new Map<string, number>();
  pi.on("tool_execution_start", async event => {
    const call = ++nextCall;
    activeCalls.set(event.toolCallId, call);
    await progress(`[delegate] Tool #${call} starting: ${event.toolName} ${toolSummary(event.toolName, event.args)}\n`, true);
  });
  pi.on("tool_execution_end", async event => {
    const call = activeCalls.get(event.toolCallId) ?? "?";
    activeCalls.delete(event.toolCallId);
    const duration = typeof event.durationMs === "number" ? ` (${Math.round(event.durationMs)}ms)` : "";
    await progress(`[delegate] Tool #${call} finished: ${event.toolName}${duration}${event.isError ? " (error)" : ""}\n`, true);
  });
  async function context() {
    if (!id || !/^[a-f0-9-]{36}$/.test(id)) throw new Error("Missing task identity");
    const runtime = await runtimeFrom(runtimePath);
    const task = await json(join(runtime.state, id, "task.json"));
    assertTaskEnvironment(task, runtime);
    await validatePolicy(task.execution);
    return { runtime, task };
  }
  const startup = await context();
  const remoteChecked = startup.task.remoteCheck !== undefined || startup.runtime.remoteExecutionProtocol === 4 && startup.task.environment === "implementation-checked";
  if (remoteChecked && (startup.runtime.remoteExecutionProtocol !== 4 || startup.runtime.remoteCheckProtocol !== 1
    || startup.task.remotePreparation !== 1 || startup.task.environment !== "implementation-checked")) {
    throw new Error("Remote checked client unavailable; no local fallback");
  }
  // Pure configuration here; sockets open only when the tool executes. Only
  // the trusted OUTER broker touches host locks, scopes or prepared bundles.
  const checkClient = remoteChecked ? createCheckClient(process.env, startup.task.checks.length) : undefined;
  pi.on("session_shutdown", () => { checkClient?.close(); });
  pi.on("session_start", () => { pi.setActiveTools(workerTools(startup.task)); });
  pi.on("tool_call", async event => {
    try {
      const { task } = await context();
      if (task.execution) {
        assertTool(task, event.toolName);
        if (["read", "grep", "find", "ls"].includes(event.toolName)) {
          await readable(task, (event.input as { path?: string }).path ?? ".");
        }
      }
      if (["write", "edit"].includes(event.toolName)) {
        const path = (event.input as { path?: string }).path;
        if (typeof path !== "string") return { block: true, reason: "A source path is required" };
        await writable(task, path);
      }
    } catch (error) { return { block: true, reason: String(error) }; }
  });
  if (workerTools(startup.task).includes("delegate_check")) pi.registerTool({
    name: "delegate_check", label: "Run planned verification", executionMode: "sequential",
    description: "Run one orchestrator-planned verification check by zero-based index. All delegated heavy checks share a machine-wide lock. No arbitrary commands, implicit SDK bootstrap, timeout or retry. Check output/evidence stays in task artifacts. Do not loop on failures; report blockers.",
    parameters: Type.Object({ index: Type.Integer({ minimum: 0, maximum: 7 }) }),
    async execute(_id, input, signal) {
      const { runtime, task } = await context();
      if (!task.checks[input.index]) throw new Error("Check not planned");
      if (checkClient) {
        const result = await checkClient.check(input.index, signal);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: undefined };
      }
      if (task.remoteCheck !== undefined || task.remotePreparation !== undefined && task.environment === "implementation-checked") {
        throw new Error("Remote checked client unavailable; no local fallback");
      }
      const args = [join(runtime.state, "verification.lock"), runtime.node,
        join(dirname(fileURLToPath(import.meta.url)), "check.mjs"), runtimePath!, id!, String(input.index), ...(attempt === undefined ? [] : [attempt])];
      let output: string;
      try { output = (await exec(runtime.flock, args, { cwd: task.worktree, env: envFor(runtime), maxBuffer: 32768 })).stdout; }
      catch (error: any) { throw new Error(`Check failed/incomplete. Inspect task artifacts; do not automatically retry. ${error.stdout ?? ""}`); }
      return { content: [{ type: "text", text: output }], details: undefined };
    },
  });
}
