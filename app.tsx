import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { definePluginApp, useBbNavigate, useRpc, type ExperimentalBadge } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './server';
import type { Proc, Sample } from './core';
import './style.css';

type Config = { host: string; enabled: boolean; minutes: number; source: 'local' | 'ssh' | 'history' };
type Spark = { at: number; cpu: number | null; memory: number };
type Summary = { config: Config; label: string; latest: Sample | null; error: string | null; attempt: number | null; busy: boolean; stale: boolean; spark: Spark[] };
type Point = { at: number; cpu: number | null; cpuMax: number | null; memory: number | null; swap: number | null; disk: number | null; load: number | null; iowait: number | null; rx: number | null; tx: number | null; read: number | null; write: number | null };
type Status = Summary & { hours: number; bucketMs: number; intervalMs: number; stored: number; oldest: number | null; series: Point[]; procs: Proc[]; procsAt: number | null; history: { bytes: number; files: number; limitBytes: number } | null };

// ── formatting ──────────────────────────────────────────────────────────────
const pct = (n: number | null | undefined, d = 0) => n == null ? '—' : n.toFixed(d) + '%';
export const bytes = (n: number | null | undefined, d = 1) => {
  if (n == null) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0, v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v.toFixed(0) : v.toFixed(v >= 100 ? 0 : d)) + ' ' + units[i];
};
const rate = (n: number | null | undefined) => n == null ? '—' : bytes(n) + '/s';
const ago = (at: number | null | undefined, now: number) => {
  if (!at) return '—';
  const s = Math.max(0, Math.round((now - at) / 1000));
  return s < 60 ? `${s} с назад` : s < 3600 ? `${Math.floor(s / 60)} мин назад` : `${Math.floor(s / 3600)} ч назад`;
};
const uptime = (s: number) => {
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  return d ? `${d} д ${h} ч` : h ? `${h} ч ${m} мин` : `${m} мин`;
};
const time = (at: number, withDay: boolean) => new Date(at).toLocaleString([], withDay ? { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' });

type Tone = 'good' | 'warn' | 'bad';
const tone = (n: number | null | undefined, warn: number, bad: number): Tone => n == null ? 'good' : n >= bad ? 'bad' : n >= warn ? 'warn' : 'good';
const TONE_COLOR: Record<Tone, string> = { good: '', warn: 'var(--vw-warn)', bad: 'var(--vw-bad)' };
const C = { cpu: 'var(--vw-c1)', mem: 'var(--vw-c2)', disk: 'var(--vw-c3)', net: 'var(--vw-c4)', net2: 'var(--vw-c5)' };

// ── data hooks ──────────────────────────────────────────────────────────────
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
function Ring({ value, color, size = 84, stroke = 8, children }: { value: number | null; color: string; size?: number; stroke?: number; children?: ReactNode }) {
  const r = (size - stroke) / 2, c = 2 * Math.PI * r, v = Math.max(0, Math.min(100, value ?? 0));
  return <div className="vw-ring" style={{ width: size, height: size }}>
    <svg viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--vw-track)" strokeWidth={stroke} />
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round"
        strokeDasharray={`${c * v / 100} ${c}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} className="vw-ring-arc" />
    </svg>
    <div className="vw-ring-label">{children}</div>
  </div>;
}
function Bar({ value, color }: { value: number | null | undefined; color: string }) {
  return <div className="vw-bar"><i style={{ width: Math.max(0, Math.min(100, value ?? 0)) + '%', background: color }} /></div>;
}
function Sparkline({ values, color, height = 28 }: { values: (number | null)[]; color: string; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const pts = values.map((v, i) => v == null ? null : [values.length < 2 ? 0 : i / (values.length - 1) * width, height - 2 - Math.max(0, Math.min(100, v)) / 100 * (height - 4)] as const);
  let d = '', open = false;
  for (const p of pts) { if (!p) { open = false; continue; } d += `${open ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`; open = true; }
  return <div ref={ref} className="vw-spark" style={{ height }}>
    {width > 0 && <svg width={width} height={height} aria-hidden="true">
      <path d={d ? d + `L${width},${height}L0,${height}Z` : ''} fill={color} opacity=".12" />
      <path d={d} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" />
    </svg>}
  </div>;
}

type Line = { key: keyof Point; label: string; color: string; area?: boolean; dashed?: boolean };
function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v)), m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}
function Chart({ title, points, lines, hours, bucketMs, now, max, format, value, reference }: {
  title: string; points: Point[]; lines: Line[]; hours: number; bucketMs: number; now: number;
  max?: number; format: (n: number) => string; value: ReactNode; reference?: { y: number; label: string };
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = 150, top = 10, bottom = 22, left = 4, right = 4, plotH = H - top - bottom;
  const from = now - hours * 3600000;
  const dataMax = Math.max(0, ...points.flatMap(p => lines.map(l => (p[l.key] as number | null) ?? 0)), reference?.y ?? 0);
  const yMax = max ?? niceMax(dataMax * 1.1);
  const x = (at: number) => left + (at - from) / (now - from) * (width - left - right);
  const y = (v: number) => top + plotH - Math.min(1, v / yMax) * plotH;
  const gap = Math.max(bucketMs * 2.5, 180000);
  const path = (key: keyof Point) => {
    const segs: [number, number][][] = [];
    let cur: [number, number][] = [], prev: Point | undefined;
    for (const p of points) {
      const v = p[key] as number | null;
      if (v == null || (prev && p.at - prev.at > gap)) { if (cur.length) segs.push(cur); cur = []; }
      if (v != null) cur.push([x(p.at), y(v)]);
      prev = p;
    }
    if (cur.length) segs.push(cur);
    return segs;
  };
  const hovered = hover == null ? null : points[hover];
  const onMove = (e: React.PointerEvent) => {
    if (!points.length) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const at = from + (e.clientX - rect.left - left) / (width - left - right) * (now - from);
    let best = 0;
    for (let i = 1; i < points.length; i++) if (Math.abs(points[i].at - at) < Math.abs(points[best].at - at)) best = i;
    setHover(best);
  };
  const ticks = useMemo(() => {
    const n = width < 360 ? 3 : 5, out: number[] = [];
    for (let i = 0; i < n; i++) out.push(from + (now - from) * (i + 0.5) / n);
    return out;
  }, [from, now, width]);
  const id = useMemo(() => 'vwg' + Math.random().toString(36).slice(2, 8), []);
  return <section className="vw-chart">
    <header><span className="vw-chart-title">{title}</span><span className="vw-chart-value">{value}</span></header>
    <div className="vw-legend">{lines.map(l => <span key={String(l.key)}><i style={{ background: l.color }} className={l.dashed ? 'dashed' : ''} />{l.label}</span>)}{reference && <span><i className="ref" />{reference.label}</span>}</div>
    <div ref={ref} className="vw-plot" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
      {width > 0 && <svg width={width} height={H} role="img" aria-label={`${title}: график за ${hours} ч`}>
        <defs>{lines.filter(l => l.area).map(l => <linearGradient key={String(l.key)} id={id + String(l.key)} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={l.color} stopOpacity=".32" /><stop offset="100%" stopColor={l.color} stopOpacity="0" />
        </linearGradient>)}</defs>
        {[0, .5, 1].map(f => <g key={f} className="vw-grid">
          <line x1={left} x2={width - right} y1={y(yMax * f)} y2={y(yMax * f)} />
          {f > 0 && <text x={width - right - 2} y={y(yMax * f) + 12} textAnchor="end">{format(yMax * f)}</text>}
        </g>)}
        {reference && <line className="vw-ref" x1={left} x2={width - right} y1={y(reference.y)} y2={y(reference.y)} />}
        {lines.map(l => path(l.key).map((seg, i) => {
          const d = seg.map(([px, py], j) => `${j ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`).join('');
          return <g key={String(l.key) + i}>
            {l.area && seg.length > 1 && <path d={`${d}L${seg.at(-1)![0]},${top + plotH}L${seg[0][0]},${top + plotH}Z`} fill={`url(#${id}${String(l.key)})`} />}
            {seg.length === 1 ? <circle cx={seg[0][0]} cy={seg[0][1]} r="2" fill={l.color} />
              : <path d={d} fill="none" stroke={l.color} strokeWidth={l.dashed ? 1 : 1.75} strokeDasharray={l.dashed ? '3 3' : undefined} strokeLinejoin="round" strokeLinecap="round" opacity={l.dashed ? .7 : 1} />}
          </g>;
        }))}
        {ticks.map(t => <text key={t} className="vw-xtick" x={x(t)} y={H - 6} textAnchor="middle">{time(t, hours > 24)}</text>)}
        {hovered && <g>
          <line className="vw-cross" x1={x(hovered.at)} x2={x(hovered.at)} y1={top} y2={top + plotH} />
          {lines.map(l => { const v = hovered[l.key] as number | null; return v == null ? null : <circle key={String(l.key)} cx={x(hovered.at)} cy={y(v)} r="3.5" fill="var(--vw-surface)" stroke={l.color} strokeWidth="2" />; })}
        </g>}
      </svg>}
      {hovered && <div className="vw-tip" style={{ left: Math.min(Math.max(x(hovered.at), 70), width - 70) }}>
        <div className="vw-tip-time">{time(hovered.at, true)}</div>
        {lines.map(l => { const v = hovered[l.key] as number | null; return <div key={String(l.key)}><i style={{ background: l.color }} />{l.label}<b>{v == null ? '—' : format(v)}</b></div>; })}
      </div>}
      {!points.length && <div className="vw-plot-empty">Пока нет данных за этот период</div>}
    </div>
  </section>;
}

