import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readlink, rm, stat, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  namedSteeringByName,
  renderActivatedRules,
  renderSteeringFiles,
  renderSteeringPrompt,
  splitParts,
  toolPaths,
} from "./render.js";
import { discoverSteering, matchFileSteering, type SteeringFile } from "./steering.js";

/** Grok, Claude Code, and Antigravity clip injected hook text at 10_000 characters. */
export const GROK_CONTEXT_CAP = 10_000;

/**
 * Claude Code measures the cap per hook, so `hooks/hooks.json` runs this many hooks for one event
 * and each prints its own part of the text.
 */
export const HOOK_PARTS = 8;

/** The tools that run every part. Other tools run only part 1, which must then hold everything. */
export const CLAUDE_FILE_TOOLS = ["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Grep", "Glob", "LSP"];

const MUTATING_TOOLS: Record<string, true> = {
  search_replace: true,
  write: true,
  edit: true,
  notebookedit: true,
  apply_patch: true,
  ast_edit: true,
  multiedit: true,
  strreplace: true,
  write_to_file: true,
  replace_file_content: true,
  multi_replace_file_content: true,
};

export interface GrokHookOptions {
  homeDir?: string;
  pluginData?: string;
  /** Which part of the text to print, from 1 to `HOOK_PARTS`. Unset on hosts that run one hook per event. */
  part?: number;
}

export interface GrokHookOutput {
  decision?: string;
  reason?: string;
  additionalContext?: string;
  injectSteps?: Array<{ ephemeralMessage: string }>;
  hookSpecificOutput?: {
    hookEventName: string;
    additionalContext?: string;
    permissionDecision?: "deny";
    permissionDecisionReason?: string;
  };
}

export async function handleGrokHook(
  event: Record<string, unknown>,
  options: GrokHookOptions = {},
): Promise<GrokHookOutput | undefined> {
  const name = hookEventName(event);
  if (name === "SessionStart") return sessionStart(event, options);
  if (name === "UserPromptSubmit") return userPromptSubmit(event, options);
  if (name === "PreInvocation") return preInvocation(event, options);
  if (name === "PreToolUse") return preToolUse(normalizeAntigravityTool(event), options);
  return undefined;
}

async function sessionStart(
  event: Record<string, unknown>,
  options: GrokHookOptions,
): Promise<GrokHookOutput | undefined> {
  const { files, errors, workspaceRoot, sessionDir } = await loadSteering(event, options);
  if (options.part === 1) {
    // A compacted context has lost the path rules. Always steering arrives here, so the first prompt skips it.
    if (event.source === "compact") await rm(sessionDir, { recursive: true, force: true });
    await claim(sessionDir, "always", "SessionStart");
  }
  const body = await fit((limit) => sessionContext(files, errors, [], workspaceRoot, limit), GROK_CONTEXT_CAP, options);
  return body === undefined ? undefined : contextOutput("SessionStart", body);
}

