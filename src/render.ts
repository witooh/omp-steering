import { expandFileReferences, type SteeringFile } from "./steering.js";

/** `edit` hashline targets live in `[path#TAG]` headers; apply_patch uses `*** Update File:` envelopes. */
const HASHLINE_HEADER = /^\s*\[([^\]\r\n]+?)(?:#[0-9a-fA-F]{4})?\]\s*$/gm;
const APPLY_PATCH_FILE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

const PATH_FIELDS = [
  "path",
  "paths",
  "file",
  "files",
  "file_path",
  "filePath",
  "target_file",
  "targetFile",
  "target_directory",
  "targetDirectory",
  "notebook_path",
  "notebookPath",
  "AbsolutePath",
  "TargetFile",
  "Path",
  "DirectoryPath",
  "SearchDirectory",
  "SearchPath",
];

/** Headings that announce rules, e.g. "Working principles (MUST)", "Dependency rule", "Forbidden patterns". */
const RULE_HEADING = /\b(?:must|never|rules?|principles?|invariants?|forbidden|don['’]?ts?)\b/i;
const ITEM_START = /^\s*(?:[-*+]|\d+[.)])\s|^\||^(?:MUST|NEVER)\b/;
/** An optional list marker, then text up to the first sentence end. "e.g." and "./..." do not end a sentence. */
const FIRST_SENTENCE = /^(?:\s*(?:[-*+]|\d+[.)])\s+)?.*?(?<!\.|\b(?:e\.g|i\.e|incl|etc|vs))[.!?](?:\*\*)?(?=\s|$)/;

/** `limit` is the most characters the result may use; over it, always files are sent as an outline. */
export async function renderSteeringPrompt(
  files: SteeringFile[],
  workspaceRoot: string,
  limit = Number.POSITIVE_INFINITY,
): Promise<string> {
  if (files.length === 0) return "";

  const head = [
    "## Kiro Steering",
    "These instructions come from Kiro steering files. Workspace steering has priority over conflicting global steering.",
  ];
  const sections: string[] = [];

  const fileMatchFiles = files.filter((file) => file.inclusion === "fileMatch");
  if (fileMatchFiles.length > 0) {
    sections.push(
      "### Conditional file steering",
      "Before working with a matching file, load and follow its steering file. File tools that expose a matching path also activate these rules.",
      ...fileMatchFiles.map(
        (file) => `- ${file.absolutePath} → ${file.patterns.map((pattern) => JSON.stringify(pattern)).join(", ")}`,
      ),
    );
  }

  const namedFiles = [...namedSteeringByName(files).values()];
  const autoFiles = namedFiles.filter((file) => file.inclusion === "auto");
  if (autoFiles.length > 0) {
    sections.push(
      "### Auto steering",
      "When the request matches a description below, read the listed steering file before proceeding.",
      ...autoFiles.map((file) => `- ${file.name}: ${file.description} (${file.absolutePath})`),
    );
  }

  const manualFiles = namedFiles.filter((file) => file.inclusion === "manual");
  if (manualFiles.length > 0) {
    sections.push(
      "### Manual steering",
      `Available through #name or /steering <name>: ${manualFiles.map((file) => file.name).join(", ")}`,
    );
  }

  const alwaysFiles = files.filter((file) => file.inclusion === "always");
  if (alwaysFiles.length > 0) {
    head.push("### Always included");
    const room = limit - [...head, "", ...sections].join("\n\n").length;
    head.push(await renderSteeringFiles(alwaysFiles, workspaceRoot, room));
  }

  return [...head, ...sections].join("\n\n");
}

/** Full bodies when they fit in `limit` characters, otherwise an outline that points at the files. */
export async function renderSteeringFiles(
  files: SteeringFile[],
  workspaceRoot: string,
  limit = Number.POSITIVE_INFINITY,
): Promise<string> {
  const rendered = await Promise.all(files.map((file) => renderSteeringFile(file, workspaceRoot)));
  const full = rendered.join("\n\n");
  return full.length <= limit ? full : renderSteeringOutline(files, limit);
}

function renderSteeringOutline(files: SteeringFile[], limit: number): string {
  const parsed = files.map((file) => ({ file, sections: sectionsOf(file.body) }));
  let outline = [
    "These steering files apply here but are too long for this message, so it has only their headings and the first sentence of each rule. Read each file in full before you change or review files here.",
    ...parsed.map(({ file, sections }) => {
      const headings = sections.filter((section) => section.level === 1 || section.level === 2);
      const list = headings.map((section) => section.heading).join(" · ");
      return `- ${file.absolutePath} (${file.body.length} characters)${list === "" ? "" : `: ${list}`}`;
    }),
  ].join("\n");

  const notice = "\n\nMore rules did not fit. Read them in the files above.";
  for (const { file, sections } of parsed) {
    for (const section of sections) {
      if (!RULE_HEADING.test(section.heading)) continue;
      let prefix = `\n\n${file.displayPath}, ${section.heading}:\n`;
      for (const item of ruleItems(section.lines)) {
        if (outline.length + prefix.length + item.length + notice.length > limit) return outline + notice;
        outline += prefix + item;
        prefix = "\n";
      }
    }
  }
  return outline;
}

/** Markdown sections without their fenced code blocks. */
function sectionsOf(body: string): Array<{ heading: string; level: number; lines: string[] }> {
  const sections = [{ heading: "", level: 0, lines: [] as string[] }];
  let fenced = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) sections.push({ heading: heading[2], level: heading[1].length, lines: [] });
    else sections[sections.length - 1].lines.push(line);
  }
  return sections;
}

