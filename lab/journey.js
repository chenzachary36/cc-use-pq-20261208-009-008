import {chromium} from 'playwright-core';
import {access} from 'node:fs/promises';
import {startMill} from '../mill/server.js';
import {analyzePixels} from '../workbench/tools/histogram.js';
import {renderTile} from '../mill/pattern.js';
import {observe,browserEntries,parseTimeline} from './trace.js';

const executable = '/ms-playwright/chromium-1194/chrome-linux/chrome';
export const CHROMIUM_EXECUTABLE = executable;

export async function launch() {
  await access(executable);
  return chromium.launch({executablePath:executable,headless:true,
    args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking'],timeout:15000});
}

function check(actual,expected,info) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(info + '：' + JSON.stringify(actual) + ' != ' + JSON.stringify(expected));
  }
}

async function newStudio(context,source,workload,station,errors) {
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror',error => errors.push(error.message));
  page.on('requestfailed',request => errors.push(request.url() + ' ' + request.failure()?.errorText));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  await cdp.send('Network.emulateNetworkConditions',{
    offline:false,latency:workload.latency,
    downloadThroughput:workload.throughput * 125,uploadThroughput:workload.throughput * 125,
  });
  await cdp.send('Emulation.setCPUThrottlingRate',{rate:workload.cpu});
  await page.addInitScript(observe);
  const response = await page.goto(source.url + station,{waitUntil:'domcontentloaded'});
  check(await response.headerValue('x-loom-build'),source.manifest.id,'构建身份');
  await page.waitForFunction(() => document.body.dataset.ready === 'true');
  check(await page.locator('#tiles button').count(),source.roll.tiles.length,'图块目录');
  return page;
}

async function runStep(page,segments,step,run) {
  const begin = await page.evaluate(() => performance.now());
  const result = await run();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const end = await page.evaluate(() => performance.now());
  segments.push({step,begin,end});
  return result;
}

async function canvasCenter(page) {
  return page.locator('#swatch').evaluate(canvas => {
    const pixel = canvas.getContext('2d').getImageData(
      Math.floor(canvas.width / 2),Math.floor(canvas.height / 2),1,1).data;
    return [canvas.width,canvas.height,pixel[0],pixel[1],pixel[2],pixel[3]];
  });
}

async function inspect(page,tile,roll) {
  await page.locator('[data-tile="' + tile.id + '"]').first().click();
  await page.waitForFunction(id => {
    const canvas = document.querySelector('#swatch');
    return canvas.dataset.tile === id && canvas.dataset.ready === 'true';
  },tile.id);
  const value = renderTile(roll,tile.id)[Math.floor(tile.height / 2) * tile.width + Math.floor(tile.width / 2)];
  check(await canvasCenter(page),[tile.width,tile.height,value,value,value,255],'实际可见图块像素');
  const swatch = page.locator('#swatch');
  await swatch.scrollIntoViewIfNeeded();
  await swatch.click({position:{x:36,y:32}});
  check(await page.locator('#mark-count').getAttribute('data-amount'),'1','实际标记数量');
  return {tile:tile.id,center:value};
}

async function analyze(page,tile,roll) {
  await page.locator('#analysis-open').click();
  await page.waitForFunction(() => document.querySelector('#analysis-result')?.dataset.ready === 'true');
  const expected = analyzePixels(renderTile(roll,tile.id),tile.width,tile.height,45).flagged;
  check(Number(await page.locator('#analysis-result').getAttribute('data-flagged')),expected,'后台分析');
  check(await page.locator('.histogram span').count(),16,'直方图区间');
  return expected;
}

async function submit(page,source,tile) {
  await page.locator('#submit').click();
  await page.waitForFunction(() => Boolean(document.querySelector('#status').dataset.receipt));
  const id = await page.locator('#status').getAttribute('data-receipt');
  const record = source.records.get(id);
  check(record.state,'submitted','已保存学生提交');
  check(record.marks.length,1,'保存标记');
  check(record.marks[0].tile,tile.id,'保存图块身份');
  return {id,mark:record.marks[0]};
}

async function review(page,source,id,tile) {
  await page.locator('#review-open').click();
  await page.locator('[data-review]').click();
  await page.waitForFunction(id => document.querySelector('#review-detail')?.dataset.record === id,id);
  await page.locator('[data-preview="' + tile.id + '"]').click();
  await page.waitForFunction(id => document.querySelector('#review-canvas')?.dataset.tile === id,tile.id);
  await page.locator('#teacher-note').fill('样本复核完成');
  await page.locator('#decision-accepted').click();
  await page.locator('#review-list [data-state="accepted"]').waitFor();
  const record = source.records.get(id);
  check(record.revision,2,'复核后版本');
  check(record.decision.note,'样本复核完成','复核备注');
  return record.state;
}

async function capture(page,source,segments) {
  const raw = await page.evaluate(browserEntries);
  return parseTimeline(raw,source.url,source.manifest,segments);
}

export async function runJourney(browser,folder,workload,sequence) {
  const source = await startMill(folder,workload);
  let context;
  try {
    context = await browser.newContext({
      viewport:{width:workload.width,height:workload.height},serviceWorkers:'block',
    });
    await context.route('**/*',route => new URL(route.request().url()).origin === source.url ?
      route.continue() : route.abort());
    const errors = [];
    const page = await newStudio(context,source,workload,
      workload.actions.includes('review') ? '/review' : '/',errors);
    const ready = await page.evaluate(() => performance.getEntriesByName('studio-ready')[0].startTime);
    const segments = [{step:'home',begin:0,end:ready}];
    const tile = source.roll.tiles[workload.tile - 1];
    const observed = {roll:source.roll.id};
    let submission;
    for (const action of workload.actions) {
      if (action === 'inspect') {
        observed.inspect = await runStep(page,segments,'inspect',() => inspect(page,tile,source.roll));
      } else if (action === 'analyze') {
        observed.flagged = await runStep(page,segments,'analysis',() => analyze(page,tile,source.roll));
      } else if (action === 'submit') {
        submission = await runStep(page,segments,'submit',() => submit(page,source,tile));
        observed.mark = submission.mark;
      } else if (action === 'review') {
        observed.review = await runStep(page,segments,'teacher',() => review(page,source,submission.id,tile));
      }
    }
    const timeline = await capture(page,source,segments);
    if (errors.length) throw new Error('浏览器异常 ' + errors.join(' / '));
    const http = source.requests.map(({path,method,status,bytes,elapsed}) => ({path,method,status,bytes,elapsed}));
    return {
      build:source.manifest.id,mode:source.manifest.mode,workload:workload.name,sequence,
      browser:browser.version(),observed,timeline,http,
      workerBytes:http.filter(item => item.path === '/' + source.manifest.worker)
        .reduce((sum,item) => sum + item.bytes,0),
    };
  } finally {
    try {
      if (context) await context.close();
    } finally {
      await source.close();
    }
  }
}
