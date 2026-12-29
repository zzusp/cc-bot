import {BoardSelect} from './components/BoardSelect';
import {ReadErrorScope, ReadErrorOutlet, ReadErrorVisibility} from './components/ReadErrors';
import { useEffect, useLayoutEffect, useId, useRef, useState, type FormEvent, type Ref } from 'react';
import { RiChat3Line, RiGroupLine, RiArrowRightLine, RiGlobalLine, RiAddLine, RiCloseLine, RiCheckboxCircleFill, RiErrorWarningLine, RiQuestionLine, RiRefreshLine } from '@remixicon/react';
import { api, ApiError, type Channel, type ChannelSettings, type Conversation, type CurrentWebConversation, type DingtalkChannelCreated, type DingtalkChannelDetail, type DingtalkChannelEdit, type DingtalkChannelInput, type DingtalkChannelUpdated, type Message } from './api';
import { useResource } from './hooks';
import { useChannelMessages } from './useChannelMessages';
import { channelHealthPresentation, channelRecoveryError } from './channel-health';
import { channelPath } from './channel-url';
import { ingressAction, ingressMenuDescription, ingressUnavailable, validChannelIngress } from './channel-ingress';
import { validChannelCreated, channelApplicationText } from './channel-response';
import { ChannelRemovalDialog, type ChannelRemovalRequest } from './components/ChannelRemovalDialog';
import { ChannelIngressDialog, type ChannelIngressRequest } from './components/ChannelIngressDialog';
import { ActionNotification, type ActionFeedback } from './components/ActionNotification';
import { ActionMenu } from './components/ActionMenu';
import { CustomChannelForm } from './components/CustomChannelForm';
import { ConversationFrame } from './components/ConversationFrame';
import { ConversationMessages } from './components/ConversationMessages';
import { ConversationRenameDialog } from './components/ConversationRenameDialog';
import { Badge, Button, EmptyState, IconButton } from './components/BoardPrimitives';
import { Loading, Notice, Search, Status } from './components/Shared';

const conversationType = (type?: string | null) => type === 'chat-room' ? '群聊' : type === 'chat' ? '单聊' : '会话类型未记录';
const channelTypeLabel = (item: Channel) => item.type === 'dingtalk-dws' ? `钉钉${item.conversationType ? ` · ${conversationType(item.conversationType)}` : ''}` : item.type === 'feishu' ? '飞书' : item.type === 'web-console' ? 'Web 对话' : item.type;

const emptyChannel = (): DingtalkChannelInput => ({ channelId: '', conversationType: 'chat-room', targetKind: 'id', target: '', name: '', writesAuthorized: false });
type FieldErrors = Partial<Record<keyof DingtalkChannelInput, string>>;

type PendingSave = { channelId: string; edit?: DingtalkChannelEdit; create?: DingtalkChannelInput };

const validDetail = (value: DingtalkChannelDetail, channelId: string) => value?.channelId === channelId &&
  typeof value.version === 'string' && /^[a-f0-9]{64}$/.test(value.version) && typeof value.name === 'string' &&
  ['chat', 'chat-room'].includes(value.conversationType) && ['id', 'name'].includes(value.targetKind) && typeof value.target === 'string' && typeof value.writesAuthorized === 'boolean';
const detailDraft = (value: DingtalkChannelDetail): DingtalkChannelInput => ({ channelId: value.channelId, name: value.name,
  conversationType: value.conversationType, targetKind: value.targetKind, target: value.target, writesAuthorized: value.writesAuthorized });
const sameFields = (value: DingtalkChannelDetail, fields: DingtalkChannelEdit) => value.name === fields.name &&
  value.conversationType === fields.conversationType && value.targetKind === fields.targetKind && value.target === fields.target && value.writesAuthorized === fields.writesAuthorized;

type ChannelMenuAction = Parameters<typeof ActionMenu>[0]["actions"][number];

