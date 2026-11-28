import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import plugin from './dist/server.js';

test('v1 config migrates to local monitoring; validation, configuration, CLI and cleanup',async()=>{
 const {bb,harness}=createFakePluginHost({pluginId:'server-watch'});
 try {
 await bb.storage.kv.set('config',{host:'foundry',enabled:true,minutes:15,source:'history'});
 await bb.storage.kv.set('samples',[{at:1}]);
 await plugin(bb);
 const a=await harness.behavior.callRpc('status',null);
 assert.equal(a.config.source,'local');assert.equal(a.config.enabled,true);assert.equal(a.config.minutes,1);assert.equal(a.config.host,'foundry');
 assert.equal(await bb.storage.kv.get('samples'),undefined);
 await assert.rejects(()=>harness.behavior.callRpc('configure',{host:'-evil',enabled:true,minutes:5,source:'ssh'}));
 await assert.rejects(()=>harness.behavior.callRpc('configure',{host:'personal',enabled:true,minutes:0,source:'ssh'}));
 await assert.rejects(()=>harness.behavior.callRpc('status',{hours:5}));
 await harness.behavior.callRpc('configure',{host:'personal',enabled:false,minutes:15,source:'ssh'});
 assert.equal(await harness.behavior.callRpc('refresh',null),true);
 const b=await harness.behavior.callRpc('status',{hours:24});
 assert.equal(b.config.host,'personal');assert.equal(b.attempt,null);assert.deepEqual(b.series,[]);assert.equal(b.label,'personal');
 const cli=await harness.behavior.runCli(['status','--json']);assert.equal(cli.exitCode,0);assert.equal(JSON.parse(cli.stdout).config.minutes,15);
 const text=await harness.behavior.runCli(['status']);assert.match(text.stdout,/no samples yet/);
 assert.equal((await harness.behavior.runCli(['history','--hours','2'])).exitCode,1);
 } finally {await harness.lifecycle.dispose();}
});
