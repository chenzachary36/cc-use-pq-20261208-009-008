// 学生提交操作的本地台账：每个操作拥有稳定编号与冻结的标记快照。
// 台账只保存在浏览器本地（localStorage），用于刷新、退出浏览器或断网后恢复；
// 服务端以 student + request 为幂等键，因此同一操作的重复发送不会产生第二份作业。

export const LEDGER_KEY = 'loom.studio.ledger.v1';

export const PHASE = Object.freeze({
  DRAFT: 'draft',               // 新草稿，尚未发出
  SUBMITTING: 'submitting',     // 提交请求正在途中
  UNKNOWN: 'unknown',            // 已尝试，但服务是否持久化仍不能确认
  MISSING: 'missing',            // 服务明确返回 404：该操作尚未收到
  PERSISTED: 'persisted',        // 服务确认已持久保存（含教师复核状态）
  CONFLICT: 'conflict',          // 同一编号被用于不同内容，服务拒绝
  REJECTED: 'rejected',          // 服务以 4xx 拒绝（内容或编号无效）
});

// 面板上使用的中文状态文案，关键三态与任务表述保持一致。
export const PHASE_LABEL = Object.freeze({
  [PHASE.DRAFT]: '新草稿 · 尚未提交',
  [PHASE.SUBMITTING]: '正在发送…',
  [PHASE.UNKNOWN]: '仍不能确认 · 连接中断',
  [PHASE.MISSING]: '服务还未收到 · 可安全重发',
  [PHASE.PERSISTED]: '服务已持久保存',
  [PHASE.CONFLICT]: '编号冲突 · 请新建草稿',
  [PHASE.REJECTED]: '服务未接受 · 请修改后新建',
});

export const SERVER_STATE_LABEL = Object.freeze({
  submitted: '待复核',
  accepted: '教师已通过',
  'needs-work': '教师退回改进',
});

export function operationId(op) {
  return op.student + '.' + op.request;
}

export function newRequestId() {
  return globalThis.crypto.randomUUID();
}

export function marksKey(marks) {
  return JSON.stringify((marks ?? []).map(mark => [mark.tile, mark.kind, mark.x, mark.y]));
}

export function cloneMarks(marks) {
  return (marks ?? []).map(mark => ({tile:mark.tile, kind:mark.kind, x:mark.x, y:mark.y}));
}

const KINDS = new Set(['break', 'stain', 'knot']);
const IDENTITY = /^[a-zA-Z0-9_-]{1,60}$/;

function sanitizeMark(mark) {
  if (!mark || typeof mark !== 'object') return null;
  if (typeof mark.tile !== 'string' || !IDENTITY.test(mark.tile) ||
      !KINDS.has(mark.kind) ||
      !Number.isInteger(mark.x) || mark.x < 0 || mark.x > 4096 ||
      !Number.isInteger(mark.y) || mark.y < 0 || mark.y > 4096) {
    return null;
  }
  return {tile:mark.tile, kind:mark.kind, x:mark.x, y:mark.y};
}

function sanitizeOp(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.request !== 'string' || !IDENTITY.test(raw.request) ||
      typeof raw.student !== 'string' || !IDENTITY.test(raw.student) ||
      typeof raw.roll !== 'string' || !/^[a-z0-9-]{1,60}$/.test(raw.roll)) {
    return null;
  }
  const marks = Array.isArray(raw.marks)
    ? raw.marks.slice(0,120).map(sanitizeMark).filter(Boolean)
    : [];
  const known = new Set(Object.values(PHASE));
  // 页面在请求途中退出时，落盘的 submitting 永远不能被当作“已确认”，
  // 重新打开后一律回到 unknown，由只读查询向服务核实。
  let phase = known.has(raw.phase) ? raw.phase : PHASE.UNKNOWN;
  if (phase === PHASE.SUBMITTING) phase = PHASE.UNKNOWN;
  const op = {
    request:raw.request,
    student:raw.student,
    roll:raw.roll,
    marks,
    createdAt:Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    updatedAt:Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    phase,
    sendCount:Number.isInteger(raw.sendCount) && raw.sendCount >= 0 ? raw.sendCount : 0,
    checkCount:Number.isInteger(raw.checkCount) && raw.checkCount >= 0 ? raw.checkCount : 0,
    receipt:null,
    server:null,
    lastError:typeof raw.lastError === 'string' ? raw.lastError.slice(0,300) : null,
    checkError:typeof raw.checkError === 'string' ? raw.checkError.slice(0,300) : null,
    timing:raw.timing && typeof raw.timing === 'object' ? {...raw.timing} : {},
  };
  if (raw.receipt && typeof raw.receipt === 'object' && typeof raw.receipt.id === 'string') {
    op.receipt = {
      id:String(raw.receipt.id).slice(0,160),
      roll:String(raw.receipt.roll ?? op.roll),
      revision:Number.isInteger(raw.receipt.revision) ? raw.receipt.revision : 1,
      state:['submitted','accepted','needs-work'].includes(raw.receipt.state) ? raw.receipt.state : 'submitted',
      marked:Number.isInteger(raw.receipt.marked) ? raw.receipt.marked : op.marks.length,
    };
  }
  if (raw.server && typeof raw.server === 'object' &&
      ['submitted','accepted','needs-work'].includes(raw.server.state)) {
    op.server = {
      state:raw.server.state,
      revision:Number.isInteger(raw.server.revision) ? raw.server.revision : 1,
      decisionNote:typeof raw.server.decisionNote === 'string' ? raw.server.decisionNote.slice(0,240) : null,
      checkedAt:Number.isFinite(raw.server.checkedAt) ? raw.server.checkedAt : Date.now(),
    };
  }
  return op;
}

