import { hana } from './sdk.js';

const subEl = document.getElementById('sub');
const sectionsEl = document.getElementById('sections');
const stampEl = document.getElementById('stamp');
const refreshBtn = document.getElementById('refresh');
const speedEl = document.getElementById('speed');

const REFRESH_MS = 5 * 60_000;
const SPEED_MS = 1000;
const SNAPSHOT_KEY = 'quota:snapshot:v1';
const REFRESH_REQUEST_KEY = 'quota:refresh-request';

const TITLES = {
  NO_KEY: '还没配钥匙',
  KEY_MALFORMED: '这栏里不是钥匙',
  KEY_MASKED: '存进去的是掩码',
  KEY_INVALID: '钥匙失效了',
  NO_ACCESS: '没有访问权限',
  ENDPOINT_MOVED: '接口搬家了',
  RATE_LIMITED: '请求太频繁',
  NETWORK: '网络没通',
  BAD_PAYLOAD: '返回格式变了',
  EMPTY_PAYLOAD: '返回里没有数据',
  SURFACE_EXPIRED: '卡片会话过期了',
};

let state = null;
let ticking = null;
let pollTimer = null;
let inFlight = false;

/** 倒计时压成缩写：3天23h / 1h39m / 42m，仪表盘不该写成句子。 */
function shortCountdown(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds <= 0) return '即将重置';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}天${h}h`;
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}m`;
  return `${seconds}s`;
}

