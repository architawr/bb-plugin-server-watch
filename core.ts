import { execFile } from 'node:child_process';

/**
 * One shell script reads every counter in a single round trip. The same script
 * runs locally (`sh -c`) on the BB server itself, or over SSH for another VPS.
 * Sections are delimited by marker lines so the parser never guesses.
 * Every optional source tolerates absence (old kernels, containers, no systemd).
 */
export const COMMAND = [
  `LC_ALL=C; export LC_ALL`,
  `printf 'STAT\\n'; awk '/^cpu/{print} /^cpu[0-9]/{n++} END{print "CORES " n}' /proc/stat`,
  `printf 'MEM\\n'; cat /proc/meminfo`,
  `printf 'UP\\n'; cat /proc/uptime`,
  `printf 'LOAD\\n'; cat /proc/loadavg`,
  `printf 'DISK\\n'; df -Pk /`,
  `printf 'INODE\\n'; df -Pi /`,
  `printf 'ROUTE\\n'; cat /proc/net/route 2>/dev/null`,
  `printf 'NET\\n'; cat /proc/net/dev 2>/dev/null`,
  `printf 'IO\\n'; cat /proc/diskstats 2>/dev/null`,
  `printf 'PSI\\n'; for r in cpu memory io; do [ -r /proc/pressure/$r ] && printf '%s ' $r && head -n1 /proc/pressure/$r; done`,
  `printf 'SOCK\\n'; cat /proc/net/sockstat 2>/dev/null`,
  `printf 'FILES\\n'; cat /proc/sys/fs/file-nr 2>/dev/null`,
  `printf 'VM\\n'; grep -E '^(oom_kill|pswpin|pswpout|pgmajfault) ' /proc/vmstat 2>/dev/null`,
  `printf 'UNITS\\n'; command -v systemctl >/dev/null 2>&1 && timeout 3 systemctl --failed --no-legend --plain 2>/dev/null | awk '{print $1}' | head -n 20`,
  `printf 'INFO\\n'; uname -r; (. /etc/os-release 2>/dev/null; echo "$PRETTY_NAME"); awk -F': ' '/^model name/{print $2; exit}' /proc/cpuinfo`,
  `printf 'PAGE\\n'; getconf PAGESIZE 2>/dev/null || echo 4096`,
  `printf 'PROC\\n'; cat /proc/[0-9]*/stat 2>/dev/null`,
  `printf 'END\\n'`,
].join('; ');

export type Psi = { cpu?: number; memory?: number; io?: number; cpu60?: number; memory60?: number; io60?: number };
export type Sample = {
  at: number; cpu: number | null; memory: number; disk: number; inode: number; uptime: number; load: string; total: number; idle: number;
  memoryUsed?: number; memoryTotal?: number; diskUsed?: number; diskTotal?: number; diskAvailable?: number; inodeUsed?: number; inodeTotal?: number; cores?: number;
  swapUsed?: number; swapTotal?: number;
  /** Memory composition, bytes: anonymous app memory, reclaimable file cache, shared/tmpfs. */
  memApps?: number; memCache?: number; memShared?: number;
  /** Cumulative aggregate ticks [user, nice, system, idle, iowait, irq, softirq, steal]. */
  cpuTicks?: number[]; waitTicks?: number; stealTicks?: number;
  /** Shares of the interval, percent of all CPUs. */
  iowait?: number | null; steal?: number | null; user?: number | null; system?: number | null;
  /** Per-core cumulative [total, idle] ticks and per-core busy percent. */
  coreTicks?: [number, number][]; coreUsage?: (number | null)[];
  iface?: string; netRx?: number; netTx?: number; rxRate?: number | null; txRate?: number | null;
  ioRead?: number; ioWrite?: number; readRate?: number | null; writeRate?: number | null;
  processes?: number;
  /** Pressure stall information, "some" avg10/avg60, percent of time. */
  psi?: Psi;
  tcp?: number; tcpTimeWait?: number; openFiles?: number;
  /** Cumulative kernel counters and their per-second rates. */
  oomKills?: number; swapInPages?: number; swapOutPages?: number; majorFaults?: number;
  swapInRate?: number | null; swapOutRate?: number | null; faultRate?: number | null;
  failedUnits?: string[];
  /** Memory and CPU (percent of one core) of the BB process tree, local source only. */
  bbRss?: number; bbCpu?: number | null;
};
export type Proc = { pid: number; ppid: number; name: string; state: string; cpu: number | null; rss: number; threads: number };
export type ProcTicks = Map<number, number>;
export type HostInfo = { kernel?: string; os?: string; cpuModel?: string };
export type Snapshot = { sample: Sample; procs: Proc[]; ticks: ProcTicks; info: HostInfo };

