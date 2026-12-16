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
/** 快照比这个旧就请后台补一次数，别让存储通道自己空转。 */
const SNAPSHOT_REFRESH_MS = 4 * 60_000;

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
let lastGood = null;
let ticking = null;
let pollTimer = null;
let inFlight = false;
/** 票据过期一次就再也回不来（宿主不会给同一个 iframe 换票），之后只走应用存储。 */
let ticketLost = false;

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

/** 只留最后一次真读数：票据断了又没快照时，拿它顶着比整页报错强。 */
function rememberGood(result) {
  const sections = Array.isArray(result?.sections) ? result.sections : [];
  if (!sections.some((section) => section?.ok)) return;
  const prev = lastGood?.fetchedAt ? Date.parse(lastGood.fetchedAt) : NaN;
  const next = result.fetchedAt ? Date.parse(result.fetchedAt) : NaN;
  if (Number.isFinite(prev) && Number.isFinite(next) && next < prev) return;
  lastGood = result;
}

function render(result, options = {}) {
  const stale = options.stale === true;
  if (!result || !Array.isArray(result.sections)) return;
  state = result;
  rememberGood(result);
  document.body.classList.toggle('stale', stale);
  sectionsEl.replaceChildren(...result.sections.map(buildSection));

  const all = result.sections.filter((s) => s.ok).flatMap((s) => s.windows);
  if (stale) {
    const clock = result.fetchedAt ? clockOf(result.fetchedAt) : null;
    subEl.textContent = clock
      ? `实时通道过期了，下面是 ${clock} 的读数，后台会经存储通道接着补。关掉卡片再打开能恢复实时。`
      : '实时通道过期了，下面是最后一次读数，后台会经存储通道接着补。关掉卡片再打开能恢复实时。';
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
  if (typeof options.sub === 'string') subEl.textContent = options.sub;
  stampEl.textContent = stale
    ? `${result.fetchedAt ? clockOf(result.fetchedAt) ?? '—' : '—'} 的读数 · ${justRefreshed ? '后台补给' : '读数偏旧'}`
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
  // 票据断了这一路也是 403，一秒一次白打，直接停。
  if (ticketLost) return;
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

/**
 * 宿主回的存储读数是 { key, value } 包了一层的，真正的内容在 value 里。
 * 早先直接当快照用，等于永远读不到，过期后的回落通道一直没生效。
 */
function snapshotPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const value = 'value' in raw ? raw.value : raw;
  if (!value || typeof value !== 'object' || !Array.isArray(value.sections)) return null;
  return value;
}

async function readSnapshot() {
  try {
    return snapshotPayload(await hana.storage.global.get(SNAPSHOT_KEY));
  } catch {
    return null;
  }
}

async function requestBackendRefresh() {
  try {
    await hana.storage.global.set(REFRESH_REQUEST_KEY, { at: Date.now() });
    return true;
  } catch {
    return false;
  }
}

function snapshotAge(snapshot) {
  const t = snapshot?.fetchedAt ? Date.parse(snapshot.fetchedAt) : NaN;
  return Number.isFinite(t) ? Date.now() - t : Infinity;
}

/** 读到新快照就画出来；没有更新的就什么都不动，别把已有的读数刷没。 */
async function pullSnapshot() {
  const snapshot = await readSnapshot();
  if (!snapshot) return null;
  const shown = state?.fetchedAt ?? null;
  if (shown && snapshot.fetchedAt === shown) return snapshot;
  render(snapshot, { stale: true });
  return snapshot;
}

/**
 * 票据断了之后的唯一通路：先画手上有的读数，再请后台补一次数，等它把新快照落下。
 * 后端的存储监听会去取数（60 秒内不重复打外部接口），卡片这边只管读回来看。
 */
async function loadThroughSnapshot() {
  const snapshot = (await pullSnapshot()) ?? lastGood ?? null;
  if (snapshot) render(snapshot, { stale: true });
  if (snapshotAge(snapshot) < SNAPSHOT_REFRESH_MS) return;
  const before = snapshot?.fetchedAt ?? null;
  if (!(await requestBackendRefresh())) return;
  if (document.visibilityState !== 'visible') return;
  for (const wait of [900, 1500, 2200, 3000, 4000]) {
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
    if (ticketLost) {
      await loadThroughSnapshot();
      return;
    }
    const res = await hana.api.fetch('/quota', { headers: { Accept: 'application/json' } });
    if (!res.ok) {
      if (res.status === 403) {
        ticketLost = true;
        await loadThroughSnapshot();
        if (!state || !Array.isArray(state.sections) || !state.sections.some((s) => s.ok)) {
          render(
            fatal(
              'SURFACE_EXPIRED',
              '这张卡片和后台之间的票据过期了，应用存储里也还没落下过读数。关掉卡片重新打开即可恢复。',
            ),
            { sub: '卡片和后台的票据断了，正在经存储通道等一次补给；等不到就关掉卡片重新打开。' },
          );
        }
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

// 票据断了以后，后台把新快照写下来这一刻就是最好的更新时机，不用等下一轮轮询。
try {
  hana.storage.global.onChanged((keys) => {
    if (!ticketLost) return;
    if (!Array.isArray(keys) || !keys.includes(SNAPSHOT_KEY)) return;
    void pullSnapshot();
  });
} catch {
  // 订阅不上就靠轮询
}

await hana.ready();
await load();
schedule();
loadSpeed();
setInterval(() => {
  if (document.visibilityState === 'visible') loadSpeed();
}, SPEED_MS);
