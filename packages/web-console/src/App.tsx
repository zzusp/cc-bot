import {ReadErrorScope, ReadErrorOutlet} from './components/ReadErrors';
import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { RiUser3Line, RiMoreLine, RiBugLine, RiArrowRightLine, RiChat3Line, RiCheckboxCircleLine, RiCloseLine, RiEyeLine, RiEyeOffLine, RiGlobalLine, RiLogoutBoxRLine, RiMenuLine, RiMoonLine, RiRefreshLine, RiSeedlingLine, RiSettings3Line, RiShieldCheckLine, RiSunLine, RiCalendarScheduleLine, RiRouteLine } from '@remixicon/react';
import { api, errorText, setSession, type ChatSummary, type RecentConversation, type Conversation, type Overview, type Page, type Session, type OperatorSettings } from './api';
import { navigate, useResource, useRoute } from './hooks';
import { Badge, Button, EmptyState, IconButton, Logo } from './components/BoardPrimitives';
import { Loading, Notice } from './components/Shared';
import ChatPage, { createDrafts, type Drafts } from './ChatPage';
import { TaskDetail, TaskList } from './TasksPage';
import ChannelsPage from './ChannelsPage';
import EvolutionPage from './EvolutionPage';
import {SettingsModal} from './components/SettingsModal';
import RouterPage from './RouterPage';
import SchedulesPage from './SchedulesPage';
import FeedbackPage from './FeedbackPage';
import {AssistantBrandContext, defaultBrand, useAssistantBrand} from './components/AssistantBrand';

function Login({ onLogin, expired }: { onLogin: (session: Session) => void; expired: boolean }) {
  const brand=useAssistantBrand();
  const [token, setToken] = useState('');
  const [show, setShow] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); if (pending) return;
    if (!token.trim()) { setError('请输入管理员提供的访问令牌。'); input.current?.focus(); return; }
    setPending(true); setError('');
    try { const session = await api<Session>('/login', { method: 'POST', body: { token: token.trim() } }); setToken(''); onLogin(session); }
    catch { setError('连接失败。请确认访问令牌正确，且 Web 插件正在运行。'); input.current?.focus(); }
    finally { setPending(false); }
  };
  return <main className="login-page"><div className="login-brand"><Logo /><Badge tone="neutral">个人工作空间</Badge></div>
    <section className="login-card"><div className="login-symbol"><RiShieldCheckLine size={26} /></div><h1>{expired ? '重新连接你的助手' : `欢迎回到 ${brand.name}`}</h1>
      {expired && <p>浏览器会话已结束，请使用访问令牌重新连接。</p>}
      <form noValidate onSubmit={event => void submit(event)}><label htmlFor="access-token">访问令牌</label><div className="token-input"><input ref={input} id="access-token" type={show ? 'text' : 'password'} autoComplete="current-password" spellCheck={false} value={token} onChange={event => setToken(event.target.value)} aria-invalid={!!error} aria-describedby={error ? "login-error" : undefined} placeholder="输入访问令牌" /><IconButton label={show ? '隐藏访问令牌' : '显示访问令牌'} aria-pressed={show} onClick={() => setShow(value => !value)}>{show ? <RiEyeOffLine size={18} /> : <RiEyeLine size={18} />}</IconButton></div>
        <div id="login-error" className="field-error" hidden={!error} role={error ? 'alert' : undefined}>{error}</div><Button type="submit" busy={pending} disabled={pending} icon={<RiArrowRightLine size={17} />}>连接工作空间</Button>
      </form>
    </section></main>;
}

class PageBoundary extends Component<{ children: ReactNode; resetKey: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidUpdate(previous: { resetKey: string }) { if (previous.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false }); }
  render() { return this.state.failed ? <EmptyState title="这个页面暂时无法显示" action={<Button variant="secondary" onClick={() => this.setState({ failed: false })}>重新显示</Button>} /> : this.props.children; }
}