const SECTIONS = new Set(['STAT', 'MEM', 'UP', 'LOAD', 'DISK', 'INODE', 'ROUTE', 'NET', 'IO', 'PSI', 'SOCK', 'FILES', 'VM', 'UNITS', 'INFO', 'PAGE', 'PROC', 'END']);
function sections(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  let current: string | null = null, lines: string[] = [];
  for (const line of raw.split('\n')) {
    if (SECTIONS.has(line)) { if (current) out[current] = lines.join('\n').trim(); current = line; lines = []; }
    else if (current) lines.push(line);
  }
  if (current) out[current] = lines.join('\n').trim();
  return out;
}

const clampPct = (n: number) => Math.max(0, Math.min(100, n));
const finite = (n: number) => Number.isFinite(n) ? n : undefined;

/** The interface of the default route, falling back to the busiest physical-looking one. */
function network(route: string, dev: string): { iface: string; rx: number; tx: number } | null {
  const rows = new Map<string, { rx: number; tx: number }>();
  for (const line of dev.split('\n').slice(2)) {
    const [name, rest] = line.split(':');
    if (!rest) continue;
    const f = rest.trim().split(/\s+/).map(Number);
    if (f.length >= 9 && f.every(Number.isFinite)) rows.set(name.trim(), { rx: f[0], tx: f[8] });
  }
  const viaRoute = route.split('\n').slice(1).map(l => l.trim().split(/\s+/)).find(f => f[1] === '00000000' && f[7] === '00000000')?.[0];
  let iface = viaRoute && rows.has(viaRoute) ? viaRoute : undefined;
  if (!iface) {
    const candidates = [...rows.entries()].filter(([n]) => !/^(lo|veth|docker|br-|virbr|tun|tap|tailscale|wg|cni|flannel|cali)/.test(n));
    iface = candidates.sort((a, b) => (b[1].rx + b[1].tx) - (a[1].rx + a[1].tx))[0]?.[0];
  }
  return iface ? { iface, ...rows.get(iface)! } : null;
}

/** Sum sectors of whole block devices (not partitions, loops or device-mapper children). */
function diskio(stats: string): { read: number; write: number } | null {
  let read = 0, write = 0, found = false;
  for (const line of stats.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (!/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(f[2] ?? '')) continue;
    const r = Number(f[5]), w = Number(f[9]);
    if (!Number.isFinite(r) || !Number.isFinite(w)) continue;
    read += r * 512; write += w * 512; found = true;
  }
  return found ? { read, write } : null;
}

function psi(text: string): Psi | undefined {
  const out: Psi = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^(cpu|memory|io) some avg10=([\d.]+) avg60=([\d.]+)/);
    if (!m) continue;
    const key = m[1] as 'cpu' | 'memory' | 'io';
    out[key] = Number(m[2]); out[`${key}60` as const] = Number(m[3]);
  }
  return Object.keys(out).length ? out : undefined;
}

function processes(text: string, pageSize: number) {
  const list: { pid: number; ppid: number; name: string; state: string; ticks: number; rss: number; threads: number }[] = [];
  for (const line of text.split('\n')) {
    const open = line.indexOf('('), close = line.lastIndexOf(')');
    if (open < 0 || close < open) continue;
    const pid = Number(line.slice(0, open));
    // After ") ": index 0 is field 3 (state), 1 is ppid; utime=14, stime=15, num_threads=20, rss=24.
    const f = line.slice(close + 2).split(' ');
    const ticks = Number(f[11]) + Number(f[12]), threads = Number(f[17]), rss = Number(f[21]) * pageSize;
    if (!Number.isInteger(pid) || !Number.isFinite(ticks) || !Number.isFinite(rss)) continue;
    list.push({ pid, ppid: Number(f[1]) || 0, name: line.slice(open + 1, close).slice(0, 64), state: f[0] ?? '?', ticks, rss, threads: Number.isFinite(threads) ? threads : 1 });
  }
  return list;
}

export function parse(raw: string, previous?: Sample): Sample {
  return parseSnapshot(raw, previous).sample;
}