// ── dashboard ───────────────────────────────────────────────────────────────
const RANGES = [{ h: 1, l: '1 ч' }, { h: 6, l: '6 ч' }, { h: 24, l: '24 ч' }, { h: 72, l: '3 д' }, { h: 168, l: '7 д' }];

function Page() {
  const rpc = useRpc<typeof rpcContract>();
  const [hours, setHours] = useState(6), [sortBy, setSortBy] = useState<'cpu' | 'rss'>('cpu'), [pending, setPending] = useState(false);
  const { data, error, setError, reload } = usePolling<Status>(() => rpc.call('status', { hours }) as Promise<Status>, 15000, [rpc, hours]);
  const now = useNow(1000);
  // A fresh install has minutes of data: start on the 1-hour view until there is more.
  const picked = useRef(false);
  useEffect(() => {
    if (!picked.current && data?.oldest != null && hours === 6 && Date.now() - data.oldest < 3600000) { picked.current = true; setHours(1); }
  }, [data?.oldest, hours]);
  const s = data?.latest;
  const state = !data ? 'loading' : !data.config.enabled ? 'paused' : data.error ? 'error' : data.stale ? 'stale' : s ? 'live' : 'waiting';
  const stateLabel = { loading: 'Загрузка', paused: 'На паузе', error: 'Ошибка сбора', stale: 'Данные устарели', live: 'В эфире', waiting: 'Ждём первый замер' }[state];
  const chartNow = Math.floor(now / 15000) * 15000;
  const procs = useMemo(() => [...(data?.procs ?? [])].sort((a, b) => sortBy === 'cpu' ? (b.cpu ?? -1) - (a.cpu ?? -1) : b.rss - a.rss).slice(0, 10), [data?.procs, sortBy]);
  const maxRss = Math.max(1, ...procs.map(p => p.rss));
  const cores = s?.cores ?? 1;
  const swapPct = s?.swapTotal ? 100 * (s.swapUsed ?? 0) / s.swapTotal : null;
  const cpuTone = tone(s?.cpu, 75, 92), memTone = tone(s?.memory, 85, 95), diskTone = tone(s?.disk, 80, 92);
  const alerts = [
    s && s.disk >= 85 && `Диск заполнен на ${pct(s.disk)}`,
    s && s.inode >= 85 && `Inode заняты на ${pct(s.inode)}`,
    s && s.memory >= 90 && `Память занята на ${pct(s.memory)}`,
    swapPct != null && swapPct >= 50 && `Swap занят на ${pct(swapPct)}`,
    s && s.cpu != null && s.cpu >= 90 && `CPU ${pct(s.cpu)}`,
    s && s.steal != null && s.steal >= 10 && `Steal ${pct(s.steal, 1)} — соседи по хосту отбирают CPU`,
  ].filter(Boolean) as string[];

  return <div className="vw vw-page">
    <header className="vw-head">
      <div className="vw-title">
        <div className="vw-eyebrow">{data?.config.source === 'local' ? 'Сервер BB' : data?.config.source === 'history' ? 'VPS · история сборщика' : 'VPS · SSH'}</div>
        <h1>{data?.label ?? '…'}</h1>
        {s && <div className="vw-specs">
          <span>{s.cores ?? '?'} vCPU</span><span>{bytes(s.memoryTotal, 0)} RAM</span><span>{bytes(s.diskTotal, 0)} диск</span><span>аптайм {uptime(s.uptime)}</span>{s.processes && <span>{s.processes} процессов</span>}
        </div>}
      </div>
      <div className="vw-head-actions">
        <span className={'vw-pill vw-' + state}><i />{stateLabel}</span>
        <span className="vw-muted">{s ? 'Замер ' + ago(s.at, now) : ''}</span>
        <button className="vw-btn" disabled={pending || !data?.config.enabled} onClick={async () => {
          setPending(true);
          try { await rpc.call('refresh', null); await reload(); } catch (e) { setError(String(e)); } finally { setPending(false); }
        }}>{pending ? 'Замер…' : 'Обновить'}</button>
      </div>
    </header>

    {(error || data?.error) && <div role="alert" className="vw-alert vw-alert-bad">{error || data?.error}</div>}
    {alerts.length > 0 && <div role="status" className="vw-alert">{alerts.join(' · ')}</div>}

    {!s ? <div className="vw-empty">{!data ? 'Загрузка метрик…' : !data.config.enabled ? 'Мониторинг на паузе. Включите его в Settings → VPS Watch.' : data.config.source !== 'local' && !data.config.host ? 'Укажите SSH alias в Settings → VPS Watch.' : 'Первый замер появится через несколько секунд…'}</div> : <>
      <div className="vw-cards">
        <article className="vw-card">
          <Ring value={s.cpu} color={TONE_COLOR[cpuTone] || C.cpu}><b>{pct(s.cpu)}</b><small>CPU</small></Ring>
          <div className="vw-card-body">
            <div className="vw-card-title">Процессор</div>
            <div className="vw-card-main">{s.cpu == null ? '—' : (s.cpu * cores / 100).toFixed(2)} <small>из {cores} vCPU</small></div>
            <dl><dt>Load</dt><dd>{s.load}</dd><dt>iowait</dt><dd>{pct(s.iowait, 1)}</dd><dt>steal</dt><dd>{pct(s.steal, 1)}</dd></dl>
          </div>
        </article>
        <article className="vw-card">
          <Ring value={s.memory} color={TONE_COLOR[memTone] || C.mem}><b>{pct(s.memory)}</b><small>RAM</small></Ring>
          <div className="vw-card-body">
            <div className="vw-card-title">Память</div>
            <div className="vw-card-main">{bytes(s.memoryUsed)} <small>из {bytes(s.memoryTotal)}</small></div>
            <dl><dt>Доступно</dt><dd>{bytes(s.memoryTotal != null && s.memoryUsed != null ? s.memoryTotal - s.memoryUsed : undefined)}</dd><dt>Swap</dt><dd>{s.swapTotal ? `${bytes(s.swapUsed)} / ${bytes(s.swapTotal)}` : 'нет'}</dd></dl>
          </div>
        </article>
        <article className="vw-card">
          <Ring value={s.disk} color={TONE_COLOR[diskTone] || C.disk}><b>{pct(s.disk)}</b><small>диск</small></Ring>
          <div className="vw-card-body">
            <div className="vw-card-title">Диск /</div>
            <div className="vw-card-main">{bytes(s.diskUsed)} <small>из {bytes(s.diskTotal)}</small></div>
            <dl><dt>Свободно</dt><dd>{bytes(s.diskAvailable)}</dd><dt>Inode</dt><dd>{pct(s.inode)}</dd></dl>
          </div>
        </article>
        <article className="vw-card vw-card-net">
          <div className="vw-card-body">
            <div className="vw-card-title">Сеть{s.iface ? ` · ${s.iface}` : ''}</div>
            <div className="vw-net"><span style={{ color: C.net }}>↓</span><b>{rate(s.rxRate)}</b></div>
            <div className="vw-net"><span style={{ color: C.net2 }}>↑</span><b>{rate(s.txRate)}</b></div>
            <dl><dt>Диск IO</dt><dd>R {rate(s.readRate)} · W {rate(s.writeRate)}</dd></dl>
          </div>
        </article>
      </div>

      <div className="vw-section-head">
        <h2>История</h2>
        <div className="vw-segment" role="group" aria-label="Период">{RANGES.map(r => <button key={r.h} aria-pressed={hours === r.h} onClick={() => { picked.current = true; setHours(r.h); }}>{r.l}</button>)}</div>
      </div>
      {data && <div className="vw-charts">
        <Chart title="CPU" points={data.series} hours={hours} bucketMs={data.bucketMs} now={chartNow} max={100} format={v => pct(v)} value={pct(s.cpu)}
          lines={[{ key: 'cpu', label: 'среднее', color: C.cpu, area: true }, { key: 'cpuMax', label: 'пик', color: C.cpu, dashed: true }, { key: 'iowait', label: 'iowait', color: 'var(--vw-warn)' }]} />
        <Chart title="Память" points={data.series} hours={hours} bucketMs={data.bucketMs} now={chartNow} max={100} format={v => pct(v)} value={pct(s.memory)}
          lines={[{ key: 'memory', label: 'RAM', color: C.mem, area: true }, ...(s.swapTotal ? [{ key: 'swap' as const, label: 'swap', color: C.net2 }] : [])]} />
        <Chart title="Сеть" points={data.series} hours={hours} bucketMs={data.bucketMs} now={chartNow} format={v => rate(v)} value={<>↓ {rate(s.rxRate)} · ↑ {rate(s.txRate)}</>}
          lines={[{ key: 'rx', label: 'входящий', color: C.net, area: true }, { key: 'tx', label: 'исходящий', color: C.net2 }]} />
        <Chart title="Load average" points={data.series} hours={hours} bucketMs={data.bucketMs} now={chartNow} format={v => v.toFixed(v < 10 ? 1 : 0)} value={s.load.split(' ')[0]}
          lines={[{ key: 'load', label: 'load 1 мин', color: C.disk, area: true }]} reference={s.cores ? { y: s.cores, label: `${s.cores} ядер` } : undefined} />
        <Chart title="Диск IO" points={data.series} hours={hours} bucketMs={data.bucketMs} now={chartNow} format={v => rate(v)} value={<>R {rate(s.readRate)} · W {rate(s.writeRate)}</>}
          lines={[{ key: 'read', label: 'чтение', color: C.cpu, area: true }, { key: 'write', label: 'запись', color: C.mem }]} />
        <Chart title="Диск /" points={data.series} hours={hours} bucketMs={data.bucketMs} now={chartNow} max={100} format={v => pct(v, 1)} value={pct(s.disk)}
          lines={[{ key: 'disk', label: 'занято', color: C.disk, area: true }]} />
      </div>}

      {data && data.procs.length > 0 && <section className="vw-procs">
        <div className="vw-section-head">
          <h2>Процессы <span className="vw-muted">· топ-10 {data.procsAt ? '· ' + ago(data.procsAt, now) : ''}</span></h2>
          <div className="vw-segment" role="group" aria-label="Сортировка"><button aria-pressed={sortBy === 'cpu'} onClick={() => setSortBy('cpu')}>По CPU</button><button aria-pressed={sortBy === 'rss'} onClick={() => setSortBy('rss')}>По памяти</button></div>
        </div>
        <div className="vw-table">
          <div className="vw-tr vw-th"><span>Процесс</span><span>PID</span><span>CPU</span><span>Память</span></div>
          {procs.map(p => <div className="vw-tr" key={p.pid}>
            <span className="vw-pname" title={p.name}>{p.name}{p.threads > 1 && <small>{p.threads} потоков</small>}</span>
            <span className="vw-muted">{p.pid}</span>
            <span className="vw-pbar"><Bar value={p.cpu == null ? 0 : Math.min(100, p.cpu * cores)} color={C.cpu} /><b>{p.cpu == null ? '—' : (p.cpu * cores).toFixed(p.cpu * cores >= 10 ? 0 : 1) + '%'}</b></span>
            <span className="vw-pbar"><Bar value={100 * p.rss / maxRss} color={C.mem} /><b>{bytes(p.rss)}</b></span>
          </div>)}
        </div>
        <p className="vw-muted vw-note">CPU процесса — в процентах одного ядра (как в top): 200% = два ядра целиком.</p>
      </section>}
    </>}

    <footer className="vw-foot vw-muted">
      {data && <>
        <span>{data.config.source === 'local' ? 'Локальный сбор, без SSH' : data.config.source === 'ssh' ? `SSH · ${data.config.host}` : `История · ${data.config.host}`}</span>
        <span>каждые {data.intervalMs / 60000} мин</span>
        <span>{data.stored.toLocaleString()} замеров{data.oldest ? ' с ' + time(data.oldest, true) : ''}</span>
        <span>хранится 8 дней</span>
      </>}
    </footer>
  </div>;
}

