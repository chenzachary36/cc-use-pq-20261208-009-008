import {api,post,element,control,paint,tileBytes} from './view.js';
import {
  LedgerStore,PHASE,PHASE_LABEL,SERVER_STATE_LABEL,
  operationId,marksKey,cloneMarks,resolveCheckOutcome,
} from './ledger.js';

function shortId(request) {
  return request.length > 8 ? request.slice(0,8) + '…' : request;
}

function normalizeError(error) {
  if (error?.status) return error.message || ('服务返回 ' + error.status);
  if (error instanceof TypeError) return '网络连接中断，请求未获得响应';
  return error?.message || '操作失败';
}

function markLabel(kind) {
  return {break:'断纱', stain:'污点', knot:'结节'}[kind] ?? kind;
}

// deps: {getRoll, getStudent, setStudentValue, getMarks, replaceMarks, redraw, setStatus, storage}
export function createRecovery(deps) {
  const ledger = new LedgerStore(deps.storage);
  const panel = element('section','',{id:'recovery-panel','aria-labelledby':'recovery-title'});
  const heading = element('h2','提交记录与断连恢复',{id:'recovery-title'});
  const intro = element('p',
    '每份提交有独立操作编号并保存在本浏览器。中断后可在此确认服务是否已持久保存、查看原操作引用的图版与标记范围；' +
    '重发沿用原编号（服务幂等，不会产生重复作业，也不会覆盖教师结论）。确认原记录后再建新草稿，新草稿会获得新编号。',
    {id:'recovery-intro'});
  const cards = element('div','',{id:'recovery-cards'});
  const blank = control('新建空白草稿','recovery-new-blank');
  blank.addEventListener('click',() => newBlankDraft());
  const head = element('div','',{class:'recovery-head'});
  head.append(heading,blank);
  panel.append(head,intro,cards);

  const busy = new Set();           // 正在进行的动作键 `${request}:${action}`
  let submitDepth = 0;              // 任意提交动作（主按钮或卡片重发）在途计数
  const evidenceOpen = new Set();  // 展开证据的操作
  const evidenceTile = new Map();   // 操作 -> 当前证据图块
  const evidencePixels = new Map();  // `${request}:${tile}` -> 已读取像素，重渲染时就地重绘

  function isBusy(request,action) {
    return busy.has(request + ':' + action);
  }

  function isSubmitting() {
    return submitDepth > 0;
  }

  function render() {
    cards.replaceChildren();
    const ops = ledger.list();
    if (!ops.length) {
      cards.append(element('p','暂无保存的提交操作。首次标注并提交后，这里会保留可恢复的记录。',
        {class:'recovery-empty','data-role':'empty'}));
      return;
    }
    for (const op of ops) cards.append(renderCard(op));
  }

  function actionButton(op,action,label,extra={}) {
    const button = control(label);
    button.dataset.action = action;
    button.dataset.op = op.request;
    for (const [key,value] of Object.entries(extra)) button.setAttribute(key,String(value));
    if (isBusy(op.request,action)) button.disabled = true;
    return button;
  }

  function renderCard(op) {
    const card = element('article','',{
      class:'op-card',
      'data-op':op.request,
      'data-phase':op.phase,
      'data-server-state':op.server?.state ?? '',
      'aria-label':'提交操作 ' + operationId(op),
    });
    const headRow = element('header','',{class:'op-head'});
    const title = element('strong','操作 ' + shortId(op.request),{class:'op-title'});
    const badge = element('span',PHASE_LABEL[op.phase] ?? op.phase,
      {class:'op-badge','data-role':'phase-badge'});
    if (op.server) badge.textContent += ' · ' + (SERVER_STATE_LABEL[op.server.state] ?? op.server.state);
    headRow.append(title,badge);
    card.append(headRow);

    const idLine = element('p','记录编号 ' + operationId(op),{class:'op-id-line'});
    idLine.append(element('code',operationId(op),{'data-role':'op-id'}));
    card.append(idLine);

    card.append(element('p',
      '学生 ' + op.student + ' ｜ 图版 ' + op.roll + ' ｜ 标记 ' + op.marks.length +
      ' 处 ｜ 发送 ' + op.sendCount + ' 次 ｜ 确认 ' + op.checkCount + ' 次',
      {class:'op-meta'}));

    const detail = element('p','',{class:'op-detail','data-role':'detail'});
    if (op.phase === PHASE.PERSISTED) {
      if (op.server) {
        detail.textContent = '服务已保存该记录，教师复核状态：' +
          (SERVER_STATE_LABEL[op.server.state] ?? op.server.state) +
          '（版本 revision ' + op.server.revision + '）' +
          (op.server.decisionNote ? '；教师意见：' + op.server.decisionNote : '。');
      } else if (op.receipt) {
        detail.textContent = '服务已返回回执 ' + op.receipt.id +
          '（revision ' + op.receipt.revision + '，' +
          (SERVER_STATE_LABEL[op.receipt.state] ?? op.receipt.state) + '）。';
      } else {
        detail.textContent = '服务已确认保存。';
      }
      if (op.checkError) detail.append(element('span',' 本次刷新未完成：' + op.checkError + '，仍显示上次确认结果。',
        {class:'op-warn','data-role':'check-error'}));
    } else if (op.phase === PHASE.MISSING) {
      detail.textContent = '只读查询 ' + operationId(op) + ' 返回 404：服务没有这份操作记录，中断发生在持久化之前。' +
        '点击“重发同一份”沿用原编号即可，不会形成重复作业。';
    } else if (op.phase === PHASE.UNKNOWN) {
      detail.textContent = '目前仍不能确认服务是否已持久保存' +
        (op.lastError ? '（' + op.lastError + '）' : '') +
        '。“继续确认”只做轻量查询；“重发同一份”使用原编号与原标记，服务端幂等去重。';
    } else if (op.phase === PHASE.SUBMITTING) {
      detail.textContent = '提交请求正在发送，请勿重复点击。';
    } else if (op.phase === PHASE.CONFLICT) {
      detail.textContent = '服务返回 409：同一记录编号已用于不同标记，原记录受保护、不会被覆盖。' +
        '请查看原证据后“以此创建新草稿”，新草稿使用新编号。' +
        (op.lastError ? '（' + op.lastError + '）' : '');
    } else if (op.phase === PHASE.REJECTED) {
      detail.textContent = '服务拒绝了这份内容：' + (op.lastError ?? '请求无效') + '。请修改后创建新草稿。';
    } else {
      detail.textContent = '草稿已保存在本浏览器，刷新或退出浏览器后仍可恢复；点击工作台“提交复核”发出。';
    }
    card.append(detail);

    const actions = element('div','',{class:'op-actions'});
    if (op.phase !== PHASE.DRAFT) {
      const confirmLabel = op.phase === PHASE.PERSISTED ? '刷新教师状态' : '继续确认';
      actions.append(actionButton(op,'confirm',confirmLabel));
    }
    if ([PHASE.UNKNOWN,PHASE.MISSING].includes(op.phase)) {
      actions.append(actionButton(op,'resend','重发同一份'));
    }
    actions.append(actionButton(op,'evidence',
      evidenceOpen.has(op.request) ? '收起图版与标记' : '查看图版与标记范围'));
    if (op.phase !== PHASE.DRAFT) {
      actions.append(actionButton(op,'fork','以此创建新草稿'));
    }
    card.append(actions);

    if (evidenceOpen.has(op.request)) card.append(renderEvidence(op,card));
    return card;
  }

  function renderEvidence(op,card) {
    const box = element('div','',{class:'evidence','data-role':'evidence'});
    const tiles = [];
    for (const mark of op.marks) if (!tiles.includes(mark.tile)) tiles.push(mark.tile);
    const tileNav = element('div','',{class:'evidence-tiles','aria-label':'原操作引用的图版'});
    for (const tileId of tiles) {
      const count = op.marks.filter(mark => mark.tile === tileId).length;
      const button = element('button',tileId + '（' + count + ' 处）',{type:'button',
        'data-action':'tile','data-evidence-tile':tileId,
        'aria-pressed':String(evidenceTile.get(op.request) === tileId)});
      button.dataset.op = op.request;
      tileNav.append(button);
    }
    const list = element('ul','',{class:'mark-list','aria-label':'原操作标记范围'});
    op.marks.forEach((mark,index) => {
      const row = element('li',
        mark.tile + ' · ' + markLabel(mark.kind) + ' · 原始坐标 (' + mark.x + ',' + mark.y + ')',
        {'data-mark-index':String(index),'data-tile':mark.tile,'data-kind':mark.kind,
         'data-x':String(mark.x),'data-y':String(mark.y)});
      list.append(row);
    });
    const canvas = element('canvas','',{
      'data-evidence-canvas':'true',
      'data-evidence-ready':'false',
      'aria-label':'原操作图块与标记范围',
    });
    const status = element('p','选择图块查看原始像素与黄圈标记范围',{class:'evidence-status','data-role':'evidence-status'});
    box.append(tileNav,list,canvas,status);
    // 状态刷新会重建卡片：若该图块像素已读过，用缓存同步重绘，不再发起请求。
    const selected = evidenceTile.get(op.request) ?? tiles[0];
    if (selected) {
      const cached = evidencePixels.get(op.request + ':' + selected);
      const roll = deps.getRoll();
      const shape = roll?.tiles.find(tile => tile.id === selected);
      if (cached && shape && cached.length === shape.width * shape.height) {
        paint(canvas,shape,cached,op.marks.filter(mark => mark.tile === selected));
        canvas.dataset.tile = selected;
        canvas.dataset.ready = 'true';
        status.textContent = '图块 ' + selected + ' 原始像素（' + shape.width + '×' + shape.height +
          '），黄圈为原操作的 ' + op.marks.filter(mark => mark.tile === selected).length + ' 个标记范围';
      }
    }
    return box;
  }

  async function loadEvidence(request,tileId) {
    const op = ledger.get(request);
    if (!op) return;
    evidenceTile.set(request,tileId);
    const card = panel.querySelector('.op-card[data-op="' + CSS.escape(request) + '"]');
    const canvas = card?.querySelector('[data-evidence-canvas]');
    const status = card?.querySelector('[data-role="evidence-status"]');
    const tileButtons = card?.querySelectorAll('[data-action="tile"]') ?? [];
    for (const button of tileButtons) button.setAttribute('aria-pressed',String(button.dataset.evidenceTile === tileId));
    if (canvas) canvas.dataset.ready = 'false';
    if (status) status.textContent = '正在读取图块 ' + tileId + ' …';
    try {
      const roll = deps.getRoll();
      if (op.roll !== roll.id) throw new Error('该操作引用图版 ' + op.roll + '，当前服务练习为 ' + roll.id + '，请选择同一图版后恢复');
      const shape = roll.tiles.find(tile => tile.id === tileId);
      if (!shape) throw new Error('当前图版中找不到 ' + tileId);
      const cacheKey = request + ':' + tileId;
      let pixels = evidencePixels.get(cacheKey);
      if (!pixels) {
        pixels = await tileBytes(op.roll,shape);
        evidencePixels.set(cacheKey,pixels);
      }
      if (!canvas || !canvas.isConnected) return;
      const marks = op.marks.filter(mark => mark.tile === tileId);
      paint(canvas,shape,pixels,marks);
      canvas.dataset.tile = tileId;
      canvas.dataset.ready = 'true';
      if (status) status.textContent = '图块 ' + tileId + ' 原始像素（' + shape.width + '×' + shape.height +
        '），黄圈为原操作的 ' + marks.length + ' 个标记范围；图块按需读取，不用于恢复回执。';
    } catch (error) {
      if (canvas?.isConnected) {
        canvas.dataset.ready = 'error';
        if (status) status.textContent = error.message;
      }
    }
  }

  async function confirmRequest(request) {
    const op = ledger.get(request);
    if (!op || isBusy(request,'confirm')) return;
    busy.add(request + ':confirm');
    ledger.patch(request,{checkCount:op.checkCount + 1});
    render();
    const started = performance.now();
    let outcome;
    try {
      const item = await api('/api/reviews/' + encodeURIComponent(operationId(op)));
      const evidenceMatch = item.roll === op.roll && marksKey(item.marks) === marksKey(op.marks);
      outcome = {kind:'found',item,evidenceMatch};
    } catch (error) {
      outcome = error?.status === 404
        ? {kind:'missing'}
        : {kind:'unreachable',message:normalizeError(error)};
    }
    const confirmMs = Math.round(performance.now() - started);
    const current = ledger.get(request);
    if (current) {
      const changes = resolveCheckOutcome(current,outcome);
      if (outcome.kind === 'found') {
        const item = outcome.item;
        changes.receipt = {id:item.id,roll:item.roll,revision:item.revision,state:item.state,marked:item.marks.length};
        changes.server = {
          state:item.state,revision:item.revision,
          decisionNote:item.decision?.note ?? null,checkedAt:Date.now(),
        };
        changes.evidenceMatch = outcome.evidenceMatch;
        deps.setStatus('已确认服务持久保存 ' + item.id + '（' +
          (SERVER_STATE_LABEL[item.state] ?? item.state) + '）');
      } else if (outcome.kind === 'missing') {
        deps.setStatus('服务尚未收到操作 ' + operationId(current) + '，可重发同一份');
      } else {
        deps.setStatus('暂时不能确认 ' + operationId(current) + '：' + outcome.message);
      }
      ledger.patch(request,{...changes,timing:{confirmMs}});
    }
    busy.delete(request + ':confirm');
    render();
  }

  async function submitOperation(request) {
    const op = ledger.get(request);
    if (!op) throw new Error('操作记录不存在');
    if (isBusy(request,'submit')) return ledger.get(request)?.receipt ?? null;
    busy.add(request + ':submit');
    submitDepth += 1;
    deps.redraw?.();
    ledger.patch(request,{phase:PHASE.SUBMITTING,lastError:null,checkError:null,sendCount:op.sendCount + 1});
    render();
    const started = performance.now();
    try {
      const receipt = await post('/api/submissions',{
        request:op.request,student:op.student,roll:op.roll,marks:op.marks,
      });
      const sendMs = Math.round(performance.now() - started);
      ledger.patch(request,{
        phase:PHASE.PERSISTED,lastError:null,
        receipt:{id:receipt.id,roll:receipt.roll,revision:receipt.revision,state:receipt.state,marked:receipt.marked},
        timing:{sendMs},
      });
      return receipt;
    } catch (error) {
      const current = ledger.get(request);
      if (error?.status === 409) {
        ledger.patch(request,{phase:PHASE.CONFLICT,lastError:error.message});
      } else if (error?.status && error.status >= 400 && error.status < 500) {
        ledger.patch(request,{phase:PHASE.REJECTED,lastError:error.message});
      } else {
        ledger.patch(request,{phase:PHASE.UNKNOWN,lastError:normalizeError(error)});
      }
      throw error;
    } finally {
      busy.delete(request + ':submit');
      submitDepth -= 1;
      deps.redraw?.();
      render();
    }
  }

  function createDraftFromMarks(student,marks) {
    const roll = deps.getRoll();
    const draft = ledger.createDraft({student,roll:roll.id,marks});
    deps.replaceMarks(cloneMarks(draft.marks));
    deps.setStudentValue(draft.student);
    deps.redraw();
    render();
    return draft;
  }

  function forkOperation(request) {
    const source = ledger.get(request);
    if (!source) return null;
    const draft = createDraftFromMarks(source.student,source.marks);
    deps.setStatus('已基于原操作 ' + shortId(source.request) + ' 创建新草稿（新编号 ' +
      shortId(draft.request) + '）；内容相似但与原提交分别记录。');
    return draft;
  }

  function newBlankDraft() {
    const student = (deps.getStudent() ?? '').trim() || 'student-demo';
    const draft = createDraftFromMarks(student,[]);
    deps.setStatus('已新建空白草稿（编号 ' + shortId(draft.request) + '）。');
    return draft;
  }

  // 工作台“提交复核”主按钮入口：始终提交当前草稿；若当前操作已尝试过且内容被改动，
  // 先分裂为新编号草稿，绝不让新内容借用旧操作编号。
  async function submitMain() {
    const roll = deps.getRoll();
    const student = (deps.getStudent() ?? '').trim();
    if (!/^[a-zA-Z0-9_-]{1,60}$/.test(student)) {
      throw new Error('学生编号须为 1–60 位字母、数字、下划线或连字符');
    }
    const marks = (deps.getMarks() ?? []).map(mark => ({
      tile:mark.tile,kind:mark.kind,x:Number(mark.x),y:Number(mark.y),
    }));
    let op = ledger.current();
    if (!op || op.roll !== roll.id) {
      op = ledger.createDraft({student,roll:roll.id,marks});
    } else if (op.phase === PHASE.DRAFT) {
      ledger.setStudent(op.request,student);
      ledger.syncMarks(op.request,marks);
    } else if (op.student === student && marksKey(op.marks) === marksKey(marks)) {
      // 同一操作的原样重试：服务幂等，安全。
    } else {
      op = ledger.createDraft({student,roll:roll.id,marks});
    }
    return submitOperation(op.request);
  }

  // 画布增删标记后调用：未发送的草稿就地同步；已发送/中断过的操作不可变，编辑即新草稿。
  function onMarksChanged() {
    const marks = deps.getMarks() ?? [];
    const op = ledger.current();
    if (!op) {
      ledger.createDraft({student:(deps.getStudent() ?? '').trim() || 'student-demo',
        roll:deps.getRoll().id,marks});
      render();
      return;
    }
    if (op.phase === PHASE.DRAFT) {
      ledger.syncMarks(op.request,marks);
      render();
    } else {
      const draft = createDraftFromMarks(op.student,marks);
      deps.setStatus('标记已改动：已创建新草稿 ' + shortId(draft.request) +
        '，原操作 ' + shortId(op.request) + ' 的标记范围原样保留。');
    }
  }

  function onStudentChanged() {
    const student = (deps.getStudent() ?? '').trim();
    const op = ledger.current();
    if (!op) {
      ledger.createDraft({student:student || 'student-demo',roll:deps.getRoll().id,marks:deps.getMarks() ?? []});
      render();
      return;
    }
    if (op.phase === PHASE.DRAFT) {
      ledger.setStudent(op.request,student);
      render();
    } else {
      const draft = createDraftFromMarks(student || op.student,op.marks);
      deps.setStatus('学生编号变更：已为新草稿分配新操作编号，原记录保持不变。');
    }
  }

  function noteTile(tileId) {
    ledger.setLastTile(tileId);
  }

  // 启动恢复：把台账中的当前草稿还原到画布与学生输入，并对所有历史操作做一次只读核实。
  function hydrate() {
    const current = ledger.current();
    let restoreTile = null;
    if (current) {
      deps.replaceMarks(cloneMarks(current.marks));
      deps.setStudentValue(current.student);
      const roll = deps.getRoll();
      const stored = ledger.data.lastTile;
      if (stored && roll.tiles.some(tile => tile.id === stored)) restoreTile = stored;
      else if (current.marks[0] && roll.tiles.some(tile => tile.id === current.marks[0].tile)) {
        restoreTile = current.marks[0].tile;
      }
      deps.setStatus('已恢复上次操作 ' + operationId(current) + ' 的 ' + current.marks.length +
        ' 个标记，正在确认服务状态…');
    }
    render();
    // 只核实“已经尝试发出”的操作；纯草稿从未提交，404 是正常状态。
    for (const op of ledger.list()) {
      if (op.phase !== PHASE.DRAFT) void confirmRequest(op.request);
    }
    window.addEventListener('online',() => {
      for (const op of ledger.list()) {
        if (op.phase !== PHASE.DRAFT) void confirmRequest(op.request);
      }
    });
    return {restoreTile, current:current ? operationId(current) : null};
  }

  panel.addEventListener('click',event => {
    const button = event.target.closest('button[data-action]');
    if (!button || !panel.contains(button)) return;
    const request = button.dataset.op;
    const op = ledger.get(request);
    if (!op) return;
    const action = button.dataset.action;
    if (action === 'confirm') void confirmRequest(request);
    else if (action === 'resend') void submitOperation(request).catch(() => {});
    else if (action === 'evidence') {
      if (evidenceOpen.has(request)) {
        evidenceOpen.delete(request);
        render();
      } else {
        evidenceOpen.add(request);
        render();
        const firstTile = op.marks.map(mark => mark.tile)
          .find((tile,index,all) => all.indexOf(tile) === index);
        if (firstTile) void loadEvidence(request,firstTile);
      }
    } else if (action === 'tile') {
      void loadEvidence(request,button.dataset.evidenceTile);
    } else if (action === 'fork') {
      forkOperation(request);
    }
  });

  render();
  return {panel,ledger,hydrate,submitMain,onMarksChanged,onStudentChanged,noteTile,forkOperation,isSubmitting};
}
