import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {compile,inspectManifest,releaseSize} from './publish.js';
import {launch,runJourney} from './journey.js';
import {validatePlan} from './workloads.js';
import {verifyBoundaries,totals} from './trace.js';

export const limits = Object.freeze({
  // 断连恢复台账与三态确认面板进入首屏脚本；按实测发布物保留约 7% 余量。
  initialGzip:14000,allScriptGzip:16000,homeMs:5000,homeBytes:205000,
  inspectMs:5000,analysisMs:3000,submitMs:4000,teacherMs:7000,blocking:600,workerBytes:9000,
});

function budgets(input={}) {
  const merged = {...limits,...input};
  for (const [key,value] of Object.entries(merged)) {
    if (!Object.hasOwn(limits,key) || !Number.isFinite(value) || value < 0) {
      throw new Error('预算数值无效 ' + key);
    }
  }
  return merged;
}

export function distribution(values) {
  if (!values.length || values.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('缺少有效样本');
  }
  const ordered = [...values].sort((a,b) => a-b);
  return {count:ordered.length,minimum:ordered[0],
    median:ordered[Math.ceil(ordered.length * .5) - 1],
    p90:ordered[Math.ceil(ordered.length * .9) - 1],maximum:ordered.at(-1)};
}

function gate(metric,value,limit) {
  return {metric,value,limit,passed:value <= limit};
}

export function evaluate(manifest,plan,samples,input) {
  const bound = budgets(input);
  const build = releaseSize(manifest);
  const checks = ['initialGzip','allScriptGzip'].map(key => gate(key,build[key],bound[key]));
  if (samples.some(item => item.build !== build.id || item.mode !== build.mode ||
    !plan.some(work => work.name === item.workload))) throw new Error('样本对应错误');
  const scenarios = plan.map(work => {
    const entries = samples.filter(item => item.workload === work.name);
    const ids = new Set(entries.map(item => item.sequence));
    const browsers = new Set(entries.map(item => item.browser));
    if (ids.size !== work.samples || ids.size !== entries.length ||
        [...ids].some(id => !Number.isInteger(id) || id < 1 || id > work.samples) ||
        browsers.size !== 1) throw new Error('样本不完整、重复或浏览器版本不一致');
    const expected = ['home',...work.actions.map(action => ({analyze:'analysis',review:'teacher'}[action] ?? action))];
    for (const item of entries) {
      if (!isDeepStrictEqual(item.timeline.segments.map(segment => segment.step),expected)) {
        throw new Error('样本的实际轨迹不符');
      }
      verifyBoundaries(item,manifest,work.actions);
    }
    const totalsPerSample = entries.map(totals);
    const metrics = Object.fromEntries(Object.keys(totalsPerSample[0]).map(key => [
      key,distribution(totalsPerSample.map(value => value[key])),
    ]));
    const gates = Object.keys(metrics).filter(key => Object.hasOwn(bound,key))
      .map(key => gate(key,metrics[key].p90,bound[key]));
    return {work,browser:[...browsers][0],metrics,gates,passed:gates.every(item => item.passed)};
  });
  return {build,checks,scenarios,budgets:bound,passed:checks.every(item => item.passed) &&
    scenarios.every(item => item.passed)};
}

export function compare(left,right,leftData,rightData) {
  if (left.scenarios.length !== right.scenarios.length || leftData.length !== rightData.length) {
    throw new Error('比较工况数量不匹配');
  }
  const deltas = left.scenarios.map((item,index) => {
    const other = right.scenarios[index];
    if (!isDeepStrictEqual(item.work,other.work) || item.browser !== other.browser) {
      throw new Error('比较的工作负载或浏览器发生变化');
    }
    for (const sample of leftData.filter(sample => sample.workload === item.work.name)) {
      const match = rightData.find(other => other.workload === sample.workload && other.sequence === sample.sequence);
      if (!match || !isDeepStrictEqual(sample.observed,match.observed)) throw new Error('两种构建操作结果不一致');
    }
    return {workload:item.work.name,changes:Object.fromEntries(Object.keys(item.metrics)
      .map(key => [key,other.metrics[key].p90 - item.metrics[key].p90]))};
  });
  return {left:left.build.id,right:right.build.id,deltas,
    initialGzipDelta:right.build.initialGzip - left.build.initialGzip};
}