// ── compact sidebar-footer widget ───────────────────────────────────────────
function useSummary(everyMs = 30000) {
  const rpc = useRpc<typeof rpcContract>();
  return usePolling<Summary>(() => rpc.call('summary', null) as Promise<Summary>, everyMs, [rpc]).data;
}
function Mini({ dismiss }: { dismiss(): void }) {
  const data = useSummary(15000), navigate = useBbNavigate(), now = useNow(5000);
  const s = data?.latest;
  const row = (label: string, v: number | null | undefined, color: string, detail: string) =>
    <div className="vw-mini-row"><span>{label}</span><Bar value={v} color={color} /><b>{pct(v)}</b><small>{detail}</small></div>;
  return <div className="vw vw-mini">
    <div className="vw-mini-head"><b>{data?.label ?? 'VPS Watch'}</b><span className={'vw-dot vw-' + (!data ? 'loading' : data.error ? 'error' : data.stale ? 'stale' : 'live')} /><span className="vw-muted">{s ? ago(s.at, now) : ''}</span></div>
    {!s ? <div className="vw-muted">{data?.error ?? 'Нет замеров'}</div> : <>
      {row('CPU', s.cpu, TONE_COLOR[tone(s.cpu, 75, 92)] || C.cpu, `load ${s.load.split(' ')[0]}`)}
      {row('RAM', s.memory, TONE_COLOR[tone(s.memory, 85, 95)] || C.mem, bytes(s.memoryUsed, 0))}
      {row('Диск', s.disk, TONE_COLOR[tone(s.disk, 80, 92)] || C.disk, bytes(s.diskAvailable, 0) + ' своб.')}
      <div className="vw-mini-spark"><span className="vw-muted">CPU · 1 ч</span><Sparkline values={data!.spark.map(p => p.cpu)} color={C.cpu} /></div>
    </>}
    <button className="vw-btn vw-mini-open" onClick={() => { dismiss(); navigate.toPluginPanel('overview'); }}>Открыть дашборд</button>
  </div>;
}

