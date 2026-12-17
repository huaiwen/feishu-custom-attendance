import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_ROOT } from '../../src/config.mjs';
import { IMU_CLASS_SLOTS } from '../../src/db/index.mjs';
import { MIME_TYPES, parseCookie, readJsonBody } from '../../src/http.mjs';
import { clockParts } from '../../src/services/geo.mjs';
import { resolveSession, requireAuth } from '../../src/services/access.mjs';
import { assert, AppError } from '../../src/services/errors.mjs';
import { exchangeCode } from '../../src/services/feishu-api.mjs';
import { configFor, PREFIX, CALENDAR_SCOPES } from './config.mjs';
import { connect, openState } from './storage.mjs';
import { createNotices } from './notices.mjs';
import { createCalendarSync } from './calendar.mjs';
import { courseRoutes } from './routes.mjs';

const random = () => randomBytes(32).toString('hex');
const WEEK = 7 * 86400;
const dist = join(PROJECT_ROOT,'frontend','dist-timetable');

export function createTimetableServer({ env=process.env, dbPath, statePath, db:shared, feishuMocks={} }={}) {
  const config = configFor(env,dbPath,statePath);
  const demo = config.mode==='demo';
  const db = shared || connect(config);
  const state = openState(config.statePath);
  const sync = createCalendarSync(db,state,config,feishuMocks.calendar);
  const reminders = createNotices(db,state,config,feishuMocks.sendCard);
  const callback = config.baseUrl+'/auth/callback';
  const exchange = feishuMocks.exchangeCode || exchangeCode;
  function identityUser(identity) {
    assert(identity?.openId && identity.tenantKey && identity.unionId &&
      (!config.tenantKey || identity.tenantKey===config.tenantKey),'未能确认实验室身份',403);
    const users = db.prepare(`SELECT id,open_id FROM users WHERE union_id=? AND active=1 AND feishu_status='active'`).all(identity.unionId);
    assert(users.length===1 && users[0].open_id,'未匹配到唯一的在用成员，请联系管理员核对通讯录',403);
    return users[0];
  }

  const server = http.createServer(async (req,res)=>{
    const json = (status,data) => {
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(data));
    };
    const redirect = location => {res.writeHead(302,{Location:location});res.end();};
    const cookie = (name,value,age) => res.setHeader('Set-Cookie',
      name+'='+value+'; Path='+PREFIX+'/; HttpOnly; SameSite=Lax; Max-Age='+age+(demo?'':'; Secure'));
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'self' https://*.feishu.cn https://*.larksuite.com");
    res.setHeader('Permissions-Policy','geolocation=(), camera=(), microphone=()');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cache-Control','no-store');
    try {
      const hosts=demo ? ['127.0.0.1:'+server.address().port,'localhost:'+server.address().port] : [new URL(config.origin).host];
      assert(hosts.includes(req.headers.host),'访问地址无效',403);
      const origin=config.origin || 'http://'+req.headers.host;
      const url=new URL(req.url,origin);
      const get=req.method==='GET';
      if (!get && req.method!=='HEAD') assert(req.headers.origin===origin,'请求来源不匹配',403);
      if (get && (url.pathname===PREFIX || url.pathname==='/')) return redirect(PREFIX+'/');
      assert(url.origin===origin && url.pathname.startsWith(PREFIX+'/'),'接口不存在',404);
      url.pathname=url.pathname.slice(PREFIX.length);
      const path=url.pathname;
      if (get && path==='/health') return json(200,{app:'timetable',ok:true});
      if (!path.startsWith('/api/') && !path.startsWith('/auth/')) {
        assert(get || req.method==='HEAD','请求方法不支持',405);
        assert(path==='/' || /^\/(?:assets|vendor)\/[\w.-]+\.(?:js|css|svg|woff2?)$/.test(path),'资源不存在',404);
        const file=join(dist,path==='/'?'timetable.html':path);
        assert(existsSync(file),'课表前端尚未构建或资源不存在',404);
        const bytes=readFileSync(file);
        if (path.startsWith('/assets/')) res.setHeader('Cache-Control','public,max-age=31536000,immutable');
        res.writeHead(200,{'Content-Type':MIME_TYPES[extname(file)]});
        return res.end(req.method==='HEAD'?undefined:bytes);
      }
      const now=Date.now();
      const sid=parseCookie(req,'timetable_session');
      const saved=demo ? null : state.prepare(`SELECT * FROM sessions WHERE id=? AND app_id=? AND expires>?`).get(sid,config.appId,now);
      const user=saved && (!config.tenantKey || config.tenantKey===saved.tenant) ?
        db.prepare("SELECT open_id FROM users WHERE id=? AND union_id=? AND active=1 AND feishu_status='active'").get(saved.uid,saved.union_id) : null;
      // The shared roster stores the attendance Open ID. Resolve local permissions
      // with that record, but never send that Open ID to the timetable app.
      const session=resolveSession(db,demo ? req.headers['x-demo-user'] || 'ou_demo_stu1' : user?.open_id,config);
      if (!demo && session) session.openId=saved.open_id;
      if (!demo && get && ['/api/auth/bootstrap','/auth/login','/auth/calendar'].includes(path)) {
        const kind=path==='/api/auth/bootstrap'?'sso':path==='/auth/calendar'?'calendar':'login';
        if (kind==='calendar') requireAuth(session);
        const nonce=random();
        const view=url.searchParams.get('view')==='requests'?'requests':'week';
        state.prepare('DELETE FROM login_nonces WHERE expires<=?').run(now);
        state.prepare('INSERT INTO login_nonces VALUES (?,?,?,?,?)').run(nonce,kind,kind==='calendar'?sid:null,now+300000,view);
        cookie('timetable_'+kind,nonce,300);
        if (kind==='sso') return json(200,{nonce,appId:config.appId});
        const params=new URLSearchParams({client_id:config.appId,response_type:'code',redirect_uri:callback,state:nonce});
        if (kind==='calendar') params.set('scope',CALENDAR_SCOPES.join(' '));
        return redirect('https://accounts.feishu.cn/open-apis/authen/v1/authorize?'+params);
      }
      const native=path==='/auth/feishu' && req.method==='POST';
      if (!demo && (native || (get && path==='/auth/callback'))) {
        const input=native ? await readJsonBody(req) : {nonce:url.searchParams.get('state'),code:url.searchParams.get('code')};
        const nonce=typeof input.nonce==='string' && state.prepare('SELECT * FROM login_nonces WHERE id=? AND expires>?').get(input.nonce,now);
        assert(nonce && (nonce.kind==='sso')===native && parseCookie(req,'timetable_'+nonce.kind)===input.nonce,'授权已失效，请重新打开课表',403);
        state.prepare('DELETE FROM login_nonces WHERE id=?').run(input.nonce);
        const calendar=nonce.kind==='calendar';
        if (calendar) {
          assert(session && sid===nonce.sid,'请使用发起授权的课表账号',403);
          if (!input.code) return redirect(PREFIX+'/?calendar=cancelled');
        }
        assert(typeof input.code==='string' && input.code.length>0 && input.code.length<2049,'未收到授权码',401);
        let identity;
        try {
          identity=await exchange({appId:config.appId,appSecret:config.appSecret,code:input.code,
            ...(!native && {redirectUri:callback}),includeTokens:calendar});
        } catch {throw new AppError('飞书登录失败，请重新授权',502);}
        const local=identityUser(identity);
        if (calendar) {
          assert(local.id===session.userId && identity.openId===saved.open_id && identity.tenantKey===saved.tenant &&
            state.prepare('SELECT 1 FROM sessions WHERE id=? AND expires>?').get(sid,Date.now()),'日历和登录账号不一致',403);
          sync.connect(local.id,identity);
          return redirect(PREFIX+'/?calendar=connected');
        }
        const id=random();
        state.prepare('DELETE FROM sessions WHERE expires<=? OR id=?').run(now,sid);
        state.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)').run(id,local.id,identity.unionId,identity.openId,config.appId,identity.tenantKey,now+WEEK*1000);
        cookie('timetable_session',id,WEEK);
        return native ? json(200,{ok:true}) : redirect(PREFIX+'/#'+nonce.view);
      }
      if (path==='/auth/logout' && req.method==='POST') {
        state.prepare('DELETE FROM sessions WHERE id=?').run(sid);
        cookie('timetable_session','',0);
        return json(200,{ok:true});
      }
      requireAuth(session);
      if (get && path==='/api/me') {
        const {userId,name,role,isTeacher}=session;
        return json(200,{mode:config.mode,today:clockParts().date,session:{userId,name,role,isTeacher},classSlots:IMU_CLASS_SLOTS,
          ...(demo && {demoUsers:db.prepare('SELECT name,open_id AS openId,id FROM users WHERE active=1 ORDER BY name').all()})});
      }
      if (get && path==='/api/notices') return json(200,{notices:reminders.list(session.userId)});
      if (path==='/api/calendar') {
        if (req.method==='POST' && !demo) {
          const {action}=await readJsonBody(req);
          if (action==='disconnect') sync.disconnect(session.userId);
          else if (action==='sync') {
            assert(sync.status(session.userId).enabled,'请先授权日历',409);
            sync.enqueue(session.userId);
          } else throw new AppError('不支持的操作');
        } else assert(get,'请在飞书中授权日历',403);
        return json(200,sync.status(session.userId));
      }
      return await courseRoutes({db,session,url,req,json,reminders,sync});
    } catch (e) {
      if (res.headersSent) return res.end();
      const status=e instanceof AppError ? e.status : e instanceof URIError?400:500;
      if (status===500) console.error('[timetable]',e.name,e.code||'unknown');
      return json(status,{error:status===500?'课表服务暂不可用':status===400 && e instanceof URIError?'地址无效':e.message});
    }
  });
  server.requestTimeout=15000;
  server.headersTimeout=10000;
  let timer;
  server.on('listening',()=>{
    if (!demo) {
      const tick=()=>sync.run().catch(()=>console.error('[timetable] 同步任务失败'));
      timer=setInterval(tick,5000);
      timer.unref();
      tick();
    }
  });
  server.on('close',async()=>{
    clearInterval(timer);
    await Promise.all([sync.close(),reminders.close()]);
    state.close();
    if (!shared) db.close();
  });
  return {server,db,state,config,sync};
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const {server,config}=createTimetableServer();
  server.listen(config.port,config.host,()=>console.log('我的课表 · '+(config.origin || 'http://'+config.host+':'+server.address().port)+PREFIX+'/'));
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>server.close());
}