export function summarize(report) {
  const lines = ['布面质检实训台发布验收',report.passed ? '预算通过' : '预算超限'];
  for (const result of report.results) {
    lines.push('',result.build.mode + ' ' + result.build.id);
    const line = row => '  ' + (row.passed ? 'PASS ' : 'FAIL ') + row.metric + ' ' + row.value.toFixed(2) + ' / ' + row.limit;
    for (const row of result.checks) lines.push(line(row));
    for (const scenario of result.scenarios) {
      lines.push(scenario.work.name + ' Chromium ' + scenario.browser);
      for (const row of scenario.gates) lines.push(line(row));
    }
  }
  if (report.comparison) {
    lines.push('', '首屏 gzip 候选减基线 ' + report.comparison.initialGzipDelta + ' 字节');
    for (const group of report.comparison.deltas) {
      lines.push(group.workload);
      for (const [metric,delta] of Object.entries(group.changes)) lines.push('  ' + metric + ' ' + delta.toFixed(2));
    }
  }
  return lines.join('\n') + '\n';
}

export function verifyReport(report) {
  if (!report || report.schema !== 1 || !Array.isArray(report.results) || !Array.isArray(report.evidence) ||
      report.results.length < 1 || report.results.length > 2 || report.results.length !== report.evidence.length) {
    throw new Error('报告结构无效');
  }
  const results = report.evidence.map((item,index) => {
    const manifest = inspectManifest(item.manifest);
    const old = report.results[index];
    const plan = validatePlan(old.scenarios.map(scenario => scenario.work));
    const actual = evaluate(manifest,plan,item.samples,old.budgets);
    if (!isDeepStrictEqual(old,actual)) throw new Error('原始观测与预算结果不符');
    return actual;
  });
  const relation = results.length === 2 ? compare(results[0],results[1],report.evidence[0].samples,report.evidence[1].samples) : null;
  if (!isDeepStrictEqual(relation,report.comparison) || report.passed !== results.every(result => result.passed)) {
    throw new Error('报告整体结论不一致');
  }
  return results;
}

async function save(directory,report) {
  await fs.mkdir(directory,{recursive:true});
  const temp = await fs.mkdtemp(path.join(directory,'.report-'));
  const final = path.join(directory,randomUUID());
  try {
    await fs.writeFile(path.join(temp,'report.json'),JSON.stringify(report,null,2) + '\n');
    await fs.writeFile(path.join(temp,'summary.txt'),summarize(report));
    await fs.rename(temp,final);
    return final;
  } finally {
    await fs.rm(temp,{recursive:true,force:true});
  }
}

export async function audit({workloads,limits,modes=['inline','modular'],output}) {
  const plan = validatePlan(workloads);
  if (!Array.isArray(modes) || !modes.length || modes.some(mode => !['inline','modular'].includes(mode)) ||
      new Set(modes).size !== modes.length) throw new Error('构建模式序列无效');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(),'loom-audit-'));
  let browser;
  try {
    const releases = [];
    for (const mode of modes) {
      const dir = path.join(folder,mode);
      releases.push({dir,manifest:await compile(dir,mode),samples:[]});
    }
    browser = await launch();
    for (const workload of plan) {
      for (let sequence = 1; sequence <= workload.samples; sequence++) {
        for (const release of releases) {
          release.samples.push(await runJourney(browser,release.dir,workload,sequence));
        }
      }
    }
    const results = releases.map(item => evaluate(item.manifest,plan,item.samples,limits));
    const evidence = releases.map(({manifest,samples}) => ({manifest,samples}));
    const comparison = results.length === 2 ? compare(results[0],results[1],evidence[0].samples,evidence[1].samples) : null;
    const report = {schema:1,createdAt:new Date().toISOString(),results,evidence,comparison,
      passed:results.every(item => item.passed)};
    verifyReport(report);
    return {report,directory:await save(output,report)};
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await fs.rm(folder,{recursive:true,force:true});
    }
  }
}
