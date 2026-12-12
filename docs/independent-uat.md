# Independent UAT deployment

Keep the first rollout separate from any existing Bot. Use an approved UAT model identity and a dedicated test account or app for each channel you want to exercise. Connection settings live in the environment's secret store, not in this repository; do not mount another Bot's configuration or data. CC Bot uses its own SQLite files and needs no additional PostgreSQL or Redis instance.

## Start with a clean image

1. Build the reviewed commit and record the commit SHA and resulting image digest. Use that digest for the acceptance run. The repository's `Container smoke` check proves the image starts without providers or channels; it is not tenant acceptance.
2. Allocate a fresh persistent volume writable by the image's `node` account and mount it at `/opt/cc-bot/data`. Start with a single replica. Keep the original service unchanged.
3. For a local preview, set `CC_BOT_CONSOLE_HOST=127.0.0.1`. Keep any remotely exposed console on a private interface or behind an authenticated HTTPS endpoint. Set `CC_BOT_CONSOLE_TOKEN` when allowing access beyond loopback.
4. Set `CC_BOT_MODEL` and the official SDK provider variables through the runtime secret store. Run `npm run probe -- "Reply with CC Bot ready."` from the image before attaching a channel. Confirm the answer and the requested model in the provider’s request record. If the probe fails, check the SDK error category (for example `authentication_failed` or `rate_limit`). When the SDK reports `unknown`, verify the reason in the provider’s request record before enabling a channel.
5. Enable one test channel at a time. Use [Channel adapters](channels.md) for the exact DWS subscription or Feishu callback settings. Supply DWS executable and its independent account configuration only for DingTalk. Restrict a Feishu test app and the subscribed DingTalk conversations to their test audience.

For an [Anthropic Messages gateway](https://code.claude.com/docs/en/llm-gateway-protocol), set the base URL that serves the SDK's `POST /v1/messages`. Do not use a full `/v1/messages`, `/v1/chat/completions`, or `/v1/responses` URL as the base. An SDK `model_not_found` can mean the route itself returned 404. Check the route and model together in the gateway request record; neither an `unknown` error nor an empty reply proves the endpoint is compatible.

Text alone does not verify tools. Place a file containing a fixed, non-secret marker in the isolated workspace, then use the same probe to ask for the marker via native `Read`. Verify the returned marker, first and final stream events, tool result, selected model and usage in the authorized runtime and gateway records. Do not copy credentials or payloads to the report.

## Accept on the real route

- Send one status request with a known result in the same test conversation and one new task that requires Work. Observe Router take the message, dispatch the work, review the outcome and send back to the intended conversation. Capture channel message IDs, SDK session ID, task events and confirmed delivery status without including credentials or private message bodies.
- Send two related updates, restart while one is queued, and check that the queued record is processed once and already completed deliveries are not repeated. Check Work resumes using its original SDK session ID. If a send effect is still unknown, reconcile the existing effect before considering any replacement.
- Record a native [`compact_boundary` event](https://code.claude.com/docs/en/agent-sdk/typescript#sdkcompactboundarymessage) when foreground compaction occurs. Check that Router continues the open task with its latest decision and next action, still knows when to use Control and Work, and can read the current shared memory and one-line-per-contact index on demand. Restart and check the same SDK session continues. Do not infer provider trigger thresholds from a local estimate.
- Before switching any real conversation, record the current deployed digest and its volume, then rehearse a rollback on the dedicated UAT instance: stop the candidate, restore the previous compatible image without starting both readers, and confirm no delivered reply is repeated. If no compatible previous release exists, stop the candidate and leave its volume intact without attaching it to the old system.

The isolated image checks use synthetic responses and local transports. A live UAT result requires credentials for the specific provider and channel and the receipts above.

The SDK retains and resumes the compacted transcript; Host does not add a compaction scheduler or replay the original history. Its [idle compaction setting](https://code.claude.com/docs/en/env-vars) is off; native foreground compaction remains enabled. Stable role guidance and knowledge paths are supplied as SDK system instructions, not copied into each turn. The loopback regression drives actual SDK compaction with simulated provider usage and a scripted summary, so it verifies the boundary, context continuity, and native file reads, not a particular live provider's threshold or summary quality.
