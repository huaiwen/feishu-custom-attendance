import { useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  LogOut,
  RefreshCw,
  Search,
  WalletCards,
} from 'lucide-react';
import {
  api,
  ApiError,
  formatShanghaiDateTime,
  isFeishuClient,
  nativeFeishuLogin,
  setDemoUserHeader,
} from '../api/client';
import { Drawer } from '../components/Drawer';
import '../styles/feishu-ud.css';
import '../styles/mobile.css';
import './payroll.css';

const base = import.meta.env.BASE_URL;
type Boot = {
  mode: 'feishu' | 'demo';
  today: string;
  session: { userId: string; role: string; name: string };
  demoUsers?: { id: string; name: string; openId: string }[];
};
type Status = 'none' | 'accruing' | 'available' | 'requested' | 'paid';
type Row = {
  userId: string;
  name: string;
  employeeNo: string;
  group: string;
  groupId: string;
  month: string;
  status: Status;
  statusName: string;
  canRequest: boolean;
  availableFrom: string;
  requestedAt: string | null;
  paidAt: string | null;
  note: string;
  amountRmb: number;
  workStones: number;
  bonusStones: number;
  totalStones: number;
  difference: number;
  calculatedStones: number;
  requestedStones: number | null;
  totalHours: number;
  missingDays: number;
  fullDays: number;
  partialDays: number;
};
type Day = {
  date: string;
  hours: number;
  dayStatusLabel: string;
  sites: string[];
  workEggs: number;
  bonusEggs: number;
  eggs: number;
};
type Slip = Row & { days: Day[] };
type Detail = { slip: Slip; terms: { reward: string; site: string }; canManage: boolean };
type Rate = {
  id: string;
  name: string;
  eggUnitRmb: number;
  fullHours: number;
  pendingFullHours: number | null;
  pendingFullHoursFrom: string | null;
};
type Settings = {
  locations: Rate[];
  terms: { version: number; site: string; rewards: Record<string, string> };
};
type Notice = { kind: 'paid' | 'requested'; month: string; created: number };
type View = 'mine' | 'team' | 'rules';
const money = (value: number) =>
  value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dateTime = (iso: string | null) => (iso ? formatShanghaiDateTime(iso) : '');
