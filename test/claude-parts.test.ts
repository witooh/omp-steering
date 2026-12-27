import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_FILE_TOOLS,
  GROK_CONTEXT_CAP,
  type GrokHookOutput,
  HOOK_PARTS,
  handleGrokHook,
} from "../src/grok-hook.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface Fixture {
  home: string;
  workspace: string;
  pluginData: string;
}

/** `lines` numbered lines of about 100 characters, so a lost line is visible. */
function guide(name: string, lines: number): string {
  return Array.from({ length: lines }, (_, i) => `${name} line ${i} ${"x".repeat(80)}`).join("\n");
}

const always = guide("always", 500);
const usecase = guide("usecase", 440);
const testing = guide("testing", 320);

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "omp-steering-parts-"));
  temporaryDirectories.push(root);
  const steering = join(root, "workspace/.kiro/steering");
  await mkdir(steering, { recursive: true });
  await writeFile(join(steering, "always.md"), always);
  await writeFile(
    join(steering, "usecase.md"),
    `---\ninclusion: fileMatch\nfileMatchPattern: "**/*.go"\n---\n${usecase}`,
  );
  await writeFile(
    join(steering, "testing.md"),
    `---\ninclusion: fileMatch\nfileMatchPattern: "**/*_test.go"\n---\n${testing}`,
  );
  await writeFile(join(steering, "review.md"), "---\ninclusion: manual\n---\nReview body");
  return { home: join(root, "home"), workspace: join(root, "workspace"), pluginData: join(root, "plugin-data") };
}

/** What Claude Code does: every hook process of the event at once. */
function runParts(at: Fixture, event: Record<string, unknown>): Promise<Array<GrokHookOutput | undefined>> {
  return Promise.all(
    Array.from({ length: HOOK_PARTS }, (_, i) =>
      handleGrokHook(
        { cwd: at.workspace, session_id: "s", ...event },
        { homeDir: at.home, pluginData: at.pluginData, part: i + 1 },
      ),
    ),
  );
}

function touch(tool: string, path: string, id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: { file_path: path },
    tool_use_id: id,
    ...extra,
  };
}

function textsOf(outputs: Array<GrokHookOutput | undefined>): string[] {
  return outputs.flatMap((output) => {
    const text =
      output?.hookSpecificOutput?.permissionDecisionReason ?? output?.hookSpecificOutput?.additionalContext ?? "";
    return text === "" ? [] : [text];
  });
}

/** The text a session can put back together from the labelled parts. */
function joined(outputs: Array<GrokHookOutput | undefined>): string {
  const texts = textsOf(outputs);
  for (const [i, text] of texts.entries()) {
    expect(text.length).toBeLessThanOrEqual(GROK_CONTEXT_CAP);
    if (texts.length > 1) expect(text).toStartWith(`[Kiro steering, part ${i + 1} of ${texts.length}]\n`);
  }
  return texts.map((text) => text.replace(/^\[Kiro steering, part \d+ of \d+\]\n/, "")).join("\n");
}