function ChannelConfiguration({ conversations, onSaved, channelId, onDelete, onIngress, ingressPending, channelStatus, addTriggerRef, managed, fallbackAction }: { conversations?: Conversation[]; onSaved: () => void; channelId?: string; onDelete?: (trigger: HTMLButtonElement | null) => void; onIngress?: (trigger: HTMLButtonElement | null) => void; ingressPending?: boolean; channelStatus?: Channel; addTriggerRef?: Ref<HTMLButtonElement>; managed?: boolean; fallbackAction?: ChannelMenuAction }) {
  const editing = channelId !== undefined;
  const statusNote = channelStatus ? channelCardState(channelStatus).note : '';
  const [open, setOpen] = useState(false);
  const plugins = useResource<ChannelSettings>(editing ? null : '/settings/channels');
  const [type, setType] = useState(''), [customBusy, setCustomBusy] = useState(false);
  const feishu = editing ? channelStatus?.type === 'feishu' : type === 'feishu';
  const provider = feishu ? 'feishu' : 'dingtalk-dws';
  const detailPath = (id: string) => feishu ? '/channels/feishu/' + encodeURIComponent(id) : channelPath(id, true);
  const unavailable = !editing && feishu && !plugins.data?.feishuAvailable;
  const receiveOnlyCreate = !editing && (feishu || plugins.data?.dingtalkReceiveOnlyCreate === true);
  const dingtalkCreateUnavailable = !editing && !feishu && plugins.data?.dingtalkReceiveOnlyCreate === false;
  const addablePlugins = plugins.data?.items.filter(item => item.type !== 'web-console' && item.type !== 'feishu' && item.type !== 'dingtalk-dws');
  const selectedPlugin = addablePlugins?.find(item => item.type === type);
  const showingForm = editing || feishu || type === 'dingtalk-dws';
  const [draft, setDraft] = useState(() => ({ ...emptyChannel(), channelId: channelId ?? '' }));
  const pendingRooms = conversations?.filter(room => room.pendingSubscription && room.feishuChatId) ?? [];
  const direct = feishu && draft.conversationType === 'chat';
  const finding = feishu && !editing && draft.targetKind === 'name';
  const [groups, setGroups] = useState<{id:string; name:string; bound:boolean}[] | null>(null);
  const [loadedDetail, setLoadedDetail] = useState<DingtalkChannelDetail | null>(null);
  const version = loadedDetail?.version ?? null;
  const managedOutbound = managed && loadedDetail?.writesEditable !== true;
  const targetEdited = editing && loadedDetail !== null && (draft.conversationType !== loadedDetail.conversationType || draft.targetKind !== loadedDetail.targetKind || draft.target.trim() !== loadedDetail.target);
  const [stale, setStale] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState<'loading' | 'saving' | 'checking' | 'searching' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [feedback, setFeedback] = useState('');
  const [saved, setSaved] = useState(false);
  const [unknownSave, setUnknownSave] = useState<PendingSave | null>(null);
  const dialog = useRef<HTMLDialogElement>(null), form = useRef<HTMLFormElement>(null);
  const typeSelect = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null), returnFocusPending = useRef(false);
  const live = useRef(true), writing = useRef(false), composing = useRef(false);
  const prefix = useId();
  const locked = unavailable || dingtalkCreateUnavailable || !!busy || saved || !!unknownSave || stale || (editing && !version);
  const title = editing ? feishu ? '编辑飞书渠道' : '编辑钉钉渠道' : '添加渠道';
  const targetLabel = feishu ? draft.targetKind === 'id' ? direct && draft.target.startsWith('ou_') ? '飞书联系人 Open ID' : '飞书会话 ID' : draft.conversationType === 'chat-room' ? '群名称' : '联系人姓名' : `${draft.conversationType === 'chat-room' ? '群' : '用户'}${draft.targetKind === 'id' ? ' ID' : '名称'}`;
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const restoreTriggerFocus = () => {
    if (!returnFocusPending.current) return;
    returnFocusPending.current = false;
    // The menu item is removed before the dialog opens. Restore its durable
    // trigger explicitly instead of depending on the browser's remembered node.
    const trigger = returnFocus.current;
    if (trigger?.isConnected && !trigger.disabled && !document.querySelector('dialog[open]')) trigger.focus({ preventScroll: true });
  };
  const openDialog = (trigger: HTMLButtonElement | null) => {
    returnFocus.current = trigger;
    returnFocusPending.current = true;
    setOpen(true);
    if (editing && !version) void load();
  };
  useLayoutEffect(() => {
    const element = dialog.current;
    if (open && !element?.open) {
      element?.showModal();
      if (!editing) typeSelect.current?.focus();
    }
    else if (!open && element?.open) { element.close(); restoreTriggerFocus(); }
  }, [open]);
  const field = (key: keyof DingtalkChannelInput) => ({
    id: `${prefix}-${key}`, name: key, 'aria-invalid': !!errors[key] || undefined,
    'aria-describedby': [key === 'writesAuthorized' ? `${prefix}-${key}-help` : '', errors[key] ? `${prefix}-${key}-error` : ''].filter(Boolean).join(' ') || undefined,
  });
  const edit = (key: 'channelId' | 'target' | 'name', value: string) => {
    if (key === 'target') { setGroups(null); setError(null); }
    setDraft(previous => ({ ...previous, [key]: value, ...(key === 'target' ? {writesAuthorized: false} : {}) }));
    setErrors(previous => ({ ...previous, [key]: undefined }));
  };
  const load = async () => {
    if (!channelId || writing.current || unknownSave) return;
    writing.current = true; setBusy('loading'); setError(null);
    try {
      const result = await api<DingtalkChannelDetail>(detailPath(channelId));
      if (!live.current) return;
      if (!validDetail(result, channelId)) throw new ApiError(502, 'INVALID_RESPONSE');
      setDraft(detailDraft(result)); setLoadedDetail(result); setStale(false); setSaved(false);
      setErrors({}); setFeedback('');
    } catch (cause) { if (live.current) setError(cause); }
    finally { writing.current = false; if (live.current) setBusy(null); }
  };
  const verify = async (pending: PendingSave) => {
    setBusy('checking'); setError(null);
    try {
      if (pending.edit) {
        const result = await api<DingtalkChannelDetail>(detailPath(pending.channelId));
        if (!live.current) return;
        if (!validDetail(result, pending.channelId)) throw new ApiError(502, 'INVALID_RESPONSE');
        if (result.version !== pending.edit.expectedVersion && sameFields(result, pending.edit)) {
          setFeedback('只读核对确认当前保存配置与本次字段一致，版本已更新。实际应用与连接状态请查看渠道列表。');
          setLoadedDetail(result); setDraft(detailDraft(result)); setSaved(true); setUnknownSave(null);
        } else setFeedback(result.version === pending.edit.expectedVersion
          ? '保存版本未变化，仍不能确认本次保存结果。原草稿保持锁定，请继续只读核对，不要重复保存。'
          : '当前保存版本或字段与本次请求不一致，保存结果仍未知。原草稿保持锁定，请继续只读核对，不要重复保存。');
      } else if (pending.create && receiveOnlyCreate) {
        const result = await api<DingtalkChannelDetail>(detailPath(pending.channelId));
        if (!live.current) return;
        if (!validDetail(result, pending.channelId)) throw new ApiError(502, 'INVALID_RESPONSE');
        if (sameFields(result, {...pending.create, name: pending.create.name ?? '', writesAuthorized: pending.create.writesAuthorized === true, expectedVersion: result.version})) {
          setFeedback('已核对保存的渠道配置。连接情况以渠道卡片显示为准。');
          setSaved(true); setUnknownSave(null);
        } else setFeedback('已有渠道的配置与原草稿不同，没有确认本次保存。请核对渠道配置。');
      } else {
        // 旧服务的新增摘要不含账号/目标；同 ID 存在不能证明本次写入全部字段。
        const result = await api<{ items: Channel[] }>('/channels');
        if (!live.current) return;
        const found = result.items.find(item => item.channelId === pending.channelId);
        setFeedback(found
          ? `已找到渠道标识「${pending.channelId}」的配置。安全摘要不含账号和目标，无法确认本次写入；请核对渠道列表，不要重复保存。`
          : `暂未找到渠道标识「${pending.channelId}」的配置，保存结果仍未知。保留原字段，请稍后再次核对，不要重复保存。`);
      }
      onSaved();
    } catch (cause) {
      if (live.current) { setError(cause); setFeedback('暂时无法核对，保存结果仍未知。保留原字段，请稍后只读核对，不要重复保存。'); }
    } finally { if (live.current) setBusy(null); }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (writing.current || locked || composing.current) return;
    const body: DingtalkChannelInput = { ...draft, channelId: draft.channelId.trim(), target: draft.target.trim(),
      name: draft.name?.trim() || undefined };
    if (finding) {
      setGroups(null); setError(null); setFeedback('');
      if (!body.target || body.target.length > 128) { setErrors({target:direct ? '请输入不超过 128 个字符的姓名。' : '请输入不超过 128 个字符的群名。'}); return; }
      setErrors({}); setBusy('searching'); writing.current = true;
      try {
        const result = await api<{items: NonNullable<typeof groups>}>(direct ? '/channels/feishu/people' : '/channels/feishu/groups', {method:'POST', body:{query:body.target}});
        if (live.current) setGroups(result.items);
      } catch (cause) { if (live.current) setError(cause); }
      finally { writing.current = false; if (live.current) setBusy(null); }
      return;
    }
    if (feishu && !editing) body.channelId = 'feishu-' + body.target;
    const invalid: FieldErrors = {};
    const contactName = direct && groups?.find(person => person.id === body.target)?.name;
    if (feishu && !editing && ((!contactName && !/^oc_[a-zA-Z0-9_-]+$/.test(body.target)) || body.channelId.length > 128))
      invalid.target = direct ? '请按姓名查询并选择联系人，或填写 oc_ 开头的私聊会话 ID。' : '请填写 oc_ 开头的飞书会话 ID。';
    if (feishu && (body.name?.length ?? 0) > 80) invalid.name = '显示名称最多 80 个字符。';
    if (!feishu && (!body.channelId || (!managed && body.channelId.length > 128) || body.channelId.includes(String.fromCharCode(0)))) invalid.channelId = '请输入不超过 128 个字符的渠道标识，不含空字符。';
    if (!body.target || body.target.includes(String.fromCharCode(0))) invalid.target = `请输入${targetLabel}，不含空字符。`;
    if (body.name?.includes(String.fromCharCode(0))) invalid.name = '显示名称不能包含空字符。';
    setErrors(invalid); setError(null); setFeedback('');
    const first = Object.keys(invalid)[0];
    if (first) { (form.current?.elements.namedItem(first) as HTMLElement | null)?.focus(); return; }
    const patch: DingtalkChannelEdit | undefined = editing ? { expectedVersion: version!, name: body.name ?? '',
      conversationType: body.conversationType, targetKind: body.targetKind, target: body.target, writesAuthorized: body.writesAuthorized === true } : undefined;
    writing.current = true; setBusy('saving');
    try {
      if (patch) {
        const result = await api<DingtalkChannelUpdated>(detailPath(channelId!), { method: 'PATCH', body: patch });
        if (!live.current) return;
        if (result.ok !== true || typeof result.changed !== 'boolean' || typeof result.restartRequired !== 'boolean' || typeof result.liveApplied !== 'boolean' ||
          result.channel?.channelId !== channelId || result.channel.type !== provider || !validDetail(result.detail, channelId!) ||
          result.channel.savedVersion !== result.detail.version || (result.channel.runningVersion !== null && !/^[a-f0-9]{64}$/.test(result.channel.runningVersion ?? '')) ||
          result.channel.restartRequired !== result.restartRequired || result.channel.liveApplied !== result.liveApplied || !sameFields(result.detail, patch)) throw new ApiError(502, 'INVALID_RESPONSE');
        setDraft(detailDraft(result.detail)); setLoadedDetail(result.detail);
        setFeedback(`${result.changed ? '配置已保存' : '配置未变化'}。${channelApplicationText(result)}`);
      } else {
        const result = await api<DingtalkChannelCreated>(feishu ? '/channels/feishu' : '/channels/dingtalk', { method: 'POST', body:feishu ? {...body,channelId:undefined,contactName} : body });
        if (!live.current) return;
        if (feishu) {
          const detail = (result as DingtalkChannelCreated & {detail?: DingtalkChannelDetail}).detail;
          if (!detail?.channelId || detail.target !== body.target) throw new ApiError(502, 'INVALID_RESPONSE');
          body.channelId = detail.channelId;
        }
        if (!validChannelCreated(result, body.channelId, provider)) throw new ApiError(502, 'INVALID_RESPONSE');
        setFeedback(feishu && !result.changed ? '该会话已收录，保留原有外发授权。' : `渠道「${body.name || body.channelId}」已保存。${receiveOnlyCreate ? '仅接收消息，连接情况以渠道卡片为准。' : channelApplicationText(result)}`);
      }
      setSaved(true); onSaved();
    } catch (cause) {
      if (!live.current) return;
      if (cause instanceof ApiError && ['FEISHU_VERSION_CONFLICT','DINGTALK_CHANNEL_VERSION_CONFLICT'].includes(cause.code)) {
        setStale(true); setError(cause); setFeedback('原草稿已保留。重新加载会用最新保存配置替换草稿；未重新加载前不能再次保存。');
      } else if (cause instanceof ApiError && cause.code === 'DINGTALK_CHANNEL_EXISTS') {
        setErrors({ channelId: '该渠道标识已存在，请换一个；未覆盖已有配置。' });
        setError(cause);
      } else if (cause instanceof ApiError && ([400, 401, 403, 404, 409, 413, 429].includes(cause.status) || ['DINGTALK_CHANNEL_CREATE_UNAVAILABLE', 'CC_CONSOLE_CAPABILITY_UNAVAILABLE', 'DINGTALK_CHANNEL_STORE_UNAVAILABLE', 'CHANNEL_CONFIGURATION_UNAVAILABLE', 'DINGTALK_CLI_UNAVAILABLE', 'DINGTALK_PROFILE_LOOKUP_FAILED', 'DINGTALK_PROFILE_RESPONSE_INVALID', 'DINGTALK_QUERY_INVALID_JSON', 'DINGTALK_QUERY_INCOMPLETE', 'DINGTALK_QUERY_FAILED'].includes(cause.code))) setError(cause);
      else {
        const pending = { channelId: body.channelId, edit: patch, create: patch ? undefined : body };
        setUnknownSave(pending); setFeedback('保存结果未知，正在只读核对原请求；不会重复提交。');
        await verify(pending);
      }
    } finally { writing.current = false; if (live.current) setBusy(null); }
  };
  const check = async () => {
    if (writing.current || !unknownSave) return;
    writing.current = true;
    try { await verify(unknownSave); } finally { writing.current = false; }
  };
  const reset = () => { setGroups(null); setDraft(emptyChannel()); setErrors({}); setError(null); setFeedback(''); setSaved(false); setUnknownSave(null); };
  return <>
    {editing ? <ActionMenu label={`渠道操作：${channelId}`} actions={[{ label: '编辑配置', onSelect: openDialog, disabled: !managed && channelStatus?.configurationSource === 'runtime' },
      ...(onIngress && channelStatus ? [{ label: ingressPending ? '核对接收状态' : ingressAction(channelStatus), onSelect: onIngress, disabled: !ingressPending && !!ingressUnavailable(channelStatus), description: managed ? undefined : ingressPending ? '上次操作结果未确认，只读核对后才能继续。' : ingressMenuDescription(channelStatus) }] : []),
      ...(fallbackAction ? [fallbackAction] : []),
      ...(onDelete || managed ? [{ label: '删除渠道', onSelect: onDelete ?? (() => {}), danger: true, disabled: feishu ? !onDelete : managed || channelStatus?.configurationSource === 'runtime' }] : [])]} />
      : <button ref={addTriggerRef} type="button" className="channel-card channel-card--add" aria-haspopup="dialog" onClick={event => {
          if (saved) { reset(); setType(''); }
          openDialog(event.currentTarget);
        }}>
          <span className="channel-symbol" aria-hidden="true"><RiAddLine size={21} /></span><span>添加渠道</span>
        </button>}
    {pendingRooms.length > 0 && <section className="feishu-pending">
      <div className="section-heading"><div><h2>飞书 · 待收录渠道 <span>{pendingRooms.length}</span></h2>
        <p>点击会话查看历史。收录前仅记录消息，不触发任务或回复。</p></div></div>
      <div className="conversation-list">{pendingRooms.map(room =>
        <div key={room.id} className="conversation-row">
          <span className="conversation-symbol">{room.type === 'chat-room' ? <RiGroupLine size={21}/> : <RiChat3Line size={21}/>}</span>
          <div><a href={'#/channels/' + encodeURIComponent(room.id)}><strong>{room.name}</strong>
            <span>{conversationType(room.type)} · {room.feishuChatId}</span></a></div>
          <Button variant="secondary" disabled={!!unknownSave || !!busy || !plugins.data?.feishuAvailable} onClick={event => {
            reset(); setType('feishu');
            setDraft({...emptyChannel(), conversationType:room.type === 'chat' ? 'chat' : 'chat-room',
              target:room.feishuChatId!, name:room.customName ?? ''});
            openDialog(event.currentTarget);
          }}>收录为渠道</Button>
        </div>)}</div>
    </section>}
    <dialog ref={dialog} className={showingForm ? "channel-create-dialog dingtalk-config-dialog" : "channel-create-dialog"} aria-labelledby={`${prefix}-title`}
      onClose={() => {
        // A queued close event from an earlier opening must not close or steal
        // focus from a dialog that has already been opened again.
        if (dialog.current?.open) return;
        setOpen(false); restoreTriggerFocus();
      }} onCancel={event => { if (writing.current || customBusy) event.preventDefault(); }}>
      <ReadErrorScope><ReadErrorVisibility active={open}><header className="channel-create-heading"><div><h2 id={`${prefix}-title`}>{title}</h2></div>
        <IconButton label={`关闭${title}`} disabled={!!busy || customBusy} onClick={() => setOpen(false)}><RiCloseLine size={19} /></IconButton></header>
      <div className="channel-create-body"><ReadErrorOutlet/>
        {!editing && <div className="channel-create-field">
          <label htmlFor={`${prefix}-type`}>渠道类型</label>
          <div className="channel-type-controls"><BoardSelect ref={typeSelect} id={`${prefix}-type`} value={type} disabled={!!busy || customBusy || !!unknownSave} onChange={event => { reset(); setType(event.target.value); }}>
            <option value="">选择渠道类型</option><option value="dingtalk-dws">钉钉</option><option value="feishu">飞书</option>
            {addablePlugins?.map(item => <option key={item.type} value={item.type}>{item.name}{item.configurable ? '' : '（未提供网页表单）'}</option>)}
          </BoardSelect>
          <IconButton label="重新发现插件" disabled={plugins.loading || !!busy || customBusy} onClick={plugins.refresh}><RiRefreshLine size={18}/></IconButton></div>

          {plugins.loading && !plugins.data && <Loading>正在发现渠道插件…</Loading>}
          {plugins.error && <Notice error={plugins.error} onRetry={plugins.refresh} stale={!!plugins.data}/>}
          {!showingForm && !plugins.loading && addablePlugins?.length === 0 && <p className="field-help">暂无自定义插件</p>}
        </div>}
        <div className="dingtalk-config" hidden={!showingForm}>
          <dl className="channel-account"><dt>账号</dt><dd>{feishu ? '当前部署的飞书机器人' : editing ? '已保存账号' : 'Bot 当前登录账号'}</dd></dl>
          {unavailable && <p className="channel-create-feedback" role="status">请先在部署环境配置飞书应用凭据和事件接收方式。</p>}
          {feishu && loadedDetail?.conversationId && <p className="field-help">{loadedDetail.conversationId.startsWith('ou_') ? '联系人 Open ID' : '绑定会话 ID'}　{loadedDetail.conversationId}</p>}
          {statusNote && <p className="channel-create-feedback">{statusNote}</p>}
          {dingtalkCreateUnavailable && <p className="channel-create-feedback" role="status">此部署的钉钉订阅由部署管理，不能在网页新增。</p>}
          {error != null && <Notice error={error} />}
          {feedback && <p className="channel-create-feedback" role="status">{feedback}</p>}
          {(unknownSave || editing && (!version || stale)) && <div className="dingtalk-config-recovery">
            {unknownSave
              ? <Button variant="secondary" busy={busy === 'checking'} disabled={!!busy} onClick={() => void check()}>核对保存状态</Button>
              : <Button variant="secondary" busy={busy === 'loading'} disabled={!!busy} onClick={() => void load()}>重新加载最新配置</Button>}
          </div>}
          {busy && <p className="field-help dingtalk-config-status" role="status">{busy === 'searching' ? '正在查询飞书群聊…' : busy === 'saving' ? '正在保存…' : busy === 'loading' ? '正在读取配置…' : '正在核对保存状态…'}</p>}
          {(!editing || version) && <form className="dingtalk-config-form" ref={form} noValidate onSubmit={event => void submit(event)} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={event => { if (event.key === 'Enter' && (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) event.preventDefault(); }}>
            <fieldset className="channel-create-fields dingtalk-config-fields" disabled={locked}><legend className="sr-only">{feishu ? '飞书' : '钉钉'}渠道配置</legend>
              <section className="dingtalk-config-section" aria-labelledby={prefix + '-destination'}>
                <h3 id={prefix + '-destination'}>会话目标</h3>
                <div className="dingtalk-config-grid">
                  <fieldset className="dingtalk-config-choice" disabled={managed}>
                    <legend>会话类型</legend>
                    <div>{([{value: 'chat-room', label: '群聊'}, {value: 'chat', label: '私聊'}] as const).map(option =>
                      <label key={option.value}><input type="radio" name="conversationType" value={option.value} checked={draft.conversationType === option.value}
                        onChange={() => { setGroups(null); setError(null); setDraft(previous => ({ ...previous, conversationType: option.value, targetKind: feishu && option.value === 'chat' ? 'id' : previous.targetKind, target: '', writesAuthorized: false })); setErrors(previous => ({ ...previous, target: undefined })); }} />
                        <span>{option.label}</span></label>)}</div>
                  </fieldset>
                  <fieldset className="dingtalk-config-choice" disabled={managed}>
                    <legend>目标填写方式</legend>
                    <div>{([{value: 'id', label: '按 ID'}, {value: 'name', label: '按名称'}] as const).map(option =>
                      <label key={option.value}><input type="radio" name="targetKind" value={option.value} checked={draft.targetKind === option.value}
                        onChange={() => { setGroups(null); setError(null); setDraft(previous => ({ ...previous, targetKind: option.value, target: '', writesAuthorized: false })); setErrors(previous => ({ ...previous, target: undefined })); }} />
                        <span>{option.label}</span></label>)}</div>
                  </fieldset>
                  <div className="channel-create-field channel-create-wide"><label htmlFor={`${prefix}-target`}>{targetLabel}</label>
                    <input {...field('target')} list={feishu && !editing && draft.targetKind === 'id' ? prefix + '-known' : undefined} readOnly={managed} autoComplete="off" value={draft.target} onChange={event => edit('target', event.target.value)} />
                    {feishu && !editing && draft.targetKind === 'id' && <datalist id={prefix + '-known'}>
                      {pendingRooms.filter(c => c.type === draft.conversationType || c.type === 'unknown').map(c =>
                        <option key={c.id} value={c.feishuChatId}>{c.name}</option>)}
                    </datalist>}
                    {feishu && !editing && <p className="field-help">{direct ? finding ? '输入完整姓名后查询，核对人员 ID。查询和保存均不会发送消息。' : draft.target.startsWith('ou_') ? '已选择飞书联系人。开启外发后可发起首次私聊。' : '填写 oc_ 开头的私聊会话 ID，或按名称查询联系人。' : finding ? '输入群名后点击「查询群聊」，按 ID 选择要添加的群。' : '粘贴 oc_ 开头的群 ID 或私聊会话 ID，也可选择待收录会话。'}</p>}
                    {finding && groups && (groups.length ? <div className="feishu-results" aria-label={direct ? '飞书联系人查询结果' : '飞书群聊查询结果'}>
                      {groups.map(group => <button key={group.id} type="button" disabled={group.bound} onClick={() => {
                        setDraft(previous => ({...previous,targetKind:'id',target:group.id,name:previous.name || group.name.slice(0,80)}));
                        if (!direct) setGroups(null);
                      }}><strong>{group.name}</strong><span>{group.id}</span><span>{group.bound ? '已收录' : '选择'}</span></button>)}
                    </div> : <p className="field-help" role="status">{direct ? '没有找到姓名完全匹配的联系人，请检查姓名和授权范围。' : '没有找到可见的群聊，请换个名称或按 ID 添加。'}</p>)}
                    {errors.target && <p id={`${prefix}-target-error`} className="field-error" role="alert">{errors.target}</p>}</div>
                </div>
              </section>
              <section className="dingtalk-config-section" aria-labelledby={prefix + '-identity'}>
                <h3 id={prefix + '-identity'}>渠道信息</h3>
                <div className="dingtalk-config-grid">
                  {(!feishu || editing) && <div className="channel-create-field"><label htmlFor={`${prefix}-channelId`}>渠道标识</label>
                    <input {...field('channelId')} autoFocus={!editing} readOnly={editing} autoComplete="off" maxLength={128} value={draft.channelId} onChange={event => edit('channelId', event.target.value)} />
                    {errors.channelId && <p id={`${prefix}-channelId-error`} className="field-error" role="alert">{errors.channelId}</p>}</div>}
                  <div className={feishu && !editing ? 'channel-create-field channel-create-wide' : 'channel-create-field'}><label htmlFor={`${prefix}-name`}>显示名称（可选）</label>
                    <input {...field('name')} autoComplete="off" value={draft.name} onChange={event => edit('name', event.target.value)} />
                    {errors.name && <p id={`${prefix}-name-error`} className="field-error" role="alert">{errors.name}</p>}</div>
                </div>
              </section>
              <section className="dingtalk-config-section dingtalk-config-authorization channel-create-field">
                <h3><label htmlFor={prefix + '-writesAuthorized'}>外发授权</label></h3>
              <BoardSelect {...field('writesAuthorized')} value={draft.writesAuthorized === true ? 'true' : 'false'} disabled={locked || targetEdited || managedOutbound || receiveOnlyCreate}
                onChange={event => setDraft(previous => ({ ...previous, writesAuthorized: event.target.value === 'true' }))}>
                <option value="false">关闭：仅接收消息</option><option value="true">开启：允许回复和通知</option>
              </BoardSelect>
              <p id={`${prefix}-writesAuthorized-help`} className="field-help">{receiveOnlyCreate ? feishu ? '保存后只处理新消息。请在渠道卡片中核对会话 ID 后按需开启外发。' : '网页新增只接收消息，不会开启外发。' : managedOutbound ? '外发授权由部署管理。' : targetEdited
                ? '目标已修改，外发授权已关闭；请先保存目标，再重新编辑授权。'
                : '允许 Bot 向此会话发送回复、通知和附件，包括已排队未发送的通知。支持在线应用，是否生效以保存结果为准；关闭不会撤回已发送的消息。'}</p>
              </section>
            </fieldset>
            <div className="channel-create-actions dingtalk-config-actions">
              {saved && (editing ? <Button disabled={!!busy} onClick={() => void load()}>重新读取并编辑</Button> : <Button onClick={reset}>添加另一个渠道</Button>)}
              <Button variant="ghost" disabled={!!busy || customBusy} onClick={() => setOpen(false)}>关闭</Button>
              <Button type="submit" variant="primary" busy={busy === 'saving' || busy === 'searching'} disabled={locked}>{finding ? direct ? '查询联系人' : '查询群聊' : editing ? '保存渠道修改' : feishu ? '保存飞书渠道' : '保存钉钉渠道'}</Button>
            </div>
          </form>}
        </div>
        {!editing && addablePlugins?.filter(item => item.configurable).map(item => <div key={item.type} hidden={type !== item.type}>
          <CustomChannelForm plugin={item} snapshot={plugins.data!} onSaved={() => { plugins.refresh(); onSaved(); }} onBusyChange={setCustomBusy}/>
        </div>)}
        {!editing && selectedPlugin && !selectedPlugin.configurable && <p className="field-help">此插件不支持网页配置</p>}
      </div>
      </ReadErrorVisibility></ReadErrorScope>
    </dialog>
  </>;
}