const statusNames: Record<Status, string> = {
  requested: '待发放',
  available: '可申请',
  paid: '已发放',
  accruing: '累计中',
  none: '暂无工资',
};
const shift = (month: string, delta: number) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
};
function StatusLabel({ row }: { row: Row }) {
  return <span className={'pay-state ' + row.status}>{row.statusName}</span>;
}
function useResource<T>(path: string, version: number) {
  const key = path + '#' + version;
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    let current = true;
    api<T>(path)
      .then((data) => {
        if (current) setResult({ key, data });
      })
      .catch((e) => {
        if (current) setResult({ key, error: e.message || '读取失败' });
      });
    return () => {
      current = false;
    };
  }, [key]);
  return result?.key === key ? result : { data: undefined, error: undefined };
}
function Pending({ error, retry }: { error?: string; retry: () => void }) {
  return (
    <div className="pay-empty" role="status">
      {error ? (
        <>
          {error}{' '}
          <button type="button" onClick={retry}>
            重新加载
          </button>{' '}
          <a href={base + 'auth/login?view=' + encodeURIComponent(location.hash.slice(1))}>重新登录</a>
        </>
      ) : (
        '正在核对工时…'
      )}
    </div>
  );
}
function Month({ value, max, change }: { value: string; max: string; change: (m: string) => void }) {
  const first = '2020-01';
  return (
    <div className="pay-month">
      <button aria-label="上个月" disabled={value <= first} onClick={() => change(shift(value, -1))}>
        <ChevronLeft />
      </button>
      <label>
        <span>
          {value.slice(0, 4)} 年 {Number(value.slice(5))} 月
        </span>
        <input
          aria-label="工资月份"
          type="month"
          value={value}
          min={first}
          max={max}
          onChange={(e) => {
            const v = e.target.value;
            if (v && v >= first && v <= max) change(v);
          }}
        />
      </label>
      <button aria-label="下个月" disabled={value >= max} onClick={() => change(shift(value, 1))}>
        <ChevronRight />
      </button>
    </div>
  );
}
function SalarySlip({ detail, self, action }: { detail: Detail; self: boolean; action: ReactNode }) {
  const [hidden, setHidden] = useState(false);
  const [allDays, setAllDays] = useState(false);
  const { slip: r, terms } = detail;
  const amount = (n: number) => (hidden ? '••••' : money(n));
  const days = r.days.filter((d) => allDays || d.hours || d.bonusEggs).reverse();
  const paid = r.status === 'paid';
  return (
    <div className="pay-slip">
      <section className="pay-overview">
        <div className="pay-summary">
          <div className="pay-label">
            {paid ? '已发放' : r.status === 'accruing' ? '本月预估' : '本月合计'}（元）
            <button
              aria-label={hidden ? '显示金额' : '隐藏金额'}
              aria-pressed={hidden}
              className="pay-icon"
              onClick={() => setHidden(!hidden)}
            >
              {hidden ? <EyeOff /> : <Eye />}
            </button>
            <StatusLabel row={r} />
          </div>
          <h2 className="pay-figure">{amount(r.amountRmb)}</h2>
          <div className="pay-meta">
            {r.name} · {r.group} · {r.month}
          </div>
        </div>
        <dl className="pay-breakdown">
          <div>
            <dt>累计工时</dt>
            <dd>
              {r.totalHours} <small>小时</small>
            </dd>
          </div>
          <div>
            <dt>工时奖励</dt>
            <dd>{amount(r.workStones)}</dd>
          </div>
          <div>
            <dt>抽查奖励</dt>
            <dd>{amount(r.bonusStones)}</dd>
          </div>
        </dl>
        <div className="pay-bottom">
          <div>
            {paid
              ? '登记发放于 ' + dateTime(r.paidAt)
              : r.status === 'requested'
                ? '已于 ' + dateTime(r.requestedAt) + ' 提交领取申请'
                : r.status === 'available'
                  ? self
                    ? '本月已结束，可以申请领取。'
                    : '成员尚未申请领取。'
                  : r.status === 'accruing'
                    ? r.availableFrom + ' 起可申请领取。'
                    : '本月暂无可结算金额。'}
          </div>
          {!hidden && action}
        </div>
        {paid && r.note && <p className="pay-note">发放备注　{r.note}</p>}
        {r.difference !== 0 && (
          <p className="pay-alert">
            {paid ? '已登记金额保持不变' : '申请后金额发生变化'}，当前核算 {amount(r.calculatedStones)}{' '}
            元，差额 {amount(r.difference)} 元。请核对记录。
          </p>
        )}
      </section>
      <section className="pay-detail">
        <div className="pay-heading">
          <h2>每日明细</h2>
          <span>
            满额 {r.fullDays} 天 · 按比例 {r.partialDays} 天
          </span>
        </div>
        <div className="pay-day head">
          <span>日期 / {terms.site}</span>
          <span>工时</span>
          <span>工时奖励</span>
          <span>抽查奖励</span>
          <span>小计</span>
        </div>
        {days.map((d) => (
          <div className="pay-day" key={d.date}>
            <span>
              <b>{d.date.slice(5).replace('-', '/')}</b>
              <small>
                {d.dayStatusLabel}
                {d.sites.length ? ' · ' + d.sites.join('、') : ''}
              </small>
            </span>
            <span>{d.hours} h</span>
            <span>{amount(d.workEggs)}</span>
            <span>{amount(d.bonusEggs)}</span>
            <strong>{amount(d.eggs)}</strong>
          </div>
        ))}
        {!days.length && <div className="pay-empty">本月暂无已完成的工时或抽查奖励</div>}
        {(allDays || days.length < r.days.length) && (
          <button className="pay-more" onClick={() => setAllDays(!allDays)}>
            {allDays ? '只看有工时或奖励的日期' : '查看全部考勤日期（' + r.days.length + ' 天）'}
          </button>
        )}
        <div className="pay-foot">
          1 {terms.reward} = 1 元。每日累计超过 2
          小时后，按各签到地点的标准折算。月合计按未舍入的工时奖励汇总后保留两位小数。
        </div>
      </section>
    </div>
  );
}

