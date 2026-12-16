const { baseUrl, appId } = require('./config');

function isPlaceholderConfig() {
  return !baseUrl || /example\.com|replace_before_upload/i.test(String(baseUrl)) || /replace_before_upload/i.test(String(appId || ''));
}

function loadAttendance() {
      if (this.busy || this.destroyed) return;
      if (isPlaceholderConfig()) {
        this.setData({ loading: false, error: '小组件尚未配置服务地址，请联系管理员', errorDetail: '' });
        return;
      }
      if (!this.menuTap && tt.onMenuItemTap) {
        this.menuTap = event => {
          // The official table and example describe nested and flat menu items.
          if ((event.menuItem || event).key === 'refresh') loadAttendance.call(this);
        };
        tt.onMenuItemTap(this.menuTap);
      }
      this.busy = true;
      this.setData({ loading: true, error: '', errorDetail: '' });
      const finish = patch => {
        this.busy = false;
        if (!this.destroyed) this.setData(Object.assign({ loading: false }, patch));
      };
      tt.login({
        success: login => {
          if (this.destroyed) return;
          if (!login.code) return finish({ error: '免登录未完成，请重试' });
          this.requestTask = tt.request({
            url: baseUrl + '/api/widget/today', method: 'POST', timeout: 10000,
            header: { 'content-type': 'application/json' }, data: { code: login.code }, dataType: 'json',
            success: response => {
              const day = response.data;
              if (response.statusCode !== 200 || !day || !Array.isArray(day.remaining)) return finish({ error: day && day.error || '暂时无法读取，请重试' });
              const next = day.remaining.find(p => !p.expired);
              const sites = [];
              day.remaining.forEach(p => { if (sites.indexOf(p.locationName) === -1) sites.push(p.locationName); });
              const unreadCount = Number(day.unreadNotificationsCount || 0);
              const latestNotice = day.latestNotification
                ? day.latestNotification.title + (day.latestNotification.summary && day.latestNotification.summary !== day.latestNotification.title ? ' · ' + day.latestNotification.summary : '')
                : (unreadCount > 0 ? '你有 ' + unreadCount + ' 条未读工作台提醒' : '');
              const leadership = day.leadership || null;
              const allPunches = Array.isArray(day.punches) ? day.punches : day.remaining;
              const undonePunches = allPunches.filter(p => !p.done);
              const visiblePunches = (undonePunches.length ? undonePunches : allPunches).slice(0, 2);
              this.lastLoaded = Date.now();
              finish({ date: day.date, remaining: day.remaining.length, completed: day.completed, total: day.total,
                unreadCount,
                latestNotice,
                leadGroup: leadership && leadership.groupName ? leadership.groupName : '',
                leadRole: leadership && leadership.groupCount > 1 ? '分组负责人 · 共 ' + leadership.groupCount + ' 组' : '分组负责人',
                punches: visiblePunches.map(p => ({
                  label: p.time + ' ' + (p.kind === 'in' ? '签到' : '签退') + ' · ' + p.locationName,
                  status: p.done ? '已完成' : p.expired ? (p.kind === 'out' ? '未签退' : '未签到') : (p.kind === 'out' ? '待签退' : '待签到')
                })),
                canPunch: Boolean(next),
                actionLabel: next ? (next.kind === 'out' ? '去签退' : '去签到') : '我的记录',
                next: next ? next.time + ' ' + (next.kind === 'in' ? '签到' : '签退') + ' · ' + next.locationName
                  : day.remaining.length ? '有缺卡节点，请查看记录' : day.total ? '今日签到签退已全部完成' : day.exempt ? '今天免签，无需打卡' : day.onLeaveCount || day.inClassCount ? '今日时段已免签' : '今日暂无排班',
                places: sites.length ? '待处理' + (day.siteLabel || '基地') + '：' + sites.join('、') : day.total ? '辛苦了，今日签到签退已全部记录' : day.exempt || day.onLeaveCount || day.inClassCount ? '可在我的记录查看免签详情' : '安排好班次后会在这里显示' });
            },
            fail: (error = {}) => {
              // Never display request URLs or credentials in SDK diagnostics.
              const codes = [error.errno, error.errCode].filter(code => /^-?\d{1,10}$/.test(String(code)));
              const networkCode = String(error.errMsg || '').match(/internal_code=(-?\d{1,10})\b/);
              if (networkCode) codes.push(networkCode[1]);
              const detail = String(error.errString || error.errMsg || '飞书未返回原因')
                .replace(/https?:\/\/\S+/g, '[服务器地址]')
                .replace(/\b(code|token|secret|cookie|authorization)\s*[:=]\s*\S+/gi, '$1=[已隐藏]')
                .replace(/[A-Za-z0-9_-]{24,}/g, '[已隐藏]').slice(0, 120);
              finish({ error: '连接失败' + (codes.length ? '（' + codes.join('/') + '）' : ''), errorDetail: detail });
            }
          });
        },
        fail: () => finish({ error: '飞书免登录未完成，请重试' })
      });
}