export function parseSnapshot(raw: string, previous?: Sample, previousTicks?: ProcTicks, now = Date.now()): Snapshot {
  const s = sections(raw);
  const statLines = (s.STAT ?? '').split('\n');
  const ticks = statLines[0]?.split(/\s+/).slice(1).map(Number) ?? [];
  if (!statLines[0]?.startsWith('cpu ') || ticks.length < 4 || ticks.some(x => !Number.isFinite(x))) throw new Error('Malformed /proc/stat');
  // guest/guest_nice (fields 9-10) are already counted in user/nice.
  const cpuTicks = Array.from({ length: 8 }, (_, i) => ticks[i] ?? 0);
  const total = cpuTicks.reduce((a, b) => a + b, 0), idle = cpuTicks[3] + cpuTicks[4];
  const coreTicks: [number, number][] = statLines.filter(l => /^cpu\d+ /.test(l)).map(l => {
    const t = l.split(/\s+/).slice(1, 9).map(Number);
    return [t.reduce((a, b) => a + (b || 0), 0), (t[3] || 0) + (t[4] || 0)];
  });
  const cores = Number((s.STAT ?? '').match(/CORES (\d+)/)?.[1]) || coreTicks.length || undefined;

  const mem: Record<string, number> = Object.fromEntries((s.MEM ?? '').split('\n').map(l => { const [key, value] = l.split(/:\s*/); return [key, Number(value?.split(/\s+/)[0])]; }));
  const uptime = Number((s.UP ?? '').split(/\s+/)[0]);
  if (!(mem.MemTotal > 0) || !Number.isFinite(mem.MemAvailable) || !Number.isFinite(uptime)) throw new Error('Incomplete system metrics');

  const df = (text: string | undefined) => {
    const row = (text ?? '').split('\n').at(-1)!.trim().split(/\s+/);
    const [t, used, available] = row.slice(1, 4).map(Number);
    const pct = Number(row[4]?.replace('%', ''));
    if (![t, used, available, pct].every(Number.isFinite) || t <= 0 || used < 0 || available < 0) throw new Error('Malformed df output');
    return { total: t, used, available, pct };
  };
  const disk = df(s.DISK), inode = df(s.INODE);

  // A smaller uptime means a reboot: every cumulative counter restarted.
  const continuous = !!previous && uptime >= previous.uptime;
  const elapsed = continuous ? uptime - previous!.uptime : 0;
  const delta = continuous ? total - previous!.total : 0;
  const rate = (cur: number | undefined, prev: number | undefined, scale = 1) =>
    continuous && elapsed > 0 && cur != null && prev != null && cur >= prev ? (cur - prev) * scale / elapsed : null;
  const prevTicks = continuous ? previous!.cpuTicks : undefined;
  const share = (indices: number[]) => {
    if (!(delta > 0) || !prevTicks) return null;
    const d = indices.reduce((sum, i) => sum + cpuTicks[i] - (prevTicks[i] ?? 0), 0);
    return d >= 0 ? clampPct(100 * d / delta) : null;
  };
  const legacyShare = (cur: number, prev: number | undefined) => delta > 0 && prev != null && cur >= prev ? clampPct(100 * (cur - prev) / delta) : null;

  const coreUsage = coreTicks.map(([t, i], index) => {
    const prev = continuous ? previous!.coreTicks?.[index] : undefined;
    const dt = prev ? t - prev[0] : 0;
    return prev && dt > 0 ? clampPct(100 * (1 - (i - prev[1]) / dt)) : null;
  });

  const pageSize = Number(s.PAGE) || 4096;
  const net = network(s.ROUTE ?? '', s.NET ?? '');
  const io = diskio(s.IO ?? '');
  const procList = processes(s.PROC ?? '', pageSize);
  const procs: Proc[] = procList.map(p => {
    const before = continuous ? previousTicks?.get(p.pid) : undefined;
    const cpu = delta > 0 && before != null && p.ticks >= before ? clampPct(100 * (p.ticks - before) / delta) : null;
    return { pid: p.pid, ppid: p.ppid, name: p.name, state: p.state, cpu, rss: p.rss, threads: p.threads };
  });

  const sock = s.SOCK ?? '';
  const files = (s.FILES ?? '').split(/\s+/).map(Number);
  const vm: Record<string, number> = Object.fromEntries((s.VM ?? '').split('\n').map(l => l.split(' ')).filter(f => f.length === 2).map(([k, v]) => [k, Number(v)]));
  const info = (s.INFO ?? '').split('\n');
  const reclaimable = Number.isFinite(mem.SReclaimable) ? mem.SReclaimable : 0;
  const shmem = Number.isFinite(mem.Shmem) ? mem.Shmem : 0;

  const sample: Sample = {
    at: now,
    cpu: delta > 0 ? clampPct(100 * (1 - (idle - previous!.idle) / delta)) : null,
    cpuTicks, waitTicks: cpuTicks[4], stealTicks: cpuTicks[7],
    user: share([0, 1]), system: share([2, 5, 6]),
    iowait: prevTicks ? share([4]) : legacyShare(cpuTicks[4], continuous ? previous!.waitTicks : undefined),
    steal: prevTicks ? share([7]) : legacyShare(cpuTicks[7], continuous ? previous!.stealTicks : undefined),
    coreTicks, coreUsage,
    memory: 100 * (1 - mem.MemAvailable / mem.MemTotal),
    memoryUsed: (mem.MemTotal - mem.MemAvailable) * 1024, memoryTotal: mem.MemTotal * 1024,
    memApps: Number.isFinite(mem.AnonPages) ? mem.AnonPages * 1024 : undefined,
    memCache: Number.isFinite(mem.Cached) ? Math.max(0, mem.Cached + (mem.Buffers || 0) + reclaimable - shmem) * 1024 : undefined,
    memShared: Number.isFinite(mem.Shmem) ? shmem * 1024 : undefined,
    swapTotal: Number.isFinite(mem.SwapTotal) ? mem.SwapTotal * 1024 : undefined,
    swapUsed: Number.isFinite(mem.SwapTotal) && Number.isFinite(mem.SwapFree) ? (mem.SwapTotal - mem.SwapFree) * 1024 : undefined,
    disk: disk.pct, diskUsed: disk.used * 1024, diskTotal: disk.total * 1024, diskAvailable: disk.available * 1024,
    inode: inode.pct, inodeUsed: inode.used, inodeTotal: inode.total,
    cores, uptime, load: (s.LOAD ?? '').split(/\s+/).slice(0, 3).join(' '), total, idle,
    iface: net?.iface, netRx: net?.rx, netTx: net?.tx,
    rxRate: net && previous?.iface === net.iface ? rate(net.rx, previous.netRx) : null,
    txRate: net && previous?.iface === net.iface ? rate(net.tx, previous.netTx) : null,
    ioRead: io?.read, ioWrite: io?.write,
    readRate: io ? rate(io.read, previous?.ioRead) : null,
    writeRate: io ? rate(io.write, previous?.ioWrite) : null,
    processes: procList.length || undefined,
    psi: psi(s.PSI ?? ''),
    tcp: finite(Number(sock.match(/TCP: inuse (\d+)/)?.[1] ?? NaN)),
    tcpTimeWait: finite(Number(sock.match(/TCP: .*\btw (\d+)/)?.[1] ?? NaN)),
    openFiles: finite(files[0]),
    oomKills: finite(vm.oom_kill), swapInPages: finite(vm.pswpin), swapOutPages: finite(vm.pswpout), majorFaults: finite(vm.pgmajfault),
    swapInRate: rate(finite(vm.pswpin), previous?.swapInPages, pageSize),
    swapOutRate: rate(finite(vm.pswpout), previous?.swapOutPages, pageSize),
    faultRate: rate(finite(vm.pgmajfault), previous?.majorFaults),
    failedUnits: s.UNITS != null ? s.UNITS.split('\n').map(l => l.trim()).filter(Boolean).slice(0, 20) : undefined,
  };
  return {
    sample, procs, ticks: new Map(procList.map(p => [p.pid, p.ticks])),
    info: { kernel: info[0] || undefined, os: info[1] || undefined, cpuModel: info[2]?.replace(/\s+/g, ' ') || undefined },
  };
}

