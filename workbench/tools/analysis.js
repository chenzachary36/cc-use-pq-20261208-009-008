import {element,control} from '../view.js';

let worker;
let serial = 0;
const pending = new Map();

function completeAll(error) {
  for (const request of pending.values()) request.reject(error);
  pending.clear();
}

function connect(workerUrl) {
  if (worker) return worker;
  const current = new Worker(workerUrl,{type:'module',name:'loom-analysis'});
  worker = current;
  current.onmessage = event => {
    const {id,result,error} = event.data;
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(new Error(error));
    else request.resolve(result);
  };
  current.onerror = () => {
    current.terminate();
    if (worker === current) worker = undefined;
    completeAll(new Error('分析工具意外退出'));
  };
  return current;
}

function measure(workerUrl,shape,pixels,threshold) {
  const connection = connect(workerUrl);
  const id = ++serial;
  const buffer = pixels.slice().buffer;
  return new Promise((resolve,reject) => {
    pending.set(id,{resolve,reject});
    try {
      connection.postMessage({id,buffer,width:shape.width,height:shape.height,threshold},[buffer]);
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

function draw(result,target) {
  const bars = element('div','',{class:'histogram','aria-label':'灰度分布'});
  const largest = Math.max(...result.histogram);
  for (const count of result.histogram) {
    const bar = element('span','',{title:String(count)});
    bar.style.height = (8 + 72 * count / largest) + 'px';
    bars.append(bar);
  }
  const middle = element('p','平均灰度 ' + result.mean + '，异常亮度像素 ' + result.flagged);
  const bands = element('ul','',{id:'analysis-bands'});
  for (const row of result.rows.filter(row => row.extreme > 0)) {
    bands.append(element('li',row.start + '–' + row.end + ' 行，' + row.extreme + ' 个偏差像素'));
  }
  target.replaceChildren(middle,bars,bands);
  target.dataset.flagged = String(result.flagged);
}

export function mountAnalysis(container,workerUrl,tile,pixels) {
  const threshold = element('input','',{id:'threshold',type:'number',value:45,min:1,max:110});
  const label = element('label','亮度偏差阈值 ');
  label.append(threshold);
  const run = control('重新计算','run-analysis');
  const target = element('div','',{id:'analysis-result',role:'status'});
  container.replaceChildren(label,run,target);
  async function refresh() {
    run.disabled = true;
    target.dataset.ready = 'false';
    performance.mark('analysis-compute-start');
    try {
      const result = await measure(workerUrl,tile,pixels,Number(threshold.value));
      draw(result,target);
      target.dataset.ready = 'true';
      performance.mark('analysis-compute-end');
    } catch (error) {
      target.textContent = error.message;
      target.dataset.ready = 'error';
    } finally {
      run.disabled = false;
    }
  }
  run.addEventListener('click',refresh);
  void refresh();
}
