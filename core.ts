import { execFile } from 'node:child_process';

/**
 * One shell script reads every counter in a single round trip. The same script
 * runs locally (`sh -c`) on the BB server itself, or over SSH for another VPS.
 * Sections are delimited by marker lines so the parser never guesses.
 */
export const COMMAND = [
  `LC_ALL=C; export LC_ALL`,
  `printf 'STAT\\n'; awk '/^cpu /{print} /^cpu[0-9]/{n++} END{print "CORES " n}' /proc/stat`,
  `printf 'MEM\\n'; cat /proc/meminfo`,
  `printf 'UP\\n'; cat /proc/uptime`,
  `printf 'LOAD\\n'; cat /proc/loadavg`,
  `printf 'DISK\\n'; df -Pk /`,
  `printf 'INODE\\n'; df -Pi /`,
  `printf 'ROUTE\\n'; cat /proc/net/route 2>/dev/null`,
  `printf 'NET\\n'; cat /proc/net/dev 2>/dev/null`,
  `printf 'IO\\n'; cat /proc/diskstats 2>/dev/null`,
  `printf 'PAGE\\n'; getconf PAGESIZE 2>/dev/null || echo 4096`,
  `printf 'PROC\\n'; cat /proc/[0-9]*/stat 2>/dev/null`,
  `printf 'END\\n'`,
].join('; ');

export type Sample = {
  at: number; cpu: number | null; memory: number; disk: number; inode: number; uptime: number; load: string; total: number; idle: number;
  memoryUsed?: number; memoryTotal?: number; diskUsed?: number; diskTotal?: number; diskAvailable?: number; inodeUsed?: number; inodeTotal?: number; cores?: number;
  swapUsed?: number; swapTotal?: number;
  /** Cumulative iowait / steal ticks and their share of the interval, percent. */
  waitTicks?: number; stealTicks?: number; iowait?: number | null; steal?: number | null;
  iface?: string; netRx?: number; netTx?: number; rxRate?: number | null; txRate?: number | null;
  ioRead?: number; ioWrite?: number; readRate?: number | null; writeRate?: number | null;
  processes?: number;
};
export type Proc = { pid: number; name: string; state: string; cpu: number | null; rss: number; threads: number };
export type ProcTicks = Map<number, number>;
export type Snapshot = { sample: Sample; procs: Proc[]; ticks: ProcTicks };

const SECTIONS = new Set(['STAT', 'MEM', 'UP', 'LOAD', 'DISK', 'INODE', 'ROUTE', 'NET', 'IO', 'PAGE', 'PROC', 'END']);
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

function processes(text: string, pageSize: number) {
  const list: { pid: number; name: string; state: string; ticks: number; rss: number; threads: number }[] = [];
  for (const line of text.split('\n')) {
    const open = line.indexOf('('), close = line.lastIndexOf(')');
    if (open < 0 || close < open) continue;
    const pid = Number(line.slice(0, open));
    // After ") ": index 0 is field 3 (state); utime=14, stime=15, num_threads=20, rss=24.
    const f = line.slice(close + 2).split(' ');
    const ticks = Number(f[11]) + Number(f[12]), threads = Number(f[17]), rss = Number(f[21]) * pageSize;
    if (!Number.isInteger(pid) || !Number.isFinite(ticks) || !Number.isFinite(rss)) continue;
    list.push({ pid, name: line.slice(open + 1, close).slice(0, 64), state: f[0] ?? '?', ticks, rss, threads: Number.isFinite(threads) ? threads : 1 });
  }
  return list;
}

export function parse(raw: string, previous?: Sample): Sample {
  return parseSnapshot(raw, previous).sample;
}