export function normalizeLedger(parsed) {
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 ||
      !parsed.ops || typeof parsed.ops !== 'object' || Array.isArray(parsed.ops)) {
    return createLedger();
  }
  const ops = {};
  for (const [key,raw] of Object.entries(parsed.ops)) {
    const op = sanitizeOp(raw);
    if (op && key === op.request) ops[op.request] = op;
  }
  const current = typeof parsed.current === 'string' && ops[parsed.current]
    ? parsed.current : (Object.keys(ops).at(-1) ?? null);
  return {
    version:1,
    current,
    lastTile:typeof parsed.lastTile === 'string' ? parsed.lastTile : null,
    ops,
  };
}

export function createLedger() {
  return {version:1, current:null, lastTile:null, ops:{}};
}

export class MemoryStorage {
  constructor() { this.map = new Map(); }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key,value) { this.map.set(key,String(value)); }
  removeItem(key) { this.map.delete(key); }
}

export function defaultStorage() {
  try {
    if (typeof globalThis.localStorage !== 'undefined') return globalThis.localStorage;
  } catch {
    // 某些受限环境访问 localStorage 会抛异常，退化为内存存储（本页内仍可恢复）。
  }
  return new MemoryStorage();
}

export class LedgerStore {
  constructor(storage = defaultStorage(), key = LEDGER_KEY) {
    this.storage = storage;
    this.key = key;
    this.data = this.#read();
  }

  #read() {
    try {
      const text = this.storage.getItem(this.key);
      if (!text) return createLedger();
      return normalizeLedger(JSON.parse(text));
    } catch {
      return createLedger();
    }
  }

  save() {
    try {
      this.storage.setItem(this.key, JSON.stringify(this.data));
      return true;
    } catch {
      return false;
    }
  }

  list() {
    return Object.values(this.data.ops).sort((a,b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
  }

  get(request) {
    return this.data.ops[request] ?? null;
  }

  current() {
    return this.data.current ? this.data.ops[this.data.current] ?? null : null;
  }

  currentId() {
    return this.data.current;
  }

  setLastTile(tileId) {
    this.data.lastTile = typeof tileId === 'string' ? tileId : null;
    this.save();
  }

  createDraft({student, roll, marks = []}) {
    const request = newRequestId();
    const now = Date.now();
    const op = {
      request,
      student,
      roll,
      marks:cloneMarks(marks),
      createdAt:now,
      updatedAt:now,
      phase:PHASE.DRAFT,
      sendCount:0,
      checkCount:0,
      receipt:null,
      server:null,
      lastError:null,
      checkError:null,
      timing:{},
    };
    this.data.ops[request] = op;
    this.data.current = request;
    this.save();
    return op;
  }

  syncMarks(request, marks) {
    const op = this.get(request);
    if (!op) return null;
    op.marks = cloneMarks(marks);
    op.updatedAt = Date.now();
    this.save();
    return op;
  }

  setStudent(request, student) {
    const op = this.get(request);
    if (!op) return null;
    op.student = student;
    op.updatedAt = Date.now();
    this.save();
    return op;
  }

  patch(request, changes) {
    const op = this.get(request);
    if (!op) return null;
    const {timing, ...rest} = changes;
    Object.assign(op, rest);
    if (timing) op.timing = {...op.timing, ...timing};
    op.updatedAt = Date.now();
    this.save();
    return op;
  }
}

// 只读核实后的状态归并：404 是“明确未收到”；网络类失败在已有持久回执时
// 不抹掉已确认事实，只记录本次刷新失败。
export function resolveCheckOutcome(op, outcome) {
  if (outcome.kind === 'found') {
    return {phase:PHASE.PERSISTED, checkError:null};
  }
  if (outcome.kind === 'missing') {
    return {phase:PHASE.MISSING, checkError:null};
  }
  if (op.phase === PHASE.PERSISTED && op.receipt) {
    return {phase:PHASE.PERSISTED, checkError:outcome.message};
  }
  return {phase:PHASE.UNKNOWN, lastError:outcome.message, checkError:outcome.message};
}
