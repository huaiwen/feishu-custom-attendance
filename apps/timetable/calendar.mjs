import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { getEffectiveDayCourses, loadCourseContext } from '../../src/services/course-periods.mjs';
import { addDays, clockParts, shanghaiTimestampMs } from '../../src/services/geo.mjs';
import { feishuFetch } from '../../src/services/feishu-api.mjs';
import { assert } from '../../src/services/errors.mjs';
import { getAcademicCalendar } from './courses.mjs';

const API = 'https://open.feishu.cn/open-apis';
const HOUR = 3600000;

// Expand saved weeks, including alternating series in one slot. Only legacy
// unbounded rows use the editor's current term as the calendar horizon.
export function upcoming(db, uid, now = Date.now()) {
  const today = clockParts(new Date(now)).date;
  const ctx = loadCourseContext(db, [uid], today, '9999-12-31');
  const term = getAcademicCalendar(db);
  const dates = new Set((ctx.examCoursesByUser.get(uid) || []).map(e=>e.exam_date));
  for (const row of ctx.coursesByUser.get(uid) || []) {
    for (let week = row.startWeek || 1; week <= (row.endWeek || term.weekCount); week++) {
      const date = addDays(row.semesterStart || term.semesterStart,(week-1)*7+row.weekday-1);
      if (date >= today) dates.add(date);
    }
  }
  const plan = new Map();
  for (const date of [...dates].sort()) {
    for (const item of getEffectiveDayCourses(uid,date,ctx)) {
      const start = shanghaiTimestampMs(date,item.start);
      if (start <= now) continue;
      const time = ms => ({ timestamp: String(ms/1000), timezone:'Asia/Shanghai' });
      const event = {
        summary:item.courseName, description:'由「我的课表」同步，请在课表应用中调整课程。',
        start_time:time(start), end_time:time(shanghaiTimestampMs(date,item.end)),
        location:{name:item.classroom || ''}, free_busy_status:'busy', visibility:'private',
        need_notification:false, reminders:[{minutes:15}], vchat:{vc_type:'no_meeting'},
      };
      const fingerprint = createHash('sha256').update(JSON.stringify(event)).digest('hex');
      plan.set(date+':'+item.slotIndex, { start, event, fingerprint });
    }
  }
  return plan;
}

