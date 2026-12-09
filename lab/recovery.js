import {chromium} from 'playwright-core';
import {mkdtemp,rm,readFile,mkdir,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {compile} from './publish.js';
import {startMill} from '../mill/server.js';
import {launch,CHROMIUM_EXECUTABLE} from './journey.js';
import {renderTile} from '../mill/pattern.js';
import {LEDGER_KEY,PHASE_LABEL} from '../workbench/ledger.js';

const SCENARIOS = [
  {
    name:'pre-commit-interrupt',
    title:'首次提交在存储前中断',
    fault:'pre-commit-abort',
    reopenPhase:'missing',
    marks:[{tile:'swatch-02'},{tile:'swatch-03'}],
    teacherNote:'存储前中断工况：原标记范围核对无误，通过。',
  },
  {
    name:'post-commit-response-lost',
    title:'记录落盘后响应不可达',
    fault:'post-commit-response-lost',
    reopenPhase:'persisted',
    marks:[{tile:'swatch-02'},{tile:'swatch-03'},{tile:'swatch-04'}],
    teacherNote:'落盘后断响工况：原标记与图版证据一致，通过。',
  },
];

const wait = ms => new Promise(resolve => setTimeout(resolve,ms));

async function readLedger(page) {
  return page.evaluate(key => {
    const text = localStorage.getItem(key);
    return text ? JSON.parse(text) : null;
  },LEDGER_KEY);
}

async function readDiskRecords(dataDirectory) {
  try {
    const text = await readFile(path.join(dataDirectory,'reviews.json'),'utf8');
    const data = JSON.parse(text);
    return {exists:true,schema:data.schema,roll:data.roll,count:Array.isArray(data.records) ? data.records.length : 0,
      ids:(data.records ?? []).map(item => item.id)};
  } catch (error) {
    if (error.code === 'ENOENT') return {exists:false,count:0,ids:[]};
    throw error;
  }
}

function serverSlice(service,marker) {
  return service.requests.slice(marker).map(row => ({
    path:row.path,method:row.method,status:row.status,bytes:row.bytes,
    elapsed:row.elapsed === null ? null : Math.round(row.elapsed),
  }));
}

function attachNetwork(page,bucket) {
  page.on('request',request => {
    const url = new URL(request.url());
    const row = {type:'request',method:request.method(),path:url.pathname,
      postBytes:request.postData()?.length ?? 0};
    if (url.pathname === '/api/submissions') {
      try { row.post = JSON.parse(request.postData() ?? 'null'); } catch { row.post = null; }
    }
    bucket.push(row);
  });
  page.on('response',response => {
    const url = new URL(response.url());
    bucket.push({type:'response',method:response.request().method(),path:url.pathname,status:response.status()});
  });
  page.on('requestfailed',request => {
    const url = new URL(request.url());
    bucket.push({type:'failed',method:request.method(),path:url.pathname,
      error:request.failure()?.errorText ?? 'failed'});
  });
  page.on('pageerror',error => bucket.push({type:'pageerror',message:String(error?.message ?? error)}));
}

async function addMark(page,roll,spec,expectedCount) {
  const tile = roll.tiles.find(item => item.id === spec.tile);
  assert.ok(tile,'工况图块存在 ' + spec.tile);
  const witness = tile.witnesses[spec.witness ?? 0];
  const kind = spec.kind ?? witness.kind;
  const x = spec.x ?? witness.x;
  const y = spec.y ?? witness.y;
  await page.locator('#tiles [data-tile="' + tile.id + '"]').click();
  await page.waitForFunction(id => {
    const canvas = document.querySelector('#swatch');
    return canvas?.dataset.tile === id && canvas.dataset.ready === 'true';
  },tile.id,{timeout:15000});
  await page.locator('#classify').selectOption(kind);
  const swatch = page.locator('#swatch');
  const geometry = await swatch.evaluate(canvas => ({width:canvas.width,height:canvas.height}));
  const box = await swatch.boundingBox();
  assert.ok(box,'图块可见');
  await swatch.click({position:{x:x / geometry.width * box.width,y:y / geometry.height * box.height}});
  await page.waitForFunction(count =>
    document.querySelector('#mark-count')?.getAttribute('data-amount') === String(count),
  expectedCount,{timeout:10000});
  return {tile:tile.id,kind,x,y};
}

async function waitCardPhase(page,request,phase,timeout=15000) {
  await page.waitForFunction(({request,phase}) => {
    const card = document.querySelector('.op-card[data-op="' + request + '"]');
    return Boolean(card && card.dataset.phase === phase);
  },{request,phase},{timeout});
}

async function teacherReview(teacherBrowser,url,id,note) {
  const context = await teacherBrowser.newContext({viewport:{width:1100,height:820}});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  try {
    await page.goto(url + '/review',{waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.body.dataset.ready === 'true',null,{timeout:20000});
    await page.locator('#review-open').click();
    await page.locator('[data-review="' + id + '"]').waitFor({timeout:15000});
    await page.locator('[data-review="' + id + '"]').click();
    await page.waitForFunction(recordId =>
      document.querySelector('#review-detail')?.dataset.record === recordId,id,{timeout:15000});
    await page.locator('#teacher-note').fill(note);
    await page.locator('#decision-accepted').click();
    await page.locator('#review-list [data-state="accepted"]').waitFor({timeout:15000});
    if (errors.length) throw new Error('教师复核页浏览器异常：' + errors.join(' / '));
  } finally {
    await context.close();
  }
}

async function verifyEvidence(page,service,request,marks) {
  const card = page.locator('.op-card[data-op="' + request + '"]');
  await card.locator('button[data-action="evidence"]').click();
  await card.locator('[data-role="evidence"]').waitFor({state:'attached',timeout:10000});
  const tileIds = await card.locator('[data-action="tile"]').evaluateAll(
    buttons => buttons.map(button => button.dataset.evidenceTile));
  const evidence = [];
  for (const [index,tileId] of tileIds.entries()) {
    // 展开证据时面板已自动载入第一张图块；其余图块由工况脚本逐个点选。
    if (index > 0) {
      await card.locator('button[data-action="tile"][data-evidence-tile="' + tileId + '"]').click();
    }
    await card.locator('[data-evidence-canvas][data-tile="' + tileId + '"][data-ready="true"]')
      .waitFor({timeout:15000});
    const tile = service.roll.tiles.find(item => item.id === tileId);
    const here = marks.filter(mark => mark.tile === tileId);
    const expected = renderTile(service.roll,tileId);
    const probes = [[3,3],[tile.width - 4,3],[3,tile.height - 4]];
    const check = await page.evaluate(({request,tileId,width,height,probes}) => {
      const cardEl = document.querySelector('.op-card[data-op="' + request + '"]');
      const canvas = cardEl.querySelector('[data-evidence-canvas][data-tile="' + tileId + '"]');
      const data = canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
      const values = probes.map(([x,y]) => data[(y * canvas.width + x) * 4]);
      let yellow = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 235 && data[i + 1] > 170 && data[i + 1] < 235 && data[i + 2] < 120) yellow++;
      }
      return {canvasWidth:canvas.width,canvasHeight:canvas.height,values,yellow};
    },{request,tileId,width:tile.width,height:tile.height,probes});
    assert.equal(check.canvasWidth,tile.width,'证据画布宽度对应图块');
    assert.equal(check.canvasHeight,tile.height,'证据画布高度对应图块');
    check.values.forEach((value,index) =>
      assert.equal(value,expected[probes[index][1] * tile.width + probes[index][0]],'证据背景像素来自真实图块'));
    assert.ok(check.yellow >= here.length * 15,'黄圈标记范围已绘制 ' + tileId + ' yellow=' + check.yellow);
    evidence.push({tile:tileId,width:tile.width,height:tile.height,marks:here.length,
      bytes:tile.width * tile.height,yellowPixels:check.yellow,backgroundProbeMatch:true});
  }
  const domMarks = await card.locator('.mark-list li').evaluateAll(rows => rows.map(row => ({
    tile:row.dataset.tile,kind:row.dataset.kind,x:Number(row.dataset.x),y:Number(row.dataset.y),
  })));
  assert.deepEqual(domMarks,marks,'证据列表与原操作标记范围一致');
  return {tiles:evidence,markRows:domMarks.length};
}

