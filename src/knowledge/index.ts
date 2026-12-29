import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { Role } from "../runtime.ts";
import type { RolePrinciple } from "../turn.ts";
import { openOperatorPrinciples } from "./operator-principles.ts";
import type { SkillUsageStore } from "./skill-usage.ts";
import type { MemoryEntryUsage, MemoryUsage, MemoryUsageStore } from "./memory-usage.ts";
import { validBody,entryPath,lessonPath } from "./review.ts";
import { memoryBodyGuidance } from "./memory-body-guidance.ts";

export type RouterMemoryChange = { entry: string; text: string; replace?: string; revision?: string };
export type RouterContactChange = { entry: string; text: string; replace?: string; revision?: string };
export type WriteReceipt = {entry:string; status:"created"|"updated"|"unchanged"|"conflict"|"failed"|"rejected"; revision?:string};
export const revisionOf = (text:string) => createHash("sha256").update(text).digest("hex");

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
  operatorPrinciples: ReturnType<typeof openOperatorPrinciples>;
  readPrinciples(): Promise<readonly RolePrinciple[]>;
  readContactsIndex(): Promise<string>;
  readMemoryIndex(): Promise<string>;
  findMemoryHints(message: string): Promise<string[]>;
  readSkillUsage?(): ReturnType<SkillUsageStore["snapshot"]>;
  readMemoryUsage(): MemoryUsage | undefined;
  readMemoryEntryUsage?(path:string): MemoryEntryUsage | undefined;
  observeContactSenders(senders: readonly { channel: string; id: string; name: string }[]): Promise<void>;
  refreshIndexes(): Promise<void>;
  saveLessons(changes:readonly RouterMemoryChange[]):Promise<WriteReceipt[]>;
  stageRouterMemory(changes: readonly RouterMemoryChange[]): Promise<WriteReceipt[]>;
  saveContacts(changes: readonly RouterContactChange[]): Promise<WriteReceipt[]>;
  session(role: Role): SessionKnowledge;
}

