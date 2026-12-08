import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,appendFile,cp} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {gunzipSync} from 'node:zlib';
import {compile,readRelease,digest,inspectManifest,releaseSize,walkAssets} from '../lab/publish.js';
import {startMill} from '../mill/server.js';
import {workload,validatePlan} from '../lab/workloads.js';

let directory,modular,inline;
before(async()=>{
  directory=await mkdtemp(path.join(os.tmpdir(),'loom-release-'));
  modular=await compile(path.join(directory,'modular'),'modular');
  inline=await compile(path.join(directory,'inline'),'inline');
});
after(()=>rm(directory,{recursive:true,force:true}));

function send(url,{headers={},method='GET',body}={}) {
  return new Promise((resolve,reject)=>{
    const req=http.request(url,{method,headers},res=>{
      const chunks=[];
      res.on('data',part=>chunks.push(part));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
      res.on('error',reject);
    });
    req.on('error',reject);
    req.end(body);
  });
}

test('split produces feature assets and worker; inline still keeps a standalone Worker',async()=>{
  const a=releaseSize(modular);
  const b=releaseSize(inline);
  assert.notEqual(a.id,b.id);
  assert.ok(a.initialGzip<b.initialGzip);
  assert.ok(a.workerGzip>0);
  assert.equal(a.workerGzip,b.workerGzip);
  assert.notEqual(modular.features.review,modular.shell);
  assert.notEqual(modular.features.analysis,modular.shell);
  assert.notEqual(modular.features.analysis,modular.features.review);
  assert.equal(inline.features.review,inline.shell);
  assert.equal(inline.features.analysis,inline.shell);
  assert.equal(inline.worker,modular.worker);
  assert.notEqual(inline.worker,inline.shell);
  assert.ok(!walkAssets(modular,modular.shell).has(modular.worker));
  assert.deepEqual(await readRelease(path.join(directory,'modular')),modular);
  assert.deepEqual(await readRelease(path.join(directory,'inline')),inline);
  assert.equal((await compile(path.join(directory,'modular'))).id,modular.id);
  await assert.rejects(compile(path.join(directory,'modular'),'inline'),/其他发布物/);
  await assert.rejects(compile(path.join(directory,'nope'),'bad'),/模式/);
});

test('manifest detects altered and broken assets before starting a service',async()=>{
  const altered=structuredClone(modular);
  altered.assets[altered.shell].gzip++;
  assert.throws(()=>inspectManifest(altered),/身份/);
  const broken=structuredClone(modular);
  broken.assets[broken.shell].imports.push('js/no.123.js');
  assert.throws(()=>inspectManifest(broken),/无效/);
  assert.throws(()=>walkAssets(modular,'js/nonexistent.js'),/缺少/);
  const copy=path.join(directory,'broken');
  await cp(path.join(directory,'modular'),copy,{recursive:true});
  await appendFile(path.join(copy,modular.shell),'\n// broken');
  await assert.rejects(readRelease(copy),/清单不符/);
  await assert.rejects(startMill(copy),/清单不符/);
});

test('runtime serves exact published and binary assets with separate caching lifetimes',async()=>{
  const server=await startMill(path.join(directory,'modular'),{tileDelay:70});
  try {
    const learner=await send(server.url);
    assert.equal(learner.status,200);
    assert.equal(learner.headers['x-loom-build'],modular.id);
    assert.match(learner.body.toString(),/data-station="student"/);
    const teacher=await send(server.url+'/review');
    assert.match(teacher.body.toString(),/data-station="review"/);
    assert.ok(teacher.body.toString().includes('/'+modular.worker));
    const compressed=await send(server.url+'/'+modular.shell,{headers:{'Accept-Encoding':'gzip'}});
    assert.equal(compressed.headers['content-encoding'],'gzip');
    assert.equal(compressed.body.length,modular.assets[modular.shell].gzip);
    assert.equal(digest(gunzipSync(compressed.body)),modular.assets[modular.shell].sha);
    const raw=await send(server.url+'/'+modular.shell,{headers:{'Accept-Encoding':'gzip;q=0'}});
    assert.equal(raw.headers['content-encoding'],undefined);
    assert.equal(raw.body.length,modular.assets[modular.shell].bytes);
    assert.equal(raw.headers['vary'],'Accept-Encoding');
    assert.match(raw.headers['cache-control'],/immutable/);
    const index=JSON.parse((await send(server.url+'/api/roll')).body);
    const tile=index.tiles[0];
    const target='/tiles/'+index.id+'/'+tile.id;
    const image=await send(server.url+target);
    assert.equal(image.body.length,tile.width*tile.height);
    assert.match(image.headers['cache-control'],/private/);
    assert.ok(server.requests.find(item=>item.path===target).elapsed>=65);
    assert.deepEqual((await send(server.url+target)).body,image.body);
    assert.equal((await send(server.url+'/tiles/wrong/'+tile.id)).status,404);
    assert.equal((await send(server.url+'/favicon.ico')).status,204);
    assert.equal((await send(server.url+'/missing')).status,404);
    assert.equal((await send(server.url+'/api/roll',{method:'PUT'})).status,405);
  } finally {
    await server.close();
  }
});

