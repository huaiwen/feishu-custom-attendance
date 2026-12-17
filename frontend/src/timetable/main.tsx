import {useEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {BookOpen, CalendarCheck2, CalendarDays, LogOut, RefreshCw, X} from 'lucide-react';
import {api, ApiError, isFeishuClient, nativeFeishuLogin, setDemoUserHeader, formatShanghaiDateTime} from '../api/client';
import {Drawer} from '../components/Drawer';
import {CoursesPage} from './CoursesPage';
import type {BootstrapData} from './types';
import '../styles/feishu-ud.css';
import '../styles/mobile.css';
import './timetable.css';

type Notice = {id:string;title:string;body:string;created:number};
type Link = {enabled:boolean;pending:boolean;error:string;synced:number|null;count:number};
type Tone = 'info'|'success'|'error';
const base = import.meta.env.BASE_URL;
const calendarResult = new URLSearchParams(location.search).get('calendar');
if (calendarResult) history.replaceState(null,'',location.pathname+location.hash);

function App() {
  const [boot,setBoot]=useState<BootstrapData>();
  const [failed,setFailed]=useState('');
  const [toast,setToast]=useState<{text:string;tone:Tone}>();
  const [open,setOpen]=useState(false);
  const [link,setLink]=useState<Link>();
  const [busy,setBusy]=useState(false);
  const [notices,setNotices]=useState<Notice[]>([]);
  const [showNews,setShowNews]=useState(false);
  const notify=(text:string,tone:Tone='info')=>setToast({text,tone});
  async function load(native=true) {
    setFailed('');
    try {
      let data;
      try { data=await api<BootstrapData>('/api/me'); }
      catch (e) {
        if (!(e instanceof ApiError && e.status===401 && native && isFeishuClient())) throw e;
        await nativeFeishuLogin();
        data=await api<BootstrapData>('/api/me');
      }
      setBoot(data);
    } catch (e:any) {setFailed(e.message || '无法打开课表');}
  }
  async function calendar(action?:'sync'|'disconnect') {
    if (action==='disconnect' && !confirm('将停止后续同步并清除授权凭证。已写入飞书的日程会保留，确认停止？')) return;
    if (action) setBusy(true);
    try {
      setLink(await api<Link>('/api/calendar',action?{action}:undefined));
      if (action) notify(action==='sync'?'已安排同步':'已停止同步','success');
    } catch(e:any) {notify(e.message,'error');}
    finally {if(action) setBusy(false);}
  }
  useEffect(()=>{void load();},[]);
  useEffect(()=>{
    if (!boot) return;
    void calendar();
    if (calendarResult==='connected') notify('日历已授权，正在同步','success');
    if (calendarResult==='cancelled') notify('已取消授权，课表仍可使用');
  },[boot]);
  useEffect(()=>{
    if (!toast) return;
    const t=setTimeout(()=>setToast(undefined),3800);
    if (toast.tone==='success' && boot?.mode==='feishu') void calendar();
    return ()=>clearTimeout(t);
  },[toast]);
  useEffect(()=>{
    if (!link?.pending) return;
    const t=setTimeout(()=>void calendar(),3500);
    return ()=>clearTimeout(t);
  },[link]);
  if (!boot) return <main className="tt-login">
    <div className="tt-brand"><BookOpen size={25}/><h1>我的课表</h1></div>
    <p role="status">{failed || '正在打开课表…'}</p>
    {failed && <a className="ud-btn primary" href={base+'auth/login'+(location.hash==='#requests'?'?view=requests':'')}>使用飞书登录</a>}
  </main>;
  const demo=boot.mode==='demo';
  const label=link?.error?'同步异常':link?.pending?'同步中':link?.enabled?'已同步':'同步日历';
  async function news() {
    try {
      const res=await api<{notices:Notice[]}>('/api/notices');
      setNotices(res.notices);
      setShowNews(true);
    }catch(e:any){notify(e.message,'error');}
  }
  return <>
    <header className="tt-header">
      <div className="tt-inner">
        <div className="tt-brand"><BookOpen size={22}/><h1>我的课表</h1></div>
        <button type="button" className={link?.error?'ud-btn tt-bad':'ud-btn'} onClick={()=>{setOpen(true);void calendar();}}>
          {link?.enabled?<CalendarCheck2 size={16}/>:<CalendarDays size={16}/>}{label}
        </button>
        {demo?<select className="ud-select tt-demo" value={boot.session.userId} aria-label="演示身份" onChange={e=>{
          const next=boot.demoUsers?.find(u=>u.id===e.target.value);
          if(!next || !confirm('切换演示身份会丢失未提交的修改，继续？'))return;
          setDemoUserHeader(next.openId);setBoot(undefined);void load(false);
        }}>{boot.demoUsers?.map(u=><option key={u.id} value={u.id}>演示 · {u.name}</option>)}</select>:
          <button className="tt-account" type="button" onClick={news} aria-label="我的课表通知与账号">{boot.session.name}</button>}
      </div>
    </header>
    <main className="tt-main">
      <CoursesPage boot={boot} key={boot.session.userId} onToast={notify}/>
    </main>
    <Drawer open={open} title="同步到飞书日历" subtitle={boot.session.name+' · 仅同步本人课表'} onClose={()=>setOpen(false)}>
      <div className="tt-panel">
        <p>授权后，飞书日历里会新增私密日历「我的课表」。未来的课程和考试会在开始前 15 分钟提醒。</p>
        <p>调课或停课生效后会更新对应日程。个人日历中的修改不会改变课表或免签结果。</p>
        {demo?<p className="ud-banner">演示模式不会写入真实日历。</p>:<>
          {link?.error && <p role="alert" className="week-error">{link.error}</p>}
          {link?.enabled && <>
            <p role="status">{link.pending?'正在同步…':'已同步 '+link.count+' 个未来日程'}{link.synced?' · 上次同步 '+formatShanghaiDateTime(new Date(link.synced).toISOString()):''}</p>
            <button className="ud-btn primary" disabled={busy||link.pending} onClick={()=>calendar('sync')}><RefreshCw size={15}/>立即同步</button>
            <button className="ud-btn" disabled={busy} onClick={()=>calendar('disconnect')}>停止同步</button>
          </>}
          {(!link?.enabled||link.error) && <a className="ud-btn primary" href={base+'auth/calendar'}>{link?.error?'重新授权':'授权并开启同步'}</a>}
        </>}
      </div>
    </Drawer>
    <Drawer open={showNews} title={boot.session.name} subtitle="最近的课表通知" onClose={()=>setShowNews(false)}>
      <div className="tt-panel">
        {!notices.length&&<p>暂无课表通知</p>}
        {notices.map(n=><article key={n.id}><strong>{n.title}</strong><p>{n.body}</p><small>{formatShanghaiDateTime(new Date(n.created).toISOString())}</small></article>)}
        <button className="ud-btn" onClick={async()=>{
          if (!confirm('退出后未提交的修改会丢失，确认退出？')) return;
          try {await api('/auth/logout',{});setBoot(undefined);setShowNews(false);setFailed('已退出登录');}
          catch(e:any){ notify(e.message,'error'); }
        }}><LogOut size={15}/>退出登录</button>
      </div>
    </Drawer>
    {toast && <button type="button" role="status" className={'ud-toast '+toast.tone} onClick={()=>setToast(undefined)}>{toast.text} <X size={14}/></button>}
  </>;
}
createRoot(document.getElementById('root')!).render(<App/>);
