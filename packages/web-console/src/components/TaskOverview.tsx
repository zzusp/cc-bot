import type { Task, TaskFollowUpPlan } from '../api';
import { dateTime } from '../hooks';
import { taskDurationText } from '../task-duration';
import { taskPresentation, TaskLifecycleStatus } from './TaskState';
import { workRoleLabels } from './WorkOrigin';


const followUpBeijingTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

export function TaskFollowUpTime({ plan, compact = false }: { plan?: TaskFollowUpPlan; compact?: boolean }) {
  const at = plan?.expectedAt;
  const timestamp = at ? Date.parse(at) : NaN;
  if (!at || !Number.isFinite(timestamp)) return <>未记录</>;
  const part = Object.fromEntries(followUpBeijingTime.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  const text = `${part.year}/${part.month}/${part.day} ${part.hour}:${part.minute}:${part.second}`;
  return <><time dateTime={at}>{compact ? dateTime(at) : text}</time>{plan?.estimated ? '（预计）' : ''}{timestamp <= Date.now() ? '（已到）' : ''}</>;
}

/** Read-only inspector: duration values are supplied by the task API. */
export function TaskInformationCard({ task }: { task: Task }) {
  const presentation = taskPresentation(task);
  const checkPlan = task.pendingFollowUp ? task.followUpPlan : undefined;
  const notice=task.milestone;
  const waiting=notice?.waitForDelivery && notice.state!=='delivered' && notice.state!=='not-reached' && task.controlState==='active';
  return <section className="detail-section task-summary-card" aria-label="任务信息">
    <div className="task-summary-status"><TaskLifecycleStatus presentation={presentation} showIcon /></div>
    <h2 className="task-info-title">{task.title || '未命名任务'}</h2>
    <dl className="task-duration-grid">
      <div><dt>总时长</dt><dd>{taskDurationText(task.durations?.total, task.durations?.observedAt, 0)}</dd></div>
      <div><dt>执行时长</dt><dd>{taskDurationText(task.durations?.execution, task.durations?.observedAt, 0)}</dd></div>
    </dl>
    <dl className="task-facts">
      {task.work && <div><dt>协作角色</dt><dd>{workRoleLabels[task.work.role]}{task.work.reportsFinal ? ' · 汇报最终结果' : ''}</dd></div>}
      <div><dt>创建时间</dt><dd><time dateTime={task.createdAt}>{dateTime(task.createdAt)}</time></dd></div>
      <div><dt>最近更新</dt><dd><time dateTime={task.updatedAt}>{dateTime(task.updatedAt)}</time></dd></div>
      <div><dt>预计完成</dt><dd><time dateTime={task.expectedAt}>{dateTime(task.expectedAt)}</time></dd></div>
      <div><dt>下次汇报</dt><dd><time dateTime={task.checkInAt}>{dateTime(task.checkInAt)}</time></dd></div>
      <div><dt>检查时间</dt><dd><TaskFollowUpTime plan={checkPlan} compact /></dd></div>
      {notice && <div><dt>阶段通知</dt><dd>{waiting ? '等待通知送达' : notice.state === 'delivered' ? '已送达' : notice.state === 'not-reached' ? '未触发' : notice.state === 'failed' ? '发送失败' : notice.state === 'superseded' ? '通知已失效' : '送达未确认'}</dd></div>}
      {notice?.text && notice.state !== 'delivered' && <div><dt>阶段结果</dt><dd>{notice.text}</dd></div>}
      {waiting && <div><dt>后续步骤</dt><dd>通知送达后继续</dd></div>}
      {presentation.state === 'finished' && <div><dt>完成方式</dt><dd>{task.state === 'delivered' ? '已交付' : '已关闭'}</dd></div>}
      {presentation.state === 'finished' && task.state !== 'delivered' && <div><dt>关闭原因</dt><dd>{task.closeReason || '未记录'}</dd></div>}
    </dl>
  </section>;
}
