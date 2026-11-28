import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { definePluginApp, experimental_Icon as Icon, useBbNavigate, useRpc, type ExperimentalBadge } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './server';
import type { BbTree, HostInfo, Proc, ProcGroup, Sample } from './core';
import { ICONS } from './icons';
import './style.css';

type Config = { host: string; enabled: boolean; minutes: number; source: 'local' | 'ssh' | 'history' };
type Spark = { at: number; cpu: number | null; memory: number; disk: number };
type Summary = { config: Config; label: string; latest: Sample | null; error: string | null; attempt: number | null; busy: boolean; stale: boolean; spark: Spark[]; info: HostInfo; bb: BbTree | null };
type Point = Record<'cpu' | 'cpuMax' | 'user' | 'system' | 'iowait' | 'steal' | 'memory' | 'swap' | 'disk' | 'load' | 'rx' | 'tx' | 'read' | 'write' | 'psiCpu' | 'psiMemory' | 'psiIo' | 'tcp' | 'bbRss' | 'bbCpu' | 'apps' | 'cache', number | null> & { at: number };
type Status = Summary & { hours: number; bucketMs: number; intervalMs: number; stored: number; oldest: number | null; series: Point[]; procs: Proc[]; groups: ProcGroup[]; procsAt: number | null; history: { bytes: number; files: number; limitBytes: number } | null };

// ── palette, thresholds & formatting ────────────────────────────────────────
const C = { cpu: '#0a84ff', mem: '#2fd4c0', disk: '#64c8ff', net: '#bf5af2', net2: '#ff4f8b', bb: '#ff9f0a', sys: '#8e8ef5', warn: '#ff9f0a', bad: '#ff453a', good: '#32d74b' };
const LIMITS = { cpu: [75, 92], memory: [80, 92], disk: [80, 92], swap: [30, 70], loadPerCore: [0.8, 1.2], psiCpu: [10, 30], psiMemory: [1, 10], psiIo: [5, 20] } as const;
type Tone = 'good' | 'warn' | 'bad';
const tone = (v: number | null | undefined, [warn, bad]: readonly [number, number]): Tone => v == null ? 'good' : v >= bad ? 'bad' : v >= warn ? 'warn' : 'good';
const toneColor = (v: number | null | undefined, limits: readonly [number, number], base: string) => ({ good: base, warn: C.warn, bad: C.bad })[tone(v, limits)];
const TONE_LABEL: Record<Tone, string> = { good: 'Normal', warn: 'Elevated', bad: 'High' };