function RouterAccount({name, dark, logoutBusy, refresh, openSettings, toggleTheme, logout}: {
  name: string; dark: boolean; logoutBusy: boolean; refresh: () => void; openSettings: () => void; toggleTheme: () => void; logout: () => void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const close = () => { if (menu.current) menu.current.open = false; };
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (menu.current?.open && event.target instanceof Node && !menu.current.contains(event.target)) close();
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);
  const act = (action: () => void) => {
    close();
    trigger.current?.focus();
    action();
  };
  return <details ref={menu} className="router-account" onKeyDown={event=>{
    if(event.key === 'Escape' && menu.current?.open) {
      event.preventDefault(); event.stopPropagation(); close(); trigger.current?.focus();
    }
  }}>
    <summary ref={trigger} aria-label={name + '，账户选项'} title={name}><span className="router-account-avatar"><RiUser3Line size={17} aria-hidden="true"/></span><strong>{name}</strong><RiMoreLine size={18} aria-hidden="true"/></summary>
    <div className="router-account-popover" aria-label="账户选项">
      <button type="button" aria-haspopup="dialog" onClick={()=>act(openSettings)}><RiSettings3Line size={17} aria-hidden="true"/>系统设置</button>
      <button type="button" onClick={()=>act(toggleTheme)}>{dark?<RiSunLine size={17} aria-hidden="true"/>:<RiMoonLine size={17} aria-hidden="true"/>}{dark?'切换浅色外观':'切换深色外观'}</button>
      <button type="button" onClick={()=>act(refresh)}><RiRefreshLine size={17} aria-hidden="true"/>刷新概览</button>
      <a href="#/feedback" onClick={close}><RiBugLine size={17} aria-hidden="true"/>报错反馈</a>
      <button type="button" disabled={logoutBusy} onClick={()=>act(logout)}><RiLogoutBoxRLine size={17} aria-hidden="true"/>退出登录</button>
    </div>
  </details>;
}