function FeishuDeliveries({conversationId}: {conversationId:string}) {
  const labels = {sent:'飞书已受理', pending:'待确认', unknown:'结果未知', failed:'发送失败', recalled:'已撤回', 'recall-unknown':'撤回结果未知'};
  type Receipt = {id:string; state:keyof typeof labels; preview?:string; messageId?:string; verified?:boolean; readers?:number};
  const [rows,setRows] = useState<Receipt[]>();
  const [busy,setBusy] = useState(false);
  const [failed,setFailed] = useState(false);
  const refresh = async (id?:string) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await api<{items:Receipt[]} | Receipt>('/channels/feishu/deliveries/query',{method:'POST',body:{conversationId,id}});
      if ('items' in result) setRows(result.items);
      else setRows(previous => previous?.map(row => row.id === id ? {...row,readers:undefined,verified:false,...result} : row));
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };
  return <details className="feishu-deliveries" onToggle={event => { if (event.currentTarget.open) void refresh(); }}>
    <summary>最近 20 条外发回执</summary>
    {failed && <p role="alert">查询失败，请稍后重试。</p>}
    {busy && <p role="status">正在查询…</p>}
    {rows?.length === 0 && <p>暂无外发回执</p>}
    {rows?.map(row => <p key={row.id}>
      <span>{row.preview || row.messageId || row.id}{row.preview && row.messageId && <small className="muted">　{row.messageId}</small>}</span>
      <span>{labels[row.state]}{row.state === 'sent' && row.verified !== undefined &&
        (!row.verified ? ' · 暂无法核实' : row.readers === undefined ? ' · 已读信息不可用' :
          row.readers ? ' · ' + row.readers + ' 人已读' : ' · 暂无已读记录')}</span>
      {row.state === 'unknown' && !row.messageId && <span>缺少消息 ID，无法向飞书核实</span>}
      {row.messageId && ['sent','pending','unknown','recall-unknown'].includes(row.state) &&
        <Button variant="secondary" disabled={busy} onClick={() => refresh(row.id)}>查询状态</Button>}
    </p>)}
  </details>;
}

