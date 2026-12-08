import {makeRoll} from '../mill/pattern.js';

function range(value,min,max,key,integer=true) {
  if (!Number.isFinite(value) || value < min || value > max ||
      (integer && !Number.isInteger(value))) {
    throw new Error('工况超界 ' + key);
  }
  return value;
}

export function workload(raw) {
  if (!raw || !/^[a-z][a-z0-9-]{0,39}$/.test(raw.name)) throw new Error('需要工况编号');
  const actions = raw.actions ?? ['inspect'];
  if (!Array.isArray(actions) || actions[0] !== 'inspect' ||
      actions.some(item => !['inspect','analyze','submit','review'].includes(item)) ||
      new Set(actions).size !== actions.length ||
      (actions.includes('review') && (!actions.includes('submit') || actions.at(-1) !== 'review'))) {
    throw new Error('无效操作轨迹');
  }
  const roll = makeRoll({version:raw.version,count:raw.count});
  return {
    name:raw.name,actions:[...actions],version:roll.version,count:roll.tiles.length,
    tile:range(raw.tile ?? 2,1,roll.tiles.length,'tile'),
    latency:range(raw.latency ?? 20,0,1500,'latency'),
    throughput:range(raw.throughput ?? 20000,128,100000,'throughput'),
    cpu:range(raw.cpu ?? 1,1,8,'cpu',false),
    width:range(raw.width ?? 1000,320,1920,'width'),
    height:range(raw.height ?? 800,400,1440,'height'),
    tileDelay:range(raw.tileDelay ?? 0,0,2500,'tileDelay'),
    samples:range(raw.samples ?? 1,1,5,'samples'),
  };
}

export function validatePlan(items) {
  if (!Array.isArray(items) || !items.length || items.length > 10) throw new Error('工况数量无效');
  const list = items.map(workload);
  if (new Set(list.map(item => item.name)).size !== list.length) throw new Error('重复工况编号');
  return list;
}

export const standardPlan = [
  {name:'manual-mobile',actions:['inspect','submit'],version:'twill',width:390,height:740,cpu:3,throughput:2200,latency:65},
  {name:'assisted-review',actions:['inspect','analyze','submit','review'],version:'plain',tile:2,count:16},
  {name:'clean-check',actions:['inspect','analyze'],version:'dense',tile:1,tileDelay:90},
];