const pct = (v: number | null | undefined) => v == null ? '—' : (v < 10 && v > 0 ? v.toFixed(1) : v.toFixed(0)) + '%';
const bytes = (v: number | null | undefined) => {
  if (v == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, x = v;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return (i === 0 || x >= 100 ? x.toFixed(0) : x.toFixed(1)) + ' ' + units[i];
};
const rate = (v: number | null | undefined) => v == null ? '—' : bytes(v) + '/s';
/** Two rates in one unit, e.g. "↓91 ↑134 KB/s" or "R 1.1 · W 52 KB/s". */
const ratePair = (a: number | null | undefined, b: number | null | undefined, [la, lb]: [string, string], sep = ' ') => {
  if (a == null && b == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0; const top = Math.max(a ?? 0, b ?? 0);
  while (top / 1024 ** i >= 1024 && i < units.length - 1) i++;
  if (i === 0 && top >= 1) i = top >= 1024 ? 1 : 0;
  const f = (v: number | null | undefined) => { if (v == null) return '—'; const x = v / 1024 ** i; return x >= 10 || i === 0 ? x.toFixed(0) : x.toFixed(1); };
  return `${la}${f(a)}${sep}${lb}${f(b)} ${units[i]}/s`;
};
const count = (v: number | null | undefined) => v == null ? '—' : Math.round(v).toLocaleString('en-US');
const ago = (at: number | null | undefined, now: number) => {
  if (!at) return '—';
  const s = Math.max(0, Math.round((now - at) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
};
const duration = (ms: number) => {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60 ? (m % 60) + 'm' : ''}`.trim() : `${Math.floor(m / 1440)}d ${Math.floor(m % 1440 / 60)}h`;
};
const uptime = (s: number) => duration(s * 1000);
const clock = (at: number, withDay: boolean) => new Date(at).toLocaleString('en-US', withDay ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false } : { hour: '2-digit', minute: '2-digit', hour12: false });
const coresOf = (s: Sample | null | undefined) => s?.cores ?? 1;
const load1 = (s: Sample) => Number(s.load.split(' ')[0]);
/** Judged on the client too, so a cached answer from a while ago never reads as live. */
function isStale(s: Sample | null | undefined, config: Config, now: number) {
  return !!s && now - s.at > Math.max(3 * Math.max(config.source === 'history' ? 5 : 1, config.minutes) * 60000, 180000);
}
function memoryPressure(s: Sample): Tone {
  return s.psi?.memory != null ? tone(s.psi.memory, LIMITS.psiMemory) : tone(s.memory, LIMITS.memory);
}
function worstPressure(s: Sample): { tone: Tone; value: number | null; label: string } {
  const all = [
    { tone: tone(s.psi?.cpu, LIMITS.psiCpu), value: s.psi?.cpu ?? null, label: 'CPU' },
    { tone: tone(s.psi?.memory, LIMITS.psiMemory), value: s.psi?.memory ?? null, label: 'Memory' },
    { tone: tone(s.psi?.io, LIMITS.psiIo), value: s.psi?.io ?? null, label: 'IO' },
  ];
  const rank = { good: 0, warn: 1, bad: 2 };
  return all.sort((a, b) => rank[b.tone] - rank[a.tone] || (b.value ?? 0) - (a.value ?? 0))[0];
}

// ── hooks ───────────────────────────────────────────────────────────────────
// Stale-while-revalidate: the last answer per key lives in memory (survives remounts, e.g. the
// footer disclosure opening again) and in localStorage (survives reloads), so views paint at once.
const memoryCache = new Map<string, unknown>();
const STORE_PREFIX = 'server-watch:v1:';
function readCache<T>(key: string): T | null {
  if (memoryCache.has(key)) return memoryCache.get(key) as T;
  try {
    const raw = localStorage.getItem(STORE_PREFIX + key);
    if (raw) { const value = JSON.parse(raw) as T; memoryCache.set(key, value); return value; }
  } catch { /* storage unavailable or corrupt: fall back to a fresh read */ }
  return null;
}
function writeCache(key: string, value: unknown) {
  memoryCache.set(key, value);
  try { localStorage.setItem(STORE_PREFIX + key, JSON.stringify(value)); } catch { /* quota or private mode */ }
}
function usePolling<T>(key: string, read: () => Promise<T>, everyMs: number, deps: unknown[]) {
  const [data, setData] = useState<T | null>(() => readCache<T>(key)), [error, setError] = useState('');
  const shownKey = useRef(key);
  if (shownKey.current !== key) { shownKey.current = key; const cached = readCache<T>(key); if (cached) setData(cached); }
  const reload = useCallback(() => read().then(v => { writeCache(key, v); setData(v); setError(''); }, e => setError(String(e?.message ?? e))), [key, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let live = true;
    const tick = () => { if (live && document.visibilityState !== 'hidden') void reload(); };
    tick();
    const timer = setInterval(tick, everyMs);
    document.addEventListener('visibilitychange', tick);
    return () => { live = false; clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [reload, everyMs]);
  return { data, setData, error, setError, reload };
}
function useNow(everyMs = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), everyMs); return () => clearInterval(t); }, [everyMs]);
  return now;
}
function useWidth<E extends HTMLElement>() {
  const ref = useRef<E>(null), [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, size.w, size.h] as const;
}

// ── primitives ──────────────────────────────────────────────────────────────
function Card({ title, aside, children, className = '' }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return <section className={'vw-card ' + className}>
    <header className="vw-card-head"><h2>{title}</h2>{aside && <div className="vw-card-aside">{aside}</div>}</header>
    {children}
  </section>;
}
function Bar({ value, color }: { value: number | null | undefined; color: string }) {
  return <div className="vw-bar"><i style={{ width: Math.max(value ? 1.5 : 0, Math.min(100, value ?? 0)) + '%', background: color }} /></div>;
}
function Pill({ t, text }: { t: Tone; text?: string }) {
  return <span className={'vw-pill vw-pill-' + t}><i />{text ?? TONE_LABEL[t]}</span>;
}
function Chevron({ open }: { open?: boolean }) {
  return <Icon name="vw-chevron" aria-hidden="true" className={'vw-icon vw-chev' + (open ? ' vw-chev-open' : '')} />;
}
/** A Vorssaint-style row: "› Label ━━━━──── value". Clicking reveals the detail. */
function Row({ label, value, bar, color, detail, children }: { label: string; value: ReactNode; bar?: number | null; color?: string; detail?: ReactNode; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <div className="vw-row">
    <button type="button" className={'vw-row-head' + (bar === undefined ? ' vw-row-nobar' : '')} onClick={() => detail && setOpen(o => !o)} aria-expanded={detail ? open : undefined} disabled={!detail}>
      <span className="vw-row-chev">{detail ? <Chevron open={open} /> : null}</span>
      <span className="vw-row-label">{label}</span>
      {bar !== undefined && <Bar value={bar} color={color ?? C.cpu} />}
      <span className="vw-row-value">{value}</span>
    </button>
    {children}
    {open && detail && <div className="vw-row-detail">{detail}</div>}
  </div>;
}
function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <div className="vw-disclosure">
    <button type="button" className="vw-disclosure-head" aria-expanded={open} onClick={() => setOpen(o => !o)}><Chevron open={open} />{label}</button>
    {open && <div className="vw-disclosure-body">{children}</div>}
  </div>;
}
function KV({ label, value, dot, title }: { label: ReactNode; value: ReactNode; dot?: string; title?: string }) {
  return <div className="vw-kv" title={title}><span>{dot && <i className="vw-swatch" style={{ background: dot }} />}{label}</span><b>{value}</b></div>;
}

/** Grown trends stop here so a sparse series never turns into a tall empty canvas. */
const GROW_MAX = 104;
type Line = { key: keyof Point; color: string; label: string; fill?: boolean; dashed?: boolean };
type Span = { from: number; to: number; gap: number };
function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v)), m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}
/** Trend with a dashed ceiling and a value chip, soft fill and a hover readout. */
function Trend({ points, lines, span, max, format, height: minHeight = 44, grow }: { points: Point[]; lines: Line[]; span: Span; max?: number; format: (v: number) => string; height?: number; grow?: boolean }) {
  const [ref, width, measured] = useWidth<HTMLDivElement>();
  const height = grow ? Math.min(GROW_MAX, Math.max(minHeight, measured)) : minHeight;
  const [hover, setHover] = useState<number | null>(null);
  const { from, to, gap } = span;
  const top = 8, bottom = 2, plotH = height - top - bottom;
  const val = (p: Point, l: Line) => p[l.key] as number | null;
  const dataMax = Math.max(0, ...points.flatMap(p => lines.map(l => val(p, l) ?? 0)));
  const yMax = max ?? niceMax(dataMax * 1.15);
  const x = (at: number) => (at - from) / Math.max(1, to - from) * width;
  const y = (v: number) => top + plotH - Math.min(1, Math.max(0, v / yMax)) * plotH;
  const segments = (l: Line) => {
    const out: [number, number][][] = [];
    let cur: [number, number][] = [], prev: Point | undefined;
    for (const p of points) {
      const v = val(p, l);
      if (p.at < from) { prev = p; continue; }
      if (v == null || (prev && p.at - prev.at > gap)) { if (cur.length) out.push(cur); cur = []; }
      if (v != null) cur.push([x(p.at), y(v)]);
      prev = p;
    }
    if (cur.length) out.push(cur);
    return out;
  };
  const id = useMemo(() => 'vwt' + Math.random().toString(36).slice(2, 8), []);
  const hovered = hover == null ? null : points[hover];
  return <div ref={ref} className={'vw-trend' + (grow ? ' vw-trend-grow' : '')} style={grow ? { minHeight } : { height }}
    onPointerMove={e => {
      if (!points.length || !width) return;
      const at = from + (e.clientX - e.currentTarget.getBoundingClientRect().left) / width * (to - from);
      let best = 0;
      for (let i = 1; i < points.length; i++) if (Math.abs(points[i].at - at) < Math.abs(points[best].at - at)) best = i;
      setHover(best);
    }}
    onPointerLeave={() => setHover(null)}>
    {width > 0 && <svg width={width} height={height} aria-hidden="true">
      <defs>{lines.filter(l => l.fill).map(l => <linearGradient key={l.key} id={id + l.key} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={l.color} stopOpacity=".36" /><stop offset="100%" stopColor={l.color} stopOpacity=".02" />
      </linearGradient>)}</defs>
      <line className="vw-ceiling" x1="0" x2={width} y1={top} y2={top} />
      <line className="vw-floor" x1="0" x2={width} y1={top + plotH + .5} y2={top + plotH + .5} />
      {lines.map(l => segments(l).map((seg, i) => {
        const d = seg.map(([px, py], j) => `${j ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`).join('');
        return <g key={l.key + i}>
          {l.fill && seg.length > 1 && <path d={`${d}L${seg.at(-1)![0]},${top + plotH}L${seg[0][0]},${top + plotH}Z`} fill={`url(#${id}${l.key})`} />}
          {seg.length === 1 ? <circle cx={seg[0][0]} cy={seg[0][1]} r="2" fill={l.color} />
            : <path d={d} fill="none" stroke={l.color} strokeWidth={l.dashed ? 1 : 1.6} strokeDasharray={l.dashed ? '2 3' : undefined} strokeLinejoin="round" strokeLinecap="round" />}
        </g>;
      }))}
      {hovered && <line className="vw-cross" x1={x(hovered.at)} x2={x(hovered.at)} y1={top} y2={top + plotH} />}
      {hovered && lines.map(l => { const v = val(hovered, l); return v == null ? null : <circle key={l.key} cx={x(hovered.at)} cy={y(v)} r="3" fill="var(--vw-card)" stroke={l.color} strokeWidth="1.8" />; })}
    </svg>}
    <span className="vw-chip">{format(yMax)}</span>
    {hovered && <div className="vw-tip" style={{ left: Math.min(Math.max(x(hovered.at), 64), width - 64) }}>
      <div className="vw-tip-time">{clock(hovered.at, to - from > 86400000)}</div>
      {lines.map(l => { const v = val(hovered, l); return <div key={l.key}><i style={{ background: l.color }} />{l.label}<b>{v == null ? '—' : format(v)}</b></div>; })}
    </div>}
    {!points.length && <div className="vw-trend-empty">No data in this range</div>}
  </div>;
}