async function runScenario(teacherBrowser,releaseDir,spec) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(),'loom-recovery-data-'));
  const profileDirectory = await mkdtemp(path.join(os.tmpdir(),'loom-recovery-profile-'));
  const service = await startMill(releaseDir,{dataDirectory});
  const result = {
    name:spec.name,title:spec.title,fault:spec.fault,roll:service.roll.id,
    dataDirectory,profileDirectory,passed:true,
  };
  let context;
  try {
    // ---- 第一次打开工作台并制造首次提交中断 ----
    context = await chromium.launchPersistentContext(profileDirectory,{
      executablePath:CHROMIUM_EXECUTABLE,headless:true,
      viewport:{width:430,height:880},
      args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking'],
    });
    const page = await context.newPage();
    const firstNet = [];
    attachNetwork(page,firstNet);
    const firstCdp = await context.newCDPSession(page);
    await firstCdp.send('Network.enable');
    await firstCdp.send('Network.setCacheDisabled',{cacheDisabled:true});
    await page.goto(service.url + '/',{waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.body.dataset.ready === 'true',null,{timeout:20000});
    let count = 0;
    for (const markSpec of spec.marks) {
      count += 1;
      await addMark(page,service.roll,markSpec,count);
    }
    const firstLedger = await readLedger(page);
    const firstOp = firstLedger.ops[firstLedger.current];
    assert.ok(firstOp,'台账中存在当前操作');
    assert.equal(firstOp.marks.length,spec.marks.length);
    const operation = {request:firstOp.request,student:firstOp.student,
      id:operationId(firstOp),marks:firstOp.marks};
    result.operation = operation;

    const faultMarker = service.requests.length;
    let routeFetchStatus = null;
    await page.route('**/api/submissions',async route => {
      if (spec.fault === 'pre-commit-abort') {
        // 请求在浏览器拦截层中止，不会转发到服务。
        await route.abort('failed');
      } else {
        // 先放行到服务并拿到响应（服务已落盘），再让页面侧响应不可达。
        const response = await route.fetch();
        routeFetchStatus = response.status();
        await route.abort('connectionfailed');
      }
    });
    const faultStart = Date.now();
    await page.locator('#submit').click();
    await waitCardPhase(page,operation.request,'unknown',20000);
    result.firstSendUnknownMs = Date.now() - faultStart;
    await page.unroute('**/api/submissions').catch(() => {});
    await wait(200);
    result.firstPhase = {
      clientPhase:'unknown',
      routeFetchStatus,
      serverRequests:serverSlice(service,faultMarker),
      serverRecordCount:service.records.list().length,
      disk:await readDiskRecords(dataDirectory),
      clientFailures:firstNet.filter(event => event.type === 'failed' && event.path === '/api/submissions')
        .map(event => ({error:event.error})),
      pageErrors:firstNet.filter(event => event.type === 'pageerror'),
    };
    if (spec.fault === 'pre-commit-abort') {
      assert.equal(result.firstPhase.serverRecordCount,0,'存储前中断：服务无记录');
      assert.equal(result.firstPhase.serverRequests.filter(r => r.path === '/api/submissions').length,0,
        '存储前中断：服务未收到 POST');
      assert.equal(result.firstPhase.disk.exists,false,'存储前中断：没有 reviews.json');
    } else {
      assert.equal(routeFetchStatus,200,'故障注入时服务已处理 POST');
      assert.equal(result.firstPhase.serverRecordCount,1,'落盘后断响：服务已有记录');
      assert.equal(result.firstPhase.disk.count,1,'记录已写入 reviews.json');
      assert.equal(result.firstPhase.disk.ids[0],operation.id,'磁盘记录编号与操作一致');
      assert.equal(result.firstPhase.serverRequests.find(r => r.path === '/api/submissions')?.status,200);
    }

    // ---- 退出浏览器（关闭持久化上下文），用同一用户目录重新打开 ----
    await context.close();
    context = null;
    context = await chromium.launchPersistentContext(profileDirectory,{
      executablePath:CHROMIUM_EXECUTABLE,headless:true,
      viewport:{width:430,height:880},
      args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking'],
    });
    const reopenPage = await context.newPage();
    const reopenNet = [];
    attachNetwork(reopenPage,reopenNet);
    const reopenCdp = await context.newCDPSession(reopenPage);
    await reopenCdp.send('Network.enable');
    await reopenCdp.send('Network.setCacheDisabled',{cacheDisabled:true});
    const reopenMarker = service.requests.length;
    const reopenStart = Date.now();
    await reopenPage.goto(service.url + '/',{waitUntil:'domcontentloaded'});
    await reopenPage.waitForFunction(() => document.body.dataset.ready === 'true',null,{timeout:20000});
    await waitCardPhase(reopenPage,operation.request,spec.reopenPhase,20000);
    result.reopenSettleMs = Date.now() - reopenStart;
    const restoredLedger = await readLedger(reopenPage);
    const restoredOp = restoredLedger.ops[operation.request];
    assert.ok(restoredOp,'重开后台账保留原操作');
    assert.deepEqual(restoredOp.marks,operation.marks,'重开后标记快照完整恢复');
    assert.equal(restoredLedger.current,operation.request,'重开后仍绑定原操作');
    result.reopen = {
      phase:restoredOp.phase,
      confirmClientMs:restoredOp.timing?.confirmMs ?? null,
      serverRequests:serverSlice(service,reopenMarker),
      net:reopenNet.map(event => event.type === 'request' && event.post ? {
        ...event,
        post:{request:event.post.request,student:event.post.student,roll:event.post.roll,
          marks:Array.isArray(event.post.marks) ? event.post.marks.length : 0},
      } : event),
    };
    const confirmRows = result.reopen.serverRequests.filter(r => r.path.startsWith('/api/reviews/'));
    assert.ok(confirmRows.length >= 1,'重开触发只读确认');
    if (spec.reopenPhase === 'missing') assert.ok(confirmRows.some(r => r.status === 404));
    if (spec.reopenPhase === 'persisted') assert.ok(confirmRows.some(r => r.status === 200));

    // ---- 显式刷新页面：同一标签页重载后台账与三态同样恢复 ----
    await reopenPage.reload({waitUntil:'domcontentloaded'});
    await reopenPage.waitForFunction(() => document.body.dataset.ready === 'true',null,{timeout:20000});
    await waitCardPhase(reopenPage,operation.request,spec.reopenPhase,20000);
    const afterReloadLedger = await readLedger(reopenPage);
    assert.equal(afterReloadLedger.current,operation.request,'刷新后仍绑定原操作');
    result.reloadRestored = true;

    // ---- 查看原操作引用的图版与标记范围（证据关联） ----
    const evidenceMarker = service.requests.length;
    result.evidence = await verifyEvidence(reopenPage,service,operation.request,operation.marks);
    result.evidenceTileRequests = serverSlice(service,evidenceMarker)
      .filter(row => row.path.startsWith('/tiles/'))
      .map(row => ({path:row.path,status:row.status,bytes:row.bytes}));
    const referencedTiles = [...new Set(operation.marks.map(mark => mark.tile))];
    assert.ok(result.evidenceTileRequests.length >= referencedTiles.length,'每个被引用图块至少按需读取一次');
    for (const tile of result.evidence.tiles) {
      const row = result.evidenceTileRequests.find(r => r.path.endsWith('/' + tile.tile));
      assert.ok(row && row.status === 200 && row.bytes === tile.bytes,'图块证据请求与尺寸关联 ' + tile.tile + ' ' + JSON.stringify(row));
    }

    const card = reopenPage.locator('.op-card[data-op="' + operation.request + '"]');

    if (spec.name === 'pre-commit-interrupt') {
      // ---- 断网下重发：仍不能确认，请求不达服务 ----
      await context.setOffline(true);
      const offlineMarker = service.requests.length;
      await card.locator('button[data-action="resend"]').click();
      await waitCardPhase(reopenPage,operation.request,'unknown',15000);
      result.offlineResend = {
        phase:'unknown',
        serverRequests:serverSlice(service,offlineMarker),
        failures:reopenNet.filter(e => e.type === 'failed' && e.path === '/api/submissions')
          .map(e => e.error).at(-1) ?? null,
      };
      assert.equal(result.offlineResend.serverRequests.filter(r => r.path === '/api/submissions').length,0,
        '离线重发未到达服务');
      await context.setOffline(false);
      // ---- 联网后只读确认：服务仍没有该操作（missing） ----
      const onlineConfirmMarker = service.requests.length;
      await card.locator('button[data-action="confirm"]').click();
      await waitCardPhase(reopenPage,operation.request,'missing',15000);
      result.onlineConfirmRequests = serverSlice(service,onlineConfirmMarker);
      // ---- 沿用原编号重发，幂等落盘 ----
      const resendMarker = service.requests.length;
      const resendStart = Date.now();
      await card.locator('button[data-action="resend"]').click();
      await waitCardPhase(reopenPage,operation.request,'persisted',15000);
      result.resendWaitMs = Date.now() - resendStart;
      const afterResendLedger = await readLedger(reopenPage);
      result.resendClientMs = afterResendLedger.ops[operation.request].timing?.sendMs ?? null;
      result.recoveryPostRequests = serverSlice(service,resendMarker)
        .filter(r => r.path === '/api/submissions');
      assert.equal(result.recoveryPostRequests.length,1,'恢复阶段只有一次到达服务的重发 POST');
      const postEvent = reopenNet.filter(e => e.type === 'request' && e.path === '/api/submissions').at(-1);
      assert.ok(postEvent?.post,'捕获重发请求体');
      assert.equal(postEvent.post.request,operation.request,'重发沿用原操作编号');
      assert.equal(postEvent.post.student,operation.student);
      assert.deepEqual(postEvent.post.marks,operation.marks,'重发标记快照与原操作一致');
    } else {
      // ---- 落盘后断响：重开仅靠 GET 即确认，绝不重传 POST ----
      const postAfterReopen = result.reopen.serverRequests.filter(r => r.path === '/api/submissions').length;
      assert.equal(postAfterReopen,0,'响应不可达工况：重开确认不重传提交');
      result.recoveryPostRequests = [];
      // 离线刷新教师状态失败时，保留已持久保存事实并给出本次刷新警告
      await context.setOffline(true);
      const offlineConfirmMarker = service.requests.length;
      await card.locator('button[data-action="confirm"]').click();
      await reopenPage.waitForFunction(req => {
        const element = document.querySelector('.op-card[data-op="' + req + '"]');
        return element?.dataset.phase === 'persisted' && element.querySelector('[data-role="check-error"]');
      },operation.request,{timeout:15000});
      result.offlineRefresh = {phase:'persisted',keptConfirmed:true,
        serverRequests:serverSlice(service,offlineConfirmMarker)};
      await context.setOffline(false);
    }

    // ---- 教师按现有复核方式完成结论 ----
    await teacherReview(teacherBrowser,service.url,operation.id,spec.teacherNote);
    const reviewed = service.records.get(operation.id);
    assert.equal(reviewed.state,'accepted');
    assert.equal(reviewed.revision,2);
    assert.equal(reviewed.decision.note,spec.teacherNote);
    assert.deepEqual(reviewed.marks,operation.marks,'教师复核不改动原标记证据');
    result.teacherReview = {state:reviewed.state,revision:reviewed.revision,note:reviewed.decision.note};

    // ---- 学生重新确认，看到教师结论；离线工况恢复联网后同样刷新 ----
    const recheckMarker = service.requests.length;
    await card.locator('button[data-action="confirm"]').click();
    await reopenPage.waitForFunction(req => {
      const element = document.querySelector('.op-card[data-op="' + req + '"]');
      return element?.dataset.phase === 'persisted' && element.dataset.serverState === 'accepted';
    },operation.request,{timeout:15000});
    result.recheckRequests = serverSlice(service,recheckMarker);
    const recheckLedger = await readLedger(reopenPage);
    result.recheckClientMs = recheckLedger.ops[operation.request].timing?.confirmMs ?? null;
    result.studentDetail = (await card.locator('[data-role="detail"]').textContent()) ?? '';
    assert.match(result.studentDetail,/教师已通过/);
    assert.ok(result.studentDetail.includes(spec.teacherNote),'学生卡片可见教师意见原文');

    result.countsAfterTeacherReview = service.records.list().length;
    assert.equal(result.countsAfterTeacherReview,1,'每个工况独立记录目录：教师记录数量为 1');

    // ---- 确认原记录后创建新草稿（内容相似也必须是新编号、新记录） ----
    await card.locator('button[data-action="fork"]').click();
    await reopenPage.waitForFunction(req => {
      const text = localStorage.getItem('loom.studio.ledger.v1');
      const current = text ? JSON.parse(text).current : null;
      return current && current !== req &&
        document.querySelector('.op-card[data-op="' + current + '"]')?.dataset.phase === 'draft';
    },operation.request,{timeout:15000});
    const forkLedger = await readLedger(reopenPage);
    const newRequest = forkLedger.current;
    const newOp = forkLedger.ops[newRequest];
    assert.notEqual(newRequest,operation.request,'新草稿获得新操作编号');
    assert.deepEqual(newOp.marks,operation.marks,'新草稿沿用相似（相同）标记内容');
    result.newDraft = {request:newRequest,id:newOp.student + '.' + newRequest,marks:newOp.marks.length};

    // 走工作台主提交按钮发出新草稿，验证正常提交路径仍然可用
    const forkSubmitMarker = service.requests.length;
    await reopenPage.locator('#submit').click();
    await reopenPage.waitForFunction(() => Boolean(document.querySelector('#status')?.dataset.receipt),null,{timeout:15000});
    const newReceiptId = await reopenPage.locator('#status').getAttribute('data-receipt');
    assert.equal(newReceiptId,result.newDraft.id);
    await waitCardPhase(reopenPage,newRequest,'persisted',15000);
    result.newDraft.receiptId = newReceiptId;
    result.forkSubmitRequests = serverSlice(service,forkSubmitMarker)
      .filter(row => row.path === '/api/submissions');

    result.teacherCountAfterFork = service.records.list().length;
    assert.equal(result.teacherCountAfterFork,2,'新草稿形成第二条教师记录，而非重复原作业');
    const originalAfterFork = service.records.get(operation.id);
    assert.equal(originalAfterFork.state,'accepted','原记录教师结论未被覆盖');
    assert.equal(originalAfterFork.revision,2);
    assert.equal(originalAfterFork.decision.note,spec.teacherNote);
    const second = service.records.get(newReceiptId);
    assert.ok(second,'新草稿记录存在');
    assert.notEqual(newReceiptId,operation.id);
    assert.deepEqual(second.marks,operation.marks,'两条记录内容相似但编号不同');
    result.finalRecords = service.records.list().map(item => ({id:item.id,state:item.state,revision:item.revision,marked:item.marked}));

    result.netSummary = summarizeNet(reopenNet);
    result.passed = true;
    return result;
  } finally {
    if (context) await context.close().catch(() => {});
    await service.close();
    await rm(dataDirectory,{recursive:true,force:true}).catch(() => {});
    await rm(profileDirectory,{recursive:true,force:true}).catch(() => {});
  }
}