function seal(config, uid, tokens) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',Buffer.from(config.key,'hex'),iv);
  cipher.setAAD(Buffer.from(config.appId+':'+uid));
  const data = Buffer.concat([cipher.update(JSON.stringify(tokens),'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
}
function unseal(config, link) {
  const bytes = Buffer.from(link.credentials,'base64');
  const decipher = createDecipheriv('aes-256-gcm',Buffer.from(config.key,'hex'),bytes.subarray(0,12));
  decipher.setAAD(Buffer.from(config.appId+':'+link.uid));
  decipher.setAuthTag(bytes.subarray(12,28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8'));
}

export function calendarApi(config, transport = globalThis.fetch) {
  const call = async (token, path, method='GET', body) => {
    const result = await feishuFetch(transport,API+'/calendar/v4/calendars'+path,{
      method, headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      ...(body ? {body:JSON.stringify(body)} : {}),
    },'日历同步');
    return result.data;
  };
  const events = id => '/'+encodeURIComponent(id)+'/events';
  return {
    async refresh(refreshToken) {
      const data = await feishuFetch(transport,API+'/authen/v2/oauth/token',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({grant_type:'refresh_token',client_id:config.appId,client_secret:config.appSecret,refresh_token:refreshToken}),
      },'更新日历授权');
      if (!data.access_token || !data.refresh_token || !Number(data.expires_in)) throw new Error('invalid grant');
      return {access:data.access_token, refresh:data.refresh_token, expires:Date.now()+Number(data.expires_in)*1000};
    },
    async ensureCalendar(token, marker) {
      // A prior POST may have succeeded even if the response timed out.
      // Never adopt a calendar just because its title matches.
      const description = '我的课表 · 个人课程和考试 · '+marker;
      let page = '';
      do {
        const data = await call(token,'?page_size=100'+(page?'&page_token='+encodeURIComponent(page):''));
        const found = data.calendar_list?.find(c=>c.description===description && c.role==='owner' && !c.is_deleted && c.permissions==='private');
        if (found) return found.calendar_id;
        if (data.has_more && (!data.page_token || data.page_token===page)) throw new Error('invalid calendar page');
        page = data.has_more ? data.page_token : '';
      } while (page);
      const data = await call(token,'','POST',{summary:'我的课表',permissions:'private',description});
      return data.calendar?.calendar_id;
    },
    async create(token, id, event, uuid) {
      const data = await call(token,events(id)+'?idempotency_key='+uuid,'POST',event);
      return data.event?.event_id;
    },
    patch: (token,id,eventId,event) => call(token,events(id)+'/'+encodeURIComponent(eventId),'PATCH',event),
    remove: (token,id,eventId) => call(token,events(id)+'/'+encodeURIComponent(eventId)+'?need_notification=false','DELETE'),
  };
}

export function createCalendarSync(db, state, config, api=calendarApi(config)) {
  let running, stopped = false;
  const get = uid => state.prepare('SELECT * FROM links WHERE uid=?').get(uid);
  const active = link => link?.credentials && link.app_id===config.appId &&
    db.prepare("SELECT 1 FROM users WHERE id=? AND union_id=? AND active=1 AND feishu_status='active'").get(link.uid,link.union_id);

  function connect(uid, identity) {
    const tokens = identity.tokens;
    assert(tokens?.access && tokens.refresh && Number.isFinite(tokens.expires),'请允许持续访问日历后重试',403);
    const old = get(uid);
    assert(!old || (old.owner===identity.openId && old.app_id===config.appId && old.union_id===identity.unionId),
      '日历绑定身份不匹配，已停止同步',403);
    state.prepare(`INSERT INTO links(uid,app_id,owner,union_id,credentials,marker) VALUES(?,?,?,?,?,?)
      ON CONFLICT(uid) DO UPDATE SET credentials=excluded.credentials,revision=revision+1,due=0,error='',failures=0`)
      .run(uid,config.appId,identity.openId,identity.unionId,seal(config,uid,tokens),randomUUID());
  }
  function disconnect(uid) {
    state.prepare("UPDATE links SET credentials=NULL,revision=revision+1,error='' WHERE uid=?").run(uid);
  }
  function enqueue(uid=null) {
    state.prepare("UPDATE links SET revision=revision+1,due=0,error='' WHERE credentials IS NOT NULL AND (? IS NULL OR uid=?)").run(uid,uid);
  }
  function status(uid) {
    const link = get(uid);
    return { enabled:Boolean(active(link)), pending:Boolean(active(link) && !link.error && link.due<=Date.now()),
      error:link?.error || '', synced:link?.synced || null,
      count:state.prepare('SELECT count(*) n FROM events WHERE uid=? AND start_ms>? AND event_id IS NOT NULL').get(uid,Date.now()).n };
  }

  async function reconcile(link) {
    const {uid,revision} = link;
    // A refresh or sync can race with revocation, a new approval or reauthorization.
    const current = () => !stopped && get(uid)?.revision===revision && active(link);
    if (!current()) return;
    let tokens = unseal(config,link);
    if (tokens.expires < Date.now()+120000) {
      tokens = await api.refresh(tokens.refresh);
      state.prepare('UPDATE links SET credentials=? WHERE uid=? AND credentials=?')
        .run(seal(config,uid,tokens),uid,link.credentials);
      if (!current()) return;
    }
    const token = tokens.access;
    let calendar = link.calendar;
    if (!calendar) {
      calendar = await api.ensureCalendar(token,link.marker);
      if (!calendar) throw new Error('missing calendar');
      state.prepare('UPDATE links SET calendar=? WHERE uid=?').run(calendar,uid);
    }
    const now = Date.now();
    const plan = upcoming(db,uid,now);
    const forget = state.prepare('DELETE FROM events WHERE uid=? AND slot=?');
    // A timeout can leave a successful create without its remote ID. Replay
    // the exact request first, even when a subsequent edit removed this slot.
    async function finishCreate(row) {
      const id = await api.create(token,calendar,JSON.parse(row.pending_event),row.request_id);
      if (!id) throw new Error('missing event');
      state.prepare('UPDATE events SET event_id=?, pending_event=NULL WHERE uid=? AND slot=?')
        .run(id,uid,row.slot);
      return id;
    }
    const entries = state.prepare('SELECT * FROM events WHERE uid=? AND start_ms>?').all(uid,now);
    for (const row of entries) {
      if (!current()) return;
      if (!row.event_id) {
        row.event_id = await finishCreate(row);
        if (!current()) return;
      }
      const next = plan.get(row.slot);
      if (!next) {
        try { await api.remove(token,calendar,row.event_id); }
        catch (e) { if (e.feishuCode!==193001) throw e; }
        forget.run(uid,row.slot);
      } else {
        if (row.fingerprint!==next.fingerprint) {
          try { await api.patch(token,calendar,row.event_id,next.event); }
          catch (e) {
            if (e.feishuCode!==193001) throw e;
            forget.run(uid,row.slot);
            continue;
          }
          state.prepare('UPDATE events SET fingerprint=? WHERE uid=? AND slot=?').run(next.fingerprint,uid,row.slot);
        }
        plan.delete(row.slot);
      }
    }
    for (const [slot,item] of plan) {
      if (!current()) return;
      const row = {slot,request_id:randomUUID(),pending_event:JSON.stringify(item.event)};
      state.prepare('INSERT INTO events(uid,slot,start_ms,request_id,fingerprint,pending_event) VALUES(?,?,?,?,?,?)')
        .run(uid,slot,item.start,row.request_id,item.fingerprint,row.pending_event);
      await finishCreate(row);
    }
    if (current()) state.prepare("UPDATE links SET due=?,failures=0,error='',synced=? WHERE uid=?")
      .run(Date.now()+12*HOUR,Date.now(),uid);
  }
  async function work() {
    const links = state.prepare('SELECT * FROM links WHERE credentials IS NOT NULL AND due<=? ORDER BY due').all(Date.now());
    for (const link of links) {
      if (stopped) return;
      if (!active(link)) { disconnect(link.uid); continue; }
      try { await reconcile(link); }
      catch (err) {
        const reauth = err.httpStatus===401 || [20024,20026,20037,99991663,99991668].includes(err.feishuCode);
        const error = reauth ? '日历授权已失效，请重新授权' : '同步未完成，系统会自动重试'+(err.feishuCode ? '（'+err.feishuCode+'）' : '');
        const due = Date.now()+Math.min(6*HOUR,60000*2**link.failures);
        state.prepare(`UPDATE links SET failures=failures+1,due=?,error=?,credentials=CASE WHEN ? THEN NULL ELSE credentials END
          WHERE uid=? AND revision=?`).run(due,error,+reauth,link.uid,link.revision);
      }
    }
  }
  function run() {
    if (!running) running = work().finally(()=>{running=null;});
    return running;
  }
  return {connect,disconnect,status,enqueue,run,close:()=>{stopped=true;return running;}};
}