function Cores({ usage }: { usage: (number | null)[] }) {
  return <div className="vw-cores" aria-label="Per-core load">{usage.map((u, i) => <div key={i} className="vw-core" title={`Core ${i}: ${pct(u)}`}>
    <div className="vw-core-col"><i style={{ height: Math.max(u ? 4 : 0, u ?? 0) + '%', background: toneColor(u, LIMITS.cpu, C.cpu) }} /></div>
    <span>{i}</span>
  </div>)}</div>;
}
function Vital({ label, value, sub, color, icon }: { label: string; value: ReactNode; sub?: ReactNode; color?: string; icon: string }) {
  return <div className="vw-vital">
    <div className="vw-vital-label"><Icon name={icon} aria-hidden="true" className="vw-icon" />{label}</div>
    <div className="vw-vital-value" style={color ? { color } : undefined}>{value}</div>
    {sub && <div className="vw-vital-sub">{sub}</div>}
  </div>;
}

// ── dashboard ───────────────────────────────────────────────────────────────
const RANGES = [{ h: 1, l: '1h' }, { h: 6, l: '6h' }, { h: 24, l: '24h' }, { h: 72, l: '3d' }, { h: 168, l: '7d' }];
const BB_PARTS: Record<BbTree['parts'][number]['part'], { label: string; hint: string }> = {
  server: { label: 'Server', hint: 'Web server and API' },
  daemon: { label: 'Host daemon', hint: 'Threads, terminals, file watchers' },
  plugins: { label: 'Plugins', hint: 'Plugin worker processes' },
  agents: { label: 'Agents & terminals', hint: 'claude, codex, shells, dev servers' },
  launcher: { label: 'Launcher', hint: 'bb-app process' },
};

