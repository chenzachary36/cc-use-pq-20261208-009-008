import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,unlink} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {canonicalMarks,summarizeEvidence} from './pattern.js';

export class RecordProblem extends Error {
  constructor(status,message) {
    super(message);
    this.status = status;
  }
}

function identity(value,field) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,60}$/.test(value)) {
    throw new RecordProblem(400,field + ' 无效');
  }
  return value;
}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function commitFile(filename,data) {
  const temporary = filename + '.' + randomUUID();
  return (async () => {
    try {
      await writeFile(temporary,JSON.stringify(data) + '\n',{flag:'wx'});
      await rename(temporary,filename);
    } finally {
      await unlink(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  })();
}

function verifyStored(item,roll) {
  if (!item || typeof item.id !== 'string' || typeof item.student !== 'string' ||
      !item.id.startsWith(item.student + '.') || item.roll !== roll.id ||
      !['submitted','accepted','needs-work'].includes(item.state)) {
    throw new Error('提交文件包含无效条目');
  }
  identity(item.student,'学生编号');
  identity(item.id.slice(item.student.length + 1),'请求编号');
  const marks = canonicalMarks(roll,item.marks);
  const accuracy = summarizeEvidence(roll,marks);
  if (fingerprint(marks) !== item.content ||
      Object.keys(accuracy).some(key => accuracy[key] !== item.accuracy?.[key])) {
    throw new Error('留存提交与标记不一致');
  }
  if (item.state === 'submitted') {
    if (item.revision !== 1 || item.decision !== null) throw new Error('待复核记录无效');
  } else if (item.revision !== 2 || typeof item.decision?.note !== 'string' ||
      item.decision.note.length > 240 || (item.state === 'needs-work' && !item.decision.note.trim())) {
    throw new Error('复核记录无效');
  }
}

export async function openRecords(directory,roll) {
  const records = new Map();
  let chain = Promise.resolve();
  const filename = directory ? path.join(directory,'reviews.json') : null;
  if (filename) {
    await mkdir(directory,{recursive:true});
    try {
      const stored = JSON.parse(await readFile(filename,'utf8'));
      if (stored.schema !== 1 || stored.roll !== roll.id || !Array.isArray(stored.records)) {
        throw new Error('提交文件与练习版本不匹配');
      }
      for (const item of stored.records) {
        verifyStored(item,roll);
        if (records.has(item.id)) throw new Error('提交文件包含重复条目');
        records.set(item.id,item);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  function transact(operation) {
    const result = chain.then(async () => {
      const next = new Map(records);
      const item = operation(next);
      if (filename) {
        await commitFile(filename,{schema:1,roll:roll.id,records:[...next.values()]});
      }
      records.clear();
      for (const [id,record] of next) records.set(id,record);
      return structuredClone(item);
    });
    chain = result.then(() => {},() => {});
    return result;
  }
  return {
    submit(input) {
      const student = identity(input.student,'学生编号');
      const request = identity(input.request,'请求编号');
      if (input.roll !== roll.id) throw new RecordProblem(409,'练习版本已改变');
      const marks = canonicalMarks(roll,input.marks);
      const id = student + '.' + request;
      const content = fingerprint(marks);
      return transact(next => {
        const existing = next.get(id);
        if (existing) {
          if (existing.content !== content) throw new RecordProblem(409,'请求编号已用于不同标记');
          return existing;
        }
        const item = {
          id,student,roll:roll.id,revision:1,state:'submitted',marks,content,
          accuracy:summarizeEvidence(roll,marks),decision:null,
        };
        next.set(id,item);
        return item;
      });
    },
    review(id,input) {
      const {revision,decision} = input;
      const note = String(input.note ?? '').trim();
      if (!Number.isInteger(revision) || !['accepted','needs-work'].includes(decision) ||
          note.length > 240 || (decision === 'needs-work' && !note)) {
        throw new RecordProblem(400,'复核内容无效');
      }
      return transact(next => {
        const previous = next.get(id);
        if (!previous) throw new RecordProblem(404,'找不到提交');
        if (previous.revision !== revision || previous.state !== 'submitted') {
          throw new RecordProblem(409,'已复核，请更新列表');
        }
        const item = {...previous, revision:revision + 1,state:decision,decision:{note}};
        next.set(id,item);
        return item;
      });
    },
    list(state) {
      if (state && !['submitted','accepted','needs-work'].includes(state)) {
        throw new RecordProblem(400,'未知复核状态');
      }
      return [...records.values()]
        .filter(item => !state || item.state === state)
        .map(({id,student,state,revision,roll,accuracy}) =>
          ({id,student,state,revision,roll,marked:accuracy.marked}),
        );
    },
    get(id) {
      const entry = records.get(id);
      if (!entry) throw new RecordProblem(404,'找不到提交');
      return structuredClone(entry);
    },
  };
}

export function receipt(record) {
  return {
    id:record.id, roll:record.roll, revision:record.revision,
    state:record.state, marked:record.marks.length,
  };
}
