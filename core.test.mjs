import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parse,parseSnapshot,topProcesses,collect,collectLocal} from './core.ts';

const raw=(cpu='100 0 100 800 0 0 0 0 900 0',up=100,{rx=1000,tx=500,rs=0,ws=0,procs='1 (systemd) S 0 1 1 0 -1 4194560 1 1 0 0 10 5 0 0 20 0 1 0 1 1000 100 0',extra=''}={})=>
`STAT\ncpu ${cpu}\nMEM\nMemTotal: 1000 kB\nMemAvailable: 400 kB\nSwapTotal: 200 kB\nSwapFree: 150 kB\nUP\n${up} 40\nLOAD\n0.01 0.02 0.03 1/80 123\nDISK\nFilesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 1000 500 500 50% /\nINODE\nFilesystem Inodes IUsed IFree IUse% Mounted on\n/dev/vda1 1000 100 900 10% /\nROUTE\nIface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\nens3\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\nNET\nInter-|   Receive\n face |bytes    packets\n    lo: 99999 1 0 0 0 0 0 0 99999 1 0 0 0 0 0 0\n  ens3: ${rx} 10 0 0 0 0 0 0 ${tx} 5 0 0 0 0 0 0\nIO\n   8       0 sda 10 0 ${rs} 0 5 0 ${ws} 0 0 0 0\n   8       1 sda1 10 0 999 0 5 0 999 0 0 0 0\nPAGE\n4096\nPROC\n${procs}${extra}\nEND\n`;

test('parse RAM, swap, root disk, inode and unknown initial CPU; guest ticks excluded',()=>{const s=parse(raw());assert.equal(s.cpu,null);assert.equal(s.memory,60);assert.equal(s.disk,50);assert.equal(s.inode,10);assert.equal(s.total,1000);assert.equal(s.load,'0.01 0.02 0.03');assert.equal(s.swapTotal,200*1024);assert.equal(s.swapUsed,50*1024);});
test('CPU calculated from tick deltas including iowait as idle',()=>{const a=parse(raw());const b=parse(raw('130 0 120 840 10 0 0 0 900 0',200),a);assert.equal(b.cpu,50);assert.equal(b.iowait,10);});
test('reboot resets CPU and rate baselines',()=>{const b=parse(raw('30 0 20 50 0 0 0 0',1,{rx:5000}),parse(raw()));assert.equal(b.cpu,null);assert.equal(b.rxRate,null);});
test('malformed data rejected',()=>{assert.throws(()=>parse(''));assert.throws(()=>parse(raw().replace('MemAvailable: 400 kB','')));assert.throws(()=>parse(raw().replace('50%','bad')));});
test('SSH option and command injection rejected before process start',()=>{for(const host of ['-oProxyCommand=bad','host;bad','host\nbad','a b'])assert.throws(()=>collect(host,new AbortController().signal));});
test('absolute byte capacities, inode counts and cores from the same response',()=>{const s=parse(raw().replace('\nMEM\n','\nCORES 4\nMEM\n'));assert.equal(s.memoryUsed,600*1024);assert.equal(s.memoryTotal,1000*1024);assert.equal(s.diskUsed,500*1024);assert.equal(s.diskTotal,1000*1024);assert.equal(s.diskAvailable,500*1024);assert.equal(s.inodeUsed,100);assert.equal(s.inodeTotal,1000);assert.equal(s.cores,4);});
test('network uses the default-route interface and per-second rates; disk IO skips partitions',()=>{
  const a=parse(raw());assert.equal(a.iface,'ens3');assert.equal(a.netRx,1000);assert.equal(a.rxRate,null);
  const b=parse(raw(undefined,110,{rx:21000,tx:1500,rs:0,ws:20}),a);assert.equal(b.rxRate,2000);assert.equal(b.txRate,100);assert.equal(b.writeRate,20*512/10);assert.equal(b.readRate,0);
});
test('process CPU share from tick deltas; comm with spaces and parens; top list dedupes',()=>{
  const p2='42 (my (odd) proc) R 1 1 1 0 -1 0 0 0 0 0 100 0 0 0 20 0 3 0 1 1000 50 0';
  const a=parseSnapshot(raw(undefined,100,{extra:'\n'+p2}));
  assert.equal(a.procs.find(p=>p.pid===42).name,'my (odd) proc');assert.equal(a.procs.find(p=>p.pid===42).rss,50*4096);assert.equal(a.procs.find(p=>p.pid===42).threads,3);
  const b=parseSnapshot(raw('130 0 120 840 10 0 0 0 900 0',200,{extra:'\n'+p2.replace(' 100 0 0 0 ',' 125 0 0 0 ')}),a.sample,a.ticks);
  assert.equal(b.procs.find(p=>p.pid===42).cpu,25);assert.equal(b.procs.find(p=>p.pid===1).cpu,0);
  const top=topProcesses(b.procs,1);assert.deepEqual(top.map(p=>p.pid),[42,1]);assert.deepEqual(topProcesses(b.procs,2).map(p=>p.pid),[42,1]);
});
test('local collection runs the script without SSH',{skip:process.platform!=='linux'},async()=>{const s=parse(await collectLocal(new AbortController().signal));assert.ok(s.memoryTotal>0);assert.ok(s.processes>0);});