/** Top processes by CPU and by memory, deduplicated and bounded for RPC output. */
/** Kernel threads (children of kthreadd, pid 2) hold no user memory and only add noise. */
export const isKernelThread = (p: Proc) => p.pid === 2 || p.ppid === 2;

export function topProcesses(all: Proc[], limit = 10): Proc[] {
  const procs = all.filter(p => !isKernelThread(p));
  const byCpu = procs.filter(p => p.cpu != null && p.cpu > 0).sort((a, b) => b.cpu! - a.cpu!).slice(0, limit);
  const byMem = [...procs].sort((a, b) => b.rss - a.rss).slice(0, limit);
  const seen = new Set<number>(), out: Proc[] = [];
  for (const p of [...byCpu, ...byMem]) if (!seen.has(p.pid)) { seen.add(p.pid); out.push(p); }
  return out;
}

export type ProcGroup = { name: string; count: number; cpu: number | null; rss: number };
/** Same-named processes summed, like an "Applications" view. */
export function groupProcesses(all: Proc[], limit = 10): ProcGroup[] {
  const procs = all.filter(p => !isKernelThread(p));
  const groups = new Map<string, ProcGroup>();
  for (const p of procs) {
    const g = groups.get(p.name) ?? { name: p.name, count: 0, cpu: null, rss: 0 };
    g.count++; g.rss += p.rss;
    if (p.cpu != null) g.cpu = (g.cpu ?? 0) + p.cpu;
    groups.set(p.name, g);
  }
  const list = [...groups.values()];
  const byCpu = list.filter(g => (g.cpu ?? 0) > 0).sort((a, b) => b.cpu! - a.cpu!).slice(0, limit);
  const byMem = [...list].sort((a, b) => b.rss - a.rss).slice(0, limit);
  return [...new Map([...byCpu, ...byMem].map(g => [g.name, g])).values()];
}