/** List items, table rows, and paragraphs, each cut to its first sentence. Table rows stay whole. */
function ruleItems(lines: string[]): string[] {
  const items: string[] = [];
  let open = false;
  for (const line of lines) {
    if (line.trim() === "") {
      open = false;
      continue;
    }
    if (open && !ITEM_START.test(line)) items[items.length - 1] += ` ${line.trim()}`;
    else items.push(line.trimEnd());
    open = !line.startsWith("|");
  }
  return items.map((item) => (item.startsWith("|") ? item : (FIRST_SENTENCE.exec(item)?.[0] ?? item)));
}

export async function renderSteeringFile(file: SteeringFile, workspaceRoot: string): Promise<string> {
  const body = await expandFileReferences(file.body, workspaceRoot);
  return `<kiro-steering scope=${JSON.stringify(file.scope)} file=${JSON.stringify(file.displayPath)}>\n${body}\n</kiro-steering>`;
}

export async function renderActivatedRules(
  files: SteeringFile[],
  workspaceRoot: string,
  targetPath: string,
  limit = Number.POSITIVE_INFINITY,
): Promise<string> {
  const intro = `Kiro fileMatch steering activated for ${targetPath}:\n\n`;
  return intro + (await renderSteeringFiles(files, workspaceRoot, limit - intro.length));
}

/** Splits text at line ends into labelled parts of at most `limit` characters. Text that fits stays as it is. */
export function splitParts(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const room = limit - 40;
  const bodies: string[] = [];
  let rest = text;
  while (rest.length > room) {
    const lineEnd = rest.lastIndexOf("\n", room);
    const end = lineEnd > 0 ? lineEnd : room;
    bodies.push(rest.slice(0, end));
    rest = rest.slice(lineEnd > 0 ? end + 1 : end);
  }
  bodies.push(rest);
  return bodies.map((body, i) => `[Kiro steering, part ${i + 1} of ${bodies.length}]\n${body}`);
}

export function namedSteeringByName(files: SteeringFile[]): Map<string, SteeringFile> {
  const byName = new Map<string, SteeringFile>();
  for (const file of files) {
    if (file.inclusion === "manual" || file.inclusion === "auto") byName.set(file.name, file);
  }
  return byName;
}

/**
 * Every filesystem target the call touches: path-like tool fields (omp `path`/`paths`,
 * Grok `target_file`/`file_path`/`target_directory`, Claude `file_path`/`notebook_path`,
 * Antigravity `AbsolutePath`/`TargetFile`/`Path`), hashline `[path#TAG]` headers, and apply_patch
 * file envelopes. A `read` path may carry a selector suffix (`file.ts:50-200`), so its bare
 * path is offered as well.
 */
export function toolPaths(input: unknown): string[] {
  if (input === null || typeof input !== "object") return [];
  const record = input as Record<string, unknown>;
  const paths = new Set<string>();

  for (const key of PATH_FIELDS) {
    addPathValues(record[key], paths);
  }

  for (const key of ["input", "_input"]) {
    const patch = record[key];
    if (typeof patch !== "string") continue;
    for (const match of patch.matchAll(HASHLINE_HEADER)) paths.add(match[1].trim());
    for (const match of patch.matchAll(APPLY_PATCH_FILE)) paths.add(match[1].trim());
  }

  return [...paths];
}

function addPathValues(value: unknown, paths: Set<string>): void {
  if (typeof value === "string") {
    addPathCandidate(value, paths);
    return;
  }
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === "string") addPathCandidate(item, paths);
    else if (item !== null && typeof item === "object") {
      const record = item as Record<string, unknown>;
      for (const key of PATH_FIELDS) addPathValues(record[key], paths);
    }
  }
}

function addPathCandidate(candidate: string, paths: Set<string>): void {
  if (candidate === "") return;
  const header = /^\[([^\]\r\n]+?)(?:#[0-9a-fA-F]{4})?\]$/.exec(candidate.trim());
  const path = header ? header[1].trim() : candidate.replace(/^@/, "");
  paths.add(path);
  const selector = path.lastIndexOf(":");
  if (selector > path.lastIndexOf("/")) paths.add(path.slice(0, selector));
}
