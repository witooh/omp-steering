import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GROK_CONTEXT_CAP, handleGrokHook } from "../src/grok-hook.js";
import { toolPaths } from "../src/render.js";

const temporaryDirectories: string[] = [];

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "omp-steering-grok-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function fixtureWorkspace(): Promise<{ home: string; workspace: string; pluginData: string }> {
  const root = await makeTemporaryDirectory();
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const pluginData = join(root, "plugin-data");
  await mkdir(join(home, ".kiro/steering"), { recursive: true });
  await mkdir(join(workspace, ".kiro/steering"), { recursive: true });
  await writeFile(join(home, ".kiro/steering/global.md"), "Global body");
  await writeFile(join(workspace, ".kiro/steering/review.md"), "---\ninclusion: manual\n---\nReview body");
  await writeFile(
    join(workspace, ".kiro/steering/react.md"),
    '---\ninclusion: fileMatch\nfileMatchPattern: "**/*.tsx"\n---\nReact body',
  );
  await writeFile(
    join(workspace, ".kiro/steering/api.md"),
    "---\ninclusion: auto\nname: api-design\ndescription: Use when designing APIs\n---\nAPI body",
  );
  return { home, workspace, pluginData };
}

describe("toolPaths", () => {
  it("collects Grok target_file and file_path plus omp path/hashline", () => {
    expect(toolPaths({ target_file: "src/Button.tsx" })).toEqual(["src/Button.tsx"]);
    expect(toolPaths({ file_path: "src/app.css" })).toEqual(["src/app.css"]);
    expect(toolPaths({ target_directory: "src/components" })).toEqual(["src/components"]);
    expect(toolPaths({ path: "src/app.css:10-20" })).toContain("src/app.css");
    expect(toolPaths({ input: "[src/Button.tsx#1A2B]\nPUT 1.=1:\n" })).toContain("src/Button.tsx");
    expect(toolPaths({ notebook_path: "src/Button.tsx" })).toEqual(["src/Button.tsx"]);
  });
});