function Workspace({ session, onLogout, drafts }: { session: Session; onLogout: () => Promise<void>; drafts: Drafts }) {
  const route = useRoute();
  const segments = route.pathname.split('/').filter(Boolean);
  const legacySettings = segments[0] === 'settings';
  const section = legacySettings ? 'chat' : segments[0] || 'chat';
  const [settingsOpen,setSettingsOpen]=useState(legacySettings);
  useEffect(()=>{if(legacySettings)setSettingsOpen(true)},[legacySettings]);
  const closeSettings=useCallback(()=>{setSettingsOpen(false);if(legacySettings)navigate('/chat')},[legacySettings]);
  let id: string | undefined;
  try { id = segments[1] ? decodeURIComponent(segments[1]) : undefined; } catch { id = undefined; }
  const channelGroup = section === 'channels' && !id ? route.searchParams.get('channel') : null;
  const isTaskDetail = section === 'tasks' && !!id;
  const isConversation = section === 'chat' || (section === 'channels' && !!id);
  const settings = useResource<OperatorSettings>('/settings',10000);
  const inheritedBrand=useAssistantBrand();
  const {name,icon} = settings.data?.appearance || inheritedBrand;
  // Reconnecting re-reads settings as well as history. Equal appearance must
  // not invalidate every transcript consumer through context.
  const brand = useMemo(() => ({name,icon}), [name,icon]);
  useEffect(()=>{const refresh=()=>settings.refresh();window.addEventListener('night-settings-updated',refresh);return()=>window.removeEventListener('night-settings-updated',refresh)},[settings.refresh]);
  const overview = useResource<Overview>('/overview', 5000);
  const chats = useResource<Page<ChatSummary>>('/chat?offset=0&limit=20', 5000);
  const recent = useResource<Page<RecentConversation>>('/recent-conversations?offset=0&limit=20', 5000);
  const conversations = useResource<{items: Conversation[]}>('/conversations', 5000);
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'light');
  const [logoutError, setLogoutError] = useState<unknown>(null);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [historyOffset, setHistoryOffset] = useState(0);
  const [sessionIdentity, resetSessionIdentity] = useState(() => ({ csrfToken: session.csrfToken, epoch: 0 }));
  // 重挂渠道表单与自进化快照；聊天草稿保留。
  if (sessionIdentity.csrfToken !== session.csrfToken) {
    resetSessionIdentity({ csrfToken: session.csrfToken, epoch: sessionIdentity.epoch + 1 });
  }
  const olderChats = useResource<Page<RecentConversation>>(historyOffset ? `/recent-conversations?offset=${historyOffset}&limit=20` : null);
  const drawer = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const routerPage = section === 'router' && !id;
  const [routerHeaderTools, setRouterHeaderTools] = useState<HTMLDivElement | null>(null);
  const currentChats = historyOffset ? olderChats : recent;
  const title = section === 'tasks' ? id ? '任务详情' : '任务' : section === 'channels' ? id ? conversations.data?.items.find(item => item.id === id)?.name || '渠道会话' : '渠道' : section === 'router' && !id ? 'Router 会话' : section === 'schedules' && !id ? '定时任务' : section === 'feedback' && !id ? '报错反馈' : section === 'settings' && !id ? '设置' : section === 'evolution' && !id ? '自进化' : section === 'chat' ? chats.data?.items.find(item => item.id === id)?.title || '与 Bot 对话' : '页面不存在';
  useEffect(() => { document.title = `${title} — ${brand.name}`; }, [title,brand.name]);
  const previousPath = useRef(route.pathname);
  useEffect(() => {
    const navigated = previousPath.current !== route.pathname;
    previousPath.current = route.pathname;
    // Announce real in-app navigation without stealing focus on load or refresh.
    if (navigated && section !== 'chat') titleRef.current?.focus({preventScroll:true});
    drawer.current?.close();
  }, [route.pathname, section]);
  const toggleTheme = () => {
    const next = theme === 'light' ? 'dark' : 'light'; document.documentElement.dataset.theme = next; setTheme(next);
    try { localStorage.setItem('night-theme', next); } catch { /* 主题仍可在当前页面使用。 */ }
  };
  const logout = async () => {
    if (logoutBusy) return; setLogoutBusy(true); setLogoutError(null);
    try { await onLogout(); }
    catch (err) { setLogoutError(err); }
    finally { setLogoutBusy(false); }
  };
  const refresh = () => { overview.refresh(); chats.refresh(); recent.refresh(); conversations.refresh(); olderChats.refresh(); };
  const navItems = [{ path: 'chat', label: '与 Bot 对话', icon: RiChat3Line }, { path:'router',label:'Router',icon:RiRouteLine }, { path: 'tasks', label: '任务', icon: RiCheckboxCircleLine }, { path: 'schedules', label: '定时任务', icon: RiCalendarScheduleLine }, { path: 'channels', label: '渠道', icon: RiGlobalLine }, { path: 'evolution', label: '自进化', icon: RiSeedlingLine }, {path:'feedback',label:'报错反馈',icon:RiBugLine}];
  const sidebar = (mobile = false) => <>
    <div className="sidebar-brand"><Logo />{mobile && <IconButton label="关闭导航" onClick={() => drawer.current?.close()}><RiCloseLine size={19} /></IconButton>}</div>
    <nav className="primary-nav" aria-label="主导航">{navItems.map(item => <a key={item.path} href={`#/${item.path}`} aria-current={section === item.path ? 'page' : undefined} onClick={() => drawer.current?.close()}><item.icon size={19} /><span>{item.label}</span>{item.path === 'tasks' && overview.data?.running?.total ? <span className="nav-count">{overview.data.running.total}</span> : null}</a>)}</nav>
    <div className="sidebar-history"><div className="sidebar-label"><span>最近对话</span><span>{recent.data?.total ?? ''}</span></div>

      {!currentChats.data && currentChats.loading ? <Loading /> : currentChats.data?.items.length ? <nav aria-label="最近对话">{currentChats.data.items.map(chat => <a href={`#/${chat.kind === 'channel' ? 'channels' : 'chat'}/${encodeURIComponent(chat.id)}`} key={chat.kind + ':' + chat.id} aria-current={(section === (chat.kind === 'channel' ? 'channels' : 'chat') && id === chat.id) ? 'page' : undefined} onClick={() => drawer.current?.close()}>{chat.kind !== 'web' ? <RiGlobalLine size={16} /> : <RiChat3Line size={16} />}<span>{chat.title || '未命名对话'}</span></a>)}</nav> : <p className="sidebar-empty">{currentChats.error && !currentChats.data ? '—' : '暂无对话'}</p>}
      {(historyOffset > 0 || currentChats.data?.nextOffset != null) && <div className="history-pagination">{historyOffset > 0 && <button onClick={() => setHistoryOffset(Math.max(0, historyOffset - 20))}>上一页</button>}{currentChats.data?.nextOffset != null && <button onClick={() => setHistoryOffset(currentChats.data!.nextOffset!)}>更早对话</button>}</div>}
    </div>
    <div className="sidebar-bottom">
      {routerPage ? <>
        <div className="router-sidebar-connection">{connectionStatus}</div>
        <RouterAccount name={session.operator.name || '操作者'} dark={theme === 'dark'} logoutBusy={logoutBusy} refresh={refresh}
          openSettings={()=>{drawer.current?.close();setSettingsOpen(true)}} toggleTheme={toggleTheme} logout={()=>void logout()}/>
      </> : <div className="operator"><span className="operator-avatar">{session.operator.name.slice(0, 1) || 'N'}</span><div><strong>{session.operator.name || '操作者'}</strong><span>本机工作空间</span></div><IconButton label="退出登录" disabled={logoutBusy} onClick={() => void logout()}><RiLogoutBoxRLine size={18} /></IconButton></div>}
    </div></>;
  const locationHeader = <><IconButton label="打开导航" className="mobile-menu" onClick={() => drawer.current?.showModal()}><RiMenuLine size={20} /></IconButton><div className="header-location">{!routerPage && <><span>工作空间</span><span className="breadcrumb-slash">/</span></>}<h1 ref={titleRef} tabIndex={-1}>{title}</h1></div></>;
  const connectionStatus = <span className={`connection ${overview.error ? 'offline' : ''}`} role="status"><i />{overview.error ? '概览暂不可读' : overview.data ? '已连接' : '连接中'}</span>;
  const globalTools = <div className="topbar-actions">{connectionStatus}<span className="toolbar-divider" />
        <IconButton label="刷新概览" onClick={refresh}><RiRefreshLine size={18} /></IconButton><IconButton label="设置" aria-haspopup="dialog" onClick={event=>{event.currentTarget.focus({preventScroll:true});setSettingsOpen(true)}}><RiSettings3Line size={18}/></IconButton><IconButton label={theme === 'light' ? '切换深色外观' : '切换浅色外观'} onClick={toggleTheme}>{theme === 'light' ? <RiMoonLine size={18} /> : <RiSunLine size={18} />}</IconButton></div>;
  const workspaceHeader = <header className="topbar workspace-topbar">{locationHeader}{routerPage ? <div className="router-header-slot" ref={setRouterHeaderTools} /> : globalTools}</header>;

  return <AssistantBrandContext.Provider value={brand}><div className={routerPage ? 'app-shell router-shell' : 'app-shell'}><a className="skip-link" href="#main-content" onClick={event => { event.preventDefault(); document.getElementById('main-content')?.focus(); }}>跳转到主内容</a><aside className="sidebar desktop-sidebar" inert={settingsOpen} aria-hidden={settingsOpen||undefined}>{sidebar()}</aside>
    <dialog ref={drawer} className="nav-dialog" aria-label="导航" aria-hidden={settingsOpen||undefined}><div className="sidebar">{sidebar(true)}</div></dialog>
    <div className="main-frame" inert={settingsOpen} aria-hidden={settingsOpen||undefined}>{workspaceHeader}
      {!!logoutError && <Notice error={logoutError} />}
      <ReadErrorScope key={`${route.pathname}:${sessionIdentity.epoch}`}><div className={`workspace-body${isConversation ? ' conversation-workspace' : ''}`}>{currentChats.error && <Notice read error={currentChats.error} source="/recent-conversations" onRetry={currentChats.refresh}/>}<main id="main-content" tabIndex={-1} className={`main-panel ${isConversation ? 'chat-panel' : section === 'tasks' && id ? 'task-workspace-panel' : section === 'router' && !id ? 'router-workspace-panel' : ''}`}><ReadErrorOutlet/><div className={isConversation ? 'conversation-content' : 'page-content-slot'}><PageBoundary resetKey={route.pathname}>
        {section === 'chat' ? <ChatPage id={id} drafts={drafts} onAccepted={refresh} /> : section === 'tasks' ? id ? <TaskDetail key={id} id={id} /> : <TaskList route={route} /> : section === 'router' && !id ? <RouterPage key={sessionIdentity.epoch} headerTools={routerHeaderTools} overview={overview} /> : section === 'schedules' && !id ? <SchedulesPage key={sessionIdentity.epoch} route={route} /> : section === 'channels' ? <ChannelsPage key={`${sessionIdentity.epoch}:${channelGroup ?? ''}`} id={id} initialChannel={channelGroup ?? undefined} onConversationRenamed={refresh} /> : section === 'feedback' && !id ? <FeedbackPage key={sessionIdentity.epoch}/> : section === 'evolution' && !id ? <EvolutionPage key={sessionIdentity.epoch} route={route} /> : <EmptyState title="页面不存在" action={<a href="#/chat">返回对话</a>} />}
      </PageBoundary></div></main>

      </div></ReadErrorScope>
    </div>
    {settingsOpen&&<SettingsModal key={sessionIdentity.epoch} onClose={closeSettings}/>}
  </div></AssistantBrandContext.Provider>;
}