function Page() {
  const rpc = useRpc<typeof rpcContract>();
  const [hours, setHoursState] = useState<number>(() => readCache<number>('hours') ?? 6), [pending, setPending] = useState(false);
  const setHours = (h: number) => { writeCache('hours', h); setHoursState(h); };
  const [procView, setProcView] = useState<'apps' | 'procs'>('apps'), [sortBy, setSortBy] = useState<'cpu' | 'rss'>('cpu'), [allProcs, setAllProcs] = useState(false);
  const [unitsOpen, setUnitsOpen] = useState(false);
  const { data, error, setError, reload } = usePolling<Status>(`status:${hours}`, () => rpc.call('status', { hours }) as unknown as Promise<Status>, 15000, [rpc, hours]);
  const now = useNow(1000);
  const s = data?.latest;
  const series = data?.series ?? [];

  // Fit the time axis to the data when history covers under a quarter of the range.
  const to = Math.floor(now / 15000) * 15000, rangeFrom = to - hours * 3600000;
  const firstAt = series.find(p => p.at >= rangeFrom)?.at;
  const fitted = firstAt != null && (to - firstAt) < 0.6 * (to - rangeFrom);
  const span: Span = { from: fitted ? firstAt! - (data?.bucketMs ?? 60000) : rangeFrom, to, gap: Math.max((data?.bucketMs ?? 60000) * 2.5, 180000) };

  const state = !data ? 'loading' : !data.config.enabled ? 'paused' : data.error ? 'error' : data.stale || isStale(s, data.config, now) ? 'stale' : s ? 'live' : 'waiting';
  const stateLabel = { loading: 'Loading', paused: 'Paused', error: 'Error', stale: 'Stale', live: 'Live', waiting: 'Waiting' }[state];
  const k = coresOf(s);
  const rows = useMemo(() => {
    const list = procView === 'apps'
      ? (data?.groups ?? []).map(g => ({ key: g.name, name: g.name, sub: g.count > 1 ? `×${g.count}` : '', cpu: g.cpu, rss: g.rss }))
      : (data?.procs ?? []).map(p => ({ key: String(p.pid), name: p.name, sub: String(p.pid), cpu: p.cpu, rss: p.rss }));
    return list.sort((a, b) => sortBy === 'cpu' ? (b.cpu ?? -1) - (a.cpu ?? -1) || b.rss - a.rss : b.rss - a.rss).slice(0, 10);
  }, [data?.groups, data?.procs, procView, sortBy]);
  const shown = allProcs ? rows : rows.slice(0, 5);
  const maxRss = Math.max(1, ...rows.map(r => r.rss)), maxCpu = Math.max(0.01, ...rows.map(r => r.cpu ?? 0));
  const swapPct = s?.swapTotal ? 100 * (s.swapUsed ?? 0) / s.swapTotal : null;
  const alerts = !s ? [] : [
    s.disk >= 85 && `Disk ${pct(s.disk)} full`,
    s.inode >= 85 && `Inodes ${pct(s.inode)} used`,
    s.memory >= 90 && `Memory ${pct(s.memory)} used`,
    swapPct != null && swapPct >= 50 && `Swap ${pct(swapPct)} used`,
    (s.psi?.memory ?? 0) >= LIMITS.psiMemory[1] && `Memory pressure ${pct(s.psi!.memory)}`,
    (s.psi?.io ?? 0) >= LIMITS.psiIo[1] && `IO pressure ${pct(s.psi!.io)}`,
    s.steal != null && s.steal >= 10 && `CPU steal ${pct(s.steal)}: noisy neighbours on the host`,
    !!s.oomKills && `${s.oomKills} OOM kill${s.oomKills > 1 ? 's' : ''} since boot`,
    !!s.failedUnits?.length && `Failed units: ${s.failedUnits.join(', ')}`,
  ].filter(Boolean) as string[];

  // "Used" is MemTotal − MemAvailable: apps + shared/tmpfs + kernel (unreclaimable slab, page tables…).
  // File cache sits outside "used" (it is reclaimable), so it is drawn last and lighter.
  const memParts = s ? [
    { label: 'Apps', v: s.memApps, c: C.mem },
    { label: 'Shared', v: s.memShared, c: C.sys },
    { label: 'Kernel', hint: 'Kernel and other non-app memory: unreclaimable slab, page tables, stacks', v: s.memoryUsed != null ? Math.max(0, s.memoryUsed - (s.memApps ?? 0) - (s.memShared ?? 0)) : undefined, c: C.bb },
    { label: 'Cache', v: s.memCache, c: 'var(--vw-cache)', hint: 'File cache: reclaimable, not counted as used' },
  ] : [];
  const worst = s ? worstPressure(s) : null;

  return <div className="vw vw-page">
    <header className="vw-head">
      <div className="vw-head-title">
        <Icon name="vw-server" aria-hidden="true" className="vw-icon vw-head-icon" />
        <h1>{data?.label ?? 'Server Watch'}</h1>
        <span className="vw-head-specs">{[data?.info.os?.replace(/ LTS$/, ''), s && `${s.cores ?? '?'} vCPU`, s && `${bytes(s.memoryTotal)} RAM`, s && `${bytes(s.diskTotal)} disk`].filter(Boolean).join(' · ')}</span>
      </div>
      <div className="vw-head-actions">
        <span className={'vw-status is-' + state}><i />{stateLabel}{s && <small>{ago(s.at, now)}</small>}</span>
        {fitted && <span className="vw-muted" title="History is shorter than the selected range">last {duration(to - firstAt!)}</span>}
        <div className="vw-segment" role="group" aria-label="Chart range">{RANGES.map(r => <button key={r.h} aria-pressed={hours === r.h} onClick={() => setHours(r.h)}>{r.l}</button>)}</div>
        <button className="vw-iconbtn" title="Sample now" aria-label="Refresh" disabled={pending || !data?.config.enabled} onClick={async () => {
          setPending(true);
          try { await rpc.call('refresh', null); await reload(); } catch (e) { setError(String(e)); } finally { setPending(false); }
        }}><Icon name="vw-refresh" aria-hidden="true" className={'vw-icon' + (pending ? ' vw-spin' : '')} /></button>
      </div>
    </header>

    {(error || data?.error) && <div role="alert" className="vw-alert vw-alert-bad">{error || data?.error}</div>}
    {alerts.length > 0 && <div role="status" className="vw-alert">{alerts.join(' · ')}</div>}

    {!s ? <div className="vw-empty">{!data ? 'Loading metrics…' : !data.config.enabled ? 'Monitoring is paused. Turn it on in Settings → Server Watch.' : data.config.source !== 'local' && !data.config.host ? 'Set an SSH alias in Settings → Server Watch.' : 'The first sample arrives in a few seconds…'}</div> : <>
      <div className="vw-vitals">
        <Vital icon="vw-cpu" label="CPU" value={pct(s.cpu)} color={toneColor(s.cpu, LIMITS.cpu, '')} sub={`Load ${(load1(s) / k).toFixed(2)}/core`} />
        <Vital icon="vw-memory" label="Memory" value={pct(s.memory)} color={toneColor(s.memory, LIMITS.memory, '')} sub={`${bytes(s.memoryUsed)} / ${bytes(s.memoryTotal)}`} />
        <Vital icon="vw-disk" label="Disk" value={pct(s.disk)} color={toneColor(s.disk, LIMITS.disk, '')} sub={`${bytes(s.diskAvailable)} free`} />
        <Vital icon="vw-gauge" label="Pressure" value={<Pill t={worst!.tone} />} sub={worst!.value == null ? 'PSI unavailable' : `${worst!.label} PSI ${pct(worst!.value)}`} />
      </div>

      <div className={'vw-grid' + (data.bb ? '' : ' vw-grid-nobb')}>
        <Card title="Hardware usage" className="vw-a-hw">
          <Row label="CPU" bar={s.cpu} color={toneColor(s.cpu, LIMITS.cpu, C.cpu)} value={pct(s.cpu)}
            detail={<>
              <div className="vw-kv-grid">
                <KV label="User" value={pct(s.user)} /><KV label="System" value={pct(s.system)} />
                <KV label="IO wait" value={pct(s.iowait)} /><KV label="Steal" value={pct(s.steal)} />
                <KV label="Cores busy" value={s.cpu == null ? '—' : `${(s.cpu * k / 100).toFixed(2)} of ${k}`} /><KV label="Load 1/5/15" value={s.load} />
              </div>
              {s.coreUsage && s.coreUsage.length > 1 && <Cores usage={s.coreUsage} />}
            </>}>
            <Trend points={series} span={span} max={100} format={pct} height={44}
              lines={[{ key: 'cpu', label: 'Average', color: C.cpu, fill: true }, { key: 'cpuMax', label: 'Peak', color: C.cpu, dashed: true }]} />
          </Row>
          <Row label="Disk" bar={s.disk} color={toneColor(s.disk, LIMITS.disk, C.disk)} value={pct(s.disk)}
            detail={<div className="vw-kv-grid">
              <KV label="Used" value={bytes(s.diskUsed)} /><KV label="Free" value={bytes(s.diskAvailable)} />
              <KV label="Size" value={bytes(s.diskTotal)} /><KV label="Inodes" value={pct(s.inode)} />
            </div>}>
            <Trend points={series} span={span} max={100} format={pct} height={30} lines={[{ key: 'disk', label: 'Used', color: C.disk, fill: true }]} />
          </Row>
          {s.swapTotal ? <Row label="Swap" bar={swapPct} color={toneColor(swapPct, LIMITS.swap, C.sys)} value={pct(swapPct)} /> : null}
          <Row label="Pressure" value={s.psi ? <span className="vw-psi-inline">CPU {pct(s.psi.cpu)} · Mem {pct(s.psi.memory)} · IO {pct(s.psi.io)}</span> : 'n/a'}
            detail={s.psi ? <>
              <div className="vw-kv-grid vw-kv-grid-3">
                <KV label="CPU" value={<>{pct(s.psi.cpu)} <small>/ {pct(s.psi.cpu60)}</small></>} />
                <KV label="Memory" value={<>{pct(s.psi.memory)} <small>/ {pct(s.psi.memory60)}</small></>} />
                <KV label="IO" value={<>{pct(s.psi.io)} <small>/ {pct(s.psi.io60)}</small></>} />
              </div>
              <p className="vw-muted vw-note">Share of time tasks stalled waiting for the resource, 10 s / 60 s averages.</p>
              <Trend points={series} span={span} format={pct} height={40}
                lines={[{ key: 'psiCpu', label: 'CPU', color: C.cpu }, { key: 'psiMemory', label: 'Memory', color: C.mem }, { key: 'psiIo', label: 'IO', color: C.disk }]} />
            </> : undefined} />
        </Card>

        <Card title={<>Memory <Pill t={memoryPressure(s)} text={`${TONE_LABEL[memoryPressure(s)]} pressure`} /></>} className="vw-a-mem" aside={<><b className="vw-mem-pct" title={`${bytes(s.memoryUsed)} of ${bytes(s.memoryTotal)} used`} style={{ color: toneColor(s.memory, LIMITS.memory, '') }}>{pct(s.memory)}</b></>}>
          <div className="vw-stack" role="img" aria-label="Memory composition">
            {memParts.map(p => p.v && s.memoryTotal ? <i key={p.label} title={`${p.label}: ${bytes(p.v)}`} style={{ width: 100 * p.v / s.memoryTotal + '%', background: p.c }} /> : null)}
          </div>
          <div className="vw-kv-grid">
            {memParts.map(p => <KV key={p.label} dot={p.c} label={p.label} value={bytes(p.v)} title={'hint' in p ? p.hint : undefined} />)}
          </div>
          <div className="vw-kv-grid">
            <KV label="Available" value={bytes(s.memoryTotal != null && s.memoryUsed != null ? s.memoryTotal - s.memoryUsed : undefined)} />
            <KV label="Swap" value={s.swapTotal ? `${bytes(s.swapUsed)} / ${bytes(s.swapTotal)}` : 'Off'} />
          </div>
          <Trend points={series} span={span} max={100} format={pct} height={48} grow lines={[{ key: 'memory', label: 'Used', color: C.mem, fill: true }]} />
          {s.swapTotal ? <Disclosure label="Swap activity">
            <div className="vw-kv-grid"><KV label="Swap in" value={rate(s.swapInRate)} /><KV label="Swap out" value={rate(s.swapOutRate)} /></div>
          </Disclosure> : null}
        </Card>

        <Card title="Network & disk I/O" className="vw-a-net" aside={s.iface && <span className="vw-muted">{s.iface}</span>}>
          <div className="vw-pair">
            <div><span className="vw-pair-label"><Icon name="vw-down" aria-hidden="true" className="vw-icon" />In</span><b style={{ color: C.net }}>{rate(s.rxRate)}</b></div>
            <div><span className="vw-pair-label"><Icon name="vw-up" aria-hidden="true" className="vw-icon" />Out</span><b style={{ color: C.net2 }}>{rate(s.txRate)}</b></div>
          </div>
          <Trend points={series} span={span} format={rate} height={48} grow lines={[{ key: 'rx', label: 'In', color: C.net, fill: true }, { key: 'tx', label: 'Out', color: C.net2 }]} />
          <KV label="Disk I/O" value={ratePair(s.readRate, s.writeRate, ['R ', 'W '], ' · ')} />
          <Disclosure label="Disk I/O & sockets">
            <Trend points={series} span={span} format={rate} height={40} lines={[{ key: 'read', label: 'Read', color: C.disk, fill: true }, { key: 'write', label: 'Write', color: C.mem }]} />
            <div className="vw-kv-grid">
              <KV label="TCP connections" value={count(s.tcp)} /><KV label="TIME_WAIT" value={count(s.tcpTimeWait)} />
              <KV label="Open files" value={count(s.openFiles)} /><KV label="Processes" value={count(s.processes)} />
            </div>
          </Disclosure>
        </Card>

        {data.bb && <Card title="BB processes" className="vw-a-bb" aside={<span className="vw-muted">{bytes(data.bb.rss)} · {data.bb.count} procs</span>}>
          <div className="vw-bb vw-bb-head"><span>Part</span><span /><span>Memory</span><span>CPU</span></div>
          {data.bb.parts.filter(p => p.rss >= 1024 * 1024).map(p => <div key={p.part} className="vw-bb" title={`${BB_PARTS[p.part].hint} · ${p.count} process${p.count > 1 ? 'es' : ''}`}>
            <span className="vw-row-label">{BB_PARTS[p.part].label}</span>
            <Bar value={100 * p.rss / data.bb!.rss} color={C.bb} />
            <b className="vw-bb-num">{bytes(p.rss)}</b>
            <small className={'vw-bb-cpu' + (!p.cpu ? ' vw-dim' : '')}>{p.cpu == null ? '—' : pct(p.cpu * k)}</small>
          </div>)}
          <div className="vw-caption"><span>Memory over time</span><span>{pct(100 * data.bb.rss / (s.memoryTotal ?? 1))} of RAM</span></div>
          <Trend points={series} span={span} format={bytes} height={40} grow lines={[{ key: 'bbRss', label: 'BB memory', color: C.bb, fill: true }]} />
        </Card>}

        {rows.length > 0 && <Card title="Top processes" className="vw-procs vw-a-procs" aside={<>
        <div className="vw-segment" role="group" aria-label="Grouping"><button aria-pressed={procView === 'apps'} onClick={() => setProcView('apps')}>Apps</button><button aria-pressed={procView === 'procs'} onClick={() => setProcView('procs')}>Procs</button></div>
        <div className="vw-segment" role="group" aria-label="Sort by"><button aria-pressed={sortBy === 'cpu'} onClick={() => setSortBy('cpu')}>CPU</button><button aria-pressed={sortBy === 'rss'} onClick={() => setSortBy('rss')}>RAM</button></div>
      </>}>
        <div className="vw-proc vw-proc-head"><span>{procView === 'apps' ? 'Application' : 'Process'}</span><span>CPU · % of one core</span><span>Memory</span></div>
        {shown.map(r => <div className="vw-proc" key={r.key}>
          <span className="vw-proc-name"><b title={r.name}>{r.name}</b>{r.sub && <small>{r.sub}</small>}</span>
          <span className="vw-proc-metric"><Bar value={r.cpu == null ? 0 : 100 * r.cpu / maxCpu} color={C.cpu} /><b>{r.cpu == null ? '—' : pct(r.cpu * k)}</b></span>
          <span className="vw-proc-metric"><Bar value={100 * r.rss / maxRss} color={C.mem} /><b>{bytes(r.rss)}</b></span>
        </div>)}
        {rows.length > 5 && <button type="button" className="vw-more" onClick={() => setAllProcs(v => !v)}>{allProcs ? 'Show top 5' : `Show all ${rows.length}`}<Chevron open={allProcs} /></button>}
      </Card>}
      </div>

      <footer className="vw-strip">
        <span><Icon name="vw-clock" aria-hidden="true" className="vw-icon" />Up {uptime(s.uptime)}</span>
        {data.info.cpuModel && <span title={data.info.cpuModel}><Icon name="vw-cpu" aria-hidden="true" className="vw-icon" />{data.info.cpuModel.replace(/\(R\)|\(TM\)|CPU|@.*$/g, '').replace(/\s+/g, ' ').trim()}</span>}
        {data.info.kernel && <span><Icon name="vw-server" aria-hidden="true" className="vw-icon" />Linux {data.info.kernel.split('-')[0]}</span>}
        <span><Icon name="vw-list" aria-hidden="true" className="vw-icon" />{count(s.processes)} procs</span>
        <span className={s.oomKills ? 'vw-bad' : ''}><Icon name="vw-shield" aria-hidden="true" className="vw-icon" />{count(s.oomKills)} OOM</span>
        {s.failedUnits && (s.failedUnits.length
          ? <button type="button" className="vw-bad" onClick={() => setUnitsOpen(o => !o)} aria-expanded={unitsOpen}><Icon name="vw-alert" aria-hidden="true" className="vw-icon" />{s.failedUnits.length} failed unit{s.failedUnits.length > 1 ? 's' : ''}<Chevron open={unitsOpen} /></button>
          : <span className="vw-good"><Icon name="vw-check" aria-hidden="true" className="vw-icon" />systemd OK</span>)}
        <span className="vw-strip-meta">{data.config.source === 'local' ? 'Local' : data.config.source === 'ssh' ? `SSH ${data.config.host}` : `History ${data.config.host}`} · every {data.intervalMs / 60000}m · {count(data.stored)} samples</span>
      </footer>
      {unitsOpen && s.failedUnits && <div className="vw-units">{s.failedUnits.map(u => <code key={u}>{u}</code>)}</div>}
    </>}
  </div>;
}