function clockOf(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const dt = new Date(t);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function formatClock(iso) {
  const clock = clockOf(iso);
  return clock ? `${clock} 更新` : '—';
}

function buildRow(win, sectionId) {
  const row = document.createElement('div');
  row.className = 'row';
  row.title = win.note ?? '';

  const label = document.createElement('span');
  label.className = 'row-label';
  label.textContent = win.label;

  const bar = document.createElement('div');
  bar.className = 'row-bar';
  const fill = document.createElement('div');
  fill.className = `fill ${win.level}`;
  fill.style.width = `${Math.max(win.percent, 1.5)}%`;
  bar.append(fill);

  const pct = document.createElement('span');
  pct.className = `row-pct ${win.level}`;
  pct.textContent = `${win.percent}%`;

  const reset = document.createElement('span');
  reset.className = 'row-reset';
  reset.dataset.reset = `${sectionId}:${win.key}`;
  reset.textContent = win.idle ? '未开始' : shortCountdown(win.secondsLeft);

  row.append(label, bar, pct, reset);
  return row;
}

function buildSection(section) {
  const block = document.createElement('section');
  block.className = 'block';

  const head = document.createElement('div');
  head.className = 'block-head';

  const title = document.createElement('span');
  title.className = 'block-title';
  title.textContent = section.title;
  head.append(title);

  if (section.ok && section.account) {
    const who = document.createElement('span');
    who.className = 'block-who';
    who.textContent = section.account;
    head.append(who);
  }
  block.append(head);

  if (!section.ok) {
    const err = document.createElement('p');
    err.className = 'block-error';
    err.textContent = TITLES[section.code] ? `${TITLES[section.code]}：${section.message}` : section.message;
    block.append(err);
    return block;
  }

  for (const win of section.windows) block.append(buildRow(win, section.id));

  const facts = [];
  if (section.credits) {
    const c = section.credits;
    facts.push(
      c.pool
        ? `余额 $${c.remaining.toFixed(2)} / $${c.pool.toFixed(2)}`
        : `余额 $${c.remaining.toFixed(2)}`,
    );
  }
  if (section.subscription?.plan) facts.push(`套餐 ${section.subscription.plan}`);
  if (facts.length > 0) {
    const line = document.createElement('p');
    line.className = 'block-facts';
    line.textContent = facts.join(' · ');
    block.append(line);
  }

  return block;
}

function render(result, options = {}) {
  const stale = options.stale === true;
  state = result;
  document.body.classList.toggle('stale', stale);
  sectionsEl.replaceChildren(...result.sections.map(buildSection));

  const all = result.sections.filter((s) => s.ok).flatMap((s) => s.windows);
  if (stale) {
    const clock = result.fetchedAt ? clockOf(result.fetchedAt) : null;
    subEl.textContent = clock
      ? `实时通道过期了，下面是 ${clock} 的读数。关掉卡片再打开，或者重载应用能恢复实时。`
      : '实时通道过期了，下面是最后一次读数。关掉卡片再打开，或者重载应用能恢复实时。';
  } else if (all.length === 0) {
    subEl.textContent = '两段都没取到数，下面写的是原因。';
  } else {
    const tight = all.reduce((a, b) => (b.percent > a.percent ? b : a));
    subEl.textContent =
      tight.percent >= 90
        ? `最紧的${tight.label}窗口 ${tight.percent}%`
        : tight.percent >= 70
          ? `${tight.label}窗口 ${tight.percent}%，注意着点`
          : `都在安全区内，最紧的${tight.label}才 ${tight.percent}%`;
  }

  const age = result.fetchedAt ? Date.now() - Date.parse(result.fetchedAt) : NaN;
  const justRefreshed = Number.isFinite(age) && age < 180_000;
  stampEl.textContent = stale
    ? `${result.fetchedAt ? clockOf(result.fetchedAt) ?? '—' : '—'} 的读数 · ${justRefreshed ? '后台补给' : '已停止更新'}`
    : result.fetchedAt
      ? formatClock(result.fetchedAt)
      : '—';
  startTicking();
}

function fmtNum(n, digits = 0) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return n.toLocaleString('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function renderSpeed(snap) {
  if (!snap || !snap.ok) {
    speedEl.hidden = true;
    return;
  }
  const streaming = Boolean(snap.streaming);
  const last = snap.last ?? null;
  if (!streaming && !last) {
    speedEl.hidden = true;
    return;
  }
  speedEl.hidden = false;

  const head = document.createElement('div');
  head.className = 'speed-head';
  const title = document.createElement('span');
  title.className = 'speed-title';
  title.textContent = '输出速度';
  const state = document.createElement('span');
  state.className = streaming ? 'speed-live on' : 'speed-live';
  state.textContent = streaming ? '正在生成' : '空闲';
  head.append(title, state);

  const main = document.createElement('div');
  main.className = 'speed-main';
  const num = document.createElement('span');
  num.className = 'speed-num';
  const tps = streaming ? snap.tps : last?.tps ?? null;
  num.textContent = typeof tps === 'number' && tps > 0 ? fmtNum(tps, 1) : '—';
  const unit = document.createElement('span');
  unit.className = 'speed-unit';
  unit.textContent = streaming ? 'tok/s 估算中' : 'tok/s 上一段实测';
  main.append(num, unit);

  const facts = [];
  if (streaming) {
    if (snap.tokens) facts.push(`本次已出 ${fmtNum(snap.tokens)} tok`);
    if (typeof snap.avgTps === 'number') facts.push(`本段平均 ${fmtNum(snap.avgTps, 1)} tok/s`);
  } else if (last) {
    facts.push(`上一段 ${fmtNum(last.tokens)} tok`);
    if (typeof last.ms === 'number') facts.push(`${fmtNum(last.ms / 1000, 1)} 秒`);
    if (typeof last.cacheHitRatio === 'number') facts.push(`缓存 ${fmtNum(last.cacheHitRatio * 100)}%`);
    if (last.modelId) facts.push(last.modelId);
  }
  if (snap.calibration?.samples > 0) {
    facts.push(`估算已按 ${snap.calibration.samples} 次真实用量校准`);
  }

  const line = document.createElement('p');
  line.className = 'speed-facts';
  line.textContent = facts.join(' · ');

  speedEl.replaceChildren(head, main, line);
}

async function loadSpeed() {
  try {
    const res = await hana.api.fetch('/speed', { headers: { Accept: 'application/json' } });
    if (!res.ok) return;
    renderSpeed(await res.json());
  } catch {
    // 后端还没就绢就跳过这一轮，下次再试
  }
}

function startTicking() {
  if (ticking) return;
  ticking = setInterval(() => {
    if (!state?.sections) return;
    for (const section of state.sections) {
      if (!section.ok) continue;
      for (const win of section.windows) {
        if (win.secondsLeft === null) continue;
        win.secondsLeft = Math.max(0, win.secondsLeft - 1);
        const el = sectionsEl.querySelector(`[data-reset="${section.id}:${win.key}"]`);
        if (el) el.textContent = shortCountdown(win.secondsLeft);
      }
    }
  }, 1000);
}

function fatal(code, message) {
  return {
    ok: false,
    sections: [{ id: 'local', title: '本地', ok: false, code, message }],
    fetchedAt: new Date().toISOString(),
  };
}

async function readSnapshot() {
  try {
    const raw = await hana.storage.global.get(SNAPSHOT_KEY);
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.sections)) return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * 票据过期打不进 route，但存储通道还在：写一个请求键，后端的监听会去取一次数
 * 并把新快照落下，这里隔几秒读回来看有没有变新。
 */
async function refreshThroughSnapshot(previous) {
  try {
    await hana.storage.global.set(REFRESH_REQUEST_KEY, { at: Date.now() });
  } catch {
    return;
  }
  if (document.visibilityState !== 'visible') return;
  const before = previous?.fetchedAt ?? null;
  for (const wait of [800, 1600, 2800]) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    const fresh = await readSnapshot();
    if (!fresh) continue;
    if (before && fresh.fetchedAt === before) continue;
    render(fresh, { stale: true });
    return;
  }
}

async function load() {
  if (inFlight) return;
  inFlight = true;
  refreshBtn.disabled = true;
  try {
    const res = await hana.api.fetch('/quota', { headers: { Accept: 'application/json' } });
    if (!res.ok) {
      if (res.status === 403) {
        const snapshot = await readSnapshot();
        if (snapshot) {
          render(snapshot, { stale: true });
        } else {
          render(
            fatal(
              'SURFACE_EXPIRED',
              '这张卡片和后台之间的会话过期了（挂太久会出现），也没有留下上次的读数。关掉卡片重新打开，或重载应用即可恢复。',
            ),
          );
        }
        void refreshThroughSnapshot(snapshot);
        return;
      }
      render(fatal('HTTP_' + res.status, '本地后端没响应这个请求（' + res.status + '）。'));
      return;
    }
    render(await res.json());
  } catch (error) {
    render(fatal('NETWORK', '连不上应用自己的后端：' + (error?.message ?? String(error))));
  } finally {
    inFlight = false;
    refreshBtn.disabled = false;
  }
}

function schedule() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') load();
  }, REFRESH_MS);
}

refreshBtn.addEventListener('click', load);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    load();
    loadSpeed();
  }
});

await hana.ready();
await load();
schedule();
loadSpeed();
setInterval(() => {
  if (document.visibilityState === 'visible') loadSpeed();
}, SPEED_MS);
