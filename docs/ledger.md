# Task ledger

The host opens `TaskLedger` in its own data directory. SQLite starts empty; the public API in `src/ledger/index.ts` stores facts, not model actions.

- Router decides task changes. Record a source reference and the native session ID of each assigned role. A verified Work result stays with the original Work session; reopening does not erase prior results and receipts.
- Work completion, review, delivery and closure are separate events. The channel adapter records its observed outcome with `recordReceipt`. Only an actual sent reply, bound to the task and source, can support a subsequent `delivered` decision. Unknown effects are recorded, not retried. Quote lookup checks the exact channel, conversation and message ID.
- A follow-up names the next step, assignee and check time. Waiting for a person requires the confirmed assistance receipt for that person. Waiting for a prerequisite associates the upstream task; its disposition wakes Router to judge what changed, not to declare the dependency satisfied.
- The host polls `nextDue` once a minute and hands one oldest unacknowledged notice to Router. It calls `acknowledgeDue` only when Router accepts it. Acknowledging a notice never completes work. Keep this intake loop single-owner.
- `setModelAvailability` pauses notices on quota/outage; the host also pauses ordinary Router intake while channels keep recording. A disconnected, refused or unknown-effect interruption can be raised without giving the task another visible phase. A refusal notice asks for deliberation, not a retry; unknown effects require reconciliation. After a confirmed interrupted attempt the host can reopen the same task and Work session by explicit decision.
- Business schedules use `saveSchedule` separately. Editing starts a new version and disabling suppresses its wakeup. Acknowledged revisions do not fire again after restart.

The model has no ledger tool. The host calls these methods after interpreting native agent events and authenticated channel receipts.