export default function App() {
  const branding = useResource<import('./components/AssistantBrand').AssistantBrand>('/appearance',10000);
  useEffect(()=>{const refresh=()=>branding.refresh();window.addEventListener('night-settings-updated',refresh);return()=>window.removeEventListener('night-settings-updated',refresh)},[branding.refresh]);
  const [session, updateSession] = useState<Session | null>(null);
  const [checking, setChecking] = useState(true);
  const [expired, setExpired] = useState(false);
  const [startupError, setStartupError] = useState<unknown>(null);
  const [drafts, replaceDrafts] = useState(createDrafts);
  const loggingOut = useRef(false), expiredDuringLogout = useRef(false);
  const login = (value: Session) => { setSession(value); updateSession(value); setExpired(false); setStartupError(null); };
  const logout = async () => {
    if (loggingOut.current) return;
    loggingOut.current = true; expiredDuringLogout.current = false;
    try {
      await api('/logout', { method: 'POST', body: {} });
      setSession(null); updateSession(null); replaceDrafts(createDrafts()); setExpired(false);
    } catch (error) {
      if (expiredDuringLogout.current) { setSession(null); updateSession(null); setExpired(true); }
      throw error;
    } finally { loggingOut.current = false; }
  };
  useEffect(() => {
    let disposed = false;
    api<Session>('/session').then(value => { if (!disposed) login(value); }).catch(err => { if (!disposed && err?.status !== 401) setStartupError(err); }).finally(() => { if (!disposed) setChecking(false); });
    const expire = () => {
      // 等退出响应的 Set-Cookie 落定后才允许重登，避免迟到退出删除新 cookie。
      if (loggingOut.current) { expiredDuringLogout.current = true; return; }
      setSession(null); updateSession(null); setExpired(true);
    };
    const refreshed = (event: Event) => { expiredDuringLogout.current = false; updateSession((event as CustomEvent<Session>).detail); setExpired(false); setStartupError(null); };
    window.addEventListener('night-session-expired', expire);
    window.addEventListener('night-session-refreshed', refreshed);
    return () => { disposed = true; window.removeEventListener('night-session-expired', expire); window.removeEventListener('night-session-refreshed', refreshed); };
  }, []);
  if (checking) return <AssistantBrandContext.Provider value={branding.data||defaultBrand}><div className="startup"><Logo /><Loading>正在连接工作空间…</Loading></div></AssistantBrandContext.Provider>;
  return <AssistantBrandContext.Provider value={branding.data||defaultBrand}>{session ? <Workspace session={session} drafts={drafts} onLogout={logout} /> : <>{startupError && <div className="startup-notice" role="alert">{errorText(startupError)}</div>}<Login onLogin={login} expired={expired} /></>}</AssistantBrandContext.Provider>;
}
