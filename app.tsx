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

// ── palette & formatting ────────────────────────────────────────────────────
const C = { cpu: '#0a84ff', mem: '#2fd4c0', disk: '#64c8ff', net: '#bf5af2', net2: '#ff4f8b', bb: '#ff9f0a', sys: '#8e8ef5', warn: '#ff9f0a', bad: '#ff453a', good: '#32d74b' };
const pct = (v: number | null | undefined, d = 0) => v == null ? '—' : v.toFixed(d) + '%';
const bytes = (v: number | null | undefined, d = 1) => {
  if (v == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, x = v;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return (i === 0 ? x.toFixed(0) : x.toFixed(x >= 100 ? 0 : d)).replace('.', ',') + ' ' + units[i];
};
const rate = (v: number | null | undefined) => v == null ? '—' : bytes(v) + '/s';
const num = (v: number | null | undefined) => v == null ? '—' : Math.round(v).toLocaleString('ru-RU');
const ago = (at: number | null | undefined, now: number) => {
  if (!at) return '—';
  const s = Math.max(0, Math.round((now - at) / 1000));
  return s < 60 ? `${s} с назад` : s < 3600 ? `${Math.floor(s / 60)} мин назад` : `${Math.floor(s / 3600)} ч назад`;
};
const uptime = (s: number) => {
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  return d ? `${d} д ${h} ч` : h ? `${h} ч ${m} мин` : `${m} мин`;
};
const time = (at: number, withDay: boolean) => new Date(at).toLocaleString('ru-RU', withDay ? { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' });
const cores = (s: Sample | null | undefined) => s?.cores ?? 1;

type Level = { label: string; tone: 'good' | 'warn' | 'bad' };
const LEVEL = (tone: Level['tone'], label: string): Level => ({ tone, label });
/** PSI "some avg10": share of time at least one task stalled on the resource. */
function pressure(value: number | null | undefined, warn: number, bad: number): Level {
  if (value == null) return LEVEL('good', 'нет данных');
  return value >= bad ? LEVEL('bad', 'Высокое') : value >= warn ? LEVEL('warn', 'Повышенное') : LEVEL('good', 'Норма');
}
function memoryLevel(s: Sample): Level {
  if (s.psi?.memory != null) return pressure(s.psi.memory, 1, 10);
  return s.memory >= 92 ? LEVEL('bad', 'Высокое') : s.memory >= 80 ? LEVEL('warn', 'Повышенное') : LEVEL('good', 'Норма');
}
const toneColor = (v: number | null | undefined, warn: number, bad: number, base: string) => v == null ? base : v >= bad ? C.bad : v >= warn ? C.warn : base;

// ── hooks ───────────────────────────────────────────────────────────────────
function usePolling<T>(read: () => Promise<T>, everyMs: number, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null), [error, setError] = useState('');
  const reload = useCallback(() => read().then(v => { setData(v); setError(''); }, e => setError(String(e?.message ?? e))), deps); // eslint-disable-line react-hooks/exhaustive-deps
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
  const ref = useRef<E>(null), [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

// ── primitives ──────────────────────────────────────────────────────────────
function Section({ title, action, children, className = '' }: { title: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return <section className={'vw-section ' + className}>
    <header className="vw-section-title"><h2>{title}</h2>{action}</header>
    {children}
  </section>;
}
function Bar({ value, color }: { value: number | null | undefined; color: string }) {
  return <div className="vw-bar"><i style={{ width: Math.max(value ? 1.5 : 0, Math.min(100, value ?? 0)) + '%', background: color }} /></div>;
}
function Pill({ level }: { level: Level }) {
  return <span className={'vw-pill vw-pill-' + level.tone}><i />{level.label}</span>;
}
function Tile({ icon, label, value, sub, color }: { icon: string; label: string; value: ReactNode; sub?: ReactNode; color?: string }) {
  return <div className="vw-tile">
    <div className="vw-tile-label"><Icon name={icon} aria-hidden="true" className="vw-icon" />{label}</div>
    <div className="vw-tile-value" style={color ? { color } : undefined}>{value}</div>
    {sub && <div className="vw-tile-sub">{sub}</div>}
  </div>;
}
function KV({ label, value, indent = true }: { label: ReactNode; value: ReactNode; indent?: boolean }) {
  return <div className={'vw-kv' + (indent ? ' vw-kv-indent' : '')}><span>{label}</span><b>{value}</b></div>;
}
function LinkRow({ icon, children, value, onClick, open }: { icon: string; children: ReactNode; value?: ReactNode; onClick?: () => void; open?: boolean }) {
  const inner = <><Icon name={icon} aria-hidden="true" className="vw-icon" /><span className="vw-linkrow-text">{children}</span>{value != null && <span className="vw-linkrow-value">{value}</span>}{onClick && <Icon name="vw-chevron" aria-hidden="true" className={'vw-icon vw-chev' + (open ? ' vw-chev-open' : '')} />}</>;
  return onClick ? <button type="button" className="vw-linkrow" onClick={onClick} aria-expanded={open}>{inner}</button> : <div className="vw-linkrow">{inner}</div>;
}

type Line = { key: keyof Point | 'spark'; color: string; label: string; fill?: boolean; dashed?: boolean; pick?: (p: Point) => number | null };
function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v)), m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}
/** Reference-style trend: dashed ceiling with a value chip, soft fill, hover readout. */
function Trend({ points, lines, from, to, gap, max, format, height = 54 }: {
  points: Point[]; lines: Line[]; from: number; to: number; gap: number; max?: number; format: (v: number) => string; height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const top = 9, bottom = 3, plotH = height - top - bottom;
  const val = (p: Point, l: Line) => l.pick ? l.pick(p) : (p[l.key as keyof Point] as number | null);
  const dataMax = Math.max(0, ...points.flatMap(p => lines.map(l => val(p, l) ?? 0)));
  const yMax = max ?? niceMax(dataMax * 1.15);
  const x = (at: number) => (at - from) / Math.max(1, to - from) * width;
  const y = (v: number) => top + plotH - Math.min(1, Math.max(0, v / yMax)) * plotH;
  const segments = (l: Line) => {
    const out: [number, number][][] = [];
    let cur: [number, number][] = [], prev: Point | undefined;
    for (const p of points) {
      const v = val(p, l);
      if (v == null || (prev && p.at - prev.at > gap)) { if (cur.length) out.push(cur); cur = []; }
      if (v != null) cur.push([x(p.at), y(v)]);
      prev = p;
    }
    if (cur.length) out.push(cur);
    return out;
  };
  const id = useMemo(() => 'vwt' + Math.random().toString(36).slice(2, 8), []);
  const hovered = hover == null ? null : points[hover];
  return <div ref={ref} className="vw-trend" style={{ height }}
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
        <stop offset="0%" stopColor={l.color} stopOpacity=".38" /><stop offset="100%" stopColor={l.color} stopOpacity=".02" />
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
      {hovered && lines.map(l => { const v = val(hovered, l); return v == null ? null : <circle key={l.key} cx={x(hovered.at)} cy={y(v)} r="3" fill="var(--vw-panel)" stroke={l.color} strokeWidth="1.8" />; })}
    </svg>}
    <span className="vw-chip">{format(yMax)}</span>
    {hovered && <div className="vw-tip" style={{ left: Math.min(Math.max(x(hovered.at), 64), width - 64) }}>
      <div className="vw-tip-time">{time(hovered.at, to - from > 86400000)}</div>
      {lines.map(l => { const v = val(hovered, l); return <div key={l.key}><i style={{ background: l.color }} />{l.label}<b>{v == null ? '—' : format(v)}</b></div>; })}
    </div>}
    {!points.length && <div className="vw-trend-empty">нет данных за период</div>}
  </div>;
}

/** "> CPU  ━━━━━━──────  27%" with a trend under it and an expandable detail area. */
function UsageRow({ label, value, color, children, trend, detail }: { label: string; value: number | null | undefined; color: string; children?: ReactNode; trend?: ReactNode; detail?: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <div className="vw-usage">
    <button type="button" className="vw-usage-head" onClick={() => detail && setOpen(o => !o)} aria-expanded={detail ? open : undefined} disabled={!detail}>
      <Icon name="vw-chevron" aria-hidden="true" className={'vw-icon vw-chev' + (open ? ' vw-chev-open' : '') + (detail ? '' : ' vw-chev-off')} />
      <span className="vw-usage-label">{label}</span>
      <Bar value={value} color={color} />
      <span className="vw-usage-value">{children ?? pct(value)}</span>
    </button>
    {open && detail && <div className="vw-usage-detail">{detail}</div>}
    {trend}
  </div>;
}

function Cores({ usage }: { usage: (number | null)[] }) {
  return <div className="vw-cores">{usage.map((u, i) => <div key={i} className="vw-core" title={`Ядро ${i}: ${pct(u)}`}>
    <div className="vw-core-col"><i style={{ height: Math.max(u ? 3 : 0, u ?? 0) + '%', background: toneColor(u, 80, 95, C.cpu) }} /></div>
    <span>{i}</span>
  </div>)}</div>;
}

// ── dashboard ───────────────────────────────────────────────────────────────
const RANGES = [{ h: 1, l: '1 ч' }, { h: 6, l: '6 ч' }, { h: 24, l: '24 ч' }, { h: 72, l: '3 д' }, { h: 168, l: '7 д' }];
const BB_PARTS: Record<BbTree['parts'][number]['part'], { label: string; hint: string }> = {
  server: { label: 'Сервер', hint: 'веб-сервер и API bb' },
  daemon: { label: 'Хост-демон', hint: 'потоки, терминалы, вотчеры' },
  plugins: { label: 'Плагины', hint: 'воркеры плагинов' },
  agents: { label: 'Агенты и терминалы', hint: 'claude, codex, шеллы, dev-серверы' },
  launcher: { label: 'Лаунчер', hint: 'процесс bb-app' },
};

function Page() {
  const rpc = useRpc<typeof rpcContract>();
  const [hours, setHours] = useState(6), [pending, setPending] = useState(false);
  const [procView, setProcView] = useState<'procs' | 'apps'>('apps'), [sortBy, setSortBy] = useState<'cpu' | 'rss'>('cpu');
  const [unitsOpen, setUnitsOpen] = useState(false);
  const { data, error, setError, reload } = usePolling<Status>(() => rpc.call('status', { hours }) as unknown as Promise<Status>, 15000, [rpc, hours]);
  const now = useNow(1000);
  // A fresh install has minutes of data: start on the 1-hour view until there is more.
  const picked = useRef(false);
  useEffect(() => {
    if (!picked.current && data?.oldest != null && hours === 6 && Date.now() - data.oldest < 3600000) { picked.current = true; setHours(1); }
  }, [data?.oldest, hours]);

  const s = data?.latest;
  const state = !data ? 'loading' : !data.config.enabled ? 'paused' : data.error ? 'error' : data.stale ? 'stale' : s ? 'live' : 'waiting';
  const stateLabel = { loading: 'Загрузка', paused: 'На паузе', error: 'Ошибка сбора', stale: 'Данные устарели', live: 'В эфире', waiting: 'Ждём замер' }[state];
  const to = Math.floor(now / 15000) * 15000, from = to - hours * 3600000;
  const series = data?.series ?? [];
  const gap = Math.max((data?.bucketMs ?? 60000) * 2.5, 180000);
  const trend = (lines: Line[], format: (v: number) => string, max?: number, height?: number) =>
    <Trend points={series} lines={lines} from={from} to={to} gap={gap} max={max} format={format} height={height} />;
  const k = cores(s);
  const rows = useMemo(() => {
    const list: { key: string; name: string; sub: string; cpu: number | null; rss: number }[] = procView === 'apps'
      ? (data?.groups ?? []).map(g => ({ key: g.name, name: g.name, sub: g.count > 1 ? `×${g.count}` : '', cpu: g.cpu, rss: g.rss }))
      : (data?.procs ?? []).map(p => ({ key: String(p.pid), name: p.name, sub: `PID ${p.pid}`, cpu: p.cpu, rss: p.rss }));
    return list.sort((a, b) => sortBy === 'cpu' ? (b.cpu ?? -1) - (a.cpu ?? -1) || b.rss - a.rss : b.rss - a.rss).slice(0, 10);
  }, [data?.groups, data?.procs, procView, sortBy]);
  const maxRss = Math.max(1, ...rows.map(r => r.rss)), maxCpu = Math.max(0.01, ...rows.map(r => r.cpu ?? 0));
  const swapPct = s?.swapTotal ? 100 * (s.swapUsed ?? 0) / s.swapTotal : null;
  const alerts = !s ? [] : [
    s.disk >= 85 && `Диск заполнен на ${pct(s.disk)}`,
    s.inode >= 85 && `Inode заняты на ${pct(s.inode)}`,
    s.memory >= 90 && `Память занята на ${pct(s.memory)}`,
    swapPct != null && swapPct >= 50 && `Swap занят на ${pct(swapPct)}`,
    (s.psi?.memory ?? 0) >= 10 && `Давление памяти ${pct(s.psi!.memory, 1)}`,
    (s.psi?.io ?? 0) >= 20 && `Давление IO ${pct(s.psi!.io, 1)}`,
    s.steal != null && s.steal >= 10 && `Steal ${pct(s.steal, 1)}: соседи по хосту забирают CPU`,
    s.failedUnits?.length && `Упали сервисы: ${s.failedUnits.join(', ')}`,
  ].filter(Boolean) as string[];

  return <div className="vw vw-page">
    <header className="vw-head">
      <div className="vw-title">
        <div className="vw-eyebrow"><Icon name="vw-server" aria-hidden="true" className="vw-icon" />{!data ? 'VPS Watch' : data.config.source === 'local' ? 'Сервер BB' : data.config.source === 'history' ? 'VPS · история сборщика' : 'VPS · SSH'}</div>
        <h1>{data?.label ?? '…'}</h1>
        <div className="vw-sub">{[data?.info.os, s && `${s.cores ?? '?'} vCPU`, s && `${bytes(s.memoryTotal, 0)} RAM`, s && `${bytes(s.diskTotal, 0)} диск`].filter(Boolean).join(' · ')}</div>
      </div>
      <div className="vw-head-actions">
        <span className={'vw-status is-' + state}><i />{stateLabel}{s && <small>{ago(s.at, now)}</small>}</span>
        <div className="vw-segment" role="group" aria-label="Период графиков">{RANGES.map(r => <button key={r.h} aria-pressed={hours === r.h} onClick={() => { picked.current = true; setHours(r.h); }}>{r.l}</button>)}</div>
        <button className="vw-iconbtn" title="Сделать замер сейчас" aria-label="Обновить" disabled={pending || !data?.config.enabled} onClick={async () => {
          setPending(true);
          try { await rpc.call('refresh', null); await reload(); } catch (e) { setError(String(e)); } finally { setPending(false); }
        }}><Icon name="vw-refresh" aria-hidden="true" className={'vw-icon' + (pending ? ' vw-spin' : '')} /></button>
      </div>
    </header>

    {(error || data?.error) && <div role="alert" className="vw-alert vw-alert-bad">{error || data?.error}</div>}
    {alerts.length > 0 && <div role="status" className="vw-alert">{alerts.join(' · ')}</div>}

    {!s ? <div className="vw-empty">{!data ? 'Загрузка метрик…' : !data.config.enabled ? 'Мониторинг на паузе. Включите его в Settings → VPS Watch.' : data.config.source !== 'local' && !data.config.host ? 'Укажите SSH alias в Settings → VPS Watch.' : 'Первый замер появится через несколько секунд…'}</div> : <>
      <Section title="Давление" action={<span className="vw-hint" title="Pressure Stall Information: доля времени, когда задачи ждали ресурс (avg10)">PSI · 10 с</span>}>
        <div className="vw-tiles">
          <Tile icon="vw-cpu" label="CPU" value={pct(s.psi?.cpu, 1)} color={toneColor(s.psi?.cpu, 10, 30, '')} sub={<Pill level={pressure(s.psi?.cpu, 10, 30)} />} />
          <Tile icon="vw-memory" label="Память" value={pct(s.psi?.memory, 1)} color={toneColor(s.psi?.memory, 1, 10, '')} sub={<Pill level={pressure(s.psi?.memory, 1, 10)} />} />
          <Tile icon="vw-disk" label="Диск IO" value={pct(s.psi?.io, 1)} color={toneColor(s.psi?.io, 5, 20, '')} sub={<Pill level={pressure(s.psi?.io, 5, 20)} />} />
          <Tile icon="vw-gauge" label="Load / ядро" value={(Number(s.load.split(' ')[0]) / k).toFixed(2)} color={toneColor(Number(s.load.split(' ')[0]) / k * 100, 80, 120, '')} sub={<span className="vw-muted">{s.load}</span>} />
        </div>
        {trend([{ key: 'psiCpu', label: 'CPU', color: C.cpu }, { key: 'psiMemory', label: 'Память', color: C.mem }, { key: 'psiIo', label: 'IO', color: C.disk }], v => pct(v, v < 10 ? 1 : 0), undefined, 46)}
      </Section>

      <div className="vw-grid">
        <div className="vw-col">
          <Section title="Использование">
            <UsageRow label="CPU" value={s.cpu} color={toneColor(s.cpu, 75, 92, C.cpu)}
              trend={trend([{ key: 'cpu', label: 'среднее', color: C.cpu, fill: true }, { key: 'cpuMax', label: 'пик', color: C.cpu, dashed: true }], v => pct(v), 100)}
              detail={<>
                <KV label="Пользовательский" value={pct(s.user, 1)} />
                <KV label="Системный" value={pct(s.system, 1)} />
                <KV label="Ожидание IO" value={pct(s.iowait, 1)} />
                <KV label="Steal (гипервизор)" value={pct(s.steal, 1)} />
                <KV label="Занято ядер" value={s.cpu == null ? '—' : `${(s.cpu * k / 100).toFixed(2)} из ${k}`} />
                {s.coreUsage && s.coreUsage.length > 1 && <Cores usage={s.coreUsage} />}
              </>} />
            <UsageRow label="Диск" value={s.disk} color={toneColor(s.disk, 80, 92, C.disk)}
              trend={trend([{ key: 'disk', label: 'занято', color: C.disk, fill: true }], v => pct(v), 100, 36)}
              detail={<>
                <KV label="Занято" value={`${bytes(s.diskUsed)} из ${bytes(s.diskTotal)}`} />
                <KV label="Свободно" value={bytes(s.diskAvailable)} />
                <KV label="Inode" value={`${pct(s.inode)} · ${num(s.inodeUsed)}`} />
              </>} />
            {s.swapTotal ? <UsageRow label="Swap" value={swapPct} color={toneColor(swapPct, 30, 70, C.sys)}
              trend={trend([{ key: 'swap', label: 'swap', color: C.sys, fill: true }], v => pct(v), 100, 36)} /> : null}
          </Section>

          <Section title="Память">
            <div className="vw-mem-head">
              <span className="vw-mem-label">Давление</span><Pill level={memoryLevel(s)} />
              <b className="vw-mem-total">{bytes(s.memoryUsed)} / {bytes(s.memoryTotal)}</b>
            </div>
            <div className="vw-mem-bar">
              {[{ v: s.memApps, c: C.mem, l: 'Приложения' }, { v: s.memShared, c: C.sys, l: 'Shared' }, { v: s.memCache, c: 'var(--vw-cache)', l: 'Кеш' }].map(p => p.v && s.memoryTotal
                ? <i key={p.l} title={`${p.l}: ${bytes(p.v)}`} style={{ width: 100 * p.v / s.memoryTotal + '%', background: p.c }} /> : null)}
            </div>
            <KV label={<><i className="vw-dot" style={{ background: C.mem }} />Приложения</>} value={bytes(s.memApps)} />
            <KV label={<><i className="vw-dot" style={{ background: C.sys }} />Shared / tmpfs</>} value={bytes(s.memShared)} />
            <KV label={<><i className="vw-dot vw-dot-cache" />Кеш файлов</>} value={bytes(s.memCache)} />
            <KV label="Swap" value={s.swapTotal ? `${bytes(s.swapUsed)} из ${bytes(s.swapTotal)}` : 'отключён'} />
            {(s.swapInRate || s.swapOutRate) ? <KV label="Swap in / out" value={`${rate(s.swapInRate)} / ${rate(s.swapOutRate)}`} /> : null}
            {trend([{ key: 'memory', label: 'занято', color: C.mem, fill: true }], v => pct(v), 100, 64)}
          </Section>
          <Section title="Система">
            <LinkRow icon="vw-clock">Работает {uptime(s.uptime)}</LinkRow>
            {data.info.cpuModel && <LinkRow icon="vw-cpu" value={`${k} vCPU`}>{data.info.cpuModel}</LinkRow>}
            {(data.info.os || data.info.kernel) && <LinkRow icon="vw-server" value={data.info.kernel}>{data.info.os ?? 'Linux'}</LinkRow>}
            <LinkRow icon="vw-list" value={num(s.processes)}>Процессы</LinkRow>
            <LinkRow icon="vw-shield" value={<span style={s.oomKills ? { color: C.bad } : undefined}>{num(s.oomKills)}</span>}>OOM-kills с загрузки</LinkRow>
            {s.failedUnits && <LinkRow icon={s.failedUnits.length ? 'vw-alert' : 'vw-check'} value={<span style={{ color: s.failedUnits.length ? C.bad : C.good }}>{s.failedUnits.length ? s.failedUnits.length : 'все работают'}</span>}
              onClick={s.failedUnits.length ? () => setUnitsOpen(o => !o) : undefined} open={unitsOpen}>Сервисы systemd</LinkRow>}
            {unitsOpen && s.failedUnits && <div className="vw-units">{s.failedUnits.map(u => <code key={u}>{u}</code>)}</div>}
          </Section>
        </div>

        <div className="vw-col">
          <Section title="Сеть и диск" action={s.iface && <span className="vw-hint">{s.iface}</span>}>
            <div className="vw-tiles vw-tiles-2">
              <Tile icon="vw-down" label="Входящий" value={rate(s.rxRate)} color={C.net} />
              <Tile icon="vw-up" label="Исходящий" value={rate(s.txRate)} color={C.net2} />
            </div>
            {trend([{ key: 'rx', label: 'входящий', color: C.net, fill: true }, { key: 'tx', label: 'исходящий', color: C.net2 }], rate, undefined, 58)}
            <div className="vw-kv-block">
              <KV indent={false} label="Диск: чтение / запись" value={`${rate(s.readRate)} / ${rate(s.writeRate)}`} />
            </div>
            {trend([{ key: 'read', label: 'чтение', color: C.disk, fill: true }, { key: 'write', label: 'запись', color: C.mem }], rate, undefined, 44)}
            <div className="vw-kv-block">
              <KV indent={false} label="TCP-соединения" value={<>{num(s.tcp)}<small> · time-wait {num(s.tcpTimeWait)}</small></>} />
              <KV indent={false} label="Открытые файлы" value={num(s.openFiles)} />
            </div>
          </Section>

          {data.bb && <Section title="Сам BB" action={<span className="vw-hint">{bytes(data.bb.rss)} · {data.bb.count} процессов</span>}>
            {data.bb.parts.filter(p => p.rss >= 1024 * 1024).map(p => <div key={p.part} className="vw-bbrow">
              <div className="vw-bbrow-text"><b>{BB_PARTS[p.part].label}</b><small>{p.count > 1 ? `${p.count} процессов · ` : ''}{BB_PARTS[p.part].hint}</small></div>
              <Bar value={100 * p.rss / data.bb!.rss} color={C.bb} />
              <div className="vw-bbrow-num"><b>{bytes(p.rss)}</b><small>{p.cpu == null ? '—' : pct(p.cpu * k, p.cpu * k < 10 ? 1 : 0)} CPU</small></div>
            </div>)}
            <div className="vw-kv-block"><KV indent={false} label="Память BB во времени" value={<>{bytes(data.bb.rss)}<small> · {pct(100 * data.bb.rss / (s.memoryTotal ?? 1), 1)} RAM</small></>} /></div>
            {trend([{ key: 'bbRss', label: 'память BB', color: C.bb, fill: true }], v => bytes(v, 0), undefined, 48)}
          </Section>}
        </div>
      </div>

      {rows.length > 0 && <Section title="Процессы" className="vw-procs" action={<div className="vw-proc-controls">
        <div className="vw-segment" role="group" aria-label="Группировка"><button aria-pressed={procView === 'apps'} onClick={() => setProcView('apps')}>Приложения</button><button aria-pressed={procView === 'procs'} onClick={() => setProcView('procs')}>Процессы</button></div>
        <div className="vw-segment" role="group" aria-label="Сортировка"><button aria-pressed={sortBy === 'cpu'} onClick={() => setSortBy('cpu')}>CPU</button><button aria-pressed={sortBy === 'rss'} onClick={() => setSortBy('rss')}>Память</button></div>
      </div>}>
        <div className="vw-proc-list">
          {rows.map(r => <div className="vw-proc" key={r.key}>
            <div className="vw-proc-name"><span title={r.name}>{r.name}</span>{r.sub && <small>{r.sub}</small>}</div>
            <div className="vw-proc-metric"><Bar value={r.cpu == null ? 0 : 100 * r.cpu / maxCpu} color={C.cpu} /><b>{r.cpu == null ? '—' : pct(r.cpu * k, r.cpu * k >= 10 ? 0 : 1)}</b></div>
            <div className="vw-proc-metric"><Bar value={100 * r.rss / maxRss} color={C.mem} /><b>{bytes(r.rss)}</b></div>
          </div>)}
        </div>
        <p className="vw-muted vw-note">CPU в процентах одного ядра, как в top: 200% = два ядра. {data.procsAt ? 'Снимок ' + ago(data.procsAt, now) + '.' : ''}</p>
      </Section>}

    </>}

    <footer className="vw-foot vw-muted">
      {data && <>
        <span>{data.config.source === 'local' ? 'Локальный сбор, без SSH' : data.config.source === 'ssh' ? `SSH · ${data.config.host}` : `История · ${data.config.host}`}</span>
        <span>каждые {data.intervalMs / 60000} мин</span>
        <span>{data.stored.toLocaleString('ru-RU')} замеров{data.oldest ? ' с ' + time(data.oldest, true) : ''}</span>
        <span>хранится 8 дней</span>
      </>}
    </footer>
  </div>;
}

// ── compact sidebar-footer widget ───────────────────────────────────────────
function useSummary(everyMs = 30000) {
  const rpc = useRpc<typeof rpcContract>();
  return usePolling<Summary>(() => rpc.call('summary', null) as unknown as Promise<Summary>, everyMs, [rpc]).data;
}
function Mini({ dismiss }: { dismiss(): void }) {
  const data = useSummary(15000), navigate = useBbNavigate(), now = useNow(5000);
  const s = data?.latest;
  const pts: Point[] = (data?.spark ?? []).map(p => ({ at: p.at, cpu: p.cpu, memory: p.memory, disk: p.disk } as unknown as Point));
  const to = now, from = to - 3600000, gap = 180000;
  return <div className="vw vw-mini">
    {!s ? <div className="vw-muted vw-mini-empty">{!data ? 'Загрузка…' : data.error ?? 'Ждём первый замер'}</div> : <>
      <Section title={data!.label} action={<span className={'vw-status is-' + (data!.error ? 'error' : data!.stale ? 'stale' : 'live')}><i />{ago(s.at, now)}</span>}>
        <div className="vw-tiles vw-tiles-2">
          <Tile icon="vw-cpu" label="CPU" value={pct(s.cpu)} color={toneColor(s.cpu, 75, 92, '')} />
          <Tile icon="vw-gauge" label="Load" value={s.load.split(' ')[0]} color={toneColor(Number(s.load.split(' ')[0]) / cores(s) * 100, 80, 120, '')} />
        </div>
      </Section>
      <Section title="Использование">
        <UsageRow label="CPU" value={s.cpu} color={toneColor(s.cpu, 75, 92, C.cpu)}
          trend={<Trend points={pts} lines={[{ key: 'cpu', label: 'CPU', color: C.cpu }]} from={from} to={to} gap={gap} max={100} format={v => pct(v)} height={40} />} />
        <UsageRow label="Диск" value={s.disk} color={toneColor(s.disk, 80, 92, C.disk)} />
      </Section>
      <Section title="Память">
        <div className="vw-mem-head">
          <span className="vw-mem-label">Давление</span><Pill level={memoryLevel(s)} />
          <b className="vw-mem-total">{bytes(s.memoryUsed)} / {bytes(s.memoryTotal, 0)}</b>
        </div>
        <KV label="Кеш файлов" value={bytes(s.memCache)} />
        <KV label="Swap" value={s.swapTotal ? bytes(s.swapUsed) : 'отключён'} />
        <Trend points={pts} lines={[{ key: 'memory', label: 'RAM', color: C.mem, fill: true }]} from={from} to={to} gap={gap} max={100} format={v => pct(v)} height={44} />
      </Section>
      {data!.bb && <LinkRow icon="vw-boxes" value={bytes(data!.bb.rss)}>Сам BB</LinkRow>}
      <LinkRow icon="vw-clock">Работает {uptime(s.uptime)}</LinkRow>
    </>}
    <LinkRow icon="vw-dashboard" onClick={() => { dismiss(); navigate.toPluginPanel('overview'); }}>Открыть дашборд</LinkRow>
  </div>;
}

function useHealthBadge(): ExperimentalBadge | null {
  const data = useSummary(60000);
  const s = data?.latest;
  if (!data || !data.config.enabled) return null;
  if (data.error) return { tone: 'critical', text: 'ERR', label: 'Ошибка сбора метрик: ' + data.error.slice(0, 80) };
  if (!s) return null;
  if (s.memory >= 95 || s.disk >= 92 || (s.psi?.memory ?? 0) >= 10) return { tone: 'critical', text: pct(Math.max(s.memory, s.disk)), label: `Критично: RAM ${pct(s.memory)}, диск ${pct(s.disk)}, давление памяти ${pct(s.psi?.memory, 1)}` };
  if (s.memory >= 85 || s.disk >= 80 || (s.cpu ?? 0) >= 90 || s.failedUnits?.length) return { tone: 'warning', text: s.failedUnits?.length ? 'UNIT' : pct(Math.max(s.memory, s.disk, s.cpu ?? 0)), label: `Нагрузка: CPU ${pct(s.cpu)}, RAM ${pct(s.memory)}, диск ${pct(s.disk)}${s.failedUnits?.length ? ', упали сервисы' : ''}` };
  if (data.stale) return { tone: 'warning', text: 'OLD', label: 'Метрики устарели' };
  return null;
}

// ── settings ────────────────────────────────────────────────────────────────
const SOURCES: { value: Config['source']; title: string; detail: string }[] = [
  { value: 'local', title: 'Этот сервер BB', detail: 'Читает /proc прямо на машине, где работает BB. Без SSH и агентов. Включает раздел «Сам BB».' },
  { value: 'ssh', title: 'Другой VPS по SSH', detail: 'Один короткий SSH-запрос за интервал. Нужен alias с ключом и известным host key.' },
  { value: 'history', title: 'История сборщика на VPS', detail: 'Читает /var/log/vps-history по SSH. Нужен установленный vps-metrics.py.' },
];
function Settings() {
  const rpc = useRpc<typeof rpcContract>();
  const { data, setError, error, reload } = usePolling<Summary>(() => rpc.call('summary', null) as unknown as Promise<Summary>, 30000, [rpc]);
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
      {!c ? <p>Загрузка…</p> : <>
        <fieldset><legend>Что мониторить</legend>
          {SOURCES.map(o => <label key={o.value} className={'vw-option' + (c.source === o.value ? ' on' : '')}>
            <input type="radio" name="source" checked={c.source === o.value} onChange={() => set({ source: o.value, minutes: o.value === 'local' ? 1 : Math.max(5, c.minutes) })} />
            <span><b>{o.title}</b><small>{o.detail}</small></span>
          </label>)}
        </fieldset>
        {c.source !== 'local' && <label className="vw-field">SSH alias
          <input required pattern="[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}" value={c.host} placeholder="personal-vps" onChange={e => set({ host: e.target.value })} />
          <small>Alias из ~/.ssh/config машины, где работает BB-сервер.</small>
        </label>}
        <label className="vw-field">Интервал замеров
          <select value={intervals.includes(c.minutes) ? c.minutes : intervals[0]} onChange={e => set({ minutes: Number(e.target.value) })}>{intervals.map(m => <option key={m} value={m}>{m === 1 ? 'каждую минуту' : `каждые ${m} мин`}</option>)}</select>
        </label>
        <label className="vw-check"><input type="checkbox" checked={c.enabled} onChange={e => set({ enabled: e.target.checked })} />Мониторинг включён</label>
        <div className="vw-actions"><button className="vw-btn vw-primary" disabled={pending || !draft} type="submit">{pending ? 'Сохранение…' : 'Сохранить'}</button>{saved && <span role="status" className="vw-muted">Сохранено</span>}</div>
        <p className="vw-muted">Смена источника очищает историю. Замеры хранятся 8 дней в базе плагина и собираются, пока запущен BB.</p>
      </>}
      {error && <p role="alert" className="vw-alert vw-alert-bad">{error}</p>}
    </form>
  </div>;
}

export default definePluginApp(app => {
  for (const [name, component] of Object.entries(ICONS)) app.experimental_icons.register({ name, component });
  app.slots.navPanel({ id: 'overview', title: 'VPS Watch', icon: 'vw-server', path: 'overview', component: Page, experimental_useBadge: useHealthBadge });
  app.slots.settingsSection({ id: 'connection', title: 'VPS Watch', component: Settings });
  app.experimental_sidebarFooter.register({ kind: 'disclosure', id: 'mini', label: 'Ресурсы сервера', icon: 'vw-activity', component: Mini });
});
