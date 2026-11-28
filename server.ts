import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { defineRpcContract, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { historyCommand } from './history-command';
import { bbTree, collect, collectLocal, groupProcesses, parseSnapshot, topProcesses, type BbTree, type HostInfo, type Proc, type ProcGroup, type ProcTicks, type Sample } from './core';

const configSchema = z.object({
  host: z.string().regex(/^$|^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  enabled: z.boolean(),
  minutes: z.number().int().min(1).max(60),
  source: z.enum(['local', 'ssh', 'history']).default('local'),
});
type Config = z.infer<typeof configSchema>;
const DEFAULT_CONFIG: Config = { host: '', enabled: true, minutes: 1, source: 'local' };

// Required fields are validated; optional metrics (see Sample in core.ts) pass through as stored.
const sampleSchema = z.looseObject({
  at: z.number(), cpu: z.number().nullable(), memory: z.number(), disk: z.number(), inode: z.number(), uptime: z.number(), load: z.string(), total: z.number(), idle: z.number(),
});
const procSchema = z.object({ pid: z.number(), ppid: z.number().optional(), name: z.string(), state: z.string(), cpu: z.number().nullable(), rss: z.number(), threads: z.number() });
const groupSchema = z.object({ name: z.string(), count: z.number(), cpu: z.number().nullable(), rss: z.number() });
const bbPart = z.object({ part: z.enum(['server', 'daemon', 'plugins', 'agents', 'launcher']), count: z.number(), cpu: z.number().nullable(), rss: z.number() });
const bbSchema = z.object({ root: z.number(), parts: z.array(bbPart), rss: z.number(), cpu: z.number().nullable(), count: z.number() });
const infoSchema = z.object({ kernel: z.string().optional(), os: z.string().optional(), cpuModel: z.string().optional() });
const n = z.number().nullable();
/** One chart point: a bucket average, with the CPU peak inside the bucket. */
const pointSchema = z.object({
  at: z.number(), cpu: n, cpuMax: n, user: n, system: n, iowait: n, steal: n, memory: n, swap: n, disk: n, load: n,
  rx: n, tx: n, read: n, write: n, psiCpu: n, psiMemory: n, psiIo: n, tcp: n, bbRss: n, bbCpu: n, apps: n, cache: n,
});
type Point = z.infer<typeof pointSchema>;
const historyInfo = z.object({ bytes: z.number(), files: z.number(), limitBytes: z.number() });
const summarySchema = z.object({
  config: configSchema, label: z.string(), latest: sampleSchema.nullable(), error: z.string().nullable(), attempt: z.number().nullable(), busy: z.boolean(), stale: z.boolean(),
  spark: z.array(z.object({ at: z.number(), cpu: n, memory: z.number(), disk: z.number() })),
  info: infoSchema, bb: bbSchema.nullable(),
});
const statusSchema = summarySchema.extend({
  hours: z.number(), bucketMs: z.number(), intervalMs: z.number(), stored: z.number(), oldest: z.number().nullable(),
  series: z.array(pointSchema), procs: z.array(procSchema), groups: z.array(groupSchema), procsAt: z.number().nullable(), history: historyInfo.nullable(),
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

function readCmdline(pid: number): string {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').slice(0, 4096).replace(/\0/g, ' '); } catch { return ''; }
}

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
    return parsed.success ? parsed.data as unknown as Sample : null;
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
  let info: HostInfo = infoSchema.safeParse(await bb.storage.kv.get('info')).data ?? {};
  let ticks: ProcTicks | undefined, procs: Proc[] = [], groups: ProcGroup[] = [], tree: BbTree | null = null, procsAt: number | null = null;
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
        const samples = z.array(sampleSchema).min(1).max(2400).parse(value.samples) as unknown as Sample[];
        history = historyInfo.parse(value);
        db.transaction(() => { for (const s of samples) insert.run(Math.round(s.at), JSON.stringify(s)); })();
        latest = samples.at(-1)!;
      } else {
        const snap = parseSnapshot(raw, latest ?? undefined, ticks);
        tree = source === 'local' ? bbTree(snap.procs, process.pid, readCmdline) : null;
        if (tree) { snap.sample.bbRss = tree.rss; snap.sample.bbCpu = tree.cpu; }
        insert.run(Math.round(snap.sample.at), JSON.stringify(snap.sample));
        latest = snap.sample; ticks = snap.ticks; procsAt = snap.sample.at; history = null;
        procs = topProcesses(snap.procs); groups = groupProcesses(snap.procs);
        if (JSON.stringify(snap.info) !== JSON.stringify(info)) { info = snap.info; await bb.storage.kv.set('info', info); }
      }
      prune.run(Date.now() - RETENTION_MS);
      error = null;
    } catch (cause) {
      if (!disposed && version === generation) error = cause instanceof Error ? cause.message : 'Collection failed';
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
        user: avg(list, s => s.user), system: avg(list, s => s.system), iowait: avg(list, s => s.iowait), steal: avg(list, s => s.steal),
        memory: avg(list, s => s.memory), disk: avg(list, s => s.disk),
        swap: avg(list, s => s.swapTotal ? 100 * (s.swapUsed ?? 0) / s.swapTotal : null),
        apps: avg(list, s => s.memApps), cache: avg(list, s => s.memCache),
        load: avg(list, s => Number(s.load.split(' ')[0])),
        rx: avg(list, s => s.rxRate), tx: avg(list, s => s.txRate), read: avg(list, s => s.readRate), write: avg(list, s => s.writeRate),
        psiCpu: avg(list, s => s.psi?.cpu), psiMemory: avg(list, s => s.psi?.memory), psiIo: avg(list, s => s.psi?.io),
        tcp: avg(list, s => s.tcp), bbRss: avg(list, s => s.bbRss), bbCpu: avg(list, s => s.bbCpu),
      };
    });
    return { points, bucketMs };
  }

  const summary = () => ({
    config, label: label(), latest, error, attempt, busy, stale: isStale(), info, bb: tree,
    spark: samplesSince(Date.now() - 3600000).map(s => ({ at: s.at, cpu: s.cpu, memory: s.memory, disk: s.disk })).slice(-120),
  });
  const status = (hours = 6) => {
    const { points, bucketMs } = series(hours);
    const st = stats.get() as { n: number; oldest: number | null };
    return { ...summary(), hours, bucketMs, intervalMs: intervalMs(), stored: st.n, oldest: st.oldest, series: points, procs, groups, procsAt, history };
  };

  bb.rpc.register(rpcContract, {
    summary: async () => summary(),
    status: async input => status(input?.hours ?? 6),
    configure: async next => {
      const changed = next.host !== config.host || next.source !== config.source;
      generation++; for (const c of controllers) c.abort();
      config = next; lastAttempt = 0; error = null;
      await bb.storage.kv.set('config', config);
      if (changed) { clear.run(); latest = null; ticks = undefined; procs = []; groups = []; tree = null; procsAt = null; history = null; info = {}; await bb.storage.kv.delete('info'); }
      void poll();
      return true;
    },
    refresh: async () => { await poll(true); return true; },
  });

  const fmtBytes = (v: number | undefined) => v == null ? '—' : v >= 1024 ** 3 ? (v / 1024 ** 3).toFixed(1) + ' GiB' : (v / 1024 ** 2).toFixed(0) + ' MiB';
  const fmtRate = (v: number | null | undefined) => v == null ? '—' : v >= 1024 ** 2 ? (v / 1024 ** 2).toFixed(1) + ' MiB/s' : (v / 1024).toFixed(0) + ' KiB/s';
  const pct = (v: number | null | undefined) => v == null ? '—' : v.toFixed(1) + '%';
  const BB_PART: Record<string, string> = { server: 'server', daemon: 'host daemon', plugins: 'plugin workers', agents: 'agents & terminals', launcher: 'launcher' };
  bb.cli.register({
    name: 'server-watch',
    summary: 'Resource monitor for the BB server (and other VPS over SSH)',
    commands: [
      { name: 'status', summary: 'Current metrics, pressure, BB tree and top processes from cache; never samples', usage: 'bb server-watch status [--json]' },
      { name: 'history', summary: 'Bucketed history for 1, 6, 24, 72 or 168 hours (JSON)', usage: 'bb server-watch history [--hours 24]' },
    ],
    async run(argv) {
      if (argv[0] === 'history') {
        const i = argv.indexOf('--hours'), hours = i >= 0 ? Number(argv[i + 1]) : 24;
        if (!(RANGES as readonly number[]).includes(hours)) return { exitCode: 1, stderr: '--hours must be 1, 6, 24, 72 or 168' };
        const s = status(hours);
        return { exitCode: 0, stdout: JSON.stringify({ label: s.label, hours, bucketMs: s.bucketMs, points: s.series }) };
      }
      if (argv[0] !== 'status') return { exitCode: 1, stderr: 'Usage: bb server-watch status [--json] | bb server-watch history [--hours 24]' };
      const s = summary();
      if (argv.includes('--json')) {
        const { coreTicks, cpuTicks, ...latestLean } = (s.latest ?? {}) as Sample;
        void coreTicks; void cpuTicks;
        return { exitCode: 0, stdout: JSON.stringify({ ...s, latest: s.latest ? latestLean : null, spark: undefined, procs, groups, procsAt }) };
      }
      const l = s.latest;
      if (!l) return { exitCode: 0, stdout: `${s.label}: no samples yet${s.error ? ' · error: ' + s.error : ''}\n` };
      const lines = [
        `${s.label} · ${config.source} · sampled ${new Date(l.at).toISOString()}${s.stale ? ' · STALE' : ''}${s.error ? ' · error: ' + s.error : ''}`,
        [info.os, info.kernel && 'kernel ' + info.kernel, info.cpuModel].filter(Boolean).join(' · '),
        `CPU    ${pct(l.cpu)} of ${l.cores ?? '?'} vCPU · user ${pct(l.user)} · system ${pct(l.system)} · iowait ${pct(l.iowait)} · steal ${pct(l.steal)} · load ${l.load}`,
        `RAM    ${pct(l.memory)} · ${fmtBytes(l.memoryUsed)} / ${fmtBytes(l.memoryTotal)} · apps ${fmtBytes(l.memApps)} · cache ${fmtBytes(l.memCache)} · shared ${fmtBytes(l.memShared)} · swap ${fmtBytes(l.swapUsed)} / ${fmtBytes(l.swapTotal)}`,
        `PSI    cpu ${pct(l.psi?.cpu)} · memory ${pct(l.psi?.memory)} · io ${pct(l.psi?.io)} (some, avg10)`,
        `Disk / ${pct(l.disk)} · ${fmtBytes(l.diskUsed)} / ${fmtBytes(l.diskTotal)} · free ${fmtBytes(l.diskAvailable)} · inodes ${pct(l.inode)} · IO R ${fmtRate(l.readRate)} W ${fmtRate(l.writeRate)}`,
        `Net    ${l.iface ?? '—'} ↓ ${fmtRate(l.rxRate)} ↑ ${fmtRate(l.txRate)} · TCP ${l.tcp ?? '—'} (time-wait ${l.tcpTimeWait ?? '—'}) · open files ${l.openFiles ?? '—'}`,
        `Kernel OOM kills since boot ${l.oomKills ?? '—'} · swap in/out ${fmtRate(l.swapInRate)} / ${fmtRate(l.swapOutRate)} · failed units ${l.failedUnits ? (l.failedUnits.length ? l.failedUnits.join(', ') : '0') : '—'}`,
        `Uptime ${Math.floor(l.uptime / 86400)}d ${Math.floor(l.uptime % 86400 / 3600)}h · ${l.processes ?? '?'} processes`,
      ].filter(Boolean);
      if (tree) {
        lines.push('', `BB     ${fmtBytes(tree.rss)} · CPU ${tree.cpu == null ? '—' : (tree.cpu * (l.cores ?? 1)).toFixed(1) + '% of one core'} · ${tree.count} processes`);
        for (const p of tree.parts) lines.push(`  ${BB_PART[p.part].padEnd(20)} ${fmtBytes(p.rss).padEnd(9)} ${p.count} proc`);
      }
      if (procs.length) {
        lines.push('', 'PID      CPU%    RSS       NAME');
        for (const p of [...procs].sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1)).slice(0, 10)) lines.push(`${String(p.pid).padEnd(8)} ${pct(p.cpu == null ? null : p.cpu * (l.cores ?? 1)).padEnd(7)} ${fmtBytes(p.rss).padEnd(9)} ${p.name}`);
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
