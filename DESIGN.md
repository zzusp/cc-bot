# Web console design

## Router conversation

Keep the shared left navigation and a single reading canvas. In light mode the record surface is pure white with rounded framing and neutral-gray incoming messages; honor the existing app theme in dark mode. Use the shared header and search controller, with search in the header and workspace actions still reachable in navigation. Open directly on recorded messages: no second heading, channel tabs, extra cards, or secondary rail. The existing execution renderer owns ordering, source labels, record search, older history, loading and access/error states; appearance must not invent message or delivery data. Other routes retain their current layout.
