import {parseArgs} from 'node:util';
import {readFile} from 'node:fs/promises';
import {compile,releaseSize} from './lab/publish.js';
import {startMill} from './mill/server.js';
import {audit,summarize,verifyReport} from './lab/audit.js';
import {standardPlan} from './lab/workloads.js';

const {positionals,values} = parseArgs({allowPositionals:true,options:{
  mode:{type:'string'},output:{type:'string'},config:{type:'string'},folder:{type:'string'},
  records:{type:'string'},report:{type:'string'},port:{type:'string'},
}});

async function main() {
  if (positionals.length !== 1) throw new Error('可用命令：build、serve、accept、report');
  const [name] = positionals;
  const config = values.config ? JSON.parse(await readFile(values.config,'utf8')) : {};
  if (name === 'build') {
    const mode = values.mode ?? 'modular';
    const manifest = await compile(values.output ?? 'dist/' + mode,mode);
    console.log(JSON.stringify(releaseSize(manifest),null,2));
  } else if (name === 'serve') {
    const server = await startMill(values.folder ?? 'dist/modular',{...config,
      port:Number(values.port ?? process.env.PORT ?? 0),dataDirectory:values.records});
    console.log(server.url);
    process.once('SIGTERM',() => server.close());
    process.once('SIGINT',() => server.close());
  } else if (name === 'accept') {
    const {report,directory} = await audit({workloads:config.workloads ?? standardPlan,
      limits:config.limits,modes:values.mode ? [values.mode] : undefined,output:values.output ?? 'results'});
    console.log(summarize(report));
    console.log(directory);
    if (!report.passed) process.exitCode = 2;
  } else if (name === 'recovery') {
    const {runRecoveryAudit,summarizeRecovery} = await import('./lab/recovery.js');
    const {report,directory} = await runRecoveryAudit({output:values.output ?? 'results/recovery'});
    console.log(summarizeRecovery(report));
    console.log(directory);
    if (!report.passed) process.exitCode = 2;
  } else if (name === 'report') {
    const report = JSON.parse(await readFile(values.report,'utf8'));
    verifyReport(report);
    console.log(summarize(report));
    if (!report.passed) process.exitCode = 2;
  } else throw new Error('不支持命令 ' + name);
}
main().catch(error => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