// ── compact sidebar-footer widget ───────────────────────────────────────────
function useSummary(everyMs = 30000) {
  const rpc = useRpc<typeof rpcContract>();
  return usePolling<Summary>('summary', () => rpc.call('summary', null) as unknown as Promise<Summary>, everyMs, [rpc]).data;
}
function Mini({ dismiss }: { dismiss(): void }) {
  const data = useSummary(15000), navigate = useBbNavigate(), now = useNow(5000);
  const s = data?.latest;
  const pts = (data?.spark ?? []) as unknown as Point[];
  const span: Span = { from: Math.max(now - 3600000, (pts[0]?.at ?? now) - 60000), to: now, gap: 180000 };
  const state = !data ? 'loading' : data.error ? 'error' : data.stale || isStale(s, data.config, now) ? 'stale' : 'live';
  const mp = s ? memoryPressure(s) : 'good';
  const open = () => { dismiss(); navigate.toPluginPanel('overview'); };
  const trouble = s ? [s.failedUnits?.length ? `${s.failedUnits.length} failed unit${s.failedUnits.length > 1 ? 's' : ''}` : '', s.oomKills ? `${s.oomKills} OOM` : ''].filter(Boolean).join(' · ') : '';
  return <div className="vw vw-mini">
    <div className="vw-mini-head">
      <span className={'vw-status is-' + state} title={state === 'live' ? 'Live' : state}><i /></span>
      <button type="button" className="vw-mini-host" onClick={open} title={`Open dashboard for ${data?.label ?? 'the server'}`}>{data?.label ?? 'Server Watch'}</button>
      <span className="vw-mini-ago">{s ? ago(s.at, now).replace(' ago', '') : ''}</span>
      <button type="button" className="vw-mini-open" onClick={open} aria-label="Open dashboard" title="Open dashboard"><Icon name="vw-open" aria-hidden="true" className="vw-icon" /></button>
    </div>
    {!s ? <div className="vw-muted vw-mini-empty">{!data ? 'Loading…' : data.error ?? 'Waiting for the first sample'}</div> : <>
      <div className="vw-readout">
        <div><span>CPU</span><b style={{ color: toneColor(s.cpu, LIMITS.cpu, '') }}>{pct(s.cpu)}</b></div>
        <div><span>RAM</span><b style={{ color: toneColor(s.memory, LIMITS.memory, '') }}><i className={'vw-dot vw-dot-' + mp} title={`Memory pressure: ${TONE_LABEL[mp]}`} />{pct(s.memory)}</b></div>
        <div><span>DISK</span><b style={{ color: toneColor(s.disk, LIMITS.disk, '') }}>{pct(s.disk)}</b></div>
      </div>
      <div className="vw-mini-trend">
        <Trend points={pts} span={span} max={100} format={pct} height={30} lines={[{ key: 'cpu', label: 'CPU', color: C.cpu, fill: true }, { key: 'memory', label: 'RAM', color: C.mem }]} />
        <div className="vw-mini-legend"><span><i style={{ background: C.cpu }} />CPU</span><span><i style={{ background: C.mem }} />RAM</span><span>1h</span></div>
      </div>
      <div className="vw-mini-kv">
        <KV label="Load" value={<>{(load1(s) / coresOf(s)).toFixed(2)}<small>/core</small></>} />
        <KV label="Net" value={ratePair(s.rxRate, s.txRate, ['↓', '↑'])} />
        {data!.bb && <KV label="BB" value={bytes(data!.bb.rss)} />}
        <KV label="Up" value={trouble ? <span className="vw-bad">{trouble}</span> : uptime(s.uptime)} />
      </div>
    </>}
  </div>;
}

