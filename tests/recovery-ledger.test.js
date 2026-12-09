import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  LedgerStore,MemoryStorage,normalizeLedger,createLedger,PHASE,
  marksKey,cloneMarks,resolveCheckOutcome,operationId,LEDGER_KEY,
} from '../workbench/ledger.js';

const marks = [
  {tile:'swatch-02',kind:'break',x:120,y:180},
  {tile:'swatch-03',kind:'stain',x:200,y:96},
];

test('ledger creates a stable current draft and persists the snapshot',()=>{
  const storage = new MemoryStorage();
  const store = new LedgerStore(storage);
  const draft = store.createDraft({student:'student-demo',roll:'plain-8',marks});
  assert.match(draft.request,/^[a-f0-9-]{36}$/);
  assert.equal(draft.phase,PHASE.DRAFT);
  assert.equal(store.currentId(),draft.request);
  assert.deepEqual(store.current().marks,marks);
  // 台账落盘为 JSON，且标记被复制，外部修改不影响台账快照
  marks[0].x = 1;
  assert.equal(store.current().marks[0].x,120);
  const raw = JSON.parse(storage.getItem(LEDGER_KEY));
  assert.equal(raw.version,1);
  assert.equal(raw.current,draft.request);
  assert.equal(raw.ops[draft.request].marks[1].kind,'stain');
});

test('ledger restores from storage and keeps the same operation identity',()=>{
  const storage = new MemoryStorage();
  const first = new LedgerStore(storage);
  const draft = first.createDraft({student:'groupA',roll:'twill-8',marks:cloneMarks(marks)});
  first.patch(draft.request,{phase:PHASE.UNKNOWN,lastError:'网络连接中断'});
  const second = new LedgerStore(storage);
  const restored = second.current();
  assert.equal(restored.request,draft.request);
  assert.equal(operationId(restored),'groupA.' + draft.request);
  assert.deepEqual(restored.marks,cloneMarks(marks));
  assert.equal(restored.phase,PHASE.UNKNOWN);
});

test('pages closed during sending reopen as unknown and corrupt ledgers reset safely',()=>{
  const crashed = normalizeLedger({version:1,current:'r1',lastTile:'swatch-02',ops:{
    r1:{request:'r1',student:'s',roll:'plain-8',phase:PHASE.SUBMITTING,sendCount:1,
      marks:[{tile:'swatch-02',kind:'break',x:1,y:2},{tile:'bad',kind:'x',x:0,y:0},null]},
  }});
  assert.equal(crashed.current,'r1');
  assert.equal(crashed.ops.r1.phase,PHASE.UNKNOWN,'请求途中退出不能被当作已确认');
  assert.equal(crashed.ops.r1.marks.length,1,'非法标记被过滤');
  assert.deepEqual(crashed.ops.r1.marks,[{tile:'swatch-02',kind:'break',x:1,y:2}]);
  assert.deepEqual(normalizeLedger(null),createLedger());
  assert.deepEqual(normalizeLedger({version:2}),createLedger());
  assert.deepEqual(normalizeLedger({version:1,ops:[]}),createLedger());
  const fallback = normalizeLedger({version:1,current:'missing',ops:{
    r9:{request:'r9',student:'s',roll:'plain-8',phase:'persisted',marks:[]},
  }});
  assert.equal(fallback.current,'r9');
});

test('three confirmation outcomes map to persisted/missing/unconfirmed without losing known fact',()=>{
  const unknownOp = {phase:PHASE.UNKNOWN,receipt:null};
  assert.deepEqual(resolveCheckOutcome(unknownOp,{kind:'found',item:{}}),
    {phase:PHASE.PERSISTED,checkError:null});
  assert.deepEqual(resolveCheckOutcome(unknownOp,{kind:'missing'}),
    {phase:PHASE.MISSING,checkError:null});
  const uncertain = resolveCheckOutcome(unknownOp,{kind:'unreachable',message:'网络连接中断'});
  assert.equal(uncertain.phase,PHASE.UNKNOWN);
  assert.match(uncertain.lastError,/网络/);
  // 已确认持久化后，一次刷新失败不得降级抹掉已保存事实
  const known = {phase:PHASE.PERSISTED,receipt:{id:'s.r'}};
  const kept = resolveCheckOutcome(known,{kind:'unreachable',message:'offline'});
  assert.equal(kept.phase,PHASE.PERSISTED);
  assert.equal(kept.checkError,'offline');
});

test('same operation payload compares equal and edited marks diverge',()=>{
  const snapshot = cloneMarks(marks);
  assert.equal(marksKey(snapshot),marksKey(cloneMarks(marks)));
  const edited = cloneMarks(marks);
  edited[0].x += 1;
  assert.notEqual(marksKey(snapshot),marksKey(edited));
  const store = new LedgerStore(new MemoryStorage());
  const op = store.createDraft({student:'s',roll:'plain-8',marks:snapshot});
  store.syncMarks(op.request,edited);
  assert.notEqual(marksKey(store.get(op.request).marks),marksKey(snapshot));
});

test('forking an edited settled operation mints a distinct current draft',()=>{
  const storage = new MemoryStorage();
  const store = new LedgerStore(storage);
  const original = store.createDraft({student:'s',roll:'plain-8',marks});
  store.patch(original.request,{phase:PHASE.PERSISTED,receipt:{id:operationId(original)}});
  const fork = store.createDraft({student:'s',roll:'plain-8',marks:store.get(original.request).marks});
  assert.notEqual(fork.request,original.request);
  assert.equal(store.currentId(),fork.request);
  assert.equal(store.list().length,2);
  assert.deepEqual(store.get(fork.request).marks,marks);
  // 原操作快照不被新草稿影响
  assert.equal(store.get(original.request).phase,PHASE.PERSISTED);
});
