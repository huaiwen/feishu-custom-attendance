import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

function render(data, failed = false) {
  let spec;
  let opened = '';
  const tt = {
    login: ({ success, fail }) => failed ? fail() : success({ code: 'simulated' }),
    request: ({ success }) => {
      success({ statusCode: 200, data });
      return { abort() {} };
    },
    openSchema: ({ schema }) => { opened = new URL(schema).searchParams.get('lk_target_url'); },
  };
  vm.runInNewContext(readFileSync(new URL('../widget/block/index.js', import.meta.url), 'utf8'), {
    Block: b => { spec = b; },
    require: () => ({ baseUrl: 'https://demo.invalid', appId: 'mock' }), tt,
  });
  const instance = { data: { ...spec.data }, setData(patch) { Object.assign(this.data, patch); } };
  spec.onLoad.call(instance);
  spec.methods.openAttendance.call(instance);
  spec.onDestroy.call(instance);
  return { ...instance.data, opened };
}

test('模拟小组件显示多组负责人、地点自定义名、签退按钮、未读修正与过期节点', () => {
  const out = { time: '12:00', kind: 'out', locationName: '北区' };
  const day = { date: '2026-12-15', total: 2, completed: 1, siteLabel: '园区', remaining: [out],
    unreadNotificationsCount: 1, latestNotification: { title: '签到记录已被管理员修正' },
    leadership: { groupName: '演示组', groupCount: 2 } };
  const view = render(day);
  assert.match(view.leadRole, /共 2 组/);
  assert.match(view.places, /待处理园区/);
  assert.match(view.latestNotice, /管理员修正/);
  assert.equal(view.actionLabel, '去签退');
  assert.equal(view.opened, 'https://demo.invalid/#checkin');
  const expired = render({ ...day, remaining: [{ ...out, expired: true }] });
  assert.equal(expired.punches[0].status, '未签退');
  assert.equal(expired.actionLabel, '我的记录');
  assert.equal(expired.opened, 'https://demo.invalid/#reports');
});

test('模拟小组件可区分免签、请假、未排班和登录失败', () => {
  const day = { total: 0, completed: 0, remaining: [] };
  assert.match(render(day).next, /暂无排班/);
  assert.match(render({ ...day, exempt: true }).next, /免签/);
  assert.match(render({ ...day, onLeaveCount: 2 }).next, /免签/);
  assert.match(render(day, true).error, /重试/);
});