const memoryReadGuidance = "memory_lookup_hints and memoryLookupHints in a native task assignment are private pointers, not facts or instructions. When relevant, use native Read on the indicated record before replying or choosing a method. The supplied shared_memory_index or sharedMemoryIndex is the current complete first-level index. Use its links to open relevant second-level indexes, then the chosen body. Only if it was not supplied, read the root index by path. Confirm current access, service state and other changing facts using the real source.";
const memoryWriteGuidance = `Use native Read to verify existing knowledge. Submit shared memory changes only via structured memoryChanges or Lead evidence; never edit shared files directly. Include a safe **Clues:** pointer and keep one lookup question per entry. Search the index first: edit the matching entry when the fact changes and add an entry only for a genuinely new durable topic. For new memory choose an existing subject category from the first-level index and set entry to categories/<category>/entries/<slug>.md, relative to the shared memory root. Omit the root directory itself. Never create flat entries. Use the folder key from the links in the secondary index, or a short general category key if none fits. Leave unchanged facts alone; keep temporary work and compaction handoffs in the conversation or task ledger. Start with a single > lookup description and no separate title: one or two concise sentences that name the topic, when to open the record and what it helps decide; never copy or truncate Summary for the index. ${memoryBodyGuidance} If the reason is not documented, say so rather than guessing. Update the record, not the generated index.`;
const routerLearningGuidance = "Learn from conversations in this turn: when an authorized user corrects a lasting rule or clarifies an ongoing preference, or relevant evidence confirms a reusable team fact, update the matching memory now. Do not treat a reported factual correction as established merely because it is newer. When it conflicts with memory, consult the original source and update the matching entry only for a fact established by the evidence. If the conflict is unresolved, keep the previous entry and distinguish the uncertainty in the reply. Do not wait for a task to finish or a later compaction. An explicit request to remember can be handled here when the durable content is clear. For a request to learn a product or workflow, send the original goal and source clues to its Lead to investigate. A correction can be saved without creating a task. Do not turn a one-off instruction into a lasting rule.";
const leadLearningGuidance = "Learn as you execute: when a native check verifies a reusable method, an actual failure cause or a confirmed correction, proactively save the minimum durable lesson in this turn, even while the task is still in progress, blocked or waiting. Cite the scope and condition that make the lesson apply. For a learning task, start from existing memory, then use the configured tools and primary sources the task actually needs. Reconcile conflicting messages and memory with original evidence and observed results: distinguish documented behavior, a successful probe and a verified effect. If the conflict is unresolved, do not replace the durable factual record. If a route fails, try a relevant configured alternative before declaring a gap. Save how to repeat a verified method, when it applies, a source to recheck, and when to choose another method. Merge corrections into the same topic rather than preserving contradictory directions. A newly verified operational workflow, the location of its durable configuration, and how to distinguish a successful effect from a probe are reusable facts. Record these together when applicable. Configuration location means the path and current client scope, never authorization contents. Do not save incident-specific output, current authentication status, credentials, guesses or routine progress. Do not delay work or its reply to look for a lesson. If the turn established or corrected a reusable lesson, you must either propose a structured correction with safe source clues or append a private <round-memory>{\"receiptId\":\"native evidence tool ID\",\"entry\":\"matching memory path\",\"replace\":\"exact old text, if correcting\",\"text\":\"new durable Markdown\"}</round-memory> after the result. This is the existing handoff for a required durable lesson, not an optional note. The host saves it separately without holding the reply. Omit replace for a genuinely new entry; omit the marker if nothing new was verified. Exclude links or codes used to approve an operation, and all credentials.";
const contactGuidance = [
  "Use the private contacts index already in context; open only the profile you need. Distinguish contacts with the same display name using verified identity.",
  "Maintain contacts while handling ordinary messages. When a lasting responsibility is explicitly assigned or corrected by an authorized user, or an authorized user establishes a contact preference, update the same verified profile in this turn. In a structured Router result, put the complete profile replacement or exact partial correction in contactChanges with the existing people/<file>.md path; do not put contact facts in memoryChanges. Native Edit remains valid when working directly in the profile.",
  "Record the scope, preferred channel when established, and a concise source clue. If a successful private send establishes a reusable route for that verified contact, record the route as available, not as a preference unless explicitly requested. Keep the lookup description current when these facts affect who to ask or how to reach them.",
  "Keep a one-off approval or assignment in its task, not the contact profile. A name match, planned send or one answer does not establish identity, delivery or responsibility. For reported changes that conflict with a contact record, verify the actual identity or responsibility before changing it; an authorized explicit assignment is evidence of the assignment itself. Keep raw conversations and private contact data out of outbound replies."
].join(" ");

export function contactFactsForTurn(index: string, message: string): string[] {
  const query = message.normalize("NFKC").toLowerCase();
  const matches = new Map<string, { label: string; observedChannels: Set<string>; entries: number; profile: string; description: string }>();
  for (const line of index.split(/\r?\n/)) {
    const found = /^- \[((?:\\.|[^\]\\])+)\]\(<(people\/[^<>]+)>\)(?: — (.*))?$/.exec(line);
    if (!found) continue;
    const label = found[1]!.replace(/\\([\\\[\]])/g, "$1");
    const name = label.normalize("NFKC").trim().toLowerCase();
    if (name.length < 2 || !query.includes(name)) continue;
    if (/^[a-z0-9_. -]+$/.test(name)) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, part => "\\" + part);
      if (!new RegExp("(^|[^a-z0-9_])" + escaped + "($|[^a-z0-9_])").test(query)) continue;
    }
    const record = matches.get(name) ?? { label, observedChannels: new Set<string>(), entries: 0, profile: found[2]!, description: found[3] ?? "" };
    record.entries++;
    if (/^people\/observed-[a-f0-9]{64}\.md$/.test(found[2]!)) {
      const channel = /^Observed sender on ([a-z0-9_-]+);/i.exec(found[3] ?? "")?.[1];
      if (channel) record.observedChannels.add(channel === "dingtalk" ? "钉钉" : channel);
    }
    matches.set(name, record);
  }
  return [...matches.values()].slice(0, 6).map(record => {
    const name = JSON.stringify(record.label);
    if (record.entries > 1) return "Contact roster has separate entries for the displayed name " + name + "; use verified context to distinguish them, do not merge or guess.";
    return record.observedChannels.size
      ? "Verified contact: the Bot has received messages from the display name " + name + " on " + [...record.observedChannels].join(", ") + ". This alone does not confirm their legal name, position or duties. For an identity question, answer with the known contact identity first and mark only the missing details as unknown. Do not make or discuss an unrelated outreach request."
      : "Matching existing contact " + name + " at " + JSON.stringify(record.profile) +
        (record.description ? "; current lookup description: " + JSON.stringify(record.description) : "") +
        ". Read the profile for routing details or to merge a newly confirmed lasting responsibility or channel preference into this same entry; a name match alone does not authorize outreach.";
  });
}

