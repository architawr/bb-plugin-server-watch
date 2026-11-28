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

const EXTRA=`PSI\ncpu some avg10=2.50 avg60=1.00 avg300=0.50 total=1\nmemory some avg10=0.00 avg60=0.10 avg300=0.00 total=1\nio some avg10=12.00 avg60=3.00 avg300=1.00 total=1\nSOCK\nsockets: used 391\nTCP: inuse 149 orphan 0 tw 667 alloc 157 mem 0\nFILES\n1644\t0\t9223372036854775807\nVM\npswpin 10\npswpout 20\npgmajfault 100\noom_kill 2\nUNITS\nfoo.service\nbar.service\nINFO\n7.0.0-30-generic\nUbuntu 26.04 LTS\nIntel(R) Xeon(R)  Silver 4216\n`;
const rich=(cpu,up,opts)=>raw(cpu,up,opts).replace('PAGE\n',EXTRA+'PAGE\n').replace('MemAvailable: 400 kB','MemAvailable: 400 kB\nAnonPages: 300 kB\nCached: 250 kB\nBuffers: 10 kB\nSReclaimable: 40 kB\nShmem: 50 kB');
test('PSI, sockets, files, kernel counters, failed units, host info and memory composition',()=>{
  const a=parseSnapshot(rich(undefined,100));const s=a.sample;
  assert.deepEqual(s.psi,{cpu:2.5,cpu60:1,memory:0,memory60:0.1,io:12,io60:3});
  assert.equal(s.tcp,149);assert.equal(s.tcpTimeWait,667);assert.equal(s.openFiles,1644);assert.equal(s.oomKills,2);
  assert.deepEqual(s.failedUnits,['foo.service','bar.service']);
  assert.deepEqual(a.info,{kernel:'7.0.0-30-generic',os:'Ubuntu 26.04 LTS',cpuModel:'Intel(R) Xeon(R) Silver 4216'});
  assert.equal(s.memApps,300*1024);assert.equal(s.memShared,50*1024);assert.equal(s.memCache,(250+10+40-50)*1024);
  const b=parse(rich(undefined,110).replace('pswpin 10','pswpin 30').replace('pgmajfault 100','pgmajfault 150'),s);
  assert.equal(b.swapInRate,20*4096/10);assert.equal(b.swapOutRate,0);assert.equal(b.faultRate,5);
});
test('absent optional sources stay undefined; empty UNITS means none failed',()=>{
  const s=parse(raw());assert.equal(s.psi,undefined);assert.equal(s.tcp,undefined);assert.equal(s.failedUnits,undefined);
  assert.deepEqual(parse(rich().replace('foo.service\nbar.service\n','')).failedUnits,[]);
});
test('CPU user/system shares and per-core usage',()=>{
  const two=(c0,c1)=>`cpu0 ${c0}\ncpu1 ${c1}\nCORES 2`;
  const a=parse(raw().replace('\nMEM\n','\n'+two('50 0 50 400 0 0 0 0','50 0 50 400 0 0 0 0')+'\nMEM\n'));
  const b=parse(raw('160 0 140 900 0 0 0 0 900 0',200).replace('\nMEM\n','\n'+two('110 0 90 400 0 0 0 0','50 0 50 500 0 0 0 0')+'\nMEM\n'),a);
  assert.equal(b.cores,2);assert.equal(b.user,30);assert.equal(b.system,20);assert.deepEqual(b.coreUsage,[100,0]);
});
test('BB tree: walks up node ancestors, classifies descendants, groups by name',async()=>{
  const {bbTree,groupProcesses}=await import('./core.ts');
  const P=(pid,ppid,name,rss,cpu=1)=>({pid,ppid,name,state:'S',cpu,rss,threads:1});
  const procs=[P(1,0,'systemd',1),P(10,1,'node',1),P(11,10,'node',100),P(12,11,'node',50),P(13,11,'node',20),P(14,12,'esbuild',5),P(15,11,'bash',2),P(16,15,'claude',300),P(99,1,'node',1000)];
  const cmd={11:'node bb-app.js start',12:'node server/dist/index.js',13:'node host-daemon/dist/daemon-bundle.mjs',15:'bash'};
  const procs2=[...procs,P(17,13,'node',30),P(18,13,'bash',4)];const cmd2={...cmd,17:'node bb-plugin-host-worker.mjs x'};
  const t=bbTree(procs2,17,pid=>cmd2[pid]??'');
  assert.equal(t.root,10);
  const part=n=>t.parts.find(p=>p.part===n);
  assert.equal(part('server').rss,55);assert.equal(part('plugins').rss,30);assert.equal(part('daemon').rss,20);assert.equal(part('agents').rss,4);
  assert.equal(part('launcher').rss,1+100+2+300);assert.equal(t.rss,1+100+50+5+20+2+300+30+4);
  assert.equal(bbTree(procs2,12345,()=>''),null);
  const g=groupProcesses([P(21,1,'node',10,2),P(22,1,'node',20,3),P(23,1,'bash',5,0),P(24,2,'kworker/0',0,9)]);
  assert.deepEqual(g.find(x=>x.name==='node'),{name:'node',count:2,cpu:5,rss:30});assert.equal(g.find(x=>x.name.startsWith('kworker')),undefined);
});