async function preInvocation(
  event: Record<string, unknown>,
  options: GrokHookOptions,
): Promise<GrokHookOutput | undefined> {
  const { files, errors, workspaceRoot } = await loadSteering(event, options);
  const named = namedSteeringByName(files);
  const matched = new Map<string, SteeringFile>();
  for (const match of (await latestUserRequest(event, options)).matchAll(/#([A-Za-z0-9][A-Za-z0-9-]*)/g)) {
    const file = named.get(match[1]);
    if (file !== undefined) matched.set(file.absolutePath, file);
  }
  const body = await sessionContext(files, errors, [...matched.values()], workspaceRoot, GROK_CONTEXT_CAP);
  if (body === "") return undefined;
  return {
    injectSteps: [
      {
        ephemeralMessage: clip(
          body,
          "Kiro steering is active. Read ~/.kiro/steering and .kiro/steering before editing.",
        ),
      },
    ],
  };
}

async function userPromptSubmit(
  event: Record<string, unknown>,
  options: GrokHookOptions,
): Promise<GrokHookOutput | undefined> {
  const { files, errors, workspaceRoot, sessionDir } = await loadSteering(event, options);
  const firstPrompt = await claim(sessionDir, "always", String(event.prompt_id ?? randomUUID()));

  const named = namedSteeringByName(files);
  const matched = new Map<string, SteeringFile>();
  for (const match of eventPrompt(event).matchAll(/#([A-Za-z0-9][A-Za-z0-9-]*)/g)) {
    const file = named.get(match[1]);
    if (file !== undefined) matched.set(file.absolutePath, file);
  }

  const body = await fit(
    (limit) =>
      firstPrompt
        ? sessionContext(files, errors, [...matched.values()], workspaceRoot, limit)
        : renderSteeringFiles([...matched.values()], workspaceRoot, limit),
    GROK_CONTEXT_CAP,
    options,
  );
  return body === undefined ? undefined : contextOutput("UserPromptSubmit", body);
}

/**
 * What this hook process prints: its part of the full text, or, where the text cannot be split over
 * the hooks, one text that `render` keeps within the limit.
 */
async function fit(
  render: (limit?: number) => Promise<string>,
  limit: number,
  options: GrokHookOptions,
  everyPartRuns = true,
): Promise<string | undefined> {
  const { part } = options;
  if (part !== undefined && everyPartRuns) {
    const parts = splitParts(await render(), limit);
    if (parts.length <= HOOK_PARTS) return parts[part - 1] || undefined;
  }
  if (part !== undefined && part > 1) return undefined;
  return (await render(limit)) || undefined;
}

/** Always steering, the index, load errors, and the `#name` files of a prompt, together within the limit. */
async function sessionContext(
  files: SteeringFile[],
  errors: string[],
  named: SteeringFile[],
  workspaceRoot: string,
  limit = Number.POSITIVE_INFINITY,
): Promise<string> {
  const notes = formatErrors(errors);
  const room = limit - notes.length - 4;
  const prompt = await renderSteeringPrompt(files, workspaceRoot);
  const namedBodies = await renderSteeringFiles(named, workspaceRoot, Math.max(limit / 2, room - prompt.length));
  return joinSections(await renderSteeringPrompt(files, workspaceRoot, room - namedBodies.length), notes, namedBodies);
}

async function preToolUse(
  event: Record<string, unknown>,
  options: GrokHookOptions,
): Promise<GrokHookOutput | undefined> {
  const input = event.toolInput ?? event.tool_input;
  const paths = toolPaths(input);
  if (paths.length === 0) return undefined;

  const { files, workspaceRoot, sessionDir } = await loadSteering(event, options);
  const call = String(event.tool_use_id ?? randomUUID());
  const seen = new Set<string>();
  const newly: SteeringFile[] = [];
  const activatedPaths: string[] = [];
  for (const path of paths) {
    const before = newly.length;
    for (const file of matchFileSteering(files, path, workspaceRoot)) {
      if (seen.has(file.absolutePath)) continue;
      seen.add(file.absolutePath);
      const key = createHash("sha256").update(file.absolutePath).digest("hex");
      if (await claim(sessionDir, key, call)) newly.push(file);
    }
    if (newly.length > before) activatedPaths.push(path);
  }
  if (newly.length === 0) return undefined;

  const target = activatedPaths.join(", ");
  const tool = String(event.toolName ?? event.tool_name ?? "");
  const toolName = tool.toLowerCase();
  const retry = isAntigravity(event)
    ? `Retry this ${toolName} on the next turn.`
    : "Retry this mutation on the next turn.";
  const content = await fit(
    (limit) => renderActivatedRules(newly, workspaceRoot, target, limit),
    GROK_CONTEXT_CAP - retry.length - 2,
    options,
    CLAUDE_FILE_TOOLS.includes(tool),
  );
  if (content === undefined) return undefined;
  // Claude Code shows one deny reason per call, so only the first part denies.
  const denies = isAntigravity(event) || MUTATING_TOOLS[toolName] === true;
  if (denies && (options.part ?? 1) === 1) {
    const reason = clip(
      `${content}\n\n${retry}`,
      `Kiro fileMatch steering was added for ${target}. Read the matching files under .kiro/steering before retrying.`,
    );
    if (isAntigravity(event)) return { decision: "deny", reason };
    const hookSpecificOutput = {
      hookEventName: "PreToolUse",
      permissionDecision: "deny" as const,
      permissionDecisionReason: reason,
    };
    // Grok reads the top-level fields. Claude Code, which runs the hook in parts, rejects them.
    return options.part === undefined ? { decision: "deny", reason, hookSpecificOutput } : { hookSpecificOutput };
  }

  return contextOutput("PreToolUse", content);
}

function contextOutput(hookEventName: string, body: string): GrokHookOutput {
  const additionalContext = clip(body, body);
  return {
    additionalContext,
    hookSpecificOutput: { hookEventName, additionalContext },
  };
}

function clip(text: string, fallback: string): string {
  if (text.length <= GROK_CONTEXT_CAP) return text;
  if (fallback.length <= GROK_CONTEXT_CAP) return fallback;
  const suffix = "\n[truncated]";
  return text.slice(0, GROK_CONTEXT_CAP - suffix.length) + suffix;
}

function hookEventName(event: Record<string, unknown>): string {
  if (typeof event.hook_event_name === "string" && event.hook_event_name !== "") return event.hook_event_name;
  const raw = String(event.hookEventName ?? process.env.GROK_HOOK_EVENT ?? "");
  return raw
    .split("_")
    .filter((part) => part !== "")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function eventPrompt(event: Record<string, unknown>): string {
  for (const key of ["prompt", "user_prompt", "userPrompt", "text"]) {
    if (typeof event[key] === "string") return event[key] as string;
  }
  return "";
}

function isAntigravity(event: Record<string, unknown>): boolean {
  if (event.agy === true) return true;
  if (hookEventName(event) === "PreInvocation") return true;
  return event.toolCall !== undefined && event.tool_name === undefined && event.toolName === undefined;
}

function normalizeAntigravityTool(event: Record<string, unknown>): Record<string, unknown> {
  const call = event.toolCall;
  if (call === null || typeof call !== "object") return event;
  const record = call as Record<string, unknown>;
  const next: Record<string, unknown> = { ...event };
  if (next.toolName === undefined && next.tool_name === undefined && typeof record.name === "string") {
    next.toolName = record.name;
    next.agy = true;
  }
  if (next.toolInput === undefined && next.tool_input === undefined) next.toolInput = record.args;
  return next;
}

async function latestUserRequest(event: Record<string, unknown>, options: GrokHookOptions): Promise<string> {
  const direct = eventPrompt(event);
  if (direct !== "") return direct;
  const rawPath = event.transcriptPath;
  if (typeof rawPath !== "string" || rawPath === "") return "";
  const home = options.homeDir ?? homedir();
  const path = rawPath === "~" ? home : rawPath.startsWith("~/") ? join(home, rawPath.slice(2)) : rawPath;
  try {
    const info = await stat(path);
    const tail = 64 * 1024;
    const start = info.size > tail ? info.size - tail : 0;
    const file = await open(path, "r");
    try {
      const buffer = new Uint8Array(info.size - start);
      await file.read(buffer, 0, buffer.length, start);
      const lines = new TextDecoder().decode(buffer).split("\n");
      if (start > 0) lines.shift();
      let request = "";
      for (const line of lines) {
        if (line === "") continue;
        try {
          const parsed = JSON.parse(line) as { type?: string; content?: string };
          if (parsed.type !== "USER_INPUT" || typeof parsed.content !== "string") continue;
          const match = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(parsed.content);
          request = match?.[1] ?? parsed.content;
        } catch {
          // A partial line from the transcript tail is not a user request.
        }
      }
      return request;
    } finally {
      await file.close();
    }
  } catch {
    return "";
  }
}

function workspaceOf(event: Record<string, unknown>): string {
  for (const key of ["workspaceRoot", "cwd"]) {
    if (typeof event[key] === "string" && event[key] !== "") return event[key] as string;
  }
  const paths = event.workspacePaths;
  if (Array.isArray(paths)) {
    const first = paths.find((item) => typeof item === "string" && item !== "");
    if (typeof first === "string") return first;
  }
  return process.env.GROK_WORKSPACE_ROOT ?? process.cwd();
}

/** A subagent has its own context, so it counts as its own session. */
function sessionOf(event: Record<string, unknown>): string {
  const agent = typeof event.agent_id === "string" ? `-${event.agent_id}` : "";
  for (const key of ["sessionId", "session_id", "conversationId"]) {
    if (typeof event[key] === "string" && event[key] !== "") return `${event[key]}${agent}`;
  }
  return process.env.GROK_SESSION_ID ?? "unknown";
}

async function loadSteering(event: Record<string, unknown>, options: GrokHookOptions) {
  const workspaceRoot = workspaceOf(event);
  const result = await discoverSteering({
    homeDir: options.homeDir ?? homedir(),
    workspaceRoot,
  });
  const pluginData =
    options.pluginData ??
    process.env.CLAUDE_PLUGIN_DATA ??
    process.env.GROK_PLUGIN_DATA ??
    (isAntigravity(event)
      ? join(options.homeDir ?? homedir(), ".gemini", "antigravity-cli", "plugin-data", "omp-steering")
      : join(homedir(), ".grok", "plugin-data", "omp-steering"));
  return {
    files: result.files,
    errors: result.errors,
    workspaceRoot,
    sessionDir: join(pluginData, "sessions", sessionOf(event)),
  };
}

/**
 * Marks `key` as delivered by `owner`, once per session. The link is created atomically and never
 * changes, so all hook processes of one event get the same answer, also when events overlap.
 */
async function claim(sessionDir: string, key: string, owner: string): Promise<boolean> {
  const path = join(sessionDir, key);
  await mkdir(sessionDir, { recursive: true });
  try {
    await symlink(owner, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return (await readlink(path)) === owner;
  }
}

function formatErrors(errors: string[]): string {
  if (errors.length === 0) return "";
  return `Skipped invalid Kiro steering:\n${errors.join("\n")}`;
}

function joinSections(...sections: string[]): string {
  return sections.filter((section) => section !== "").join("\n\n");
}

if (import.meta.main) {
  const event = JSON.parse(await Bun.stdin.text()) as Record<string, unknown>;
  const part = process.argv[2] === undefined ? undefined : Number(process.argv[2]);
  if (process.env.AGY_HOOK_EVENT) {
    if (event.hookEventName === undefined && event.hook_event_name === undefined) {
      event.hookEventName = process.env.AGY_HOOK_EVENT;
    }
    event.agy = true;
  }
  const result = await handleGrokHook(event, { part });
  if (result !== undefined) process.stdout.write(`${JSON.stringify(result)}\n`);
}
