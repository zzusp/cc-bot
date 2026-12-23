# Business schedule operator

Run from the checkout or use `node dist/operators/schedules.js` after building. Set `CC_BOT_DATA_DIR` to the same directory as the running bot. The CLI uses `tasks.sqlite` in that directory, defaulting to `data/tasks.sqlite`.

```sh
node src/operators/schedules.ts list
node src/operators/schedules.ts create verify-release --at 2026-12-18T16:00:00+08:00 --instruction "Verify the release"
node src/operators/schedules.ts edit verify-release --at 2026-12-18T17:00:00+08:00 --instruction "Verify the latest release"
node src/operators/schedules.ts disable verify-release
node src/operators/schedules.ts enable verify-release
```

Schedules are instructions for Router, enabled by default. A schedule can be one-time, fixed interval (elapsed time), or a five-field Cron expression (wall-clock time in an IANA timezone).

```sh
node src/operators/schedules.ts create every-two-hours --every 2h --instruction "Check unresolved work"
node src/operators/schedules.ts create weekly --cron "0 17 * * 5" --timezone Asia/Shanghai --instruction "Check release records; report only unresolved items"
node src/operators/schedules.ts create weekdays --cron "0 9,17 * * 1-5" --timezone Asia/Shanghai --instruction "Check pending requests"
node src/operators/schedules.ts edit weekly --cron "30 10 * * 1"
node src/operators/schedules.ts edit weekly --once --at 2026-12-25T10:00:00+08:00
```

The operator calculates the first occurrence when no explicit --at is given. For a recurring schedule --at sets the first occurrence. Cron defaults to the runtime timezone; an explicitly chosen zone is retained when edited. A fixed interval accepts minutes/hours/days/weeks (e.g. 90m). Edit with --once to return to a one-time schedule. Use `--task <id>` to associate an existing task, or `edit <id> --clear-task` to remove that association. Editing preserves fields left out of the command, including whether the schedule is enabled.

Commands return JSON. `list` shows both enabled and disabled schedules; `acknowledgedAt` means Router accepted that revision, not that the work finished. Changing an instruction, its due time, task association or enabled state creates a new revision. Re-enabling a past-due schedule makes the new revision eligible on the next ledger poll. For recurring plans, each occurrence has a distinct revision. Router acceptance atomically records the actual acknowledgement and advances the next time; it does not claim task completion. After downtime, the pending occurrence can run once, and the next time resumes the original cadence after the current time. A suspended occurrence is recorded separately and does not disable future recurrence. Existing one-time schedules retain their behavior. Scheduling does not create a task or send a message.