type Common = { version: number; refresh: () => void; inform: (text: string) => void };
function DetailPanel({
  boot,
  month,
  userId,
  version,
  refresh,
  inform,
  managing = false,
}: Common & { boot: Boot; month: string; userId: string; managing?: boolean }) {
  const self = userId === boot.session.userId;
  const { data, error } = useResource<Detail>('/api/slip?' + new URLSearchParams({ month, userId }), version);
  const [confirm, setConfirm] = useState<'request' | 'paid'>();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  if (!data) return <Pending error={error} retry={refresh} />;
  const r = data.slip;
  const pay = confirm === 'paid';
  const submit = async () => {
    if (busy || !confirm) return;
    setBusy(true);
    try {
      const result = await api<{ withdrawal: Row }>(
        pay ? '/api/withdrawals/mark-paid' : '/api/withdrawals/request',
        { month: r.month, userId: r.userId, expectedAmount: r.totalStones, ...(pay && { note }) },
      );
      inform(pay ? '已登记发放' : result.withdrawal.status === 'paid' ? '该月已发放' : '已提交领取申请');
      setConfirm(undefined);
      setNote('');
      refresh();
    } catch (e: any) {
      inform(e.message);
      if (e.status === 409) {
        setConfirm(undefined);
        refresh();
      }
    } finally {
      setBusy(false);
    }
  };
  const actions = (
    <>
      {self && !managing && r.canRequest && (
        <button className="pay-primary" onClick={() => setConfirm('request')}>
          申请领取
        </button>
      )}
      {managing && data.canManage && r.month < boot.today.slice(0, 7) && !r.paidAt && r.totalStones > 0 && (
        <button className="pay-primary" onClick={() => setConfirm('paid')}>
          登记已发放
        </button>
      )}
    </>
  );
  return (
    <>
      <SalarySlip detail={data} self={self} action={actions} />
      <Drawer
        open={!!confirm}
        title={pay ? '登记已发放' : '申请领取'}
        subtitle={r.name + ' · ' + r.month}
        onClose={() => {
          if (!busy) setConfirm(undefined);
        }}
      >
        <div className="pay-dialog">
          <h2>{money(r.totalStones)} 元</h2>
          <p>
            {pay
              ? '请确认已通过其他渠道完成支付。本次操作只登记发放结果，不会发起转账。'
              : '提交后，负责人可核对当月工资并登记发放。'}
          </p>
          {pay && r.difference !== 0 && (
            <p className="pay-alert">申请时为 {money(r.requestedStones ?? 0)} 元，现已重新核算。</p>
          )}
          {pay && (
            <>
              <p>登记后不能重复发放或通过当月补签申请。</p>
              <label>
                发放备注（本人可见，可选）
                <textarea maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
            </>
          )}
          <div className="pay-actions">
            <button disabled={busy} onClick={() => setConfirm(undefined)}>
              取消
            </button>
            <button className="pay-primary" disabled={busy} onClick={submit}>
              {busy ? '正在保存…' : pay ? '确认已发放' : '确认申请'}
            </button>
          </div>
        </div>
      </Drawer>
    </>
  );
}

