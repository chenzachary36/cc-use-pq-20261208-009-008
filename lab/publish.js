import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {rollup} from 'rollup';
import {promises as fs} from 'node:fs';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';

const source = fileURLToPath(new URL('../',import.meta.url));

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function walkAssets(manifest,entry) {
  const found = new Set();
  const wait = [entry];
  while (wait.length) {
    const name = wait.pop();
    if (found.has(name)) continue;
    if (!Object.hasOwn(manifest.assets,name)) throw new Error('缺少构建依赖 ' + name);
    found.add(name);
    wait.push(...manifest.assets[name].imports);
  }
  return found;
}

export function computeId(manifest) {
  const {mode,shell,worker,features,assets} = manifest;
  return digest(JSON.stringify({mode,shell,worker,features,assets}));
}

export function inspectManifest(manifest) {
  if (!manifest || manifest.schema !== 1 || !['modular','inline'].includes(manifest.mode) ||
      !manifest.assets || !manifest.features ||
      ![manifest.shell,manifest.worker,manifest.features.analysis,manifest.features.review,'studio.css']
        .every(name => Object.hasOwn(manifest.assets,name))) {
    throw new Error('构建清单不完整');
  }
  for (const [name,asset] of Object.entries(manifest.assets)) {
    if (!/^(studio\.css|js\/[a-z0-9_-]+\.[a-f0-9]+\.js)$/.test(name) ||
        !Number.isInteger(asset.bytes) || asset.bytes < 0 ||
        !Number.isInteger(asset.gzip) || asset.gzip < 0 ||
        !/^[a-f0-9]{64}$/.test(asset.sha) || !Array.isArray(asset.imports) ||
        !Array.isArray(asset.dynamic) || !Array.isArray(asset.sources) ||
        [...asset.imports,...asset.dynamic].some(name => !Object.hasOwn(manifest.assets,name))) {
      throw new Error('构建资源无效 ' + name);
    }
  }
  if (computeId(manifest) !== manifest.id) throw new Error('发布身份不符');
  const initial = walkAssets(manifest,manifest.shell);
  if (initial.has(manifest.worker) || manifest.worker === manifest.features.analysis) {
    throw new Error('Worker 应独立加载');
  }
  return manifest;
}

async function bundle(input,folder,inline) {
  const build = await rollup({input:path.join(source,input)});
  try {
    return (await build.write({
      dir:folder,format:'esm',inlineDynamicImports:inline,compact:true,
      entryFileNames:'js/[name].[hash].js',chunkFileNames:'js/[name].[hash].js',
    })).output;
  } finally {
    await build.close();
  }
}

async function item(folder,name,sources=[],imports=[],dynamic=[]) {
  const bytes = await fs.readFile(path.join(folder,name));
  return {bytes:bytes.length,gzip:gzipSync(bytes).length,sha:digest(bytes),sources,imports,dynamic};
}

export async function compile(folder,mode='modular') {
  if (!['modular','inline'].includes(mode)) throw new Error('未知构建模式');
  folder = path.resolve(folder);
  await fs.mkdir(path.dirname(folder),{recursive:true});
  const staging = await fs.mkdtemp(path.join(path.dirname(folder),'.loom-'));
  try {
    const ui = await bundle('workbench/studio.js',staging,mode === 'inline');
    const worker = await bundle('workbench/tools/analyzer-worker.js',staging,true);
    const assets = {};
    const manifest = {schema:1,mode,shell:ui.find(chunk => chunk.isEntry).fileName,
      worker:worker[0].fileName,features:{},assets};
    for (const chunk of [...ui,...worker].sort((a,b) => a.fileName.localeCompare(b.fileName))) {
      const sources = Object.keys(chunk.modules).map(file => path.relative(source,file).split(path.sep).join('/')).sort();
      assets[chunk.fileName] = await item(staging,chunk.fileName,sources,chunk.imports,chunk.dynamicImports);
      if (sources.includes('workbench/tools/analysis.js')) manifest.features.analysis = chunk.fileName;
      if (sources.includes('workbench/tools/reviewer.js')) manifest.features.review = chunk.fileName;
    }
    await fs.copyFile(path.join(source,'workbench/studio.css'),path.join(staging,'studio.css'));
    assets['studio.css'] = await item(staging,'studio.css');
    manifest.id = computeId(manifest);
    inspectManifest(manifest);
    await fs.writeFile(path.join(staging,'manifest.json'),JSON.stringify(manifest,null,2) + '\n');
    try {
      await fs.rename(staging,folder);
    } catch (error) {
      if (!['ENOTEMPTY','EEXIST'].includes(error.code)) throw error;
      if ((await readRelease(folder)).id !== manifest.id) throw new Error('目标目录已有其他发布物');
    }
    return manifest;
  } finally {
    await fs.rm(staging,{recursive:true,force:true});
  }
}

export async function readRelease(folder) {
  const manifest = inspectManifest(JSON.parse(await fs.readFile(path.join(folder,'manifest.json'),'utf8')));
  for (const [name,expected] of Object.entries(manifest.assets)) {
    const bytes = await fs.readFile(path.join(folder,name));
    if (bytes.length !== expected.bytes || digest(bytes) !== expected.sha ||
        gzipSync(bytes).length !== expected.gzip) {
      throw new Error('发布物与清单不符 ' + name);
    }
  }
  return manifest;
}

export function releaseSize(manifest) {
  const initial = walkAssets(manifest,manifest.shell);
  return {
    id:manifest.id,mode:manifest.mode,
    initialGzip:[...initial].reduce((sum,name) => sum + manifest.assets[name].gzip,0),
    allScriptGzip:Object.entries(manifest.assets).filter(([name]) => name.endsWith('.js'))
      .reduce((sum,[,asset]) => sum + asset.gzip,0),
    workerGzip:manifest.assets[manifest.worker].gzip,
    staticScripts:[...initial],
  };
}