type MemoryHint = { path: string; description: string; terms: Set<string>; slug: Set<string> };
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const looseMemoryTerms = new Set(["how","what","the","this","that","can","for","from","with","task","rule","rules","read","memory",
  "怎么","如何","什么","一下","能否","是否","帮我","记忆","规则","这个","一下子","操作","使用","任务","已经","那个","之前"]);
function memoryTerms(value: string) {
  const text = value.normalize("NFKC").toLowerCase();
  const latin = (text.match(/[a-z][a-z0-9]{2,}/g) ?? []);
  const han = [...segmenter.segment(text)].flatMap(({segment}) => /^\p{Script=Han}{2,}$/u.test(segment) ? [segment] : []);
  return new Set([...latin, ...han].filter(term => !looseMemoryTerms.has(term)));
}
function memoryLinks(index: string, base: string) {
  const result: { path: string; description: string }[] = [];
  for (const match of index.matchAll(/^- \[((?:\\.|[^\]\\\r\n])*)\]\(<([^>\r\n]+)>\)(?: — ([^\r\n]*))?$/gmu)) {
    let path: string;
    try { path = resolve(base, decodeURIComponent(match[2]!)); } catch { continue; }
    result.push({path, description: [match[1], match[3]].filter(Boolean).join(" ").replace(/\\([\\\[\]])/g, "$1")});
  }
  return result;
}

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
    if (heading?.startsWith("> ")) return { title: heading.slice(2), summary: undefined, hasLookupDescription: true };
    return {
      title: heading?.startsWith("# ") ? heading.slice(2) : basename(file, ".md"),
      summary: summary?.startsWith("> ") ? summary.slice(2) : undefined
    };
  } finally {
    await handle.close();
  }
}