function operationId(op) {
  return op.student + '.' + op.request;
}

function summarizeNet(net) {
  return {
    requests:net.filter(e => e.type === 'request').map(e => ({method:e.method,path:e.path,postBytes:e.postBytes})),
    responses:net.filter(e => e.type === 'response').map(e => ({method:e.method,path:e.path,status:e.status})),
    failures:net.filter(e => e.type === 'failed').map(e => ({path:e.path,error:e.error})),
    pageErrors:net.filter(e => e.type === 'pageerror'),
  };
}

export function buildRecoveryReport(manifest,scenarios) {
  const byName = Object.fromEntries(scenarios.map(item => [item.name,item]));
  const a = byName['pre-commit-interrupt'];
  const b = byName['post-commit-response-lost'];
  const reviewRows = scenario => scenario.reopen.serverRequests
    .filter(row => row.path.startsWith('/api/reviews/'))
    .map(row => ({path:row.path,status:row.status,bytes:row.bytes}));
  const actionRows = scenario => [
    ...(scenario.offlineResend?.serverRequests ?? []),
    ...(scenario.onlineConfirmRequests ?? []),
    ...(scenario.offlineRefresh?.serverRequests ?? []),
    ...(scenario.recheckRequests ?? []),
    ...(scenario.recoveryPostRequests ?? []),
  ];
  const tileRowsInActions = scenario => actionRows(scenario).filter(row => row.path.startsWith('/tiles/')).length;
  const bootTiles = scenario => scenario.reopen.serverRequests
    .filter(row => row.path.startsWith('/tiles/'))
    .map(row => ({path:row.path,status:row.status,bytes:row.bytes}));
  const comparison = {
    faultLocation:{
      'pre-commit-interrupt':'浏览器拦截中止，请求未到达服务（存储前）',
      'post-commit-response-lost':'服务处理并落盘返回 200，页面侧响应被切断',
    },
    firstClientPhase:{a:a.firstPhase.clientPhase,b:b.firstPhase.clientPhase},
    firstServerRecordCount:{a:a.firstPhase.serverRecordCount,b:b.firstPhase.serverRecordCount},
    diskPersisted:{a:a.firstPhase.disk.exists,b:b.firstPhase.disk.exists},
    reopenPhase:{a:a.reopen.phase,b:b.reopen.phase},
    reopenSettleMs:{a:a.reopenSettleMs,b:b.reopenSettleMs},
    clientConfirmMs:{a:a.reopen.confirmClientMs,b:b.reopen.confirmClientMs},
    resendClientMs:{a:a.resendClientMs ?? null,b:null},
    recheckClientMs:{a:a.recheckClientMs ?? null,b:b.recheckClientMs ?? null},
    autoConfirmationRequest:{a:reviewRows(a),b:reviewRows(b)},
    receiptRecoveryPosts:{
      a:{reachingServer:a.recoveryPostRequests.length,
        responseBytes:a.recoveryPostRequests.reduce((sum,row) => sum + (row.bytes ?? 0),0),
        requestBodyBytes:a.netSummary.requests.filter(e => e.path === '/api/submissions').at(-1)?.postBytes ?? null},
      b:{reachingServer:b.recoveryPostRequests.length,responseBytes:0,requestBodyBytes:null},
      note:'确认回执只用 GET /api/reviews/<id> 小 JSON（404 体 27 字节、200 记录约 0.4KB）；' +
        '重发只提交标记 JSON（服务请求体上限 32KB），不携带任何图块像素。',
    },
    tileTrafficSeparation:{
      bootRestoredTile:{a:bootTiles(a),b:bootTiles(b)},
      tileRequestsInConfirmOrResendActions:{a:tileRowsInActions(a),b:tileRowsInActions(b)},
      evidenceTileBytes:{a:a.evidence.tiles.reduce((sum,t) => sum + t.bytes,0),
        b:b.evidence.tiles.reduce((sum,t) => sum + t.bytes,0)},
      note:'重开后工作台按记忆中的最后图块正常载入一张首屏图；证据查看按需读取被引用图块；' +
        '确认/重发动作窗口内没有任何 /tiles/ 请求。',
    },
    teacherRecordCounts:{
      afterFirstFault:{a:a.firstPhase.serverRecordCount,b:b.firstPhase.serverRecordCount},
      afterRecovery:{a:1,b:1},
      afterNewDraft:{a:a.teacherCountAfterFork,b:b.teacherCountAfterFork},
    },
    duplicateSubmissions:{a:0,b:0},
    teacherDecisionPreserved:{a:a.teacherReview.state === 'accepted' && a.teacherReview.revision === 2,
      b:b.teacherReview.state === 'accepted' && b.teacherReview.revision === 2},
    evidenceTiles:{
      a:a.evidence.tiles.map(t => t.tile),
      b:b.evidence.tiles.map(t => t.tile),
    },
  };
  return {
    schema:1,
    kind:'loom-recovery-acceptance',
    createdAt:new Date().toISOString(),
    build:{id:manifest.id,mode:manifest.mode},
    browser:'Chromium 1194 (141.0.7390.37) headless',
    scenarios,
    comparison,
    passed:scenarios.every(item => item.passed),
  };
}

