import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { withTransaction } from '../../src/record/transaction.ts';
import { jobHistory } from '../../src/record/record.ts';
import { LinkRefusal } from '../../src/record/links.ts';
import { loadDesign, type Report } from '../../src/design/load.ts';
import { fixture } from './fixture.ts';

const migration = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
let server: Server;
before(async () => { server = await startPostgres(); });
after(async () => { await server?.close(); });
async function database(): Promise<Database> {
  const db = await server.database();
  const result = spawnSync(process.execPath, [migration], { env: db.cliEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return db;
}
async function run(file = fixture()): Promise<{ report: Report; db: Database }> {
  const db = await database(); const client = db.client('engine_runtime'); await client.connect();
  try { return { report: await withTransaction(client, tx => loadDesign(tx, file)), db }; }
  finally { await client.end(); }
}
async function query<T extends pg.QueryResultRow>(db: Database, sql: string): Promise<T[]> {
  const client = db.superuser(); await client.connect();
  try { return (await client.query<T>(sql)).rows; } finally { await client.end(); }
}
const skip = (rule: number, job: string, subject: string) => ({ rule, job, subject, reason: 'accepted for the test', approver: 'tester' });
function named(rule: number, job: string, subject: string, message: string, ids: Report['ids'], subjectKey: string) {
  return { rule, job: ids[job], subject: ids[subject] ?? subject, message, jobKey: job, subjectKey };
}

test('load writes the complete fixture, and loop rejection rolls back', async () => {
  const { report, db } = await run(); const ids = report.ids;
  assert.equal(report.settled, true); assert.deepEqual(report.refusals, []); assert.deepEqual(report.skipped, []);
  assert.deepEqual(Object.keys(ids), ['d', 'r', 'q', 'b', 'f1', 't1']); assert.equal(report.design, ids.d);
  for (const id of Object.values(ids)) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual((await query(db, 'SELECT id, kind FROM engine.jobs')).map(r => [r.id, r.kind]).sort(), [['d','design'],['r','review'],['q','decision'],['b','build']].map(([k,v]) => [ids[k!],v]).sort());
  assert.deepEqual((await query(db, 'SELECT job_id, path, commit FROM engine.job_specs')).map(r => [r.job_id,r.path,r.commit]).sort(), [[ids.d,'specs/d.md','abc1234'],[ids.r,'specs/d.md','abc1234']].sort());
  assert.deepEqual((await query(db, 'SELECT job_id, machine FROM engine.job_runs_on')).map(r => [r.job_id,r.machine]).sort(), [[ids.d,'box-a'],[ids.b,'box-a'],[ids.b,'box-b']].sort());
  assert.deepEqual((await query(db, 'SELECT job_id, fact_id FROM engine.job_facts')).map(r => [r.job_id,r.fact_id]).sort(), [[ids.d,ids.f1],[ids.b,ids.t1]].sort());
  assert.deepEqual((await query(db, 'SELECT from_job, to_job, kind FROM engine.links')).map(r => [r.from_job,r.to_job,r.kind]).sort(), [[ids.r,ids.d,'part of'],[ids.q,ids.d,'part of'],[ids.b,ids.d,'part of'],[ids.q,ids.b,'blocks']].sort());
  assert.deepEqual((await query(db, 'SELECT fact_id, machine, command, commit, output, exit_code, result FROM engine.fact_runs')).map(r => [r.fact_id,r.machine,r.command,r.commit,r.output,r.exit_code,r.result]), [[ids.f1,'box-a','node probe.cjs',null,'ok',0,'passed']]);
  assert.deepEqual((await query(db, 'SELECT id, stand_in, build_item FROM engine.facts WHERE kind = \'acceptance test\'')).map(r => [r.id,r.stand_in,r.build_item]), [[ids.t1,ids.f1,'B1']]);
  const loop = fixture(); loop.links.push({ from: 'd', to: 'b', kind: 'blocks' });
  const other = await database(); const client = other.client('engine_runtime'); await client.connect();
  try { await assert.rejects(withTransaction(client, tx => loadDesign(tx, loop)), error => error instanceof LinkRefusal && /^link from [0-9a-f-]{36} to [0-9a-f-]{36} would close a loop$/.test(error.message)); }
  finally { await client.end(); }
  assert.equal((await query<{ count: string }>(other, 'SELECT count(*) FROM engine.jobs'))[0]!.count, '0');
});

test('state histories use permitted transitions', async () => {
  const file = fixture(); file.jobs.push({ key:'g',kind:'gate',state:'done' }, { key:'x',kind:'check',state:'running' }, { key:'y',kind:'check',state:'checking' }, { key:'z',kind:'build',state:'dropped',reason:'not needed' });
  const { report, db } = await run(file); assert.equal(report.settled, true);
  const expected: Record<string, Array<[string,string|null]>> = { d:[['open',null]], r:[['open',null],['running',null],['checking',null],['done',null]], q:[['open',null],['running',null],['checking',null],['done',null]], b:[['open',null]], g:[['open',null],['done',null]], x:[['open',null],['running',null]], y:[['open',null],['running',null],['checking',null]], z:[['open',null],['dropped','not needed']] };
  const client = db.client('engine_runtime'); await client.connect();
  try { for (const [key, states] of Object.entries(expected)) assert.deepEqual((await withTransaction(client, tx => jobHistory(tx, report.ids[key]!))).map(row => [row.state,row.reason]), states); }
  finally { await client.end(); }
});

test('gate refusals carry file keys for every rule', async () => {
  const cases: Array<[(f: ReturnType<typeof fixture>) => void, (r: Report, runId: string) => unknown[]]> = [
    [f => { f.jobs[2]!.state='open'; }, r => [named(3,'q','q',`decision ${r.ids.q} is open, not done`,r.ids,'q'), named(4,'b','q',`job ${r.ids.b} is blocked by decision ${r.ids.q}, which is open`,r.ids,'q')]],
    [f => { f.facts[0]!.runs[0]!.machine='box-c'; }, (r,id) => ['d','b'].map(k => ({ rule:7,job:r.ids[k],subject:id,message:`fact ${r.ids.f1}'s latest run was on box-c, which job ${r.ids[k]} does not run on`,jobKey:k,subjectKey:'f1' }))],
    [f => { f.facts[0]!.runs[0]!.output=''; }, (r,id) => ['d','b'].map(k => ({ rule:6,job:r.ids[k],subject:id,message:`fact ${r.ids.f1}'s latest run saved no output`,jobKey:k,subjectKey:'f1' }))],
    [f => { f.jobs.splice(1,1); f.links.splice(0,1); }, r => [{ rule:2,job:r.ids.d,subject:'abc1234',message:`no done review has checked design ${r.ids.d} at specs/d.md@abc1234`,jobKey:'d',subjectKey:'abc1234' }]],
    [f => { delete f.jobs[0]!.spec; }, r => [named(1,'d','d',`design ${r.ids.d} has no spec`,r.ids,'d')]],
    [f => { f.facts.splice(1,0,{ ...f.facts[1]!,key:'t0',buildItem:'B0',runs:structuredClone(f.facts[0]!.runs) }); f.facts[2]!.standIn='t0'; }, r => [named(8,'b','t1',`acceptance test ${r.ids.t1}'s stand-in ${r.ids.t0} is not a design fact`,r.ids,'t1')]],
  ];
  for (const [change, expected] of cases) { const file=fixture(); change(file); const {report,db}=await run(file); const runId=(await query<{id:string}>(db,`SELECT id FROM engine.fact_runs WHERE fact_id = '${report.ids.f1}' ORDER BY seq DESC LIMIT 1`))[0]?.id ?? ''; assert.equal(report.settled,false); assert.deepEqual(report.refusals,expected(report,runId)); }
});

test('skips resolve job, commit, fact and run subjects', async () => {
  const cases: Array<[(f: ReturnType<typeof fixture>) => void, Array<[number,string,string]>, number]> = [
    [f=>{f.jobs[2]!.state='open';},[[3,'q','q']],1],
    [f=>{f.jobs[2]!.state='open';},[[3,'q','q'],[4,'b','q']],0],
    [f=>{f.jobs.splice(1,1);f.links.splice(0,1);},[[2,'d','abc1234']],0],
    [f=>{delete f.jobs[0]!.spec;},[[1,'d','d']],0],
    [f=>{f.facts[0]!.runs[0]!.machine='box-c';},[[7,'d','f1'],[7,'b','f1']],0],
    [f=>{f.facts.splice(1,0,{...f.facts[1]!,key:'t0',buildItem:'B0',runs:structuredClone(f.facts[0]!.runs)});f.facts[2]!.standIn='t0';},[[8,'b','t1']],0],
    [f=>{f.facts.splice(1,0,{...f.facts[1]!,key:'t0',buildItem:'B0',runs:structuredClone(f.facts[0]!.runs)});f.facts[2]!.standIn='t0';f.facts[2]!.runs=structuredClone(f.facts[0]!.runs);},[[8,'b','t1']],0],
  ];
  for (const [change, skips, standing] of cases) { const file=fixture();change(file);for(const [rule,job,subject] of skips)file.skips.push(skip(rule,job,subject)); const {report,db}=await run(file);assert.equal(report.settled,standing===0);assert.equal(report.refusals.length,standing);assert.deepEqual(report.skipped.map(s=>[s.rule,s.jobKey,s.subjectKey,s.reason,s.approver]),skips.map(([rule,job,subject])=>[rule,job,subject,'accepted for the test','tester'])); if(skips[0]![0]===7 || skips[0]![0]===8){ const rows=await query<{rule:number;subject:string}>(db,'SELECT rule, subject FROM engine.gate_skips ORDER BY rule');const expectedSubject=skips[0]![0]===8?report.ids.t1:(await query<{id:string}>(db,`SELECT id FROM engine.fact_runs WHERE fact_id = '${report.ids.f1}' ORDER BY seq DESC LIMIT 1`))[0]!.id;assert.deepEqual(rows.map(r=>[r.rule,r.subject]),skips.map(([rule])=>[rule,expectedSubject])); } }
});

test('missing and failed latest runs resolve rule 5 skips', async () => {
  const cases: Array<[(f: ReturnType<typeof fixture>) => void,string]> = [
    [f=>{f.facts[0]!.runs=[];},' has no run'],
    [f=>{f.facts[0]!.runs.push({machine:'box-a',command:'node probe.cjs',output:'bad',exitCode:1,result:'failed',commit:'abc1234'});},"'s latest run failed"],
  ];
  for(const [change,suffix] of cases){const file=fixture();change(file);const {report,db}=await run(file);const last=(await query<{id:string;commit:string|null}>(db,`SELECT id, commit FROM engine.fact_runs WHERE fact_id = '${report.ids.f1}' ORDER BY seq DESC LIMIT 1`))[0];assert.deepEqual(report.refusals,['d','b'].map(k=>({rule:5,job:report.ids[k],subject:last?.id??report.ids.f1,message:`fact ${report.ids.f1}${suffix}`,jobKey:k,subjectKey:'f1'})));if(last)assert.equal(last.commit,'abc1234');file.skips.push(skip(5,'d','f1'),skip(5,'b','f1'));const waived=await run(file);assert.equal(waived.report.settled,true);assert.deepEqual(waived.report.refusals,[]);assert.deepEqual(waived.report.skipped.map(s=>[s.rule,s.jobKey,s.subjectKey]),[[5,'d','f1'],[5,'b','f1']]);const stored=await query<{subject:string}>(waived.db,'SELECT subject FROM engine.gate_skips');const latest=(await query<{id:string}>(waived.db,`SELECT id FROM engine.fact_runs WHERE fact_id = '${waived.report.ids.f1}' ORDER BY seq DESC LIMIT 1`))[0];assert.deepEqual(stored.map(s=>s.subject),[latest?.id??waived.report.ids.f1,latest?.id??waived.report.ids.f1]);}
});
