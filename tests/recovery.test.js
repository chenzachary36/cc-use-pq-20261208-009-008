import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runRecoveryAudit} from '../lab/recovery.js';

let directory;

test('real Chromium distinguishes pre-storage abort and post-commit response loss, then recovers without duplicates',{timeout:300000},async()=>{
  directory = await mkdtemp(path.join(os.tmpdir(),'loom-recovery-test-'));
  const {report} = await runRecoveryAudit({output:directory});
  assert.equal(report.passed,true,'恢复验收工况全部通过');
  assert.equal(report.scenarios.length,2);
  const [pre,post] = report.scenarios;
  assert.equal(pre.name,'pre-commit-interrupt');
  assert.equal(post.name,'post-commit-response-lost');

  // 三态区分：首次故障后客户端都只能是 unknown；重开后一个明确 missing，一个明确 persisted。
  assert.equal(pre.firstPhase.clientPhase,'unknown');
  assert.equal(post.firstPhase.clientPhase,'unknown');
  assert.equal(pre.reopen.phase,'missing');
  assert.equal(post.reopen.phase,'persisted');
  assert.equal(pre.reloadRestored,true,'刷新后恢复原操作与状态');
  assert.equal(post.reloadRestored,true,'刷新后恢复原操作与状态');

  // 存储前中断：服务与磁盘都没有记录，浏览器侧观察到请求失败。
  assert.equal(pre.firstPhase.serverRecordCount,0);
  assert.equal(pre.firstPhase.disk.exists,false);
  assert.equal(pre.firstPhase.serverRequests.filter(r => r.path === '/api/submissions').length,0);
  assert.ok(pre.firstPhase.clientFailures.some(e => /ERR_FAILED|ERR_ABORTED/.test(e.error)));

  // 落盘后响应不可达：服务已有记录且写入 reviews.json，服务端 POST 为 200。
  assert.equal(post.firstPhase.serverRecordCount,1);
  assert.equal(post.firstPhase.disk.exists,true);
  assert.equal(post.firstPhase.disk.count,1);
  assert.equal(post.firstPhase.disk.ids[0],post.operation.id);
  assert.equal(post.firstPhase.serverRequests.find(r => r.path === '/api/submissions')?.status,200);
  assert.ok(post.firstPhase.clientFailures.some(e => /CONNECTION_FAILED|FAILED/.test(e.error)));

  // 恢复手段：missing 工况最终用同一编号重发一次；persisted 工况零重传 POST，只靠 GET 确认。
  assert.equal(pre.recoveryPostRequests.length,1);
  assert.equal(pre.recoveryPostRequests[0].status,200);
  assert.equal(post.recoveryPostRequests.length,0);
  const preAutoGet = report.comparison.autoConfirmationRequest.a[0];
  const postAutoGet = report.comparison.autoConfirmationRequest.b[0];
  assert.equal(preAutoGet.status,404);
  assert.equal(postAutoGet.status,200);
  assert.ok(postAutoGet.bytes < 2000,'确认回执是小 JSON，不是图块数据');

  // 断网返回循环在存储前工况中被实际执行：离线重发不达服务，联网确认后同编号重发成功。
  assert.equal(pre.offlineResend.phase,'unknown');
  assert.equal(pre.offlineResend.serverRequests.length,0);
  assert.match(pre.offlineResend.failures ?? '',/INTERNET_DISCONNECTED/);
  assert.equal(pre.onlineConfirmRequests.some(r => r.status === 404),true);

  // 教师记录数量与结论保护：每工况 0/1/2 与 1/1/2；原记录始终 accepted revision 2。
  assert.deepEqual(report.comparison.teacherRecordCounts,{
    afterFirstFault:{a:0,b:1},afterRecovery:{a:1,b:1},afterNewDraft:{a:2,b:2},
  });
  assert.equal(pre.teacherCountAfterFork,2);
  assert.equal(post.teacherCountAfterFork,2);
  for (const scenario of [pre,post]) {
    const original = scenario.finalRecords.find(item => item.id === scenario.operation.id);
    assert.ok(original);
    assert.equal(original.state,'accepted');
    assert.equal(original.revision,2);
    assert.equal(scenario.finalRecords.filter(item => item.id === scenario.newDraft.receiptId).length,1);
    assert.notEqual(scenario.newDraft.id,scenario.operation.id,'新草稿编号与原操作区分');
    assert.equal(scenario.newDraft.marks,scenario.operation.marks.length,'内容相似但独立记录');
  }

  // 图块证据关联：每个被引用图块都有真实字节请求、尺寸匹配、背景像素与黄圈标记校验通过。
  assert.deepEqual(pre.evidence.tiles.map(t => t.tile),['swatch-02','swatch-03']);
  assert.deepEqual(post.evidence.tiles.map(t => t.tile),['swatch-02','swatch-03','swatch-04']);
  for (const scenario of [pre,post]) {
    assert.ok(scenario.evidence.tiles.every(t => t.backgroundProbeMatch && t.yellowPixels >= t.marks * 15));
    assert.equal(scenario.evidence.markRows,scenario.operation.marks.length);
    assert.equal(report.comparison.tileTrafficSeparation
      .tileRequestsInConfirmOrResendActions[scenario.name === 'pre-commit-interrupt' ? 'a' : 'b'],0,
      '确认/重发动作不请求图块');
    assert.ok(scenario.firstPhase.pageErrors.length === 0);
    assert.ok(scenario.netSummary.pageErrors.length === 0);
  }

  // 报告落盘且与内存对象一致，供 `node loom.js report` 类核对与人工复查。
  const stored = JSON.parse(await readFile(path.join(directory,'recovery-report.json'),'utf8'));
  assert.deepEqual(stored,report);
  const summary = await readFile(path.join(directory,'recovery-summary.txt'),'utf8');
  assert.match(summary,/断连恢复真浏览器验收/);
  assert.match(summary,/PASS/);
  assert.match(summary,/服务还未收到|missing/);
  assert.match(summary,/服务已持久保存/);
});

after(async() => {
  if (directory) await rm(directory,{recursive:true,force:true}).catch(() => {});
});
