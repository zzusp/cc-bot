# CC Bot

CC Bot uses the official Claude Agent SDK for its conversation and tool runtime. Router decides, Control gathers facts and applies task operations, Work executes, and temporary Review verifies results.

## Development

Use Node.js 24. Install with `npm ci`, then run `npm run check`, `npm test`, and `npm run build`.

To probe an authorized Claude connection, set the official SDK provider environment (for example, `ANTHROPIC_API_KEY`) outside the checkout and run:

```sh
npm run probe -- "Reply with CC Bot ready."
```

Set `CC_BOT_MODEL` to select a model and `CC_BOT_DATA_DIR` to locate the instance's SDK state. The default data directory is `data/`; it is ignored by Git. The runtime does not load personal or project settings by default, add MCP tools, or auto-approve shell and write tools. Run it under an appropriate OS account; a working directory alone is not a security sandbox.

This initial milestone exposes the SDK session API and a developer probe. Channel delivery, role handoff, and the task ledger are not yet connected.
