import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseTimeline,verifyBoundaries,totals} from '../lab/trace.js';

const origin='http://127.0.0.1:3210';
const manifest={shell:'js/shell.js',worker:'js/worker.js',
  features:{analysis:'js/analysis.js',review:'js/review.js'},assets:{
    'js/shell.js':{bytes:100,imports:[]},
    'js/worker.js':{bytes:35,imports:[]},
    'js/analysis.js':{bytes:50,imports:[]},
    'js/review.js':{bytes:70,imports:[]},
  }};
const segments=[{step:'home',begin:0,end:20},{step:'inspect',begin:30,end:60},{step:'analysis',begin:70,end:100}];
const resource=(name,at,decoded,bytes=decoded+20)=>({
  url:origin+'/'+name,at,decoded,bytes,encoded:decoded,elapsed:2,initiator:'script',
});
const raw={
  resources:[resource('js/shell.js',2,100),resource('tiles/plain/swatch-01',5,200),
    resource('tiles/plain/swatch-02',35,240),resource('js/analysis.js',75,50)],
  tasks:[{at:4,duration:80},{at:25,duration:52},{at:35,duration:55},{at:76,duration:13}],
  marks:[{name:'tile-end',at:13}],navigation:44,
};

test('timeline tracks request start, separates idle and calculates actual bytes',()=>{
  const result=parseTimeline(raw,origin,manifest,segments);
  assert.equal(result.navigation,44);
  assert.equal(result.marks[0].name,'tile-end');
  assert.deepEqual(result.resources.map(row=>row.step),['home','home','inspect','analysis']);
  assert.deepEqual(result.tasks.map(row=>row.blocking),[30,2,5,0]);
  assert.equal(result.tasks[1].step,'idle');
  const values=totals({timeline:result,workerBytes:35});
  assert.equal(values.homeBytes,384);
  assert.equal(values.inspectBytes,260);
  assert.equal(values.analysisBytes,70);
  assert.equal(values.homeMs,20);
  assert.equal(values.inspectMs,30);
  assert.equal(values.blocking,37);
  assert.equal(values.workerBytes,35);
});

test('invalid sizes, origins and step overlap invalidate timing evidence',()=>{
  assert.throws(()=>parseTimeline(raw,origin,manifest,[segments[0],{step:'bad',begin:19,end:22}]),/重叠/);
  assert.throws(()=>parseTimeline({...raw,resources:[resource('js/shell.js',3,101)]},origin,manifest,segments),/尺寸/);
  assert.throws(()=>parseTimeline({...raw,resources:[{...resource('js/shell.js',3,100),url:'http://example.com/x.js'}]},origin,manifest,segments),/非本地/);
  assert.throws(()=>parseTimeline({...raw,tasks:[{at:4,duration:-1}]},origin,manifest,segments),/无效/);
  assert.throws(()=>parseTimeline({...raw,navigation:-1},origin,manifest,segments),/无效/);
});

test('boundary checks require worker, activated script, and successful tile',()=>{
  const value={timeline:parseTimeline(raw,origin,manifest,segments),http:[
    {path:'/tiles/plain/swatch-01',bytes:200,status:200},{path:'/js/worker.js',bytes:35,status:200},
  ]};
  verifyBoundaries(value,manifest,['inspect','analyze']);
  assert.throws(()=>verifyBoundaries({...value,http:value.http.slice(0,1)},manifest,['inspect','analyze']),/Worker/);
  assert.throws(()=>verifyBoundaries({...value,http:[...value.http,{path:'/bad',status:404}]},manifest,['inspect','analyze']),/未成功/);
  assert.throws(()=>verifyBoundaries({...value,http:value.http.slice(1)},manifest,['inspect','analyze']),/图块/);
  const early={...value,timeline:parseTimeline({...raw,resources:[
    ...raw.resources.slice(0,-1),resource('js/analysis.js',6,50),
  ]},origin,manifest,segments)};
  assert.throws(()=>verifyBoundaries(early,manifest,['inspect','analyze']),/home/);
  const idle={...value,timeline:parseTimeline({...raw,resources:[
    ...raw.resources,resource('js/review.js',25,70),
  ]},origin,manifest,segments)};
  assert.throws(()=>verifyBoundaries(idle,manifest,['inspect','analyze']),/空闲/);
});

test('keeps raw negative Chromium Worker duration separate from document metrics',()=>{
  const record={...resource('js/worker.js',75,35),elapsed:-2.1};
  const result=parseTimeline({...raw,resources:[...raw.resources,record]},origin,manifest,segments);
  assert.equal(result.resources.at(-1).worker,true);
  assert.equal(result.resources.at(-1).rawElapsed,-2.1);
  assert.equal(result.resources.at(-1).elapsed,null);
  assert.equal(totals({timeline:result,workerBytes:35}).analysisBytes,70);
  assert.throws(()=>parseTimeline({...raw,resources:[{...resource('js/shell.js',5,100),elapsed:-2.1}]},
    origin,manifest,segments),/resource.elapsed/);
});
