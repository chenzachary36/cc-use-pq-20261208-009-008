import {walkAssets} from './publish.js';

function nonnegative(value,label) {
  if (!Number.isFinite(value) || value < 0) throw new Error('无效浏览观测 ' + label);
  return value;
}

export function observe() {
  performance.setResourceTimingBufferSize(2000);
  window.loomTasks = [];
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      window.loomTasks.push({at:entry.startTime,duration:entry.duration});
    }
  }).observe({type:'longtask',buffered:true});
}

export function browserEntries() {
  return {
    tasks:window.loomTasks,
    resources:performance.getEntriesByType('resource').map(entry => ({
      url:entry.name,at:entry.startTime,elapsed:entry.duration,bytes:entry.transferSize,
      decoded:entry.decodedBodySize,encoded:entry.encodedBodySize,initiator:entry.initiatorType,
    })),
    navigation:performance.getEntriesByType('navigation')[0].transferSize,
    marks:performance.getEntriesByType('mark').map(entry => ({name:entry.name,at:entry.startTime})),
  };
}

function tag(segments,at) {
  const row = segments.find(item => at>=item.begin && at<=item.end);
  return row?.step ?? 'idle';
}

export function parseTimeline(raw,origin,manifest,segments) {
  let last = 0;
  for (const segment of segments) {
    if (nonnegative(segment.begin,'begin') < last ||
        nonnegative(segment.end,'end') < segment.begin) {
      throw new Error('用户操作阶段重叠');
    }
    last = segment.end;
  }
  const resources = raw.resources.map(item => {
    const url = new URL(item.url);
    if (url.origin !== origin) throw new Error('发现非本地实验资源');
    const name = url.pathname.slice(1);
    const at = nonnegative(item.at,'resource.at');
    const decoded = nonnegative(item.decoded,'resource.decoded');
    const info = manifest.assets[name];
    if (info && decoded !== info.bytes) throw new Error('实际脚本尺寸与发布物不符');
    // Chromium can expose a Worker bootstrap entry with an inconsistent duration.
    // Preserve the raw reading and use the matching HTTP response for Worker bytes.
    const worker = name === manifest.worker;
    const invalidWorkerDuration = worker && Number.isFinite(item.elapsed) && item.elapsed < 0;
    return {
      name,at,step:tag(segments,at),worker,
      elapsed:invalidWorkerDuration ? null : nonnegative(item.elapsed,'resource.elapsed ' + name),
      rawElapsed:item.elapsed,
      bytes:nonnegative(item.bytes,'resource.bytes'),decoded,
      encoded:nonnegative(item.encoded,'resource.encoded'),initiator:item.initiator,
    };
  });
  const tasks = raw.tasks.map(item => {
    const at = nonnegative(item.at,'task.at');
    const duration = nonnegative(item.duration,'task.duration');
    return {step:tag(segments,at),at,duration,blocking:Math.max(0,duration-50)};
  });
  return {
    resources,tasks,marks:raw.marks,
    navigation:nonnegative(raw.navigation,'navigation'),
    segments:segments.map(item => ({...item,elapsed:item.end - item.begin})),
  };
}

function freshAssets(manifest,entry,loaded) {
  return [...walkAssets(manifest,entry)].filter(name => !loaded.has(name));
}

export function verifyBoundaries(sample,manifest,actions) {
  const loaded = new Set();
  for (const time of sample.timeline.segments) {
    const scripts = new Set(sample.timeline.resources
      .filter(r => r.step === time.step && r.name.endsWith('.js') && r.name !== manifest.worker)
      .map(r => r.name).filter(name => !loaded.has(name)));
    const entry = {home:manifest.shell,analysis:manifest.features.analysis,teacher:manifest.features.review}[time.step];
    const expected = entry ? freshAssets(manifest,entry,loaded) : [];
    if (expected.length !== scripts.size || expected.some(name => !scripts.has(name))) {
      throw new Error('脚本加载不符合阶段 ' + time.step + '：' + [...scripts].join(','));
    }
    for (const name of scripts) loaded.add(name);
  }
  const workers = sample.http.filter(row => row.path === '/' + manifest.worker);
  if (workers.length !== Number(actions.includes('analyze')) ||
      (workers.length && workers[0].status !== 200)) {
    throw new Error('Worker 请求与分析操作不符');
  }
  if (sample.http.some(row => ![200,204].includes(row.status))) throw new Error('存在未成功请求');
  const analysisRequests = sample.timeline.resources.filter(row => row.name.startsWith('js/') && row.step === 'idle');
  if (analysisRequests.length) throw new Error('空闲阶段出现脚本传输');
  const tileRequests = sample.http.filter(row => row.path.startsWith('/tiles/'));
  if (!tileRequests.length || tileRequests.some(row => row.bytes <= 0)) throw new Error('未观察到实际图块');
}

export function totals(sample) {
  const total = {};
  for (const item of sample.timeline.segments) {
    total[item.step + 'Ms'] = item.elapsed;
    total[item.step + 'Bytes'] = sample.timeline.resources.filter(row => row.step === item.step && !row.worker)
      .reduce((sum,row) => sum + row.bytes,0);
  }
  total.homeBytes += sample.timeline.navigation;
  total.blocking = sample.timeline.tasks.reduce((sum,item) => sum + item.blocking,0);
  total.workerBytes = sample.workerBytes;
  return total;
}