const pendingRestart = (item: Channel) => item.restartRequired === true || item.connectionState === 'pending-restart';
const channelError = (code: Channel['errorCode']) => channelRecoveryError(code) || (code === 'DINGTALK_CHANNEL_SWITCH_BLOCKED'
  ? '旧目标有未决依赖，身份切换被阻止；请先处理旧依赖，重复重启不能解除。'
  : code === 'CHANNEL_DRAIN_FAILED' ? '接入未能安全停止，请先核对运行状态'
  : code === 'CHANNEL_CONFIGURATION_COMMIT_UNCERTAIN' ? '配置结果尚未确认，请先核对，不要重复提交'
  : code === 'CHANNEL_AUTH_REQUIRED' ? '需要完成渠道认证' : code ? '适配器异常，请查看运维说明' : '');

function channelCardState(item: Channel) {
  if (validChannelIngress(item.ingress) && item.ingress.supported) {
    if (item.ingress.state === 'paused') return { label: '已暂停接收', tone: 'warning', note: '已暂停新消息接收，已接纳的任务继续处理。' } as const;
    if (item.ingress.state === 'pausing') return { label: '正在暂停', tone: 'warning', note: '暂停请求已保存，实际接收尚在停止过程中。' } as const;
    if (item.ingress.state === 'recovering') return { label: item.ingress.backfill === 'history' ? '正在补拉' : '正在恢复接收', tone: 'info', note: item.ingress.backfill === 'history' ? '正在补拉暂停期间的消息，尚未完成。' : '正在恢复消息接收，仅接收后续消息。' } as const;
    if (item.ingress.state === 'error') return { label: '接收异常', tone: 'danger', note: '接收变更尚未完成，请核对运行状态后重试。' } as const;
  }
  const hasRuntime = item.runningConnectionState !== undefined;
  const state = hasRuntime ? item.runningConnectionState : item.connectionState;
  const connected = hasRuntime ? item.runningConnected : item.connected;
  const error = item.errorCode || item.runningErrorCode || null;
  const mismatch = item.runningVersion != null && item.savedVersion !== item.runningVersion;
  const restart = pendingRestart(item);
  const label = error ? (channelRecoveryError(error) ? '历史恢复失败' : error === 'CHANNEL_AUTH_REQUIRED' ? '需要认证' : ['CHANNEL_DRAIN_FAILED', 'CHANNEL_CONFIGURATION_COMMIT_UNCERTAIN'].includes(error) ? '需要核对' : '连接异常')
    : restart ? '待重启应用' : !item.enabled ? '未启用'
    : item.liveApplied === false ? '配置未应用'
    : connected === true && ['ready', 'listening'].includes(state || '') ? '已连接'
    : state === 'recovering' ? '恢复连接中' : state === 'starting' ? '连接中'
    : state === 'waiting-auth' ? '等待认证' : state === 'paused' ? '已暂停'
    : state === 'stopped' ? '已停止' : state === 'error' ? '连接失败'
    : connected === false ? '未连接' : '';
  const tone = error || state === 'error' ? 'danger'
    : restart || item.liveApplied === false || state === 'waiting-auth' || state === 'paused' ? 'warning'
    : label === '已连接' ? 'success' : state === 'recovering' || state === 'starting' ? 'info' : 'neutral';
  const note = [
    error && error !== 'CHANNEL_AUTH_REQUIRED' ? channelError(error) : '',
    restart && error ? '配置待重启应用' : '',
    mismatch ? `当前仍使用此前配置${item.runningName && item.runningName !== item.name && item.runningName !== item.channelId ? `：${item.runningName}` : ''}${item.runningConversationType && item.runningConversationType !== item.conversationType ? ` · ${conversationType(item.runningConversationType)}` : ''}` : '',
  ].filter(Boolean).join('；');
  return { label, tone, note } as const;
}