test('HTTP submission and review return explicit errors and current committed state',async()=>{
  const server=await startMill(path.join(directory,'modular'));
  const json=(route,value)=>send(server.url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value)});
  try {
    const post='/api/submissions';
    const entry={student:'classA',roll:server.roll.id,request:'idempotent',marks:[]};
    assert.equal((await send(server.url+post,{method:'POST',body:'no json'})).status,415);
    assert.equal((await send(server.url+post,{method:'POST',headers:{'content-type':'application/json'},body:'{oops'})).status,400);
    assert.equal((await json(post,{...entry,marks:[{tile:'unknown'}]})).status,400);
    assert.equal((await json(post,{...entry,roll:'other'})).status,409);
    assert.equal((await json(post,{...entry,student:'x'.repeat(40000)})).status,413);
    const item=await json(post,entry);
    assert.equal(item.status,200);
    const data=JSON.parse(item.body);
    assert.equal(data.marked,0);
    assert.deepEqual(JSON.parse((await json(post,entry)).body),data);
    const detail='/api/reviews/'+data.id;
    assert.equal((await json(detail,{revision:1,decision:'needs-work',note:''})).status,400);
    assert.equal((await json(detail,{revision:1,decision:'accepted'})).status,200);
    assert.equal((await json(detail,{revision:1,decision:'accepted'})).status,409);
    const accepted=JSON.parse((await send(server.url+detail)).body);
    assert.equal(accepted.revision,2);
    assert.equal(accepted.state,'accepted');
    assert.equal(JSON.parse((await send(server.url+'/api/reviews?state=accepted')).body).length,1);
    assert.deepEqual(JSON.parse((await send(server.url+'/api/reviews?state=submitted')).body),[]);
    assert.equal((await send(server.url+'/api/reviews?state=invalid')).status,400);
    assert.equal((await send(server.url+'/api/reviews/%FF')).status,400);
  } finally {
    await server.close();
  }
});

test('configuration validates bounded dimensions, actions and unique workload names',()=>{
  const input={name:'inspect',actions:['inspect','submit','review'],version:'twill'};
  const checked=workload(input);
  assert.equal(checked.count,8);
  assert.equal(checked.tile,2);
  assert.deepEqual(checked.actions,input.actions);
  assert.throws(()=>workload({...input,name:'bad name'}),/编号/);
  assert.throws(()=>workload({...input,actions:['review']}),/轨迹/);
  assert.throws(()=>workload({...input,actions:['inspect','review']}),/轨迹/);
  assert.throws(()=>workload({...input,actions:['inspect','inspect']}),/轨迹/);
  assert.throws(()=>workload({...input,actions:['inspect','submit','review','analyze']}),/轨迹/);
  assert.throws(()=>workload({...input,width:200}),/width/);
  assert.throws(()=>workload({...input,tile:10}),/tile/);
  assert.throws(()=>workload({...input,throughput:40}),/throughput/);
  assert.throws(()=>validatePlan([input,input]),/重复/);
  assert.throws(()=>validatePlan([]),/数量/);
});