function Team({ boot, month, ...common }: Common & { boot: Boot; month: string }) {
  const { data, error } = useResource<{
    rows: Row[];
    terms: { site: string };
    locations: Pick<Rate, 'id' | 'name'>[];
  }>('/api/team?month=' + month, common.version);
  const [search, setSearch] = useState(''),
    [status, setStatus] = useState(''),
    [groupId, setGroup] = useState('');
  const [selected, setSelected] = useState<Row>();
  const [exportOpen, setExport] = useState(false);
  const [from, setFrom] = useState(month + '-01'),
    [to, setTo] = useState(shift(month, 1) + '-01');
  const [locationId, setLocation] = useState('');
  if (!data) return <Pending error={error} retry={common.refresh} />;
  const groups = [...new Map(data.rows.map((r) => [r.groupId, r.group])).entries()];
  const list = data.rows
    .filter(
      (r) =>
        (!status || r.status === status) &&
        (!groupId || r.groupId === groupId) &&
        [r.name, r.employeeNo, r.group].join(' ').toLowerCase().includes(search.trim().toLowerCase()),
    )
    .sort(
      (a, b) =>
        Number(b.status === 'requested') - Number(a.status === 'requested') || b.totalStones - a.totalStones,
    );
  const sum = (rows: Row[]) => money(rows.reduce((s, r) => s + Math.round(r.totalStones * 100), 0) / 100);
  const csv = base + 'api/team.csv?' + new URLSearchParams({ month, groupId, status, search });
  const range =
    base + 'api/reports/eggs.csv?' + new URLSearchParams({ from, to, groupId, locationId, search });
  const openExport = () => {
    setFrom(month + '-01');
    setTo(new Date(Date.parse(shift(month, 1) + '-01') - 86400000).toISOString().slice(0, 10));
    setLocation('');
    setExport(true);
  };
  return (
    <>
      <div className="pay-toolbar">
        <label className="pay-search">
          <Search size={16} />
          <input
            placeholder="搜索姓名或工号"
            aria-label="搜索成员"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <select aria-label="分组" value={groupId} onChange={(e) => setGroup(e.target.value)}>
          <option value="">全部分组</option>
          {groups.map(([id, name]) => (
            <option value={id} key={id}>
              {name}
            </option>
          ))}
        </select>
        <select aria-label="发放状态" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">全部状态</option>
          {Object.entries(statusNames).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <button className="pay-outline" onClick={openExport}>
          <Download />
          导出
        </button>
      </div>
      <section className="pay-detail">
        <div className="pay-totals">
          <strong>{list.length} 人</strong>
          <span>合计 {sum(list)} 元</span>
          <span>待发放 {sum(list.filter((r) => r.status === 'requested'))} 元</span>
          <span>已发放 {sum(list.filter((r) => r.status === 'paid'))} 元</span>
        </div>
        <div className="pay-person head">
          <span>成员 / 分组</span>
          <span>工时</span>
          <span>工时奖励</span>
          <span>抽查奖励</span>
          <span>合计（元）</span>
          <span>状态</span>
          <i />
        </div>
        {list.map((r) => (
          <button className="pay-person" key={r.userId} onClick={() => setSelected(r)}>
            <span>
              <b>{r.name}</b>
              <small>
                {r.group}
                {r.employeeNo ? ' · ' + r.employeeNo : ''}
              </small>
            </span>
            <span>{r.totalHours} h</span>
            <span>{money(r.workStones)}</span>
            <span>{money(r.bonusStones)}</span>
            <strong>
              {money(r.totalStones)}
              {r.difference !== 0 && <small>有差额</small>}
            </strong>
            <span>
              <StatusLabel row={r} />
            </span>
            <ChevronRight />
          </button>
        ))}
        {!list.length && <div className="pay-empty">没有符合条件的成员</div>}
      </section>
      <Drawer
        open={!!selected}
        onClose={() => setSelected(undefined)}
        title={selected?.name + ' · 工资明细'}
        subtitle={month}
      >
        {selected && (
          <DetailPanel
            key={selected.userId}
            boot={boot}
            month={month}
            userId={selected.userId}
            managing
            {...common}
          />
        )}
      </Drawer>
      <Drawer open={exportOpen} onClose={() => setExport(false)} title="导出工资明细">
        <div className="pay-dialog">
          <h3>{month} 月度结算</h3>
          <p>按当前筛选条件导出 {list.length} 人，包含申请、发放记录和差额。</p>
          <a className="pay-primary" href={csv} download>
            下载月度 CSV
          </a>
          <hr />
          <h3>按日期核算</h3>
          <p>按日期和所选分组重新核算，不按发放状态筛选。另含工位、课题组和网络异常次数。</p>
          <label>
            起始日期
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            截至日期
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <label>
            {data.terms.site}
            <select value={locationId} onChange={(e) => setLocation(e.target.value)}>
              <option value="">全部{data.terms.site}</option>
              {data.locations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
          {from && to && from <= to && Date.parse(to) - Date.parse(from) <= 366 * 86400000 ? (
            <a href={range} download className="pay-outline">
              下载区间 CSV
            </a>
          ) : (
            <p role="alert">请选择一年以内的有效日期区间。</p>
          )}
        </div>
      </Drawer>
    </>
  );
}

function Rules({ current, version, refresh, inform }: Common & { current: string }) {
  const { data, error } = useResource<Settings>('/api/locations', version);
  const [edit, setEdit] = useState<Rate>();
  const [unit, setUnit] = useState(''),
    [hours, setHours] = useState('');
  const [month, setMonth] = useState(current),
    [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  if (!data) return <Pending error={error} retry={refresh} />;
  const names = Object.entries(data.terms.rewards).sort(([a], [b]) => a.localeCompare(b));
  const currency = (m: string) => names.filter(([date]) => date <= m).at(-1)?.[1] || '灵石';
  const save = async (path: string, body: unknown) => {
    if (busy) return;
    setBusy(true);
    try {
      const response = await api(path, body, 'PUT');
      inform(
        response.hoursEffectiveFrom > current + '-01'
          ? '已保存，满额时长从 ' + response.hoursEffectiveFrom + ' 生效'
          : '设置已保存',
      );
      setName('');
      setEdit(undefined);
      refresh();
    } catch (e: any) {
      inform(e.message);
      if (e.status === 409) {
        setEdit(undefined);
        refresh();
      }
    } finally {
      setBusy(false);
    }
  };
  const rename = (m: string, v: string | null) =>
    save('/api/settings/terms', { month: m, reward: v, version: data.terms.version });
  return (
    <div className="pay-slip">
      <section className="pay-detail">
        <div className="pay-heading">
          <h2>{data.terms.site}核算标准</h2>
          <span>{currency(current)} · 每日上限</span>
        </div>
        {data.locations.map((loc) => (
          <button
            key={loc.id}
            className="pay-rule"
            onClick={() => {
              setUnit(String(loc.eggUnitRmb));
              setHours(String(loc.pendingFullHours ?? loc.fullHours));
              setEdit(loc);
            }}
          >
            <span>
              <b>{loc.name}</b>
              {loc.pendingFullHoursFrom && (
                <small>
                  {loc.pendingFullHoursFrom} 起满额时长改为 {loc.pendingFullHours} 小时
                </small>
              )}
            </span>
            <span>{loc.fullHours} 小时</span>
            <strong>{money(loc.eggUnitRmb)}</strong>
            <ChevronRight />
          </button>
        ))}
        {!data.locations.length && <div className="pay-empty">暂无启用的地点</div>}
        <div className="pay-foot">
          每天累计超过 2 小时开始计发。跨地点按签到地点对应的满额时长折算，合计最多计 100%。
        </div>
      </section>
      <section className="pay-detail pay-names">
        <h2>奖励名称</h2>
        <p>本月使用「{currency(current)}」。修改只影响显示名称，保留原有金额和已结束月份的名称。</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void rename(month, name.trim());
          }}
        >
          <label>
            生效月份
            <input
              type="month"
              min={current}
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              required
            />
          </label>
          <label>
            名称
            <input
              maxLength={8}
              value={name}
              placeholder={currency(month)}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </label>
          <button className="pay-primary" disabled={busy || !name.trim() || name.trim() === currency(month)}>
            保存名称
          </button>
        </form>
        {names.map(([m, v]) => (
          <p key={m}>
            {m} 起　{v}　
            {m >= current && (
              <button
                disabled={busy}
                onClick={() => {
                  if (confirm('取消本次改名并沿用之前的名称？')) void rename(m, null);
                }}
              >
                取消改名
              </button>
            )}
          </p>
        ))}
      </section>
      <Drawer
        open={!!edit}
        title={edit?.name + ' · 核算标准'}
        onClose={() => {
          if (!busy) setEdit(undefined);
        }}
      >
        {edit && (
          <form
            className="pay-dialog"
            onSubmit={(e) => {
              e.preventDefault();
              if (
                Number(unit) !== edit.eggUnitRmb &&
                !confirm('新上限用于之后的签到。历史打卡仍按原标准核算，确认保存？')
              )
                return;
              void save('/api/locations/' + encodeURIComponent(edit.id) + '/reward', {
                eggUnitRmb: Number(unit),
                fullHours: Number(hours),
                expectedUnit: edit.eggUnitRmb,
                expectedFullHours: edit.pendingFullHours ?? edit.fullHours,
              });
            }}
          >
            <label>
              每日上限（{currency(current)}）
              <input
                type="number"
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                min="0"
                max="1000"
                step="0.01"
                required
              />
            </label>
            <label>
              满额时长（小时）
              <input
                type="number"
                value={hours}
                onChange={(e) => setHours(e.target.value)}
                min="2.5"
                max="24"
                step="0.5"
                required
              />
            </label>
            {Number(hours) >= 2.5 && Number(unit) >= 0 && (
              <p>
                若当天仅在此处签到 6 小时，预计获得 {money(Math.min(1, 6 / Number(hours)) * Number(unit))}{' '}
                {currency(current)}。
              </p>
            )}
            <p>若今天已有打卡记录，满额时长从明天生效。已发放月份保留原金额。</p>
            <button type="submit" disabled={busy} className="pay-primary">
              保存核算标准
            </button>
          </form>
        )}
      </Drawer>
    </div>
  );
}

function Workspace({
  boot,
  switchDemo,
  logout,
}: {
  boot: Boot;
  switchDemo: (id: string) => void;
  logout: () => void;
}) {
  const manager = boot.session.role !== 'user',
    admin = boot.session.role === 'org_admin';
  const current = boot.today.slice(0, 7);
  const [requestedView, requestedMonth] = location.hash.slice(1).split('/');
  const [view, setView] = useState<View>(requestedView === 'team' && manager ? 'team' : 'mine');
  const [month, setMonth] = useState(
    /^20\d\d-(0[1-9]|1[0-2])$/.test(requestedMonth) &&
      requestedMonth >= '2020-01' &&
      requestedMonth <= current
      ? requestedMonth
      : current,
  );
  const [version, setVersion] = useState(0);
  const [message, setMessage] = useState('');
  const [account, setAccount] = useState(false);
  const [news, setNews] = useState<Notice[]>([]);
  const refresh = () => setVersion((n) => n + 1);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 4500);
    return () => clearTimeout(timer);
  }, [message]);
  useEffect(() => {
    history.replaceState(null, '', '#' + view + '/' + month);
  }, [view, month]);
  const common = { version, refresh, inform: setMessage };
  const go = (v: View, m: string) => {
    setMonth(m);
    setView(v);
    setAccount(false);
  };
  const tabs: [View, string][] = [['mine', '我的工资单']];
  if (manager) tabs.push(['team', '发放管理']);
  if (admin) tabs.push(['rules', '核算设置']);
  return (
    <>
      <header className="pay-top">
        <div className="pay-width">
          <h1>
            <WalletCards size={23} />
            我的工资
          </h1>
          <div className="pay-account">
            <button aria-label="刷新" className="pay-icon" onClick={refresh}>
              <RefreshCw />
            </button>
            {boot.demoUsers ? (
              <select
                aria-label="演示身份"
                value={boot.session.userId}
                onChange={(e) => {
                  const user = boot.demoUsers?.find((u) => u.id === e.target.value);
                  if (user) switchDemo(user.openId);
                }}
              >
                {boot.demoUsers.map((u) => (
                  <option value={u.id} key={u.id}>
                    演示 · {u.name}
                  </option>
                ))}
              </select>
            ) : (
              <button
                className="pay-profile"
                aria-label="账号与工资通知"
                onClick={async () => {
                  try {
                    setNews((await api('/api/notices')).notices);
                    setAccount(true);
                  } catch (e: any) {
                    setMessage(e.message);
                  }
                }}
              >
                {boot.session.name}
              </button>
            )}
          </div>
        </div>
      </header>
      <main className="pay-width">
        <div className="pay-navigation">
          <nav aria-label="工资视图">
            {tabs.map(([v, label]) => (
              <button key={v} aria-current={v === view ? 'page' : undefined} onClick={() => setView(v)}>
                {label}
              </button>
            ))}
          </nav>
          {view !== 'rules' && <Month value={month} max={current} change={setMonth} />}
        </div>
        {view === 'mine' ? (
          <DetailPanel key={month} boot={boot} userId={boot.session.userId} month={month} {...common} />
        ) : view === 'team' && manager ? (
          <Team key={month} boot={boot} month={month} {...common} />
        ) : (
          admin && <Rules current={current} {...common} />
        )}
      </main>
      <Drawer
        open={account}
        onClose={() => setAccount(false)}
        title={boot.session.name}
        subtitle="最近的工资通知"
      >
        <div className="pay-dialog">
          {!news.length && <p>暂无工资通知</p>}
          {news.map((n, i) => (
            <button
              className="pay-news"
              key={i}
              onClick={() => go(n.kind === 'requested' && manager ? 'team' : 'mine', n.month)}
            >
              {n.month} · {n.kind === 'paid' ? '工资已登记发放' : '收到领取申请'}
              <small>{dateTime(new Date(n.created).toISOString())}</small>
            </button>
          ))}
          <button className="pay-outline" onClick={logout}>
            <LogOut />
            退出登录
          </button>
        </div>
      </Drawer>
      {message && (
        <button role="status" className="pay-toast" onClick={() => setMessage('')}>
          {message}
        </button>
      )}
    </>
  );
}

