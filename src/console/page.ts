export const page = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CC Bot 运行看板</title>
<link rel="stylesheet" href="/console.css">
<script src="/console.js" defer></script>
</head>
<body>
<main>
<header class="masthead">
<div><p class="eyebrow">CC BOT / OPERATOR</p><h1>运行看板</h1></div>
<p id="connection" class="tag" role="status">正在连接</p>
</header>
<section aria-labelledby="role-heading">
<h2 id="role-heading">会话角色</h2><div id="roles" class="grid"></div>
</section>
<div class="overview">
<section aria-labelledby="inbox-heading">
<h2 id="inbox-heading">收件箱</h2><div id="inbox" class="grid"></div>
</section>
<section aria-labelledby="receipt-heading">
<h2 id="receipt-heading">渠道回执</h2><ul id="receipts" class="records"></ul>
</section>
</div>
<section aria-labelledby="task-heading">
<h2 id="task-heading">近期任务</h2><ul id="tasks" class="records"></ul>
</section>
<section aria-labelledby="model-heading">
<h2 id="model-heading">近期模型请求与压缩</h2>
<p class="note">按同一次响应整理，仅列最近事件。供应商的未缓存输入、缓存和输出分开统计。</p>
<ul id="model-requests" class="records"></ul>
<h3 id="compaction-heading">上下文压缩</h3>
<p class="note">SDK 压缩事件记录压缩类型和前后用量，不提供实际触发阈值。</p>
<ul id="compactions" class="records" aria-labelledby="compaction-heading"></ul>
</section>
<section id="tracing" aria-labelledby="trace-heading" hidden>
<h2 id="trace-heading">消息处理分段</h2><p class="note">只合并同一链路的观测。不用排队时间代替模型等待，也不补算未记录的阶段。</p>
<ul id="traces" class="records"></ul>
</section>
<section id="trace-history" aria-labelledby="trace-history-heading" hidden>
<div class="section-head"><h2 id="trace-history-heading">单条消息链路</h2><button id="trace-close">关闭链路</button></div>
<p id="trace-status" role="status"></p><ul id="trace-events" class="records"></ul>
<button id="trace-earlier" hidden>读取更早阶段</button>
</section>
<section aria-labelledby="event-heading">
<div class="section-head"><h2 id="event-heading">事件与耗时</h2><button id="earlier" hidden>查看更早事件</button></div>
<ul id="events" class="records"></ul>
<div id="history-page" hidden role="region" aria-labelledby="history-heading">
<div class="section-head"><h3 id="history-heading">历史事件</h3><div><button id="history-close">关闭历史</button> <button id="history-next" hidden>下一页（更早）</button></div></div>
<p id="history-status" role="status"></p><ul id="history-events" class="records"></ul>
</div>
</section>
</main>
</body>
</html>`;

export const style = `
:root{
color-scheme:light dark;--bg:#f3f5f2;--surface:#fff;--ink:#182522;--muted:#526360;--line:#d7e1dc;
--accent:#006d59;--accent-bg:#e5f4ef;--bad:#9f2c3d;--bad-bg:#faecee;--pending:#86530a;--pending-bg:#fff1d6;
font-family:system-ui,-apple-system,BlinkMacSystemFont,"Microsoft YaHei",sans-serif;
}
@media(prefers-color-scheme:dark){:root{--bg:#111817;--surface:#18221f;--ink:#e7f0ec;--muted:#a5b9af;--line:#35443e;--accent:#7cdbbf;--accent-bg:#233e34;--bad:#ffb9c1;--bad-bg:#49252d;--pending:#ffd695;--pending-bg:#47391f}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);line-height:1.5}
main{width:min(1120px,100%);margin:auto;padding:36px 24px 64px}
.masthead,.section-head,.record{display:flex;justify-content:space-between;align-items:flex-start;gap:18px}
.masthead{border-bottom:1px solid var(--line);padding-bottom:22px;margin-bottom:28px}
.eyebrow{color:var(--accent);font:600 12px/1.5 ui-monospace,monospace;letter-spacing:.12em;margin:0 0 8px}
h1{font-size:36px;line-height:1.15;margin:0;letter-spacing:-.035em}
h2{font-size:17px;margin:0 0 12px}
h3{font-size:14px;margin:15px 0 8px}.note{color:var(--muted);font-size:13px;margin:-4px 0 10px}
section{margin:0 0 24px;min-width:0}
.grid,.overview{display:grid;gap:12px}
.grid{grid-template-columns:repeat(auto-fit,minmax(120px,1fr))}
.overview{grid-template-columns:minmax(210px,1fr) minmax(280px,2fr);gap:20px}
.card,.record,.empty{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.card{display:grid;gap:4px}
.card strong{font-size:19px}
small,.meta,.empty,#history-status{color:var(--muted)}
.records{list-style:none;display:grid;gap:8px;padding:0;margin:0}
.record strong,.meta{overflow-wrap:anywhere}
.record aside{flex-shrink:0;text-align:right}
.meta{font-size:13px;line-height:1.6}
.tag{display:inline-block;background:var(--accent-bg);color:var(--accent);font-weight:600;font-size:12px;padding:3px 8px;border-radius:5px;margin:0;white-space:nowrap}
.tag[data-tone="bad"]{background:var(--bad-bg);color:var(--bad)}
.tag[data-tone="pending"]{background:var(--pending-bg);color:var(--pending)}
button{font:inherit;background:var(--surface);color:var(--accent);border:1px solid var(--line);border-radius:7px;padding:4px 10px;cursor:pointer}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button:disabled{opacity:.65;cursor:default}
#history-status:empty{display:none}
#history-page{margin-top:18px}
@media(max-width:620px){main{padding:24px 14px 48px}.overview{grid-template-columns:1fr;gap:0}h1{font-size:29px}.record{gap:8px}.record aside{text-align:left;white-space:normal}}
`;

export const script = `
"use strict";
const $ = id => document.getElementById(id);
const map = (value, options) => Object.hasOwn(options, value) ? options[value] : value;
const roles = {router:"Router",control:"Control",work:"Work",review:"审核"};
const roleState = {idle:"空闲",running:"运行中",starting:"启动中",stopped:"已停止",paused:"已暂停",failed:"失败"};
const taskState = {queued:"已入队",running:"执行中",working:"执行中",reviewing:"待审",completed:"执行完成",closed:"已关闭",cancelled:"已取消",waiting:"待跟进",delivered:"已交付"};
const waitKind = {person:"等人协助",prerequisite:"等前置任务完成",time:"等到指定时间"};
const receiptKind = {reply:"回复",assistance:"协助",delivery:"交付"};
const receiptState = {prepared:"仅已登记",sent:"渠道确认发送",failed:"发送失败",unknown:"效果未确认"};
const eventState = {running:"运行中",completed:"已完成",failed:"失败",stopped:"已停止",unknown:"效果未确认"};
const eventCode = {worker_restart:"工作进程重启（worker_restart）",unfinished_at_resume:"续办时未找到结束记录（unfinished_at_resume）"};
const sources = {provider:"供应商",sdk:"SDK",host:"应用",estimated:"估算"};
const time = value => value ? new Date(value).toLocaleString("zh-CN", {hour12:false}) : "";
const count = n => n.toLocaleString("zh-CN");
function elapsed(ms) {
  const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
  return hours ? hours + "h" + (minutes % 60) + "m"
    : minutes ? minutes + "m" + (seconds % 60) + "s" : seconds ? seconds + "s" : ms + "ms";
}
const el = (tag, value, cls) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (value !== undefined) node.textContent = value;
  return node;
};
function status(label, kind) {
  const node = el("span", label, "tag");
  if (kind === "failed") node.dataset.tone = "bad";
  if (["prepared", "unknown", "waiting", "queued", "stopped"].includes(kind)) node.dataset.tone = "pending";
  return node;
}
function card(name, value, note) {
  const item = el("div", undefined, "card");
  item.append(el("small", name), el("strong", value));
  if (note) item.append(el("small", note));
  return item;
}
function row(label, details, badge) {
  const item = el("li", undefined, "record");
  const content = el("div");
  content.append(el("strong", label));
  if (details.length) content.append(el("div", details.join(" · "), "meta"));
  item.append(content);
  if (badge) {
    const side = el("aside");
    side.append(badge);
    item.append(side);
  }
  return item;
}
const tokens = usage => {
  if (!usage) return [];
  const fields = [["inputTokens", usage.source === "provider" ? "未缓存输入" : "输入"],["outputTokens","输出"],["cacheReadTokens","缓存读取"],["cacheWriteTokens","缓存写入"]];
  return fields.filter(([key]) => typeof usage[key] === "number")
    .map(([key, label]) => map(usage.source, sources) + label + " " + count(usage[key]) + " tokens");
};
const items = (id, rows, empty, tag = "li") => $(id).replaceChildren(...(rows.length ? rows : [el(tag, empty, "empty")]));
const duration = value => value ? map(value.source, sources) + " " + count(value.ms) + " ms" : "无记录";
const contextWindowDetails = window => window ? [
  "SDK 窗口估算 " + count(window.estimatedTokens) + " / " + count(window.maxTokens) + " tokens",
  !window.autoCompactEnabled ? "SDK 自动压缩关闭" : typeof window.thresholdTokens === "number"
    ? "SDK 自动压缩阈值 " + count(window.thresholdTokens) + " tokens" : "SDK 自动压缩阈值无记录"
] : [];
const channelOrigins = { live: "实时推送", history: "历史补拉" };
const traceStages = {"channel.received":"应用收件","channel.inbox":"消息落库","router.handoff":"收件箱交接","router.queue":"Router 实际出队",
  "router.resources":"应用准备 Router 资源",
  "control.handoff":"派给 Control","work.handoff":"派给 Work","work.recorded":"保存 Work 结果","role.start":"会话处理开始","role.complete":"会话处理结束",
  "peer.relay":"开始原生回传","peer.received":"确认原生回传","peer.complete":"回传会话结束",
  "model.request":"SDK 记录首个请求发出","model.response":"SDK 等待响应开始","model.first-content":"响应开始至首段",
  "model.end":"响应开始至流结束","model.tool-arguments":"工具参数首段至参数块结束",
  "channel.send":"准备发送","channel.ack":"接活确认回执","channel.reply":"回复回执",
  "channel.delivery":"结果送达回执","channel.assistance":"协助回执"};
function renderTiming({modelRequests, compactions, traces, hasHistory}) {
  items("model-requests", modelRequests.map(r => row("响应 " + r.requestId, [
    time(r.at), r.role && map(r.role, roles), r.taskId && "任务 " + r.taskId,
    "响应开始等待 " + duration(r.firstResponse),
    "开始至首段 " + duration(r.firstContent),
    r.streamState === "stopped" ? "流已中断" : r.streamState === "unknown" ? "流完成未确认" : "开始至流结束 " + duration(r.streamEnd),
    ...(r.toolArguments ?? []).map(tool => "工具参数首段至参数块结束 " + duration(tool.timing) + " （" + tool.callId + "）"),
    (r.streamState ? "供应商已观测输入 " : "供应商本次总输入 ")
      + (typeof r.providerTotalInputTokens === "number" ? count(r.providerTotalInputTokens) + " tokens" : "缺完整计数"),
    ...r.usageBySource.flatMap(tokens), !r.usageBySource.length && "用量无记录"
  ].filter(Boolean))), "暂无同请求观测");
  items("compactions", compactions.map(c => row(c.trigger === "auto" ? "SDK 自动压缩" : "SDK 手动压缩", [
    time(c.at), c.role && map(c.role, roles), c.taskId && "任务 " + c.taskId,
    "SDK 压缩前 " + count(c.beforeTokens) + " tokens",
    "SDK 压缩后 " + (typeof c.afterTokens === "number" ? count(c.afterTokens) + " tokens" : "无记录"),
    "压缩耗时 " + duration(c.timing),
    c.window && "窗口采样于 " + time(c.window.at), ...contextWindowDetails(c.window)
  ].filter(Boolean))), "暂无 SDK 压缩记录");
  $("tracing").hidden = !traces.length;
  items("traces", traces.map(trace => row("链路 " + trace.traceId, [
    typeof trace.confirmedAfterInboxMs === "number" && "入库至确认送达 " + count(trace.confirmedAfterInboxMs) + " ms",
    ...trace.stages.map(stage => [stage.kind === "model.end" && stage.state === "unknown" ? "流完成未确认" : map(stage.kind, traceStages),
      stage.channelOrigin && map(stage.channelOrigin, channelOrigins),
      stage.timing && duration(stage.timing), stage.state && map(stage.state, eventState)].filter(Boolean).join(" "))
  ].filter(Boolean), hasHistory && traceButton(trace.traceId))), "暂无同链路观测");
}
let etag = null, current = [], selectedHistory, selectedTrace;
function traceButton(id, label = "查看链路", reviewTitle) {
  const button = el("button", label);
  button.addEventListener("click", () => {
    selectedTrace = { id, events: [], reviews: reviewTitle !== undefined };
    $("trace-history").hidden = false;
    $("trace-events").replaceChildren();
    $("trace-history-heading").textContent = selectedTrace.reviews ? "审核记录 · " + reviewTitle : "单条消息链路 " + id;
    $("trace-close").textContent = selectedTrace.reviews ? "关闭审核记录" : "关闭链路";
    $("trace-earlier").textContent = selectedTrace.reviews ? "读取更早审核" : "读取更早阶段";
    $("trace-earlier").hidden = true;
    $("trace-history").scrollIntoView({ block: "nearest" });
    void loadTrace(selectedTrace);
  });
  return button;
}
async function loadTrace(view) {
  if (!view) return;
  $("trace-earlier").disabled = true;
  $("trace-status").textContent = "正在读取";
  try {
    const response = await fetch("/api/events?" + (view.reviews ? "reviewTask=" : "trace=") + encodeURIComponent(view.id) +
      (view.before ? "&before=" + encodeURIComponent(view.before) : ""));
    if (!response.ok) throw Error("Unavailable");
    const page = await response.json();
    if (selectedTrace !== view) return;
    view.events.push(...(view.reviews ? page.reviews : page.events));
    view.before = page.nextCursor;
    $("trace-earlier").hidden = !view.before;
    if (page.cursorUnavailable) {
      $("trace-status").textContent = "原分页位置已不在保留记录中，请重新打开详情。";
      return;
    }
    if (view.reviews) {
      $("trace-status").textContent = "此处只显示审核结果，不显示原因原文。";
      const rows = view.events.map(review => row(review.accepted ? "通过" : "打回",
        [time(review.at), "审核 " + review.id, review.workEventId && "Work 结果 " + review.workEventId].filter(Boolean)));
      items("trace-events", rows, "暂无审核记录");
      return;
    }
    const stored = view.events.find(event => event.kind === "channel.inbox");
    const sent = view.events.find(event => ["channel.reply", "channel.delivery"].includes(event.kind) && event.state === "completed");
    const elapsed = stored && sent ? Date.parse(sent.at) - Date.parse(stored.at) : undefined;
    $("trace-status").textContent = [elapsed >= 0 ? "入库至确认送达 " + count(elapsed) + " ms" : "",
      view.before ? "按需读取更早阶段" : "已显示保留的全部记录"].filter(Boolean).join(" · ");
    items("trace-events", view.events.slice().reverse().sort((a,b) => a.at.localeCompare(b.at)).map(e => eventRow(e, true)), "暂无可读记录");
  } catch {
    if (selectedTrace === view) $("trace-status").textContent = "暂时无法读取链路";
  } finally {
    if (selectedTrace === view) $("trace-earlier").disabled = false;
  }
}
$("trace-earlier").addEventListener("click", () => void loadTrace(selectedTrace));
$("trace-close").addEventListener("click", () => {
  selectedTrace = undefined;
  $("trace-history").hidden = true;
});
function eventRow(e, trace) {
    const details = [trace ? e.at : time(e.at), e.channelOrigin && map(e.channelOrigin, channelOrigins), e.role && map(e.role, roles), e.taskId && "任务 " + e.taskId, e.requestId && (e.kind.startsWith("model.") ? "响应 " : "请求 ") + e.requestId,
      e.callId && "调用 " + e.callId,
      e.sdkTaskId && "SDK 子任务 " + e.sdkTaskId + (e.sdkRunId ? " / 运行 " + e.sdkRunId : ""),
      typeof e.timingMs === "number" && (e.timingSource ? map(e.timingSource, sources) + " " : "") + count(e.timingMs) + " ms",
      e.compact && (e.compact.trigger === "auto" ? "自动压缩" : "手动压缩") + " " + count(e.compact.beforeTokens)
        + (typeof e.compact.afterTokens === "number" ? " → " + count(e.compact.afterTokens) : "") + " tokens",
      ...contextWindowDetails(e.contextWindow), e.code && map(e.code, eventCode), ...tokens(e.usage)].filter(Boolean);
    const title = e.kind === "model.end" && e.state === "unknown" ? e.label : map(e.kind, traceStages);
    const item = row(title === e.kind ? e.label : title, details,
      e.state ? status(map(e.state, eventState), e.state) : null);
    if (!trace && e.traceId && historyAvailable) item.append(traceButton(e.traceId));
    if (e.sharedRouterTraceId && historyAvailable) item.append(traceButton(e.sharedRouterTraceId, "查看同批首条链路"));
    return item;
}
let historyAvailable = false;
function render(value) {
  items("roles", value.roles.map(r => card(map(r.role, roles), map(r.status, roleState), time(r.since))), "暂无会话状态", "div");
  items("inbox", value.inbox ? [card("排队中", count(value.inbox.queued)), card("处理中", count(value.inbox.processing))] : [], "暂无队列信息", "div");
  items("tasks", value.tasks.map(t => {
    const state = t.waiting ? "waiting" : t.status;
    const breakpoint = state === "running" && t.interrupted;
    const item = row(t.title, [
      t.id, time(t.endedAt ?? t.updatedAt), t.waiting && map(t.waiting, waitKind),
      typeof t.elapsedMs === "number" && (t.status === "delivered" ? "建单至交付 " : "建单至关闭 ") + elapsed(t.elapsedMs)
    ].filter(Boolean), status(breakpoint ? "账本断点" : map(state, taskState), breakpoint ? "unknown" : state));
    if (value.hasReviews) item.append(traceButton(t.id, "查看审核记录", t.title));
    return item;
  }), "暂无任务");
  items("receipts", value.receipts.map(r => row(map(r.kind, receiptKind), [time(r.at), r.id].filter(Boolean), status(map(r.state, receiptState), r.state))), "暂无渠道回执");
  historyAvailable = value.hasHistory;
  renderTiming(value);
  current = value.events;
  $("earlier").hidden = !historyAvailable || !current.length;
  items("events", current.map(e => eventRow(e, false)), "暂无运行事件");
}
async function refresh() {
  try {
    const response = await fetch("/api/snapshot", {headers: etag ? {"If-None-Match":etag} : {}});
    if (response.status !== 304) {
      if (!response.ok) throw Error("Unavailable");
      render(await response.json());
      etag = response.headers.get("ETag");
    }
    $("connection").textContent = "在线";
    $("connection").dataset.tone = "";
  } catch {
    $("connection").textContent = "暂无法刷新";
    $("connection").dataset.tone = "bad";
  } finally {
    setTimeout(refresh, 2500);
  }
}
async function loadHistory(view, cursor) {
  $("history-next").disabled = true;
  $("history-status").textContent = "正在读取";
  try {
    const response = await fetch("/api/events?before=" + encodeURIComponent(cursor));
    if (!response.ok) throw Error("Unavailable");
    const page = await response.json();
    if (selectedHistory !== view) return;
    view.before = page.nextCursor;
    $("history-next").hidden = !view.before;
    if (page.cursorUnavailable) {
      $("history-status").textContent = "原分页位置已不在保留记录中，请从最新事件重新查看。";
      return;
    }
    $("history-status").textContent = view.before ? "" : "已到最早可读事件";
    items("history-events", page.events.map(e => eventRow(e, false)), "暂无更早事件");
  } catch {
    if (selectedHistory === view) $("history-status").textContent = "暂无法读取历史";
  } finally {
    if (selectedHistory === view) $("history-next").disabled = false;
  }
}
$("earlier").addEventListener("click", () => {
  const cursor = current.at(-1)?.id;
  if (!cursor) return;
  selectedHistory = { before: cursor };
  $("history-page").hidden = false;
  $("history-next").hidden = true;
  $("history-events").replaceChildren();
  $("history-page").scrollIntoView({ block: "nearest" });
  void loadHistory(selectedHistory, cursor);
});
$("history-next").addEventListener("click", () => {
  if (selectedHistory?.before) void loadHistory(selectedHistory, selectedHistory.before);
});
$("history-close").addEventListener("click", () => {
  selectedHistory = undefined;
  $("history-page").hidden = true;
  $("history-events").replaceChildren();
});
refresh();
`;
