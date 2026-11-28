import { hostname } from 'node:os';
import { defineRpcContract, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { historyCommand } from './history-command';
import { collect, collectLocal, parseSnapshot, topProcesses, type Proc, type ProcTicks, type Sample } from './core';

const configSchema = z.object({
  host: z.string().regex(/^$|^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  enabled: z.boolean(),
  minutes: z.number().int().min(1).max(60),
  source: z.enum(['local', 'ssh', 'history']).default('local'),
});
type Config = z.infer<typeof configSchema>;
const DEFAULT_CONFIG: Config = { host: '', enabled: true, minutes: 1, source: 'local' };

const num = z.number().nullable().optional();
const sampleSchema = z.object({
  at: z.number(), cpu: z.number().nullable(), memory: z.number(), disk: z.number(), inode: z.number(), uptime: z.number(), load: z.string(), total: z.number(), idle: z.number(),
  memoryUsed: z.number().optional(), memoryTotal: z.number().optional(), diskUsed: z.number().optional(), diskTotal: z.number().optional(), diskAvailable: z.number().optional(),
  inodeUsed: z.number().optional(), inodeTotal: z.number().optional(), cores: z.number().optional(),
  swapUsed: z.number().optional(), swapTotal: z.number().optional(),
  waitTicks: z.number().optional(), stealTicks: z.number().optional(), iowait: num, steal: num,
  iface: z.string().optional(), netRx: z.number().optional(), netTx: z.number().optional(), rxRate: num, txRate: num,
  ioRead: z.number().optional(), ioWrite: z.number().optional(), readRate: num, writeRate: num,
  processes: z.number().optional(),
});
const procSchema = z.object({ pid: z.number(), name: z.string(), state: z.string(), cpu: z.number().nullable(), rss: z.number(), threads: z.number() });
/** One chart point: a bucket average, with the CPU peak inside the bucket. */
const pointSchema = z.object({ at: z.number(), cpu: z.number().nullable(), cpuMax: z.number().nullable(), memory: z.number().nullable(), swap: z.number().nullable(), disk: z.number().nullable(), load: z.number().nullable(), iowait: z.number().nullable(), rx: z.number().nullable(), tx: z.number().nullable(), read: z.number().nullable(), write: z.number().nullable() });
type Point = z.infer<typeof pointSchema>;
const historyInfo = z.object({ bytes: z.number(), files: z.number(), limitBytes: z.number() });
const summarySchema = z.object({
  config: configSchema, label: z.string(), latest: sampleSchema.nullable(), error: z.string().nullable(), attempt: z.number().nullable(), busy: z.boolean(), stale: z.boolean(),
  spark: z.array(z.object({ at: z.number(), cpu: z.number().nullable(), memory: z.number() })),
});
const statusSchema = summarySchema.extend({
  hours: z.number(), bucketMs: z.number(), intervalMs: z.number(), stored: z.number(), oldest: z.number().nullable(),
  series: z.array(pointSchema), procs: z.array(procSchema), procsAt: z.number().nullable(), history: historyInfo.nullable(),
});
const RANGES = [1, 6, 24, 72, 168] as const;
const MAX_POINTS = 240;
const RETENTION_MS = 8 * 86400000;

export const rpcContract = defineRpcContract({
  summary: { input: z.null(), output: summarySchema },
  status: { input: z.object({ hours: z.number().refine(h => (RANGES as readonly number[]).includes(h)) }).nullable(), output: statusSchema },
  configure: { input: configSchema, output: z.boolean() },
  refresh: { input: z.null(), output: z.boolean() },
});

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [`CREATE TABLE IF NOT EXISTS samples (at INTEGER PRIMARY KEY, data TEXT NOT NULL)`]);
  const insert = db.prepare(`INSERT OR REPLACE INTO samples (at, data) VALUES (?, ?)`);
  const prune = db.prepare(`DELETE FROM samples WHERE at < ?`);
  const clear = db.prepare(`DELETE FROM samples`);
  const range = db.prepare(`SELECT data FROM samples WHERE at >= ? ORDER BY at`);
  const lastRow = db.prepare(`SELECT data FROM samples ORDER BY at DESC LIMIT 1`);
  const stats = db.prepare(`SELECT COUNT(*) AS n, MIN(at) AS oldest FROM samples`);
  const readSample = (row: unknown): Sample | null => {
    const parsed = sampleSchema.safeParse(JSON.parse((row as { data: string }).data));
    return parsed.success ? parsed.data as Sample : null;
  };

  // v1 stored config + up to 288 samples in kv and watched a remote host over SSH.
  // v2 watches the BB server itself by default; old samples belonged to another host.
  let config: Config;
  if ((await bb.storage.kv.get<number>('schema')) !== 2) {
    const old = configSchema.partial().safeParse(await bb.storage.kv.get('config'));
    config = { ...DEFAULT_CONFIG, host: old.success ? old.data.host ?? '' : '' };
    await bb.storage.kv.set('config', config);
    await bb.storage.kv.delete('samples');
    await bb.storage.kv.set('schema', 2);
  } else {
    const parsed = configSchema.safeParse(await bb.storage.kv.get('config'));
    config = parsed.success ? parsed.data : DEFAULT_CONFIG;
  }

  let latest: Sample | null = (() => { const row = lastRow.get(); return row ? readSample(row) : null; })();
  let ticks: ProcTicks | undefined, procs: Proc[] = [], procsAt: number | null = null;
  let error: string | null = null, attempt: number | null = null, busy = false;
  let history: z.infer<typeof historyInfo> | null = null;
  let lastAttempt = 0, disposed = false, generation = 0;
  const controllers = new Set<AbortController>();

  const intervalMs = () => (config.source === 'history' ? Math.max(5, config.minutes) : config.minutes) * 60000;
  const label = () => config.source === 'local' ? hostname() : config.host || 'VPS';
  const isStale = () => !!latest && Date.now() - latest.at > Math.max(3 * intervalMs(), 180000);

  async function poll(force = false) {
    if (disposed || busy || !config.enabled) return;
    if (config.source !== 'local' && !config.host) return;
    // Manual checks still respect a floor so a button cannot hammer SSH.
    const floor = force ? (config.source === 'local' ? 10000 : 60000) : intervalMs() - 2000;
    if (Date.now() - lastAttempt < floor) return;
    const version = generation, source = config.source, host = config.host;
    busy = true; lastAttempt = Date.now(); attempt = lastAttempt;
    const controller = new AbortController(); controllers.add(controller);
    try {
      const raw = source === 'local' ? await collectLocal(controller.signal) : await collect(host, controller.signal, source === 'history' ? historyCommand : undefined);
      if (disposed || version !== generation) return;
      if (source === 'history') {
        const value = JSON.parse(raw);
        const samples = z.array(sampleSchema).min(1).max(2400).parse(value.samples) as Sample[];
        history = historyInfo.parse(value);
        db.transaction(() => { for (const s of samples) insert.run(Math.round(s.at), JSON.stringify(s)); })();
        latest = samples.at(-1)!;
      } else {
        const snap = parseSnapshot(raw, latest ?? undefined, ticks);
        insert.run(Math.round(snap.sample.at), JSON.stringify(snap.sample));
        latest = snap.sample; ticks = snap.ticks; procs = topProcesses(snap.procs); procsAt = snap.sample.at; history = null;
      }
      prune.run(Date.now() - RETENTION_MS);
      error = null;
    } catch (cause) {
      if (!disposed && version === generation) error = cause instanceof Error ? cause.message : 'Ошибка сбора';
    } finally { controllers.delete(controller); busy = false; }
  }

  function samplesSince(since: number): Sample[] {
    return range.all(since).map(readSample).filter((s): s is Sample => !!s);
  }

  function series(hours: number) {
    const since = Date.now() - hours * 3600000;
    const bucketMs = Math.max(intervalMs(), Math.ceil(hours * 3600000 / MAX_POINTS / 60000) * 60000);
    const buckets = new Map<number, Sample[]>();
    for (const s of samplesSince(since)) {
      const key = Math.floor(s.at / bucketMs) * bucketMs;
      (buckets.get(key) ?? buckets.set(key, []).get(key)!).push(s);
    }
    const avg = (list: Sample[], pick: (s: Sample) => number | null | undefined) => {
      const values = list.map(pick).filter((v): v is number => v != null && Number.isFinite(v));
      return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    };
    const points: Point[] = [...buckets.values()].map(list => {
      const cpus = list.map(s => s.cpu).filter((v): v is number => v != null);
      return {
        at: Math.round(list.reduce((sum, s) => sum + s.at, 0) / list.length),
        cpu: avg(list, s => s.cpu), cpuMax: cpus.length ? Math.max(...cpus) : null,
        memory: avg(list, s => s.memory), disk: avg(list, s => s.disk),
        swap: avg(list, s => s.swapTotal ? 100 * (s.swapUsed ?? 0) / s.swapTotal : null),
        load: avg(list, s => Number(s.load.split(' ')[0])), iowait: avg(list, s => s.iowait),
        rx: avg(list, s => s.rxRate), tx: avg(list, s => s.txRate), read: avg(list, s => s.readRate), write: avg(list, s => s.writeRate),
      };
    });
    return { points, bucketMs };
  }

  const summary = () => ({
    config, label: label(), latest, error, attempt, busy, stale: isStale(),
    spark: samplesSince(Date.now() - 3600000).map(s => ({ at: s.at, cpu: s.cpu, memory: s.memory })).slice(-120),
  });
  const status = (hours = 6) => {
    const { points, bucketMs } = series(hours);
    const info = stats.get() as { n: number; oldest: number | null };
    return { ...summary(), hours, bucketMs, intervalMs: intervalMs(), stored: info.n, oldest: info.oldest, series: points, procs, procsAt, history };
  };

  bb.rpc.register(rpcContract, {
    summary: async () => summary(),
    status: async input => status(input?.hours ?? 6),
    configure: async next => {
      const changed = next.host !== config.host || next.source !== config.source;
      generation++; for (const c of controllers) c.abort();
      config = next; lastAttempt = 0; error = null;
      await bb.storage.kv.set('config', config);
      if (changed) { clear.run(); latest = null; ticks = undefined; procs = []; procsAt = null; history = null; }
      void poll();
      return true;
    },
    refresh: async () => { await poll(true); return true; },
  });

  const fmtBytes = (n: number | undefined) => n == null ? '—' : n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(1) + ' GiB' : (n / 1024 ** 2).toFixed(0) + ' MiB';
  const fmtRate = (n: number | null | undefined) => n == null ? '—' : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MiB/s' : (n / 1024).toFixed(0) + ' KiB/s';
  const pct = (n: number | null | undefined) => n == null ? '—' : n.toFixed(1) + '%';
  bb.cli.register({
    name: 'vps-watch',
    summary: 'Мониторинг ресурсов сервера BB (и других VPS по SSH)',
    commands: [
      { name: 'status', summary: 'Текущие метрики и топ процессов из кеша, без нового замера', usage: 'bb vps-watch status [--json]' },
      { name: 'history', summary: 'Сжатая история за 1, 6, 24, 72 или 168 часов (JSON)', usage: 'bb vps-watch history [--hours 24]' },
    ],
    async run(argv) {
      if (argv[0] === 'history') {
        const i = argv.indexOf('--hours'), hours = i >= 0 ? Number(argv[i + 1]) : 24;
        if (!(RANGES as readonly number[]).includes(hours)) return { exitCode: 1, stderr: 'Допустимо --hours 1|6|24|72|168' };
        const s = status(hours);
        return { exitCode: 0, stdout: JSON.stringify({ label: s.label, hours, bucketMs: s.bucketMs, points: s.series }) };
      }
      if (argv[0] !== 'status') return { exitCode: 1, stderr: 'Usage: bb vps-watch status [--json] | bb vps-watch history [--hours 24]' };
      const s = summary();
      if (argv.includes('--json')) return { exitCode: 0, stdout: JSON.stringify({ ...s, spark: undefined, procs, procsAt }) };
      const l = s.latest;
      if (!l) return { exitCode: 0, stdout: `${s.label}: замеров ещё нет${s.error ? ' · ошибка: ' + s.error : ''}\n` };
      const lines = [
        `${s.label} · ${config.source} · замер ${new Date(l.at).toISOString()}${s.stale ? ' · УСТАРЕЛ' : ''}${s.error ? ' · ошибка: ' + s.error : ''}`,
        `CPU    ${pct(l.cpu)} of ${l.cores ?? '?'} vCPU · load ${l.load} · iowait ${pct(l.iowait)} · steal ${pct(l.steal)}`,
        `RAM    ${pct(l.memory)} · ${fmtBytes(l.memoryUsed)} / ${fmtBytes(l.memoryTotal)} · swap ${fmtBytes(l.swapUsed)} / ${fmtBytes(l.swapTotal)}`,
        `Disk / ${pct(l.disk)} · ${fmtBytes(l.diskUsed)} / ${fmtBytes(l.diskTotal)} · free ${fmtBytes(l.diskAvailable)} · inodes ${pct(l.inode)}`,
        `Net    ${l.iface ?? '—'} ↓ ${fmtRate(l.rxRate)} ↑ ${fmtRate(l.txRate)} · IO read ${fmtRate(l.readRate)} write ${fmtRate(l.writeRate)}`,
        `Uptime ${Math.floor(l.uptime / 86400)}d ${Math.floor(l.uptime % 86400 / 3600)}h · ${l.processes ?? '?'} processes`,
      ];
      if (procs.length) {
        lines.push('', 'PID      CPU%    RSS       NAME');
        for (const p of [...procs].sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1)).slice(0, 10)) lines.push(`${String(p.pid).padEnd(8)} ${pct(p.cpu).padEnd(7)} ${fmtBytes(p.rss).padEnd(9)} ${p.name}`);
      }
      return { exitCode: 0, stdout: lines.join('\n') + '\n' };
    },
  });

  bb.background.service('poll', {
    async start(signal) {
      while (!signal.aborted) {
        await poll();
        if (signal.aborted) break;
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, 10000);
          signal.addEventListener('abort', done, { once: true });
        });
      }
    },
  });
  bb.onDispose(() => { disposed = true; for (const c of controllers) c.abort(); });
}
