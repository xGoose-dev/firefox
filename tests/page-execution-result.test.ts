import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const bundle=await build({entryPoints:[fileURLToPath(new URL('../apps/firefox/src/background/userScripts.ts',import.meta.url))],bundle:true,write:false,format:'iife',globalName:'module',platform:'node',tsconfig:fileURLToPath(new URL('../apps/firefox/tsconfig.json',import.meta.url))});
test('page execution reports an absent browser result without confusing it with a returned null',async()=>{
  let result:any=null;
  const context:any={chrome:{userScripts:{execute:async()=>[{documentId:'live-document',result}]}},console};
  vm.runInNewContext(bundle.outputFiles[0].text,context);
  const sender={tab:{id:1},documentId:'live-document'};
  const execute=()=>context.module.executePage(sender,{execId:'example',code:'return null;'});
  await assert.rejects(execute(),/Page execution returned no result/);
  result={ok:true,result:null};assert.equal((await execute()).result,null);
  result={ok:false,error:'Original page error'};assert.equal((await execute()).error,'Original page error');
});

test('page executions distinguish deadlines from explicit cancellations and release the job', async () => {
  const page:any = vm.createContext({AbortController, setTimeout, clearTimeout});
  const execute = async ({js}:any) => [{documentId:'live-document',result:await vm.runInContext(js[0].code,page)}];
  const context:any = {chrome:{userScripts:{execute}}};
  vm.runInNewContext(bundle.outputFiles[0].text,context);
  const run = (timeoutMs:number) => context.module.executePage({tab:{id:1},documentId:'live-document'},{
    execId:'wait', timeoutMs, code:'return new Promise(() => {});',
  });
  const expired = await run(100);
  assert.equal(expired.ok,false);
  assert.equal(expired.code,'timeout');
  assert.match(expired.error,/timed out after 100ms/);
  assert.equal(page.__xgooseExecutions.size,0);
  const pending = run(30000);
  page.__xgooseExecutions.get('wait').abort();
  const stopped = await pending;
  assert.equal(stopped.ok,false);
  assert.equal(stopped.code,'cancelled');
  assert.equal(page.__xgooseExecutions.size,0);
});