describe("handleGrokHook", () => {
  it("injects always bodies and only metadata for conditional steering on SessionStart", async () => {
    const { home, workspace, pluginData } = await fixtureWorkspace();
    const result = await handleGrokHook(
      { hook_event_name: "SessionStart", cwd: workspace, sessionId: "s1" },
      { homeDir: home, pluginData },
    );

    expect(result?.hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(result?.additionalContext).toContain("Global body");
    expect(result?.additionalContext).toContain("**/*.tsx");
    expect(result?.additionalContext).toContain("api-design: Use when designing APIs");
    expect(result?.additionalContext).not.toContain("React body");
    expect(result?.additionalContext).not.toContain("API body");
    expect(result?.additionalContext).not.toContain("Review body");
  });

  it("delivers always steering once on UserPromptSubmit and expands #name", async () => {
    const { home, workspace, pluginData } = await fixtureWorkspace();
    const first = await handleGrokHook(
      {
        hookEventName: "user_prompt_submit",
        cwd: workspace,
        sessionId: "s2",
        prompt: "Use #review",
      },
      { homeDir: home, pluginData },
    );
    expect(first?.additionalContext).toContain("Global body");
    expect(first?.additionalContext).toContain("Review body");
    expect(first?.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit");

    const second = await handleGrokHook(
      {
        hookEventName: "user_prompt_submit",
        cwd: workspace,
        sessionId: "s2",
        prompt: "continue",
      },
      { homeDir: home, pluginData },
    );
    expect(second).toBeUndefined();

    const named = await handleGrokHook(
      {
        hook_event_name: "UserPromptSubmit",
        cwd: workspace,
        sessionId: "s2",
        prompt: "again #review",
      },
      { homeDir: home, pluginData },
    );
    expect(named?.additionalContext).toContain("Review body");
    expect(named?.additionalContext).not.toContain("Global body");
  });

  it("denies the first matching Grok mutation and allows the retry", async () => {
    const { home, workspace, pluginData } = await fixtureWorkspace();
    const deny = await handleGrokHook(
      {
        hook_event_name: "PreToolUse",
        cwd: workspace,
        sessionId: "s3",
        toolName: "search_replace",
        toolInput: { file_path: "src/Button.tsx" },
      },
      { homeDir: home, pluginData },
    );
    expect(deny?.decision).toBe("deny");
    expect(deny?.reason).toContain("React body");
    expect(deny?.reason).toContain("Retry this mutation");
    expect(deny?.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(deny?.hookSpecificOutput?.permissionDecisionReason).toContain("React body");

    const retry = await handleGrokHook(
      {
        hook_event_name: "PreToolUse",
        cwd: workspace,
        sessionId: "s3",
        toolName: "search_replace",
        toolInput: { file_path: "src/Button.tsx" },
      },
      { homeDir: home, pluginData },
    );
    expect(retry).toBeUndefined();
  });

  it("allows a matching read and injects fileMatch after the call", async () => {
    const { home, workspace, pluginData } = await fixtureWorkspace();
    const result = await handleGrokHook(
      {
        hook_event_name: "PreToolUse",
        cwd: workspace,
        sessionId: "s4",
        toolName: "read_file",
        toolInput: { target_file: "src/Button.tsx" },
      },
      { homeDir: home, pluginData },
    );
    expect(result?.decision).toBeUndefined();
    expect(result?.additionalContext).toContain("React body");
    expect(result?.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
  });

  it("clips oversized deny reasons to Grok's context cap", async () => {
    const root = await makeTemporaryDirectory();
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    const pluginData = join(root, "plugin-data");
    await mkdir(join(home, ".kiro/steering"), { recursive: true });
    await mkdir(join(workspace, ".kiro/steering"), { recursive: true });
    await writeFile(
      join(workspace, ".kiro/steering/react.md"),
      `---\ninclusion: fileMatch\nfileMatchPattern: "**/*.tsx"\n---\n${"R".repeat(GROK_CONTEXT_CAP + 50)}`,
    );

    const deny = await handleGrokHook(
      {
        hook_event_name: "PreToolUse",
        cwd: workspace,
        sessionId: "s5",
        toolName: "write",
        toolInput: { file_path: "src/Button.tsx" },
      },
      { homeDir: home, pluginData },
    );
    expect(deny?.decision).toBe("deny");
    expect(deny?.reason?.length).toBeLessThanOrEqual(GROK_CONTEXT_CAP);
    expect(deny?.reason).toContain("Read each file in full");
    expect(deny?.reason).toContain(`${join(workspace, ".kiro/steering/react.md")} (10050 characters)\n`);
    expect(deny?.reason).not.toContain("RRRR");
  });

  it("reports invalid steering on SessionStart instead of loading it", async () => {
    const root = await makeTemporaryDirectory();
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    const pluginData = join(root, "plugin-data");
    await mkdir(join(home, ".kiro/steering"), { recursive: true });
    await mkdir(join(workspace, ".kiro/steering"), { recursive: true });
    await writeFile(join(workspace, ".kiro/steering/broken.md"), "---\ninclusion: sometimes\n---\nBody");

    const result = await handleGrokHook(
      { hook_event_name: "SessionStart", cwd: workspace, sessionId: "s6" },
      { homeDir: home, pluginData },
    );
    expect(result?.additionalContext).toContain("unsupported inclusion mode: sometimes");
  });
});

describe("steering over the context cap", () => {
  const filler = "Background prose that is not a rule. ".repeat(400);
  const longGuide = [
    "# Project Structure",
    "Intro prose.",
    "## Layout",
    filler,
    "```text",
    "## not a heading",
    "```",
    "## The invariants (MUST)",
    "- **Imports point inward only** (e.g. `delivery` to `usecase`, incl. tests), at every",
    "  layer. The rest of this item is detail.",
    "- Never hand-edit generated code. More detail.",
    "MUST ask before guessing. More detail.",
    "MUST verify before done. More detail.",
    "| Forbidden | Use instead |",
    "|---|---|",
    "| `panic` | return an error |",
    "```go",
    "codeSample()",
    "```",
    "## Steering index",
    "Last section.",
  ].join("\n");

  async function longWorkspace(): Promise<{ home: string; workspace: string; pluginData: string }> {
    const fixture = await fixtureWorkspace();
    await writeFile(join(fixture.workspace, ".kiro/steering/structure.md"), longGuide);
    await writeFile(
      join(fixture.workspace, ".kiro/steering/usecase.md"),
      `---\ninclusion: fileMatch\nfileMatchPattern: "**/*.go"\n---\n${longGuide}`,
    );
    return fixture;
  }

  function expectOutline(text: string | undefined, path: string): void {
    expect(text?.length).toBeLessThanOrEqual(GROK_CONTEXT_CAP);
    expect(text).not.toContain("[truncated]");
    expect(text).not.toContain("Background prose");
    expect(text).toContain(path);
    expect(text).toContain("Layout · The invariants (MUST) · Steering index");
    expect(text).not.toContain("not a heading");
    expect(text).toContain(
      "- **Imports point inward only** (e.g. `delivery` to `usecase`, incl. tests), at every layer.",
    );
    expect(text).toContain("- Never hand-edit generated code.");
    expect(text).toContain("MUST ask before guessing.\nMUST verify before done.");
    expect(text).toContain("| `panic` | return an error |");
    expect(text).not.toContain("More detail");
    expect(text).not.toContain("codeSample");
  }

  it("sends an outline, the rule sections, and the steering index on SessionStart", async () => {
    const { home, workspace, pluginData } = await longWorkspace();
    const result = await handleGrokHook(
      { hook_event_name: "SessionStart", cwd: workspace, sessionId: "o1" },
      { homeDir: home, pluginData },
    );
    expectOutline(result?.additionalContext, join(workspace, ".kiro/steering/structure.md"));
    expect(result?.additionalContext).toContain("Read each file in full");
    expect(result?.additionalContext).toContain('usecase.md → "**/*.go"');
    expect(result?.additionalContext).toContain("api-design: Use when designing APIs");
  });

  it("keeps a #name body whole next to the outline on the first prompt", async () => {
    const { home, workspace, pluginData } = await longWorkspace();
    const result = await handleGrokHook(
      { hook_event_name: "UserPromptSubmit", cwd: workspace, sessionId: "o2", prompt: "Use #review" },
      { homeDir: home, pluginData },
    );
    expectOutline(result?.additionalContext, join(workspace, ".kiro/steering/structure.md"));
    expect(result?.additionalContext).toContain("Review body");
  });

  it("sends the outline of a long fileMatch guide on a matching read", async () => {
    const { home, workspace, pluginData } = await longWorkspace();
    const result = await handleGrokHook(
      {
        hook_event_name: "PreToolUse",
        cwd: workspace,
        sessionId: "o3",
        tool_name: "Read",
        tool_input: { file_path: "internal/exec.go" },
      },
      { homeDir: home, pluginData },
    );
    expectOutline(result?.additionalContext, join(workspace, ".kiro/steering/usecase.md"));
  });

  it("sends the outline of a long fileMatch guide in a deny reason", async () => {
    const { home, workspace, pluginData } = await longWorkspace();
    const result = await handleGrokHook(
      {
        hook_event_name: "PreToolUse",
        cwd: workspace,
        sessionId: "o4",
        tool_name: "Write",
        tool_input: { file_path: "internal/exec.go" },
      },
      { homeDir: home, pluginData },
    );
    expect(result?.decision).toBe("deny");
    expectOutline(result?.reason, join(workspace, ".kiro/steering/usecase.md"));
    expect(result?.reason).toContain("Retry this mutation");
  });

  it("sends the outline on Antigravity PreInvocation", async () => {
    const { home, workspace, pluginData } = await longWorkspace();
    const result = await handleGrokHook(
      { hookEventName: "PreInvocation", workspacePaths: [workspace], conversationId: "o5" },
      { homeDir: home, pluginData },
    );
    expectOutline(result?.injectSteps?.[0].ephemeralMessage, join(workspace, ".kiro/steering/structure.md"));
  });

  it("drops whole rules, never part of one, when the rules alone exceed the cap", async () => {
    const { home, workspace, pluginData } = await fixtureWorkspace();
    const rules = Array.from({ length: 200 }, (_, i) => `- Rule ${i} ${"x".repeat(100)} end${i}.`);
    await writeFile(join(workspace, ".kiro/steering/rules.md"), ["## Rules", ...rules].join("\n"));
    const result = await handleGrokHook(
      { hook_event_name: "SessionStart", cwd: workspace, sessionId: "o6" },
      { homeDir: home, pluginData },
    );
    const text = result?.additionalContext ?? "";
    expect(text.length).toBeLessThanOrEqual(GROK_CONTEXT_CAP);
    expect(text).toContain("end0.");
    expect(text).toContain("More rules did not fit");
    expect(text).toContain('react.md → "**/*.tsx"');
    for (const line of text.split("\n").filter((item) => item.startsWith("- Rule "))) {
      expect(line).toMatch(/ end\d+\.$/);
    }
  });
});

describe("Grok plugin package", () => {
  it("ships an executable hook runner that forwards stdin to the TypeScript hook", async () => {
    const { home, workspace } = await fixtureWorkspace();
    const script = join(import.meta.dir, "../hooks/run.sh");
    const stat = await readFile(script); // ensure it exists
    expect(stat.byteLength).toBeGreaterThan(0);
    await chmod(script, 0o755);

    const payload = JSON.stringify({
      hook_event_name: "SessionStart",
      cwd: workspace,
      sessionId: "runner",
    });
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(script, [], {
        env: { ...process.env, GROK_PLUGIN_ROOT: join(import.meta.dir, ".."), HOME: home },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
      });
      child.stderr.on("data", (chunk) => {
        err += chunk;
      });
      child.on("close", (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(`run.sh exited ${code}: ${err}`));
      });
      child.stdin.write(payload);
      child.stdin.end();
    });

    const parsed = JSON.parse(stdout) as { additionalContext?: string };
    expect(parsed.additionalContext).toContain("Global body");
  });

  it("keeps package.json and Grok plugin manifests on the same version", async () => {
    const root = join(import.meta.dir, "..");
    const npm = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };
    const plugin = JSON.parse(await readFile(join(root, "plugin.json"), "utf8")) as { version: string; name: string };
    const grok = JSON.parse(await readFile(join(root, ".grok-plugin/plugin.json"), "utf8")) as {
      version: string;
      name: string;
    };
    expect(plugin.name).toBe("omp-steering");
    expect(plugin.version).toBe(npm.version);
    expect(grok.name).toBe("omp-steering");
    expect(grok.version).toBe(npm.version);
  });

  it("passes grok plugin validate when grok is on PATH", () => {
    const grok = Bun.which("grok");
    if (grok === null) return;

    const result = Bun.spawnSync([grok, "plugin", "validate", join(import.meta.dir, "..")], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = `${result.stdout.toString()}${result.stderr.toString()}`;
    expect(result.exitCode).toBe(0);
    expect(output).toMatch(/Plugin manifest is valid/i);
  });

  it("declares the hooks file in plugin manifests and uses GROK_PLUGIN_ROOT in commands", async () => {
    const root = join(import.meta.dir, "..");
    const plugin = JSON.parse(await readFile(join(root, "plugin.json"), "utf8")) as { hooks?: string };
    const grok = JSON.parse(await readFile(join(root, ".grok-plugin/plugin.json"), "utf8")) as {
      hooks?: string;
    };
    expect(plugin.hooks).toBe("./hooks/hooks.json");
    expect(grok.hooks).toBe("./hooks/hooks.json");

    const hooks = JSON.parse(await readFile(join(root, "hooks/hooks.json"), "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    const commands = Object.values(hooks.hooks).flatMap((groups) =>
      groups.flatMap((group) => group.hooks.map((handler) => handler.command)),
    );
    expect(commands.length).toBeGreaterThan(0);
    const pluginRootCommand = "$" + "{GROK_PLUGIN_ROOT:-$" + "{CLAUDE_PLUGIN_ROOT}}/hooks/run.sh";
    for (const command of commands) {
      expect(command).toContain(pluginRootCommand);
    }

    const overlay = JSON.parse(await readFile(join(root, "hooks/grok-user-global.json"), "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(Object.keys(overlay.hooks).sort()).toEqual(["PreToolUse", "SessionStart", "UserPromptSubmit"]);
    const overlayCommands = Object.values(overlay.hooks).flatMap((groups) =>
      groups.flatMap((group) => group.hooks.map((handler) => handler.command)),
    );
    expect(overlayCommands.length).toBe(3);
    for (const command of overlayCommands) {
      expect(command).toBe("bash ~/.grok/hooks/omp-steering-run.sh");
      expect(command).not.toMatch(/\$d|\$\{d\}/);
    }
    const runner = await readFile(join(root, "hooks/user-global-run.sh"), "utf8");
    expect(runner).toContain("hooks/run.sh");
    expect(runner).toContain('"name": "omp-steering"');
  });
});