function useHealthBadge(): ExperimentalBadge | null {
  const data = useSummary(60000);
  const s = data?.latest;
  if (!data || !data.config.enabled) return null;
  if (data.error) return { tone: 'critical', text: 'ERR', label: 'Ошибка сбора метрик: ' + data.error.slice(0, 80) };
  if (!s) return null;
  if (s.memory >= 95 || s.disk >= 92) return { tone: 'critical', text: pct(Math.max(s.memory, s.disk)), label: `Критично: RAM ${pct(s.memory)}, диск ${pct(s.disk)}` };
  if (s.memory >= 85 || s.disk >= 80 || (s.cpu ?? 0) >= 90) return { tone: 'warning', text: pct(Math.max(s.memory, s.disk, s.cpu ?? 0)), label: `Нагрузка: CPU ${pct(s.cpu)}, RAM ${pct(s.memory)}, диск ${pct(s.disk)}` };
  if (data.stale) return { tone: 'warning', text: 'OLD', label: 'Метрики устарели' };
  return null;
}

// ── settings ────────────────────────────────────────────────────────────────
const SOURCES: { value: Config['source']; title: string; detail: string }[] = [
  { value: 'local', title: 'Этот сервер BB', detail: 'Читает /proc прямо на машине, где работает BB. Без SSH и агентов.' },
  { value: 'ssh', title: 'Другой VPS по SSH', detail: 'Один короткий SSH-запрос за интервал. Нужен alias с ключом и известным host key.' },
  { value: 'history', title: 'История сборщика на VPS', detail: 'Читает /var/log/vps-history по SSH. Нужен установленный vps-metrics.py.' },
];
function Settings() {
  const rpc = useRpc<typeof rpcContract>();
  const { data, setError, error, reload } = usePolling<Summary>(() => rpc.call('summary', null) as Promise<Summary>, 30000, [rpc]);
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
          <select value={intervals.includes(c.minutes) ? c.minutes : intervals[0]} onChange={e => set({ minutes: Number(e.target.value) })}>{intervals.map(n => <option key={n} value={n}>{n === 1 ? 'каждую минуту' : `каждые ${n} мин`}</option>)}</select>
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
  app.slots.navPanel({ id: 'overview', title: 'VPS Watch', icon: 'Server', path: 'overview', component: Page, experimental_useBadge: useHealthBadge });
  app.slots.settingsSection({ id: 'connection', title: 'VPS Watch', component: Settings });
  app.experimental_sidebarFooter.register({ kind: 'disclosure', id: 'mini', label: 'Ресурсы сервера', icon: 'Activity', component: Mini });
});