Block({
  data: { loading: true, error: '', errorDetail: '', remaining: 0, completed: 0, total: 0, date: '', next: '', places: '', leadGroup: '', leadRole: '', canPunch: false, actionLabel: '我的记录', expanded: false, punches: [], unreadCount: 0, latestNotice: '' },
  onLoad() { loadAttendance.call(this); },
  onReady() {
    this.resize = rect => { if (!this.destroyed && rect && typeof rect.height === 'number') this.setData({ expanded: rect.height >= 240 }); };
    if (tt.getContainerRect) tt.getContainerRect({ success: this.resize });
    if (tt.onContainerResize) tt.onContainerResize(this.resize);
  },
  onShow() { if (!this.lastLoaded || Date.now() - this.lastLoaded > 1000) loadAttendance.call(this); },
  onActivate() { loadAttendance.call(this); },
  onDestroy() {
    this.destroyed = true;
    if (this.requestTask) this.requestTask.abort();
    if (this.menuTap && tt.offMenuItemTap) tt.offMenuItemTap(this.menuTap);
    if (this.resize && tt.offContainerResize) tt.offContainerResize(this.resize);
  },
  methods: {
    refresh: loadAttendance,
    openNotifications() {
      if (isPlaceholderConfig()) return this.setData({ error: '小组件尚未配置服务地址，请联系管理员' });
      tt.openSchema({ schema: 'https://applink.feishu.cn/client/web_app/open?appId=' + encodeURIComponent(appId) + '&lk_target_url=' + encodeURIComponent(baseUrl + '/#notifications'), external: false,
        fail: () => this.setData({ error: '暂时无法打开，请从工作台打开签到小助手' }) });
    },
    openRecords() {
      if (isPlaceholderConfig()) return this.setData({ error: '小组件尚未配置服务地址，请联系管理员' });
      tt.openSchema({ schema: 'https://applink.feishu.cn/client/web_app/open?appId=' + encodeURIComponent(appId) + '&lk_target_url=' + encodeURIComponent(baseUrl + '/#reports'), external: false,
        fail: () => this.setData({ error: '暂时无法打开，请从工作台打开签到小助手' }) });
    },
    openAttendance() {
      if (isPlaceholderConfig()) return this.setData({ error: '小组件尚未配置服务地址，请联系管理员' });
      const target = baseUrl + (this.data.canPunch ? '/#checkin' : '/#reports');
      tt.openSchema({ schema: 'https://applink.feishu.cn/client/web_app/open?appId=' + encodeURIComponent(appId) + '&lk_target_url=' + encodeURIComponent(target), external: false,
        fail: () => this.setData({ error: '暂时无法打开，请从工作台打开签到小助手' }) });
    }
  }
});