export type BbPart = 'server' | 'daemon' | 'plugins' | 'agents' | 'launcher';
export type BbTree = { root: number; parts: { part: BbPart; count: number; cpu: number | null; rss: number }[]; rss: number; cpu: number | null; count: number };
const PART_PATTERNS: [BbPart, RegExp][] = [
  ['plugins', /bb-plugin-host-worker/],
  ['server', /server\/dist\/index\.js/],
  ['daemon', /daemon-bundle|bb-parcel-watcher/],
];
/**
 * The BB process tree, found from a process inside it (the plugin worker).
 * Walk up through node ancestors to the launcher, then classify descendants by
 * the nearest ancestor whose command line names a BB component; anything a
 * daemon spawned that is not a plugin worker is an agent or a terminal.
 */
export function bbTree(procs: Proc[], selfPid: number, cmdline: (pid: number) => string): BbTree | null {
  const byPid = new Map(procs.map(p => [p.pid, p]));
  let root = byPid.get(selfPid);
  if (!root) return null;
  for (let guard = 0; guard < 32; guard++) {
    const parent = byPid.get(root.ppid);
    if (!parent || parent.pid <= 1 || !/^(node|bb|bb-app)$/.test(parent.name)) break;
    root = parent;
  }
  const children = new Map<number, Proc[]>();
  for (const p of procs) (children.get(p.ppid) ?? children.set(p.ppid, []).get(p.ppid)!).push(p);
  const totals = new Map<BbPart, { part: BbPart; count: number; cpu: number | null; rss: number }>();
  const visit = (p: Proc, inherited: BbPart, depth: number) => {
    const cmd = depth > 6 ? '' : cmdline(p.pid);
    let part = PART_PATTERNS.find(([, re]) => re.test(cmd))?.[0] ?? (inherited === 'daemon' ? 'agents' : inherited);
    if (p.pid === root!.pid) part = 'launcher';
    const t = totals.get(part) ?? { part, count: 0, cpu: null, rss: 0 };
    t.count++; t.rss += p.rss; if (p.cpu != null) t.cpu = (t.cpu ?? 0) + p.cpu;
    totals.set(part, t);
    for (const c of children.get(p.pid) ?? []) visit(c, part, depth + 1);
  };
  visit(root, 'launcher', 0);
  const parts = [...totals.values()].sort((a, b) => b.rss - a.rss);
  const cpus = parts.map(p => p.cpu).filter((c): c is number => c != null);
  return { root: root.pid, parts, rss: parts.reduce((a, p) => a + p.rss, 0), cpu: cpus.length ? cpus.reduce((a, b) => a + b, 0) : null, count: parts.reduce((a, p) => a + p.count, 0) };
}

export const HOST_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_OUTPUT = 8 * 1024 * 1024;

export function collect(host: string, signal: AbortSignal, command = COMMAND): Promise<string> {
  if (!HOST_PATTERN.test(host)) throw new Error('SSH alias may contain letters, digits, dot, dash and underscore');
  return new Promise((resolve, reject) => execFile('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', '-o', 'ConnectionAttempts=1', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=1', host, command], { timeout: 15000, maxBuffer: MAX_OUTPUT, signal }, (error, stdout) => {
    // `cat /proc/[0-9]*/stat` races with exiting processes; a complete script output is still valid.
    if (stdout && stdout.includes('\nEND\n')) return resolve(stdout);
    if (error) return reject(new Error('SSH: ' + error.message.slice(0, 400)));
    resolve(stdout);
  }));
}

/** Run the same script on the machine that hosts the BB server. No network, no SSH. */
export function collectLocal(signal: AbortSignal, command = COMMAND): Promise<string> {
  return new Promise((resolve, reject) => execFile('/bin/sh', ['-c', command], { timeout: 15000, maxBuffer: MAX_OUTPUT, signal }, (error, stdout) => {
    if (stdout && stdout.includes('\nEND\n')) return resolve(stdout);
    reject(new Error('Local collection: ' + (error?.message ?? 'empty output').slice(0, 400)));
  }));
}