function App() {
  const [boot, setBoot] = useState<Boot>(),
    [error, setError] = useState('');
  // Recheck identity after returning from the background and clear expired sessions.
  useEffect(() => {
    if (boot?.mode !== 'feishu') return;
    let pending = false;
    const resume = async () => {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const next = await api<Boot>('/api/me');
        if (
          next.session.userId !== boot.session.userId ||
          next.session.role !== boot.session.role ||
          next.today !== boot.today
        )
          location.reload();
      } catch (e: any) {
        setBoot(undefined);
        setError(e.message);
      } finally {
        pending = false;
      }
    };
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [boot]);
  const login = async (native = true) => {
    setError('');
    try {
      let info: Boot;
      try {
        info = await api('/api/me');
      } catch (e) {
        if (!(native && isFeishuClient() && e instanceof ApiError && e.status === 401)) throw e;
        await nativeFeishuLogin();
        info = await api('/api/me');
      }
      setBoot(info);
    } catch (e: any) {
      setError(e.message || '登录失败');
    }
  };
  useEffect(() => {
    void login();
  }, []);
  if (!boot)
    return (
      <main className="pay-login">
        <h1>
          <WalletCards />
          我的工资
        </h1>
        <p role="status">{error || '正在登录…'}</p>
        {error && (
          <a
            className="pay-primary"
            href={base + 'auth/login?view=' + encodeURIComponent(location.hash.slice(1))}
          >
            使用飞书登录
          </a>
        )}
      </main>
    );
  return (
    <Workspace
      key={boot.session.userId}
      boot={boot}
      switchDemo={(id) => {
        setDemoUserHeader(id);
        setBoot(undefined);
        void login(false);
      }}
      logout={async () => {
        try {
          await api('/auth/logout', {});
          setBoot(undefined);
          setError('已退出登录');
        } catch (e) {
          location.reload();
        }
      }}
    />
  );
}
createRoot(document.getElementById('root')!).render(<App />);
