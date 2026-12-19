# Web console design

## Shared workspace

Authenticated pages use one quiet light shell: pale gray navigation, neutral rounded selection, an upward account menu and a white rounded content canvas. Forms, filters, tables and task details keep their existing controls and scroll ownership. Task details use the same page-header search as Router and separate floating information cards on the white canvas; narrow screens show a scrollable card stack above the transcript. Share the quiet expandable tool trace across execution readers, with raw visible records in one panel; settings and sign-in use the same surface palette without changing their workflows. Dark mode retains the existing theme.

## Router conversation

Keep the shared left navigation and a single reading canvas. In light mode the record surface is pure white with rounded framing and neutral-gray incoming messages; honor the existing app theme in dark mode. Use the shared header and search controller, with search in the header and workspace actions still reachable in navigation. Open directly on recorded messages: no second heading, channel tabs, or full-height secondary rail. The shared, collapsible context window floats in the right margin on wide screens and folds above the records on narrow screens. Keep origin and time on one line beneath their bubble, and show the recorded elapsed time in the turn summary, with tool names available inside the disclosure. The Router account row opens an upward menu for the existing workspace actions. The existing execution renderer owns ordering, source labels, record search, older history, loading and access/error states; appearance must not invent message or delivery data.