function useHealthBadge(): ExperimentalBadge | null {
  const data = useSummary(60000);
  const s = data?.latest;
  if (!data || !data.config.enabled) return null;
  if (data.error) return { tone: 'critical', text: 'ERR', label: 'Metrics collection failed: ' + data.error.slice(0, 80) };
  if (!s) return null;
  if (s.memory >= 95 || s.disk >= 92 || (s.psi?.memory ?? 0) >= LIMITS.psiMemory[1]) return { tone: 'critical', text: pct(Math.max(s.memory, s.disk)), label: `Critical: RAM ${pct(s.memory)}, disk ${pct(s.disk)}, memory pressure ${pct(s.psi?.memory)}` };
  if (s.memory >= 85 || s.disk >= 80 || (s.cpu ?? 0) >= 90 || s.failedUnits?.length || s.oomKills) return { tone: 'warning', text: s.failedUnits?.length ? 'UNIT' : pct(Math.max(s.memory, s.disk, s.cpu ?? 0)), label: `Needs attention: CPU ${pct(s.cpu)}, RAM ${pct(s.memory)}, disk ${pct(s.disk)}${s.failedUnits?.length ? ', failed units' : ''}${s.oomKills ? ', OOM kills' : ''}` };
  if (data.stale) return { tone: 'warning', text: 'OLD', label: 'Metrics are stale' };
  return null;
}