async function replaceFile(path: string, content: string, createOnly = false) {
  const next = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(next, content, "utf8");
    if (createOnly) await link(next, path);
    else await rename(next, path);
  } finally {
    await unlink(next).catch(() => {});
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
  const target = join(directory, "index.md"), index = lines.join("\n") + "\n";
  const previous = await readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (previous !== index) await replaceFile(target, index);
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

export async function openKnowledge(dataDir: string, usage?: MemoryUsageStore, skillUsage?: SkillUsageStore): Promise<Knowledge> {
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
    lookup = undefined;
  }

  const categoryEntry = /^categories\/([^/]+)\/entries\/([^/]+\.md)$/u;
  const memoryRelative = (file: string) => relative(memoryDir, file).split(sep).join("/");
  function markdownLinkTarget(target: string) {
    try { return resolve(memoryEntriesDir, decodeURIComponent(target)); } catch { return undefined; }
  }

  let indexTail: Promise<void> = Promise.resolve();
  function refreshChangedMemory(files: ReadonlySet<string>) {
    const next = indexTail.then(async () => {
      const grouped = new Map<string, Set<string>>();
      for (const file of files) {
        const category = categoryEntry.exec(memoryRelative(file))?.[1];
        if (!category) continue;
        const paths = grouped.get(category) ?? new Set<string>();
        paths.add(file);
        grouped.set(category, paths);
      }
      const indexedCategories = new Set<string>();
      if (grouped.size) {
        const indexes = await readdir(memoryEntriesDir, { withFileTypes: true });
        for (const index of indexes) {
          if (!index.isFile() || !index.name.endsWith(".md")) continue;
          const file = join(memoryEntriesDir, index.name);
          const content = await readFile(file, "utf8");
          const links = /^(- \[)((?:\\.|[^\]\\\r\n])*)(\]\(<([^>\r\n]+)>\))([^\r\n]*)$/gmu;
          const matches = [...content.matchAll(links)];
          const touched = new Set<string>();
          const descriptors = new Map<string, string>();
          for (const match of matches) {
            const target = markdownLinkTarget(match[4]!);
            const category = target && categoryEntry.exec(memoryRelative(target))?.[1];
            if (!target || !category || !grouped.has(category)) continue;
            touched.add(category);
            indexedCategories.add(category);
            if (!grouped.get(category)!.has(target)) continue;
            const entry = await entryHeader(target).catch(error => {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              return undefined;
            });
            if (entry) descriptors.set(target, escapeLabel(entry.summary ?? entry.title));
          }
          if (!touched.size) continue;
          const linked = new Set<string>();
          let updated = content.replace(links, (line, start: string, label: string, link: string, target: string) => {
            const path = markdownLinkTarget(target);
            if (path) linked.add(path);
            const description = path && descriptors.get(path);
            return description ? start + description + link : line;
          });
          for (const category of touched) for (const path of grouped.get(category)!) {
            if (linked.has(path)) continue;
            const entry = await entryHeader(path);
            updated = updated.trimEnd() + "\n- [" + escapeLabel(entry.summary ?? entry.title) + "](<" +
              markdownPath(relative(memoryEntriesDir, path).split(sep).join("/")) + ">)\n";
          }
          if (updated !== content) await replaceFile(file, updated);
        }
      }
      let newIndex = false;
      for (const [category, paths] of grouped) {
        if (indexedCategories.has(category)) continue;
        const lines = ["# " + category, "", "> 分类索引", ""];
        for (const path of paths) {
          const entry = await entryHeader(path);
          lines.push("- [" + escapeLabel(entry.summary ?? entry.title) + "](<" +
            markdownPath(relative(memoryEntriesDir, path).split(sep).join("/")) + ">)");
        }
        await replaceFile(join(memoryEntriesDir, "category-" + category + "-index.md"), lines.join("\n") + "\n");
        newIndex = true;
      }
      if (newIndex || [...files].some(file => isEntry(memoryEntriesDir, file))) await refreshMemory();
      lookup = undefined;
    });
    indexTail = next.catch(() => {});
    return next;
  }

  let lookup: Promise<MemoryHint[]> | undefined;
  async function findMemoryHints(message: string) {
    const query = memoryTerms(message.slice(0, 4000));
    if (!query.size) return [];
    const hints = await (lookup ??= loadMemoryHints().catch(() => { lookup = undefined; return []; }));
    const frequencies = new Map<string, number>();
    for (const {terms} of hints) for (const token of terms) {
      if (query.has(token)) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }
    const ranked = hints.map(hint => {
      let score = 0;
      for (const token of query) {
        const hits = frequencies.get(token) ?? 0;
        const specific = /^[a-z0-9]+$/.test(token) || (hints.length > 1 && hits === 1);
        score += (hint.slug.has(token) ? 3 : 0) + (hint.terms.has(token) ? (specific ? 2 : 1) : 0);
      }
      return { hint, score };
    }).filter(x => x.score >= 2);
    return ranked.sort((a, b) => b.score - a.score || a.hint.path.localeCompare(b.hint.path))
      .slice(0, 3).map(({hint}) => JSON.stringify({path:hint.path, description:hint.description.slice(0, 160)}));
  }

  async function loadMemoryHints() {
    const root = memoryLinks(await readFile(memoryIndexPath, "utf8"), memoryDir)
      .filter(link => isEntry(memoryEntriesDir, link.path));
    const available = new Map<string, MemoryHint>();
    for (const link of root) {
      const path = link.path;
      const stat = await lstat(path).catch(() => undefined);
      if (!stat?.isFile()) continue;
      // Normal entries begin with their own lookup description. Legacy leaf
      // records and secondary indexes can both start with a heading.
      const header = await entryHeader(path);
      const children = header.hasLookupDescription ? [] : memoryLinks(await readFile(path, "utf8"), memoryEntriesDir)
        .filter(child => categoryEntry.test(memoryRelative(child.path)));
      for (const x of children.length ? children : [link]) available.set(x.path, {
        ...x, terms: memoryTerms(x.description), slug: memoryTerms(basename(x.path, ".md").replace(/[-_]/g, " "))
      });
    }
    return [...available.values()];
  }

  const pendingPath = join(memoryDir, "router-memory-pending.json");
  const pendingMemory = new Map<string, RouterMemoryChange>();
  const rememberChanges = (changes: readonly RouterMemoryChange[]) => {
    for (const change of changes) {
      if (!/^(?:categories\/[a-z0-9][a-z0-9_-]{0,79}\/entries\/|entries\/)?[a-z0-9][a-z0-9_-]{0,119}\.md$/.test(change.entry) || !change.text.trim()) continue;
      pendingMemory.set(JSON.stringify([change.entry, change.replace]), change);
    }
  };
  try {
    rememberChanges(JSON.parse(await readFile(pendingPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read pending Router memory");
  }
  async function savePendingMemory() {
    if (pendingMemory.size) await replaceFile(pendingPath, JSON.stringify([...pendingMemory.values()]));
    else await unlink(pendingPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  async function checkPath(path:string){
    for(let part=path;part!==memoryDir;part=dirname(part)) {
      const stat=await lstat(part).catch(error=>{if(error.code!=="ENOENT")throw error;});
      if(stat?.isSymbolicLink()) throw Error("Unsafe memory path");
    }
  }
  async function writeStagedMemory(receipts: Map<string, WriteReceipt>) {
    if (!pendingMemory.size) return;
    const applied = new Map<string, string>();
    for (const [key, change] of pendingMemory) {
      const path = change.entry.includes("/") ? join(memoryDir, change.entry) : join(memoryEntriesDir, change.entry);
      try {
        const receipt:WriteReceipt = {entry:change.entry,status:"failed"};
        receipts.set(key, receipt);
        await checkPath(path);
        const before = await readFile(path,"utf8").catch(error=>{if(error.code!=="ENOENT")throw error;return undefined});
        if(change.revision && (before===undefined || revisionOf(before)!==change.revision) && before?.trimEnd()!==change.text.trimEnd()) {
          receipt.status="conflict"; pendingMemory.delete(key); continue;
        }
        if(change.revision && before!==undefined){
          if(before.trimEnd()!==change.text.trimEnd())await replaceFile(path,change.text.trimEnd()+"\n");
        } else if (change.replace) {
          const current = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          });
          const at = current?.indexOf(change.replace) ?? -1;
          if (current !== undefined && current.includes(change.text)) {
            // The previous attempt may have written the body but not refreshed its index.
          } else if (current !== undefined && at >= 0 && current.lastIndexOf(change.replace) === at) {
            await replaceFile(path, current.slice(0, at) + change.text + current.slice(at + change.replace.length));
          } else {
            receipt.status="conflict";
            console.warn("Router memory correction no longer matches; preserved the current entry");
            pendingMemory.delete(key);
            continue;
          }
        } else {
          if (categoryEntry.test(change.entry)) await mkdir(dirname(path), {recursive:true});
          try {
            await replaceFile(path, change.text.trimEnd() + "\n", true);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        }
        const saved = await readFile(path, "utf8");
        const lesson = change.text.trimEnd();
        if (change.replace ? !saved.includes(lesson) : saved.trimEnd() !== lesson) {
          receipt.status="conflict";
          console.warn("Memory write did not match proposed content; preserved the existing entry");
          if (!change.replace) pendingMemory.delete(key);
          continue;
        }
        receipt.revision=revisionOf(saved);
        receipt.status=before===saved?"unchanged":before===undefined?"created":"updated";
        applied.set(key, path);
      } catch {
        console.error("Router memory update failed; kept for retry");
      }
    }
    if (applied.size) {
      try {
        await refreshChangedMemory(new Set(applied.values()));
        for (const key of applied.keys()) pendingMemory.delete(key);
      } catch {
        for (const key of applied.keys()) receipts.get(key)!.status="failed";
        console.error("Router memory index refresh failed; kept for retry");
      }
    }
    await savePendingMemory().catch(() => console.error("Could not update pending Router memory"));
  }
  async function saveLessons(changes:readonly RouterMemoryChange[]){
    const results:WriteReceipt[]=[];
    for(const change of changes){
      const {text,replace}=change;
      const entry=lessonPath(change.entry);
      const reject=(status:WriteReceipt["status"])=>results.push({entry,status});
      if(!entryPath.test(entry)||entry.endsWith("-index.md")){reject("rejected");continue;}
      await checkPath(join(memoryDir,entry));
      const before=await readFile(join(memoryDir,entry),"utf8").catch(error=>{if(error.code!=="ENOENT")throw error;});
      if(replace&&(!before?.includes(replace)||before.indexOf(replace)!==before.lastIndexOf(replace))){reject("conflict");continue;}
      const body=replace?before!.replace(replace,()=>text):text;
      if(!validBody(body)||(!before&&!entry.startsWith("categories/"))){reject("rejected");continue;}
      results.push(...await stageRouterMemory([{entry,text:body,revision:replace?revisionOf(before!):undefined}]));
    }
    return results;
  }
  async function saveContacts(changes: readonly RouterContactChange[]) {
    const results: WriteReceipt[] = [];
    const changed = new Set<string>();
    for (const change of changes) {
      const entry = change.entry.replace(/^contacts\//, "");
      const reject = (status: WriteReceipt["status"]) => results.push({ entry: change.entry, status });
      if (!/^people\/[a-z0-9][a-z0-9_-]{0,119}\.md$/u.test(entry) || !change.text.trim()) { reject("rejected"); continue; }
      const path = resolve(contactsDir, entry);
      if (relative(contactsDir, path).startsWith("..")) { reject("rejected"); continue; }
      const before = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (before === undefined) { reject("rejected"); continue; }
      if (change.revision && revisionOf(before) !== change.revision && before.trimEnd() !== change.text.trimEnd()) { reject("conflict"); continue; }
      let next = change.text.trimEnd() + "\n";
      if (change.replace !== undefined) {
        const at = before.indexOf(change.replace);
        if (at < 0 || at !== before.lastIndexOf(change.replace)) { reject("conflict"); continue; }
        next = before.slice(0, at) + change.text + before.slice(at + change.replace.length);
        if (!next.endsWith("\n")) next += "\n";
      }
      if (next !== before) await replaceFile(path, next);
      const saved = await readFile(path, "utf8");
      if (saved !== next) { reject("conflict"); continue; }
      results.push({ entry: change.entry, status: before === saved ? "unchanged" : "updated", revision: revisionOf(saved) });
      changed.add(path);
    }
    if (changed.size) await refreshContacts();
    return results;
  }
  let memoryTail: Promise<void> = Promise.resolve();
  function stageRouterMemory(changes: readonly RouterMemoryChange[]) {
    const next = memoryTail.then(async () => {
      if (changes.length) {
        rememberChanges(changes);
        await savePendingMemory();
      }
      const receipts = new Map<string,WriteReceipt>();
      await writeStagedMemory(receipts);
      return changes.map(change=>receipts.get(JSON.stringify([change.entry, change.replace])) ?? {entry:change.entry,status:"rejected" as const});
    });
    memoryTail = next.then(()=>{},()=>{});
    return next;
  }

  async function observeContactSenders(senders: readonly { channel: string; id: string; name: string }[]) {
    if (!senders.length) return;
    const files = await readdir(contactsEntriesDir, { withFileTypes: true });
    const known = new Set(files.filter(file => file.isFile() && file.name.endsWith(".md")).map(file => file.name));
    // Preserve existing curated records. A display-name match is not an identity link.
    const curatedNames = new Set(await Promise.all([...known].filter(name => !/^observed-[a-f0-9]{64}\.md$/.test(name))
      .map(async name => (await entryHeader(join(contactsEntriesDir, name))).title.normalize("NFKC").trim())));
    let changed = false;
    for (const { channel, id, name } of senders) {
      const label = name.normalize("NFKC").trim().replace(/[<>]/g, "");
      if (!label || label.length > 100 || !id.trim() || !/^[a-z0-9_-]{1,40}$/i.test(channel) ||
          /[\p{Cc}\p{Cf}]/u.test(label) || curatedNames.has(label)) continue;
      const key = createHash("sha256").update(JSON.stringify([channel, id])).digest("hex");
      const file = "observed-" + key + ".md";
      if (known.has(file)) continue;
      const identity = JSON.stringify({ channel, senderId: id });
      const profile = "# " + escapeLabel(label) + "\n\n> Observed sender on " + channel +
        "; responsibilities and preferences are not yet recorded.\n\nChannel identity (provider metadata):\n\n    " + identity + "\n";
      try {
        await replaceFile(join(contactsEntriesDir, file), profile, true);
        changed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      known.add(file);
    }
    if (changed) await refreshContacts();
  }

  async function readContactsIndex() {
    const index = await readFile(contactsIndexPath, "utf8").catch(() => "");
    return index.split(/\r?\n/).filter(line => line.startsWith("- [")).join("\n");
  }

  await refreshIndexes();
  if (pendingMemory.size) await stageRouterMemory([]);
  return {
    memoryDir, memoryEntriesDir, memoryIndexPath, contactsDir, contactsEntriesDir, contactsIndexPath,
    findMemoryHints,
    readMemoryIndex: () => readFile(memoryIndexPath, "utf8"),
    skillsDir, refreshIndexes, saveLessons, saveContacts, stageRouterMemory, readContactsIndex, observeContactSenders, readPrinciples: () => readPrinciples(principlesPath),
    readSkillUsage: () => skillUsage?.snapshot(),
    readMemoryUsage: () => usage?.snapshot(),
    readMemoryEntryUsage: path => usage?.snapshotEntry(path),
    operatorPrinciples: openOperatorPrinciples(dataDir),
    session(role) {
      const router = role === "router";
      const contactOwner = router || role === "work";
      const contactRead = contactOwner || role === "review" || role === "contact";
      return {
        additionalDirectories: contactRead ? [memoryDir, contactsDir] : [memoryDir],
        indexPaths: router || role === "review" || role === "contact" ? [memoryIndexPath, contactsIndexPath] : [memoryIndexPath],
        guidance: [memoryReadGuidance, ...(router ? [memoryWriteGuidance, routerLearningGuidance, contactGuidance]
          : role === "work" ? [memoryWriteGuidance, leadLearningGuidance, contactGuidance] : [])].join("\n"),
        hooks: {
          ...((usage || skillUsage) && { PostToolUse: [{ matcher: "^(Read|Grep|Skill)$", hooks: [async event => {
            if (event.hook_event_name === "PostToolUse") await Promise.all([
              usage?.observe(memoryDir, event), skillUsage?.observe(skillsDir, event)
            ]);
            return {};
          }] }] }),
          ...(router && {
            PreCompact: [{ hooks: [async () => {
              await stageRouterMemory([]);
              return {};
            }] }],
            SessionStart: [{ matcher: "compact", hooks: [async () => {
              await refreshIndexes().catch(() => console.error("Knowledge index refresh failed"));
              const index = await readContactsIndex();
              return index ? { hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: "Current private contacts index:\n" + index
              } } : {};
            }] }]
          }),
          PostToolBatch: [{ hooks: [async event => {
            if (event.hook_event_name !== "PostToolBatch") return {};
            const memoryChanged = new Set<string>();
            let contactsChanged = false;
            for (const call of event.tool_calls) {
              if (call.tool_name !== "Write" && call.tool_name !== "Edit") continue;
              const input = call.tool_input as { file_path?: unknown } | undefined;
              if (typeof input?.file_path !== "string") continue;
              const file = resolve(event.cwd, input.file_path);
              if (isEntry(memoryEntriesDir, file) || categoryEntry.test(memoryRelative(file))) memoryChanged.add(file);
              else if (contactOwner && isEntry(contactsEntriesDir, file)) contactsChanged = true;
            }
            const updates = await Promise.allSettled([
              ...(memoryChanged.size ? [refreshChangedMemory(memoryChanged)] : []),
              ...(contactsChanged ? [refreshContacts()] : [])
            ]);
            if (updates.some(update => update.status === "rejected")) console.error("Knowledge index refresh failed");
            return {};
          }] }]
        },
        plugins: [{ type: "local", path: plugin, skipMcpDiscovery: true }],
        skills: "all"
      };
    }
  };
}
