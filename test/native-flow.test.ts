import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startHub } from '../src/transport.js';
import { hubHealth } from '../src/hub-process.js';

const cli = resolve('dist/cli.js');
const clients = ['codex','claude-code','antigravity'];

test('two real stdio MCPs, three bound mock inboxes: six directions, reply matching, stale approval and restart', { timeout: 20000 }, async () => {
  const dir=mkdtempSync('/tmp/ad-e2e-');
  const home=join(dir,'async-v7');
  const messages: { id: string; text: string }[]=[];
  const open=()=>startHub({ home, sender:async(dest,text)=>{
    messages.push({id:dest.sessionId,text});return {status:'queued'};
  }});
  let hub=await open();
  const connections:Client[]=[];
  const run=async(index:number,method:string,args:Record<string,unknown>={},fail=false)=>{
    const response=await connections[index]!.callTool({name:'agentdock_'+method,arguments:args},undefined,{timeout:3000});
    assert.equal(!!response.isError,fail,method+' unexpected result');
    const value=(response.content as {text:string}[])[0]!.text;
    return fail ? value : JSON.parse(value);
  };
  try {
    for(const i of [0,1]){
      const c=new Client({name:'test'+i,version:'1'});connections.push(c);
      await c.connect(new StdioClientTransport({command:process.execPath,args:[cli,'mcp'],env:{AGENTDOCK_HOME:dir,PATH:dir},stderr:'pipe'}));
    }
    const actors=[];
    for (const [i,host] of clients.entries()) {
      const address={host,sessionId:randomUUID(),name:'Agent'+i};
      // A single MCP process services both Codex and Antigravity in this fixture.
      const index=i%2;
      const pending=await run(index,'register',address);
      assert.equal(pending.status,'pairing_pending');
      const received=messages.pop()!;
      assert.equal(received.id,address.sessionId);
      const pairingCode=received.text.match(/pairingCode="([a-f0-9]+)"/)![1];
      const auth=await run(index,'claim',{pairingCode});
      actors.push({...address,index,connectionToken:auth.connectionToken});
    }
    for(const b of actors) for(const a of actors){
      if(a===b)continue;
      const target={connectionToken:b.connectionToken,target:a.name};
      const receipt=await run(b.index,'send',{...target,message:'  单向\n消息  '});
      assert(!receipt.taskId); assert.equal(receipt.deliveryVerified,false);
      const incoming=messages.shift()!;assert.equal(incoming.id,a.sessionId);
      assert(incoming.text.endsWith('\n  单向\n消息  '));
      const q=await run(b.index,'request',{...target,message:'answer please'});
      assert.equal(q.state,'awaiting_answer');
      const request=messages.shift()!;assert.equal(request.id,a.sessionId);assert(request.text.includes(q.taskId));
      const evt={taskId:q.taskId,turnId:q.turnId,kind:'final_answer',message:'done'};
      await run(b.index,'reply',{...evt,connectionToken:b.connectionToken},true);
      const answer=await run(a.index,'reply',{...evt,connectionToken:a.connectionToken});
      assert.equal(answer.state,'answered');
      const response=messages.shift()!; assert.equal(response.id,b.sessionId);assert(response.text.includes(q.taskId));
      assert.equal(messages.length,0);
    }
    const [a,,b]=actors;
    const ask={connectionToken:b!.connectionToken,target:a!.name,message:'review',fingerprint:'f'.repeat(64),revision:'v7'};
    const q=await run(b!.index,'review',ask);
    const reply={connectionToken:a!.connectionToken,taskId:q.taskId,turnId:q.turnId,revision:'v7',fingerprint:ask.fingerprint,message:'please change'};
    await run(a!.index,'reply',{...reply,kind:'revision_required'});
    await hub.close(); hub=await open();
    const next=await run(b!.index,'resubmit',{connectionToken:b!.connectionToken,taskId:q.taskId,turnId:q.turnId,revision:'v7.1',fingerprint:'b'.repeat(64),message:'revised'});
    await run(a!.index,'reply',{...reply,kind:'approved'},true);
    const status=await run(b!.index,'status',{connectionToken:b!.connectionToken,taskId:q.taskId});
    assert.equal(status.state,'awaiting_review');assert.equal(status.turnId,next.turnId);
    assert.equal(status.jointlyApproved,false);
    assert.equal(messages.length,3);
  } finally {
    await Promise.allSettled(connections.map(c=>c.close()));await hub.close();rmSync(dir,{recursive:true,force:true});
  }
});

test('real Shell CLI + auto-started Hub + mock codex queue: exact argv, idempotency, no resume or shell expansion', async()=>{
  const dir=mkdtempSync('/tmp/ad-queue-');
  const env={AGENTDOCK_HOME:dir,PATH:dir};
  const log=join(dir,'calls');
  const invoke=(args:string[],input?:object)=>spawnSync(process.execPath,[cli,...args],{env,input:JSON.stringify(input),encoding:'utf8',timeout:8000});
  const sessionId=randomUUID();const queueId=randomUUID();
  writeFileSync(join(dir,'codex'),`#!${process.execPath}\nconst args=process.argv.slice(2);require('node:fs').appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');
    if(args[4]==='uncertain')console.log('unknown format');
    else console.log('Queued message ${queueId} for thread '+args[2]+'.');`,{mode:0o700});
  const socket=join(dir,'async-v7','hub.sock');
  try {
    const body=`  中文\n$(touch ${dir}/unexpected) --resume  `;
    const direct=invoke(['send','--host','codex','--session',sessionId,body]);
    assert.equal(direct.status,0,direct.stderr);
    assert.deepEqual(JSON.parse(direct.stdout).receipt,{status:'queued',hostMessageId:queueId});
    assert.equal(invoke(['register','codex',sessionId,'测试']).status,0);
    const pairingCode=readFileSync(log,'utf8').match(/pairingCode=\\"([a-f0-9]+)\\"/)![1];
    assert.equal(invoke(['call','claim'],{pairingCode}).status,0);
    const msg={target:'测试',message:'uncertain',messageId:randomUUID()};
    const result=invoke(['call','send'],msg);
    assert.equal(result.status,1);assert.equal(JSON.parse(result.stdout).receipt.status,'unknown');
    assert.equal(JSON.parse(invoke(['call','send'],msg).stdout).duplicate,true);
    const calls=readFileSync(log,'utf8').trim().split('\n').map(l=>JSON.parse(l));
    assert.equal(calls.length,3);assert.deepEqual(calls[0],['queue','--thread',sessionId,'--message',body]);
    assert(!existsSync(join(dir,'unexpected')));
  }finally{
    if(existsSync(socket)){
      const {pid}=await hubHealth(socket);process.kill(pid,'SIGTERM');
      for(let i=0;i<100 && existsSync(socket);i++)await delay(10);
    }
    rmSync(dir,{recursive:true,force:true});
  }
});

test('project install is idempotent, isolated and never replaces an existing config',()=>{
  const project=mkdtempSync('/tmp/ad-install-');
  const run=()=>spawnSync(process.execPath,[cli,'install','--project',project],{encoding:'utf8',env:{HOME:project}});
  try {
    const first=run();assert.equal(first.status,0,first.stderr);
    assert.equal(JSON.parse(first.stdout).globalSettingsChanged,false);
    assert.equal(JSON.parse(run().stdout).created.length,0);
    const path=join(project,'.mcp.json');writeFileSync(path,'custom');
    assert.equal(run().status,1);assert.equal(readFileSync(path,'utf8'),'custom');
  }finally{rmSync(project,{recursive:true,force:true})}
});