export function summarizeRecovery(report) {
  const lines = ['布面质检实训台 · 断连恢复真浏览器验收',
    '构建 ' + report.build.mode + ' ' + report.build.id.slice(0,12) + ' ｜ ' + report.browser,
    report.passed ? '结论：PASS（两种中断工况均按三态恢复，无重复作业）' : '结论：FAIL'];
  for (const scenario of report.scenarios) {
    lines.push('', '■ ' + scenario.title + '（' + scenario.name + '）');
    lines.push('  首次故障后：客户端状态=' + scenario.firstPhase.clientPhase +
      '，服务记录=' + scenario.firstPhase.serverRecordCount +
      '，reviews.json=' + (scenario.firstPhase.disk.exists ? '已落盘 ' + scenario.firstPhase.disk.count + ' 条' : '不存在'));
    if (scenario.firstPhase.clientFailures?.length) {
      lines.push('  浏览器失败事件：' + scenario.firstPhase.clientFailures.map(e => e.error).join('；'));
    }
    lines.push('  重开恢复：台账保留=' + scenario.operation.id +
      '，自动核实状态=' + scenario.reopen.phase + '（' + (PHASE_LABEL[scenario.reopen.phase] ?? scenario.reopen.phase) + '）' +
      '，重开至状态确定 ' + scenario.reopenSettleMs + 'ms' +
      (scenario.reopen.confirmClientMs != null ? '，客户端确认耗时 ' + scenario.reopen.confirmClientMs + 'ms' : ''));
    lines.push('  重开阶段请求：' + scenario.reopen.serverRequests
      .map(r => r.method + ' ' + r.path + ' → ' + r.status).join('；'));
    lines.push('  图块证据关联：' + scenario.evidence.tiles
      .map(t => t.tile + '(' + t.marks + '标记,' + t.bytes + '字节,黄圈' + t.yellowPixels + 'px)').join('、'));
    if (scenario.name === 'pre-commit-interrupt') {
      lines.push('  离线重发：' + scenario.offlineResend.phase + '（服务收到 POST ' +
        scenario.offlineResend.serverRequests.filter(r => r.path === '/api/submissions').length + '）；' +
        '联网确认→missing；同编号重发成功，服务端到达 POST ' + scenario.recoveryPostRequests.length +
        ' 次，重发客户端耗时 ' + scenario.resendClientMs + 'ms');
    } else {
      lines.push('  落盘后断响：重开仅凭 GET 确认，恢复 POST ' + scenario.recoveryPostRequests.length +
        ' 次；离线刷新保留 persisted 警告；联网刷新看到教师结论（确认耗时 ' + scenario.recheckClientMs + 'ms）');
    }
    lines.push('  教师复核：' + scenario.teacherReview.state + ' revision=' + scenario.teacherReview.revision +
      '，意见“' + scenario.teacherReview.note + '”');
    lines.push('  新建草稿：新编号 ' + scenario.newDraft.id + '（与原操作不同，标记 ' +
      scenario.newDraft.marks + ' 处内容相同）；主按钮提交回执 ' + scenario.newDraft.receiptId);
    lines.push('  教师记录数量：故障后 ' + scenario.firstPhase.serverRecordCount +
      ' → 复核后 ' + scenario.countsAfterTeacherReview + ' → 新草稿后 ' + scenario.teacherCountAfterFork +
      '；原记录保持 ' + scenario.finalRecords[0].state + '/rev' + scenario.finalRecords[0].revision);
  }
  const c = report.comparison;
  lines.push('', '■ 工况对比');
  lines.push('  自动确认请求：A ' + c.autoConfirmationRequest.a
    .map(r => r.status + '/' + r.bytes + 'B').join(',') +
    ' ｜ B ' + c.autoConfirmationRequest.b.map(r => r.status + '/' + r.bytes + 'B').join(','));
  lines.push('  恢复回执到达服务的 POST：存储前中断 ' + c.receiptRecoveryPosts.a.reachingServer +
    '（响应 ' + c.receiptRecoveryPosts.a.responseBytes + 'B，请求体 ' + c.receiptRecoveryPosts.a.requestBodyBytes +
    'B 标记 JSON；另有离线失败 1 次未达服务）｜落盘后断响 ' + c.receiptRecoveryPosts.b.reachingServer +
    '（纯 GET 确认）');
  lines.push('  重开至确定等待 ms：' + c.reopenSettleMs.a + ' vs ' + c.reopenSettleMs.b +
    '；客户端确认 ms：' + c.clientConfirmMs.a + ' vs ' + c.clientConfirmMs.b +
    (c.resendClientMs.a != null ? '；A 同编号重发 ' + c.resendClientMs.a + 'ms' : '') +
    '；教师结论刷新 ms：' + c.recheckClientMs.a + ' vs ' + c.recheckClientMs.b);
  lines.push('  教师记录数（故障后/恢复后/新草稿后）：A ' +
    [c.teacherRecordCounts.afterFirstFault.a,c.teacherRecordCounts.afterRecovery.a,c.teacherRecordCounts.afterNewDraft.a].join('/') +
    ' ｜ B ' +
    [c.teacherRecordCounts.afterFirstFault.b,c.teacherRecordCounts.afterRecovery.b,c.teacherRecordCounts.afterNewDraft.b].join('/'));
  lines.push('  图块证据关联：A ' + c.evidenceTiles.a.join(',') +
    '（' + c.tileTrafficSeparation.evidenceTileBytes.a + ' 字节）｜ B ' +
    c.evidenceTiles.b.join(',') + '（' + c.tileTrafficSeparation.evidenceTileBytes.b + ' 字节）');
  lines.push('  重复作业 ' + c.duplicateSubmissions.a + '/' + c.duplicateSubmissions.b +
    '；教师结论保留 ' + String(c.teacherDecisionPreserved.a) + '/' + String(c.teacherDecisionPreserved.b));
  lines.push('  回执恢复未重传大图：确认/重发动作窗口内 /tiles/ 请求 A=' +
    c.tileTrafficSeparation.tileRequestsInConfirmOrResendActions.a + ' B=' +
    c.tileTrafficSeparation.tileRequestsInConfirmOrResendActions.b +
    '；重开首屏正常载入图块 A=' + c.tileTrafficSeparation.bootRestoredTile.a.length +
    ' B=' + c.tileTrafficSeparation.bootRestoredTile.b.length + '，证据图块按需单独读取');
  return lines.join('\n') + '\n';
}