// ── settings ────────────────────────────────────────────────────────────────
const SOURCES: { value: Config['source']; title: string; detail: string }[] = [
  { value: 'local', title: 'This BB server', detail: 'Reads /proc on the machine that runs BB. No SSH, no agent. Includes the BB processes card.' },
  { value: 'ssh', title: 'Another VPS over SSH', detail: 'One short SSH call per interval. Needs an alias with key auth and a known host key.' },
  { value: 'history', title: 'Collector history on a VPS', detail: 'Reads /var/log/vps-history over SSH. Needs vps-metrics.py installed there.' },
];
function Settings() {
  const rpc = useRpc<typeof rpcContract>();
  const { data, setError, error, reload } = usePolling<Summary>('summary', () => rpc.call('summary', null) as unknown as Promise<Summary>, 30000, [rpc]);
  const [draft, setDraft] = useState<Config | null>(null), [pending, setPending] = useState(false), [saved, setSaved] = useState(false);
  const c = draft ?? data?.config;
  const set = (patch: Partial<Config>) => { if (c) { setDraft({ ...c, ...patch }); setSaved(false); } };
  const intervals = c?.source === 'local' ? [1, 2, 5, 10, 15, 30, 60] : [5, 10, 15, 30, 60];
  return <div className="vw">
    <form className="vw-settings" onSubmit={async e => {
      e.preventDefault(); if (!c) return;
      setPending(true); setSaved(false);
      try { await rpc.call('configure', c); await reload(); setDraft(null); setSaved(true); setError(''); } catch (err) { setError(String(err)); } finally { setPending(false); }
    }}>
      {!c ? <p>Loading…</p> : <>
        <fieldset><legend>What to monitor</legend>
          {SOURCES.map(o => <label key={o.value} className={'vw-option' + (c.source === o.value ? ' on' : '')}>
            <input type="radio" name="source" checked={c.source === o.value} onChange={() => set({ source: o.value, minutes: o.value === 'local' ? 1 : Math.max(5, c.minutes) })} />
            <span><b>{o.title}</b><small>{o.detail}</small></span>
          </label>)}
        </fieldset>
        {c.source !== 'local' && <label className="vw-field">SSH alias
          <input required pattern="[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}" value={c.host} placeholder="personal-vps" onChange={e => set({ host: e.target.value })} />
          <small>An alias from ~/.ssh/config on the machine that runs the BB server.</small>
        </label>}
        <label className="vw-field">Sampling interval
          <select value={intervals.includes(c.minutes) ? c.minutes : intervals[0]} onChange={e => set({ minutes: Number(e.target.value) })}>{intervals.map(m => <option key={m} value={m}>{m === 1 ? 'Every minute' : `Every ${m} minutes`}</option>)}</select>
        </label>
        <label className="vw-check"><input type="checkbox" checked={c.enabled} onChange={e => set({ enabled: e.target.checked })} />Monitoring enabled</label>
        <div className="vw-actions"><button className="vw-btn vw-primary" disabled={pending || !draft} type="submit">{pending ? 'Saving…' : 'Save'}</button>{saved && <span role="status" className="vw-muted">Saved</span>}</div>
        <p className="vw-muted">Changing the source clears history. Samples are kept for 8 days in the plugin database and collected while BB runs.</p>
      </>}
      {error && <p role="alert" className="vw-alert vw-alert-bad">{error}</p>}
    </form>
  </div>;
}

export default definePluginApp(app => {
  for (const [name, component] of Object.entries(ICONS)) app.experimental_icons.register({ name, component });
  app.slots.navPanel({ id: 'overview', title: 'Server Watch', icon: 'vw-server', path: 'overview', component: Page, experimental_useBadge: useHealthBadge });
  app.slots.settingsSection({ id: 'connection', title: 'Server Watch', component: Settings });
  app.experimental_sidebarFooter.register({ kind: 'disclosure', id: 'mini', label: 'Server resources', icon: 'vw-activity', component: Mini });
});
