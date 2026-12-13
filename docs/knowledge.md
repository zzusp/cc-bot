# Knowledge in a CC Bot instance

The instance data directory contains three independent sources:

| Path under `knowledge/` | Canonical records |
| --- | --- |
| `memory/entries/` | Shared Markdown entries, one durable topic per file |
| `contacts/people/` | Private Markdown profiles, one stable person ID per file |
| `skillset/skills/` | Native SDK skills, one `<slug>/SKILL.md` per skill |

Start from empty directories. No files or data from another bot are required. The source Markdown file is authoritative. Memory and contact records put a title and a short lookup description before the body:

```md
# Example topic

> A brief description for the index.

The record begins here.
```

When sender identity, forms of address or responsibility matter, Router uses the private index and reads the relevant profile. Use verified actor IDs and source evidence to distinguish people with the same display name. Correct the same file when a known person's details change rather than adding a second file. Keep verified identity, roles and preferences in a profile; team-wide conventions belong in memory, and temporary assignments in the task ledger. The Router can use the matching facts in a response; the private profile body is not a message attachment.

`openKnowledge(dataDir)` creates the directories and derives the two `index.md` files from the record headers. Read the applicable index with native Read/Grep, then open only relevant records. Change records with native Write/Edit. The SDK's successful PostToolUse hook refreshes the affected index after each write, so the next separate Read sees updated headers. Startup and normal maintenance also call `refreshIndexes()`. Do not edit a generated index or put the corpus into the system prompt.

`knowledge.session(role)` provides native SDK configuration, write hooks, role guidance and `indexPaths` to mention in the prompt. Pass the configuration keys to the existing session entry, retaining `settingSources: []` and the built-in `Skill` tool. This opts into the instance's local skill plugin without importing personal settings or MCP definitions. Skill names are namespaced as `cc-bot-knowledge:<slug>`; metadata comes from the SDK's normal discovery and the body is loaded when the skill is invoked. For a long-running session, use the SDK's native reload method after changing skills, or resume with the same plugin.

The contact index and directory are supplied only to Router. After native SDK compaction, both indexes refresh from their source records before Router receives one lookup line per person. The shared index stays available through native Read or Grep rather than being copied into context. Open only matching records. During ordinary turns, update an existing record when a confirmed lasting fact changes, and create an entry only for a new durable topic. Native compaction handoffs preserve ongoing work, not long-term memory. These are context boundaries, not OS-level workspace isolation.

## Shared business principles

Put short, standing directions that need to reach multiple roles in the instance's optional `knowledge/memory/principles.md`. Start a level-two section with `Shared` or a comma-separated list of role names, then use one bullet per principle. Keep the details in a normal shared memory entry if they are only needed on demand. A synthetic example:

```md
# Business principles

## Shared
- When a task needs an acceptance test, use the team's existing test resources.

## Work, Review
- Record and check which environment actually handled the acceptance action.
```

A fresh SDK session reads the current file and receives only the bullets that apply to its role. A new Work, Control or Review session can use an update without a service restart. An already running SDK session can still use its existing system prompt.

Resuming the same SDK session ID is not a fresh start, even after a service restart. The first resumed model request uses the SDK's saved system prompt, which can still contain the earlier principles. On the next natural foreground compaction in that resumed session, subsequent requests use the role-scoped principles loaded when the session resumed. This is separate from the SDK's native skill reload described above. Task input, channel history and the ordinary memory or contact bodies are not scanned for principles.

Router uses native Write/Edit during ordinary turns. If an already confirmed, lasting team fact remains unsaved, Router can attach a small optional change to its existing decision. The private pending file survives service restart. Before foreground compaction, the native PreCompact hook applies pending changes without another model call or a transcript read. A durable change refreshes only the shared memory index before the summary; a successful boundary still reloads the contact index. An empty queue does not write memory. A correction replaces the exact known text in its existing entry without replacing the rest of the file. Ordinary turns after the boundary still decide their own changes. Task facts remain in the task ledger and SDK summary; personal facts belong in contacts.