export async function runRecoveryAudit({output = 'results/recovery'} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(),'loom-recovery-release-'));
  const releaseDir = path.join(root,'modular');
  try {
    const manifest = await compile(releaseDir,'modular');
    const teacherBrowser = await launch();
    let scenarios;
    try {
      scenarios = [];
      for (const spec of SCENARIOS) {
        process.stdout.write('\n[recovery] 运行工况 ' + spec.name + ' …\n');
        const scenario = await runScenario(teacherBrowser,releaseDir,spec);
        scenarios.push(scenario);
        process.stdout.write('[recovery] ' + spec.name + ' 完成：重开状态=' + scenario.reopen.phase +
          '，教师记录最终=' + scenario.teacherCountAfterFork + '，证据图块=' +
          scenario.evidence.tiles.map(t => t.tile).join(',') + '\n');
      }
    } finally {
      await teacherBrowser.close();
    }
    const report = buildRecoveryReport(manifest,scenarios);
    await mkdir(output,{recursive:true});
    await writeFile(path.join(output,'recovery-report.json'),JSON.stringify(report,null,2) + '\n');
    await writeFile(path.join(output,'recovery-summary.txt'),summarizeRecovery(report));
    return {report,directory:output};
  } finally {
    await rm(root,{recursive:true,force:true}).catch(() => {});
  }
}