function ChannelCardTag({ item }: { item: Channel }) {
  const { label, tone } = channelCardState(item);
  return label ? <Badge className="channel-card-tag" tone={tone}>{label}</Badge> : null;
}

function ChannelCardHealth({ item }: { item: Channel }) {
  const health = channelHealthPresentation(item);
  return <span className={`channel-card-health channel-card-health--${health.kind}`}>
    {health.kind === 'normal' ? <RiCheckboxCircleFill size={13} aria-hidden="true" />
      : health.kind === 'unknown' ? <RiQuestionLine size={13} aria-hidden="true" /> : <RiErrorWarningLine size={13} aria-hidden="true" />}
    <span>{health.label}</span>
  </span>;
}

type AssistanceFallbackSettings = { channelId: string | null; channels: string[]; destinationId?: string };
const fallbackEndpoint = '/settings/channels/assistance-fallback';

export default function ChannelsPage({ id, selectedConversation, initialChannel, onConversationRenamed }: { id?: string; selectedConversation?:Conversation; initialChannel?: string; onConversationRenamed: () => void }) {
  const channels = useResource<{ items: Channel[] }>(id ? null : '/channels', 10000,{refreshOn:['channels','connections'],quiet:true});
  const conversations = useResource<{ items: Conversation[] }>(id ? null : '/conversations', 10000,{refreshOn:['channels','connections'],quiet:true});
  const currentWeb = useResource<CurrentWebConversation>(id ? null : '/chat-current');
  const fallback = useResource<AssistanceFallbackSettings>(id ? null : fallbackEndpoint);
  const [fallbackOverride,setFallbackOverride] = useState<AssistanceFallbackSettings>();
  const [fallbackBusy,setFallbackBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [rename,setRename]=useState<{item:Pick<Conversation, 'id' | 'name' | 'customName'>;choices?:(Pick<Conversation, 'id' | 'name' | 'customName'> & Pick<Conversation, 'type'>)[];trigger:HTMLButtonElement}|null>(null);
  const [channel, setChannel] = useState(initialChannel ?? '');
  const addChannelTrigger = useRef<HTMLButtonElement>(null);
  const [removalRequest, setRemovalRequest] = useState<ChannelRemovalRequest | null>(null), [channelFeedback, setChannelFeedback] = useState<ActionFeedback | null>(null);
  const currentFallback = fallbackOverride ?? fallback.data;
  const isFallback = (provider:string,destinationId?:string) =>
    currentFallback?.channelId === provider && currentFallback.destinationId === destinationId;
  const fallbackAction = (provider:string,destinationId?:string): ChannelMenuAction => ({
    label: isFallback(provider,destinationId) ? '取消兜底渠道' : '设为兜底渠道',
    disabled: fallbackBusy || !currentFallback?.channels.includes(provider),
    onSelect: () => {
      if(fallbackBusy || !currentFallback?.channels.includes(provider))return;
      const channelId=isFallback(provider,destinationId)?null:provider;
      setFallbackBusy(true);
      void api<AssistanceFallbackSettings>(fallbackEndpoint,{method:'PUT',body:{channelId,...(channelId && destinationId && {destinationId})}})
        .then(saved=>{
          setFallbackOverride(saved);
          setChannelFeedback({title:channelId?'已设为兜底渠道':'已取消兜底渠道',description:'已生效，无需重启。'});
        })
        .catch(error=>setChannelFeedback(error instanceof ApiError && error.code === 'FEISHU_FALLBACK_RECEIVE_ONLY'
          ? {title:'无法设置飞书兜底渠道',description:'请先在渠道配置中开启外发。'}
          : {title:'未确认兜底渠道是否保存',description:'刷新页面核对当前设置。'}))
        .finally(()=>setFallbackBusy(false));
    },
  });
  const [ingressRequest, setIngressRequest] = useState<ChannelIngressRequest | null>(null);
  const [pendingIngress, setPendingIngress] = useState(() => new Set<string>());
  const selected = selectedConversation;
  const query = useChannelMessages(id);
  const subscriptions = (conversations.data?.items ?? []).filter(item => item.channelId === 'dingtalk' && item.subscriptionState);
  const sharedDingTalk = subscriptions.length ? channels.data?.items.find(item => item.channelId === 'dingtalk' && item.type === 'dingtalk-dws' && !item.conversationType) : undefined;
  const selectedSubscription = subscriptions.find(room => room.id === channel);
  const channelCards = [...(channels.data?.items ?? [])];
  // The legacy saved channel list placed Web before the nine subscriptions.
  if (sharedDingTalk) channelCards.sort((a, b) => Number(b.type === 'web-console') - Number(a.type === 'web-console'));
  const items = (conversations.data?.items || []).filter(item => !item.pendingSubscription && (!channel || (selectedSubscription ? channel === item.id : channel === item.channelId)) && `${item.name} ${item.channelId} ${item.feishuChatId ?? ""}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  if (id) return <ConversationFrame channel label={`${selected?.name || '渠道会话'} · ${conversationType(selected?.type)}`}>
    {selected?.feishuChatId && !selected.pendingSubscription && <FeishuDeliveries key={id} conversationId={selected.feishuChatId}/>}
    {query.error && <Notice error={query.error} onRetry={query.refresh} stale={!!query.data} />}
    {query.loading && !query.data ? <Loading /> : !query.data && query.error ? null : <ConversationMessages accessError={query.error} accessUpdatedAt={query.updatedAt} key={id} older={query.older} messages={query.data?.items || []} userLabel="渠道成员" empty={<EmptyState title="暂无消息" />} />}
  </ConversationFrame>;
  return <div className="page-content channels-page">
    {rename&&<ConversationRenameDialog item={rename.item} choices={rename.choices} title={rename.choices?'编辑会话名称':'编辑设置'} trigger={rename.trigger}
      onClose={()=>{setRename(null);currentWeb.refresh()}}
      onSaved={()=>{setRename(null);currentWeb.refresh();conversations.refresh();onConversationRenamed()}}/>}
    {channelFeedback && <ActionNotification feedback={channelFeedback} onDismiss={() => setChannelFeedback(null)} />}
    <ChannelRemovalDialog focusAfterRemoval={() => addChannelTrigger.current?.focus({ preventScroll: true })} request={removalRequest} onDismiss={() => setRemovalRequest(null)} onChanged={message => { setChannelFeedback({ title: '渠道配置已更新', description: message }); if (channel === removalRequest?.item.channelId) setChannel(''); channels.refresh(); conversations.refresh(); }} />
    <ChannelIngressDialog focusFallback={() => addChannelTrigger.current?.focus({ preventScroll: true })} request={ingressRequest} onDismiss={() => setIngressRequest(null)} onChanged={message => { setChannelFeedback(message); channels.refresh(); }}
      onPending={(channelId, pending) => setPendingIngress(previous => { const next = new Set(previous); if (pending) next.add(channelId); else next.delete(channelId); return next; })} />
    {channels.error && <Notice error={channels.error} onRetry={channels.refresh} stale={!!channels.data} />}
    {!channels.data && channels.loading ? <Loading /> : !channels.data && channels.error ? null : null}
    {currentFallback?.channelId && !currentFallback.destinationId && subscriptions.some(room=>room.channelId===currentFallback.channelId) &&
      <Badge tone="info">{'当前兜底：'}{currentFallback.channelId==='dingtalk'?'钉钉私聊':currentFallback.channelId}</Badge>}
    <div className="channel-cards">{channelCards.map(item => {
      if (item === sharedDingTalk) return subscriptions.map(room => {
        const state = room.subscriptionState;
        const row: Channel = {...item, channelId: room.id, name: room.name, conversationType: room.type === 'chat-room' ? 'chat-room' : 'chat',
          connected: state === 'unknown' ? undefined : state === 'ready', runningConnected: undefined, runningConnectionState: undefined, errorCode: null, connectionState: state === 'ready' ? 'ready' : state === 'paused' ? 'paused' : state === 'reconnecting' ? 'recovering' : 'unknown',
          ingress: item.ingress && {...item.ingress, available: false} };
        const active = channel === room.id;
        return <div key={room.id} className={'channel-card' + (active ? ' selected' : '')} data-channel-subscription="dingtalk">
          <button type="button" className="channel-card-select" aria-pressed={active} onClick={() => setChannel(active ? '' : room.id)}>
            <span className="sr-only">查看渠道会话：</span>
            <span className="channel-card-heading">
              <span aria-hidden="true" className="channel-symbol dingtalk"><RiGlobalLine size={21} /></span>
              <span className="channel-card-identity"><strong>{room.name || '未命名会话'}</strong><span>{channelTypeLabel(row)}</span></span>
              <ChannelCardTag item={row} />{isFallback(item.channelId,room.id) && <Badge className="channel-card-tag" tone="info">兜底</Badge>}
            </span>
            <span className="channel-card-bottom"><ChannelCardHealth item={row} /></span>
          </button>
          <div className="channel-card-actions">
            <ChannelConfiguration channelId={row.channelId} channelStatus={row} managed fallbackAction={fallbackAction(item.channelId,room.id)} onSaved={conversations.refresh} onIngress={() => {}} />
          </div>
        </div>;
      });
      if (item.type === 'feishu') {
        const destination = item.destinationId;
        if (!destination) return null;
        const active = isFallback('feishu',destination);
        const fallback = fallbackAction('feishu', destination);
        if (!item.writesAuthorized && !active) {
          fallback.disabled = true;
          fallback.description = '此渠道仅接收消息，请先开启外发再设置兜底。';
        }
        return <div className="channel-card" data-channel-subscription="feishu" key={destination}>
          <a className="channel-card-select" href={'#/channels/' + encodeURIComponent(destination)}>
            <span className="channel-card-heading"><span className="channel-symbol" aria-hidden="true">{item.conversationType === 'chat-room' ? <RiGroupLine size={21}/> : <RiChat3Line size={21}/>}</span>
              <span className="channel-card-identity"><strong>{item.name}</strong><span>飞书 · {conversationType(item.conversationType)} · {item.ingress?.requestedPaused ? '已暂停接收' : item.writesAuthorized ? '允许外发' : '仅接收'}</span></span>
              {active && <Badge tone={item.writesAuthorized ? 'info' : 'warning'}>{item.writesAuthorized ? '兜底' : '兜底未授权'}</Badge>}
            </span>
            <span className="channel-card-bottom"><span className="feishu-chat-id">{item.feishuChatId}</span><ChannelCardHealth item={item}/></span>
            {channelRecoveryError(item.errorCode) && <span className="channel-card-error">{channelRecoveryError(item.errorCode)}</span>}
          </a>
          <div className="channel-card-actions">{item.editable
            ? <ChannelConfiguration managed channelStatus={item} channelId={item.channelId} onSaved={() => {channels.refresh(); conversations.refresh();}} fallbackAction={fallback}
                onDelete={item.removable ? trigger=>setRemovalRequest({item,trigger}) : undefined} onIngress={trigger=>setIngressRequest({item,trigger})}
                ingressPending={pendingIngress.has(item.channelId)}/>
            : <ActionMenu label={`渠道操作：${item.channelId}`} actions={[fallback,
                {label:ingressAction(item),onSelect:trigger=>setIngressRequest({item,trigger}),disabled:!!ingressUnavailable(item)}]}/>}</div>
        </div>;
      }
      const isWeb = item.type === 'web-console', current = currentWeb.data;
      const webTarget = isWeb && current?.channelId === item.channelId ? current : undefined;
      const name = webTarget?.customName || item.name || item.channelId;
      const own = (conversations.data?.items ?? []).filter(conversation => conversation.channelId === item.channelId);
      return <div className={`channel-card${channel === item.channelId ? ' selected' : ''}`} key={item.channelId}>
      <button type="button" className="channel-card-select" aria-pressed={channel === item.channelId} onClick={() => setChannel(channel === item.channelId ? '' : item.channelId)}>
        <span className="sr-only">查看渠道会话：</span>
        <span className="channel-card-heading"><span aria-hidden="true" className={`channel-symbol ${item.type === 'dingtalk-dws' ? 'dingtalk' : ''}`}><RiGlobalLine size={21} /></span>
          <span className="channel-card-identity"><strong>{name}</strong><span>{channelTypeLabel(item)}</span></span>
          <ChannelCardTag item={item} />{isFallback(item.channelId) && <Badge className="channel-card-tag" tone="info">兜底</Badge>}
        </span>
        <span className="channel-card-bottom"><ChannelCardHealth item={item} /></span>
        {channelRecoveryError(item.runningErrorCode ?? item.errorCode) && <span className="channel-card-error">{channelRecoveryError(item.runningErrorCode ?? item.errorCode)}</span>}
      </button>{<div className="channel-card-actions">{isWeb
        ? <ActionMenu label={`渠道操作：${item.channelId}`} actions={[{
          label: '编辑设置', disabled: !webTarget || !!currentWeb.error,
          description: currentWeb.error ? '会话设置暂不可用。' : undefined,
          onSelect: trigger => { if (webTarget && trigger) setRename({item:{id:webTarget.groupId,name,customName:webTarget.customName},trigger}); },
        }, fallbackAction(item.channelId)]} />
        : item.type === 'dingtalk-dws'
        ? <ChannelConfiguration channelId={item.channelId} channelStatus={item} fallbackAction={fallbackAction(item.channelId)} onSaved={channels.refresh} onDelete={trigger => setRemovalRequest({ item, trigger })} onIngress={trigger => setIngressRequest({ item, trigger })} ingressPending={pendingIngress.has(item.channelId)} />
        : <ActionMenu label={`渠道操作：${item.channelId}`} actions={[
          { label: pendingIngress.has(item.channelId) ? '核对接收状态' : ingressAction(item), disabled: !pendingIngress.has(item.channelId) && !!ingressUnavailable(item), description: pendingIngress.has(item.channelId) ? '上次操作结果未确认，只读核对后才能继续。' : ingressMenuDescription(item), onSelect: trigger => setIngressRequest({ item, trigger }) },
          { label: '编辑会话名称', disabled: !own.length, description: !conversations.data ? '会话列表暂不可用。' : undefined, onSelect: trigger => { if (trigger && own.length) setRename({ item: own[0], choices: own.length > 1 ? own : undefined, trigger }); } },
          fallbackAction(item.channelId),
          { label: '删除渠道', danger: true, disabled: item.configurationSource === 'runtime', onSelect: trigger => setRemovalRequest({ item, trigger }) }]} />}</div>}
    </div>;
    })}<ChannelConfiguration conversations={conversations.data?.items} addTriggerRef={addChannelTrigger} onSaved={() => { channels.refresh(); conversations.refresh(); }} /></div>
    <div className="section-heading"><div><h2>渠道会话 <span>{!conversations.data ? '—' : items.length}</span></h2>{channel && <Badge>{selectedSubscription?.name || channel}</Badge>}</div><Search value={search} onChange={setSearch} label="搜索会话" /></div>
    {conversations.error && <Notice error={conversations.error} onRetry={conversations.refresh} stale={!!conversations.data} />}
    {!conversations.data && conversations.loading ? <Loading /> : !conversations.data && conversations.error ? null : !items.length ? <EmptyState title={search || channel ? '没有匹配的会话' : '等待第一条消息'} action={(search || channel) ? <Button variant="secondary" onClick={() => { setSearch(''); setChannel(''); }}>清除筛选</Button> : undefined} /> :
    <div className="conversation-list">{items.map(item =>
      <a key={item.id} href={`#/channels/${encodeURIComponent(item.id)}`} className="conversation-row">
        <span className="conversation-symbol">{item.type === 'chat-room' ? <RiGroupLine size={21} /> : <RiChat3Line size={21} />}</span>
        <div><strong>{item.name || '未命名会话'}</strong><span>{item.feishuChatId ? '飞书 · ' + item.feishuChatId : item.channelId === 'dingtalk' ? '钉钉' : item.channelId} · {conversationType(item.type)}</span></div>
        <RiArrowRightLine size={18} />
      </a>)}</div>}
  </div>;
}
