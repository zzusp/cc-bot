import type { Message } from './api';
import { toolState, transcriptItems, type TranscriptItem } from './execution-items.ts';

export type ExecutionTurn = {
  kind: 'turn'; id: string; rows: TranscriptItem[]; complete: boolean;
  durationMs?: number; toolCount?: number;
};
export type ExecutionTurnRow = ExecutionTurn | { kind: 'standalone'; row: TranscriptItem };

const standalone = (message: Message) => ['task-result', 'router-reply', 'compaction', 'context-summary', 'run-boundary', 'router-packet-boundary', 'peer-handoff', 'reply-revision'].includes(message.kind || '');
const interruption = (message: Message) => message.role === 'assistant' && ['error', 'failed', 'aborted', 'length'].includes(message.status || '');
const assistantText = (message: Message) => message.role === 'assistant' && (message.kind === 'message' || !message.kind);
const ordinaryAnswer = (message: Message) => assistantText(message) && !message.transient && message.status === 'stop';
const settledToolStates = new Set(['completed', 'complete', 'done', 'succeeded', 'error', 'failed', 'cancelled', 'canceled', 'aborted', 'not-executed']);

export function executionTurns(messages: Message[], earlierNotLoaded = false, toolsOnly = false): ExecutionTurnRow[] {
  const items = transcriptItems(messages);
  const sessionOf = (message?: Message) => message?.nativeSessionId ?? message?.source?.sessionId;
  const output: ExecutionTurnRow[] = [];
  let rows: TranscriptItem[] = [];
  let anchor: Message | undefined, anchored = false;
  const flush = (complete = false, end?: Message) => {
    if (rows.length) {
      const first = rows[0], id = anchor?.id ?? (first.kind === 'message' ? first.message.id : first.id);
      const tools = rows.filter(row => row.kind === 'tool' && row.call).length;
      // Two native timestamps delimit wall time. Never add tool durations or
      // substitute one SDK model turn for several tool/model iterations.
      const from = Date.parse(anchor?.createdAt || ''), to = Date.parse(end?.createdAt || '');
      const durationMs = anchored && complete && sessionOf(anchor) && sessionOf(end) === sessionOf(anchor)
        && Number.isFinite(from) && Number.isFinite(to) && to >= from ? to - from : undefined;
      output.push({kind:'turn', id, rows, complete,
        ...(anchored || !earlierNotLoaded ? {toolCount:tools} : {}),
        ...(durationMs !== undefined ? {durationMs} : {})});
    }
    rows = [];
  };
  // A conversation keeps normal messages in the timeline. Only tool runs fold;
  // their raw rows still share the execution reader's disclosure.
  if (toolsOnly) {
    const rowSession = (row: TranscriptItem) => sessionOf(row.kind === 'tool' ? row.call || row.results[0] : row.message);
    const flushTools = (end?: Message) => {
      if (!rows.length) return;
      const complete = rows.every(row => row.kind === 'tool' && settledToolStates.has(toolState(row)));
      // Only use a measured turn boundary when the tool run and both messages
      // belong to the same session. Outputs without a visible input stay visible.
      if (!rows.some(row => row.kind === 'tool' && row.call)) {
        for (const row of rows) output.push({kind:'standalone', row});
        rows = [];
        return;
      }
      const sameSession = !!sessionOf(anchor) && rows.every(row => rowSession(row) === sessionOf(anchor));
      flush(complete, sameSession && end?.role === 'assistant' && !end.transient ? end : undefined);
    };
    for (const row of items) {
      if (row.kind === 'message') {
        flushTools(row.message);
        output.push({kind:'standalone', row});
        anchor = row.message;
        anchored = anchor.role === 'user';
      } else {
        const last = rows.at(-1);
        if (last && rowSession(last) !== rowSession(row)) { flushTools(); anchor = undefined; anchored = false; }
        rows.push(row);
      }
    }
    flushTools();
    return output;
  }
  for (let i = 0; i < items.length; i++) {
    const row = items[i];
    if (row.kind === 'message') {
      const {message} = row;
      if (message.kind === 'router-packet-boundary') {
        flush();
        anchor = message;
        anchored = true;
        continue;
      }
      const boundary = standalone(message);
      const final = ordinaryAnswer(message) && (i === items.length - 1
        || items[i+1].kind === 'message' && ((items[i+1] as { message: Message }).message.role === 'user' || standalone((items[i+1] as { message: Message }).message)));
      const aborted = interruption(message) && message.kind !== 'thinking';
      if (boundary || final || aborted || message.role === 'user') {
        flush((boundary && ['task-result', 'router-reply'].includes(message.kind || '')) || final, message);
        output.push({kind:'standalone', row});
        // Compaction and interruptions split process folds without counting
        // a partial suffix as a complete turn.
        anchor = message; anchored = message.role === 'user'
          || ['task-result', 'router-reply', 'reply-revision'].includes(message.kind || '');
        continue;
      }
      if (assistantText(message)) {
        // A visible model message is a timeline entry, even between tools.
        // Close a settled tool group without treating narration as a final answer.
        flush(rows.every(row => row.kind !== 'tool' || settledToolStates.has(toolState(row))));
        output.push({kind:'standalone', row});
        anchor = undefined;
        anchored = false;
        continue;
      }
    }
    rows.push(row);
    // A successful Router StructuredOutput receipt may end the turn without assistant text.
    if (row.kind === 'tool') {
      const completion = row.results.at(-1);
      if (completion?.nativeTool && completion.toolName === 'StructuredOutput' && completion.isError === false) {
        flush(true, completion);
        anchor = undefined;
        anchored = false;
      }
    }
  }
  flush();
  return output;
}