describe("steering over the cap on Claude Code", () => {
  it("delivers every line of always steering and the index on SessionStart", async () => {
    const at = await fixture();
    const text = joined(await runParts(at, { hook_event_name: "SessionStart", source: "startup" }));
    expect(text).toContain(always);
    expect(text).toContain('usecase.md → "**/*.go"');
  });

  it("does not repeat always steering on the first prompt, and still expands #name", async () => {
    const at = await fixture();
    await runParts(at, { hook_event_name: "SessionStart", source: "startup" });
    const text = joined(
      await runParts(at, { hook_event_name: "UserPromptSubmit", prompt_id: "p1", prompt: "use #review" }),
    );
    expect(text).toContain("Review body");
    expect(text).not.toContain("always line 0");
  });

  it("delivers every line on the first prompt when SessionStart did not run", async () => {
    const at = await fixture();
    const prompt = { hook_event_name: "UserPromptSubmit", prompt: "hi" };
    expect(joined(await runParts(at, { ...prompt, prompt_id: "p1" }))).toContain(always);
    expect(textsOf(await runParts(at, { ...prompt, prompt_id: "p2" }))).toEqual([]);
  });

  it("delivers every line of all guides a Read matches, once", async () => {
    const at = await fixture();
    const outputs = await runParts(at, touch("Read", "internal/exec_test.go", "t1"));
    const text = joined(outputs);
    expect(text).toContain(usecase);
    expect(text).toContain(testing);
    expect(outputs.some((output) => output?.decision !== undefined)).toBe(false);
    expect(textsOf(await runParts(at, touch("Read", "internal/other_test.go", "t2")))).toEqual([]);
  });

  it("denies a matching Write from part 1 only, with the other parts as context, and allows the retry", async () => {
    const at = await fixture();
    const outputs = await runParts(at, touch("Write", "internal/new.go", "t1"));
    expect(outputs.map((output) => output?.hookSpecificOutput?.permissionDecision)).toEqual([
      "deny",
      ...Array(HOOK_PARTS - 1).fill(undefined),
    ]);
    expect(outputs[0]?.hookSpecificOutput?.permissionDecisionReason).toContain("Retry this mutation");
    // Claude Code rejects the whole output when it has Grok's top-level "deny".
    expect(outputs[0]).not.toHaveProperty("decision");
    expect(joined(outputs).replace("\n\nRetry this mutation on the next turn.", "")).toContain(usecase);
    expect(textsOf(await runParts(at, touch("Write", "internal/new.go", "t2")))).toEqual([]);
  });

  it("loses no line when two calls that match different guides overlap", async () => {
    for (let round = 0; round < 20; round++) {
      const at = await fixture();
      const [one, two] = await Promise.all([
        runParts(at, touch("Read", "internal/exec.go", "t1")),
        runParts(at, touch("Read", "internal/exec_test.go", "t2")),
      ]);
      const texts = [joined(one), joined(two)];
      expect(texts.filter((text) => text.includes(usecase))).toHaveLength(1);
      expect(texts.filter((text) => text.includes(testing))).toHaveLength(1);
    }
  });

  it("delivers path guides again after compaction, not after resume", async () => {
    const at = await fixture();
    await runParts(at, touch("Read", "internal/exec.go", "t1"));
    await runParts(at, { hook_event_name: "SessionStart", source: "resume" });
    expect(textsOf(await runParts(at, touch("Read", "internal/exec.go", "t2")))).toEqual([]);
    await runParts(at, { hook_event_name: "SessionStart", source: "compact" });
    expect(joined(await runParts(at, touch("Read", "internal/exec.go", "t3")))).toContain(usecase);
  });

  it("delivers a guide to the main session after a subagent activated it", async () => {
    const at = await fixture();
    expect(joined(await runParts(at, touch("Read", "a.go", "t1", { agent_id: "a1" })))).toContain(usecase);
    expect(joined(await runParts(at, touch("Read", "a.go", "t2")))).toContain(usecase);
  });

  it("sends one outline from part 1 for a tool the other parts do not run on", async () => {
    const at = await fixture();
    const texts = textsOf(await runParts(at, touch("mcp__files__read", "a.go", "t1")));
    expect(texts).toHaveLength(1);
    expect(texts[0].length).toBeLessThanOrEqual(GROK_CONTEXT_CAP);
    expect(texts[0]).toContain("Read each file in full");
  });

  it("sends one outline from part 1 when the guides need more parts than there are hooks", async () => {
    const at = await fixture();
    await writeFile(join(at.workspace, ".kiro/steering/always.md"), guide("always", 110 * HOOK_PARTS));
    const texts = textsOf(await runParts(at, { hook_event_name: "SessionStart", source: "startup" }));
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("Read each file in full");
  });
});

describe("hooks.json", () => {
  const root = join(import.meta.dir, "..");

  it("runs one hook per part, and parts after the first only on file tools", async () => {
    const { hooks } = JSON.parse(await readFile(join(root, "hooks/hooks.json"), "utf8")) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
    };
    const parts = (group: { hooks: Array<{ command: string }> }) =>
      group.hooks.map((hook) => Number(/run\.sh" (\d+)$/.exec(hook.command)?.[1]));
    const all = Array.from({ length: HOOK_PARTS }, (_, i) => i + 1);
    for (const event of ["SessionStart", "UserPromptSubmit"]) expect(hooks[event].map(parts)).toEqual([all]);
    expect(hooks.PreToolUse.map(parts)).toEqual([[1], all.slice(1)]);
    expect(hooks.PreToolUse.map((group) => group.matcher)).toEqual([undefined, CLAUDE_FILE_TOOLS.join("|")]);
  });

  it("sends one text on Grok, from part 1", async () => {
    const at = await fixture();
    const run = (part: string) =>
      Bun.spawnSync(["bash", join(root, "hooks/run.sh"), part], {
        env: { ...process.env, HOME: at.home, GROK_PLUGIN_ROOT: root, GROK_PLUGIN_DATA: at.pluginData },
        stdin: Buffer.from(JSON.stringify({ hook_event_name: "SessionStart", cwd: at.workspace, sessionId: "g" })),
      }).stdout.toString();
    expect(JSON.parse(run("1")).additionalContext).toContain("Read each file in full");
    expect(run("2")).toBe("");
  });
});
