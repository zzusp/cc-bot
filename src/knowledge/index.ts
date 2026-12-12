import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { Role } from "../runtime.ts";
import type { RolePrinciple } from "../turn.ts";

type SessionKnowledge = Pick<Options, "additionalDirectories" | "plugins" | "skills"> & {
  indexPaths: string[];
  guidance: string;
  hooks: NonNullable<Options["hooks"]>;
};

export interface Knowledge {
  memoryDir: string;
  memoryEntriesDir: string;
  memoryIndexPath: string;
  contactsDir: string;
  contactsEntriesDir: string;
  contactsIndexPath: string;
  skillsDir: string;
  readPrinciples(): Promise<readonly RolePrinciple[]>;
  refreshIndexes(): Promise<void>;
  session(role: Role): SessionKnowledge;
}

const memoryReadGuidance = "When prior conventions or known facts affect the decision, locate the matching entry with native Read or Grep on the shared memory index, then open only the relevant record.";
const memoryWriteGuidance = "Maintain confirmed lasting team facts during the ordinary turn with native Read, Write or Edit. Search the index first: edit the matching entry when the fact changes and add an entry only for a genuinely new durable topic. Leave unchanged facts alone; keep temporary work and compaction handoffs in the conversation or task ledger. Start each indexed Markdown record with a # Title and a > one-line lookup description. Update the record, not the generated index.";
const contactGuidance = "When a sender, form of address or responsible person matters, consult the private contact index and read the matching profile. Distinguish namesakes using verified actor IDs and evidence, not the same display name. Put only verified identity, responsibilities and lasting preferences in one Markdown file per person; link names or identities only when verified. Correct the same file with native Edit when the person corrects a fact. Temporary assignments belong in the task ledger; do not quote or attach the private profile in a channel.";

const escapeLabel = (value: string) => value.replace(/[\\\[\]]/g, "\\$&");
const markdownPath = (value: string) => value.replace(/[%<>?#]/g, encodeURIComponent);

async function entryHeader(file: string) {
  const handle = await open(file, "r");
  try {
    const prefix = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(prefix);
    const [heading, summary] = prefix.subarray(0, bytesRead).toString("utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return {
      title: heading?.startsWith("# ") ? heading.slice(2) : basename(file, ".md"),
      summary: summary?.startsWith("> ") ? summary.slice(2) : undefined
    };
  } finally {
    await handle.close();
  }
}

async function refreshIndex(directory: string, entryFolder: string, title: string) {
  const entries = join(directory, entryFolder);
  const matches = (await readdir(entries, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const lines = ["# " + title, ""];
  for (const { name } of matches) {
    const { title: label, summary } = await entryHeader(join(entries, name));
    const target = markdownPath(entryFolder + "/" + name);
    lines.push("- [" + escapeLabel(label) + "](<" + target + ">)" + (summary ? " — " + escapeLabel(summary) : ""));
  }
  const next = join(directory, "index-" + randomUUID() + ".tmp");
  await writeFile(next, lines.join("\n") + "\n", "utf8");
  await rename(next, join(directory, "index.md"));
}

function indexUpdates(directory: string, entryFolder: string, title: string) {
  let pending = Promise.resolve();
  return () => {
    const next = pending.then(() => refreshIndex(directory, entryFolder, title));
    pending = next.catch(() => {});
    return next;
  };
}

function isEntry(directory: string, file: string) {
  const name = relative(directory, file);
  return name === basename(name) && name.endsWith(".md");
}

const principleRoles = new Set<string>(["router", "control", "work", "review"]);

async function readPrinciples(path: string): Promise<RolePrinciple[]> {
  const source = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  let scope: Role[] | "shared" | undefined;
  const principles: RolePrinciple[] = [];
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("## ")) {
      const heading = line.slice(3).toLowerCase();
      const roles = heading.split(",").map(role => role.trim());
      scope = heading === "shared" ? "shared" : roles.every(role => principleRoles.has(role)) ? roles as Role[] : undefined;
    } else if (line.startsWith("#")) {
      scope = undefined;
    } else if (scope && line.startsWith("- ")) {
      const text = line.slice(2).trim();
      if (text) principles.push(scope === "shared" ? { text } : { text, roles: scope });
    }
  }
  return principles;
}

export async function openKnowledge(dataDir: string): Promise<Knowledge> {
  const root = resolve(dataDir, "knowledge");
  const memoryDir = join(root, "memory");
  const memoryEntriesDir = join(memoryDir, "entries");
  const contactsDir = join(root, "contacts");
  const contactsEntriesDir = join(contactsDir, "people");
  const plugin = join(root, "skillset");
  const skillsDir = join(plugin, "skills");
  const manifestDir = join(plugin, ".claude-plugin");
  const memoryIndexPath = join(memoryDir, "index.md");
  const contactsIndexPath = join(contactsDir, "index.md");
  const principlesPath = join(memoryDir, "principles.md");

  await Promise.all([memoryEntriesDir, contactsEntriesDir, skillsDir, manifestDir]
    .map((path) => mkdir(path, { recursive: true })));
  try {
    await writeFile(join(manifestDir, "plugin.json"), '{"name":"cc-bot-knowledge"}\n', { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const refreshMemory = indexUpdates(memoryDir, "entries", "Shared memory");
  const refreshContacts = indexUpdates(contactsDir, "people", "Contacts");
  async function refreshIndexes() {
    await Promise.all([refreshMemory(), refreshContacts()]);
  }

  await refreshIndexes();
  return {
    memoryDir, memoryEntriesDir, memoryIndexPath, contactsDir, contactsEntriesDir, contactsIndexPath,
    skillsDir, refreshIndexes, readPrinciples: () => readPrinciples(principlesPath),
    session(role) {
      const router = role === "router";
      return {
        additionalDirectories: router ? [memoryDir, contactsDir] : [memoryDir],
        indexPaths: router ? [memoryIndexPath, contactsIndexPath] : [memoryIndexPath],
        guidance: [memoryReadGuidance, ...(router || role === "work" ? [memoryWriteGuidance] : []),
          ...(router ? [contactGuidance] : [])].join("\n"),
        hooks: {
          ...(router && {
            SessionStart: [{ matcher: "compact", hooks: [async () => {
              await refreshIndexes().catch(() => console.error("Knowledge index refresh failed"));
              const index = await readFile(contactsIndexPath, "utf8").catch(() => "");
              const rows = index.split(/\r?\n/).filter(line => line.startsWith("- ["));
              return rows.length ? { hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: "Current private contacts index. Use these lookup entries to find the matching profile.\n" + rows.join("\n")
              } } : {};
            }] }]
          }),
          PostToolUse: [{ matcher: "^(Write|Edit)$", hooks: [async event => {
            if (event.hook_event_name !== "PostToolUse") return {};
            const input = event.tool_input as { file_path?: unknown } | undefined;
            if (typeof input?.file_path !== "string") return {};
            const file = resolve(event.cwd, input.file_path);
            const update = isEntry(memoryEntriesDir, file) ? refreshMemory
              : router && isEntry(contactsEntriesDir, file) ? refreshContacts : undefined;
            if (update) await update().catch(() => console.error("Knowledge index refresh failed"));
            return {};
          }] }]
        },
        plugins: [{ type: "local", path: plugin, skipMcpDiscovery: true }],
        skills: "all"
      };
    }
  };
}
