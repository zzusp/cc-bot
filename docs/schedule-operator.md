# Business schedule operator

Run from the checkout or use `node dist/operators/schedules.js` after building. Set `CC_BOT_DATA_DIR` to the same directory as the running bot. The CLI uses `tasks.sqlite` in that directory, defaulting to `data/tasks.sqlite`.

```sh
node src/operators/schedules.ts list
node src/operators/schedules.ts create verify-release --at 2026-12-18T16:00:00+08:00 --instruction "Verify the release"
node src/operators/schedules.ts edit verify-release --at 2026-12-18T17:00:00+08:00 --instruction "Verify the latest release"
node src/operators/schedules.ts disable verify-release
node src/operators/schedules.ts enable verify-release
```

Each schedule is a one-time instruction for Router, enabled by default. Use `--task <id>` to associate an existing task, or `edit <id> --clear-task` to remove that association. Editing preserves fields left out of the command, including whether the schedule is enabled.

Commands return JSON. `list` shows both enabled and disabled schedules; `acknowledgedAt` means Router accepted that revision, not that the work finished. Changing an instruction, its due time, task association or enabled state creates a new revision. Re-enabling a past-due schedule makes the new revision eligible on the next ledger poll. Scheduling does not create a task or send a message.