export function parseSnapshot(raw: string, previous?: Sample, previousTicks?: ProcTicks, now = Date.now()): Snapshot {
  const s = sections(raw);
  const ticks = (s.STAT ?? '').split('\n')[0]?.split(/\s+/).slice(1).map(Number) ?? [];
  if (ticks.length < 4 || ticks.some(x => !Number.isFinite(x))) throw new Error('Некорректный /proc/stat');
  // guest/guest_nice (fields 9-10) are already counted in user/nice.
  const total = ticks.slice(0, 8).reduce((a, b) => a + b, 0), idle = ticks[3] + (ticks[4] ?? 0);
  const waitTicks = ticks[4] ?? 0, stealTicks = ticks[7] ?? 0;
  const cores = Number((s.STAT ?? '').match(/CORES (\d+)/)?.[1]) || undefined;

  const mem: Record<string, number> = Object.fromEntries((s.MEM ?? '').split('\n').map(l => { const [key, value] = l.split(/:\s*/); return [key, Number(value?.split(/\s+/)[0])]; }));
  const uptime = Number((s.UP ?? '').split(/\s+/)[0]);
  if (!(mem.MemTotal > 0) || !Number.isFinite(mem.MemAvailable) || !Number.isFinite(uptime)) throw new Error('Неполные системные метрики');

  const df = (text: string | undefined) => {
    const row = (text ?? '').split('\n').at(-1)!.trim().split(/\s+/);
    const [t, used, available] = row.slice(1, 4).map(Number);
    const pct = Number(row[4]?.replace('%', ''));
    if (![t, used, available, pct].every(Number.isFinite) || t <= 0 || used < 0 || available < 0) throw new Error('Некорректный df');
    return { total: t, used, available, pct };
  };
  const disk = df(s.DISK), inode = df(s.INODE);

  // A smaller uptime means a reboot: every cumulative counter restarted.
  const continuous = !!previous && uptime >= previous.uptime;
  const elapsed = continuous ? uptime - previous!.uptime : 0;
  const delta = continuous ? total - previous!.total : 0;
  const rate = (cur: number | undefined, prev: number | undefined) =>
    continuous && elapsed > 0 && cur != null && prev != null && cur >= prev ? (cur - prev) / elapsed : null;
  const tickShare = (cur: number, prev: number | undefined) => delta > 0 && prev != null && cur >= prev ? clampPct(100 * (cur - prev) / delta) : null;

  const net = network(s.ROUTE ?? '', s.NET ?? '');
  const io = diskio(s.IO ?? '');
  const procList = processes(s.PROC ?? '', Number(s.PAGE) || 4096);
  const procs: Proc[] = procList.map(p => {
    const before = continuous ? previousTicks?.get(p.pid) : undefined;
    const cpu = delta > 0 && before != null && p.ticks >= before ? clampPct(100 * (p.ticks - before) / delta) : null;
    return { pid: p.pid, name: p.name, state: p.state, cpu, rss: p.rss, threads: p.threads };
  });

  const sample: Sample = {
    at: now,
    cpu: delta > 0 ? clampPct(100 * (1 - (idle - previous!.idle) / delta)) : null,
    waitTicks, stealTicks, iowait: tickShare(waitTicks, previous?.waitTicks), steal: tickShare(stealTicks, previous?.stealTicks),
    memory: 100 * (1 - mem.MemAvailable / mem.MemTotal),
    memoryUsed: (mem.MemTotal - mem.MemAvailable) * 1024, memoryTotal: mem.MemTotal * 1024,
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
  };
  return { sample, procs, ticks: new Map(procList.map(p => [p.pid, p.ticks])) };
}

/** Top processes by CPU and by memory, deduplicated and bounded for RPC output. */
export function topProcesses(procs: Proc[], limit = 10): Proc[] {
  const byCpu = procs.filter(p => p.cpu != null && p.cpu > 0).sort((a, b) => b.cpu! - a.cpu!).slice(0, limit);
  const byMem = [...procs].sort((a, b) => b.rss - a.rss).slice(0, limit);
  const seen = new Set<number>(), out: Proc[] = [];
  for (const p of [...byCpu, ...byMem]) if (!seen.has(p.pid)) { seen.add(p.pid); out.push(p); }
  return out;
}

export const HOST_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_OUTPUT = 8 * 1024 * 1024;

export function collect(host: string, signal: AbortSignal, command = COMMAND): Promise<string> {
  if (!HOST_PATTERN.test(host)) throw new Error('Укажите SSH alias: буквы, цифры, точка, дефис или подчёркивание');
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
    reject(new Error('Локальный сбор: ' + (error?.message ?? 'пустой ответ').slice(0, 400)));
  }));
}
