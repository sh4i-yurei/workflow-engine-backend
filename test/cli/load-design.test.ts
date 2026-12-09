import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { startOpenBao, type Bao } from '../secrets/bao.ts';
import { fixture } from '../design/fixture.ts';

const engine = fileURLToPath(new URL('../../src/cli/engine.ts', import.meta.url));
const migration = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
const version = Math.max(...readdirSync(migrations).filter(name => /^\d+_.*\.sql$/.test(name)).map(name => Number(name.split('_')[0])));
let postgres: Server; let bao: Bao; const dirs: string[] = [];
before(async () => { postgres = await startPostgres(); bao = await startOpenBao(); });
after(async () => { await bao?.close(); await postgres?.close(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function directory(): string { const dir = mkdtempSync(path.join(os.tmpdir(), 'engine-design-')); dirs.push(dir); return dir; }
function file(value: unknown): string { const name = path.join(directory(), 'design.json'); writeFileSync(name, JSON.stringify(value)); return name; }
function credentials(roleId: string, secretId: string): string { const dir=directory();writeFileSync(path.join(dir,'engine-role-id'),roleId+'\n');writeFileSync(path.join(dir,'engine-secret-id'),secretId+'\n');return dir; }
function child(args: string[], env: NodeJS.ProcessEnv) { return spawnSync(process.execPath, [engine,...args], { env, encoding:'utf8',timeout:30_000 }); }
function bare(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  for (const name of ['NODE_V8_COVERAGE', 'NODE_OPTIONS', 'ENGINE_STRYKER_CHILD_COVERAGE', '__STRYKER_ACTIVE_MUTANT__']) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}
async function setup(migrate=true) { const db=await postgres.database();if(migrate){const result=spawnSync(process.execPath,[migration],{env:db.cliEnv(),encoding:'utf8'});assert.equal(result.status,0,result.stderr);}await bao.writeSecrets(db.password('engine_runtime'));const role=await bao.role(['engine-runtime','engine-github']);const env:NodeJS.ProcessEnv={...db.cliEnv(),ENGINE_OPENBAO_ADDR:bao.address,CREDENTIALS_DIRECTORY:credentials(role.roleId,role.secretId)};return {db,role,env}; }
function noSecrets(output: string, db: Database, roleId: string, secretId: string) { for(const secret of [db.password('engine_runtime'),roleId,secretId,'test-github-token'])assert.equal(output.includes(secret),false); }
async function jobs(db: Database) { const client=db.superuser();await client.connect();try{return (await client.query<{id:string}>('SELECT id FROM engine.jobs')).rows.map(r=>r.id).sort();}finally{await client.end();} }

test('settled load prints named JSON and commits jobs', async () => {
  const {db,role,env}=await setup();const result=child(['load-design',file(fixture())],env);assert.equal(result.status,0,result.stderr);assert.equal(result.stderr,'');const report=JSON.parse(result.stdout);assert.equal(report.settled,true);assert.deepEqual(report.refusals,[]);assert.deepEqual(report.skipped,[]);assert.deepEqual(Object.keys(report.ids),['d','r','q','b','f1','t1']);assert.equal(report.design,report.ids.d);assert.equal(result.stdout,JSON.stringify(report,null,2)+'\n');assert.deepEqual(await jobs(db),[report.ids.d,report.ids.r,report.ids.q,report.ids.b].sort());noSecrets(result.stdout+result.stderr,db,role.roleId,role.secretId);
});
test('unsettled load exits 3 but commits', async () => {
  const {db,role,env}=await setup();const design=fixture();design.jobs[2]!.state='open';const result=child(['load-design',file(design)],env);assert.equal(result.status,3,result.stderr);assert.equal(result.stderr,'');const report=JSON.parse(result.stdout);const ids=report.ids;assert.equal(report.settled,false);assert.deepEqual(report.refusals,[{rule:3,job:ids.q,subject:ids.q,message:`decision ${ids.q} is open, not done`,jobKey:'q',subjectKey:'q'},{rule:4,job:ids.b,subject:ids.q,message:`job ${ids.b} is blocked by decision ${ids.q}, which is open`,jobKey:'b',subjectKey:'q'}]);assert.deepEqual(await jobs(db),[ids.d,ids.r,ids.q,ids.b].sort());noSecrets(result.stdout+result.stderr,db,role.roleId,role.secretId);
});
test('loop failure rolls back and exits 1',async()=>{const {db,env}=await setup();const design=fixture();design.links.push({from:'d',to:'b',kind:'blocks'});const result=child(['load-design',file(design)],env);assert.equal(result.status,1);assert.equal(result.stdout,'');assert.match(result.stderr,/^load-design failed: link from [0-9a-f-]{36} to [0-9a-f-]{36} would close a loop\n$/);assert.deepEqual(await jobs(db),[]);});
test('unmigrated database reports expected schema version',async()=>{const {db,role,env}=await setup(false);const result=child(['load-design',file(fixture())],env);assert.equal(result.status,1);assert.equal(result.stdout,'');assert.equal(result.stderr,`load-design failed: schema version none does not match the version this build expects, ${version}; run the migration command first\n`);noSecrets(result.stdout+result.stderr,db,role.roleId,role.secretId);});
test('invalid files fail before environment or OpenBao requests',async()=>{const design=fixture();design.design='zz';const name=file(design);const invalid=child(['load-design',name],bare());assert.equal(invalid.status,2);assert.equal(invalid.stdout,'');assert.equal(invalid.stderr,'/design zz is not a job in the file\n');const {env}=await setup();const full=child(['load-design',name],env);assert.equal(full.status,2);assert.equal(full.stdout,'');assert.equal(full.stderr,invalid.stderr);const array=child(['load-design',file([])],bare());assert.equal(array.status,2);assert.equal(array.stderr,' must be object\n');let count=0;const server=http.createServer((_req,res)=>{count++;res.writeHead(500);res.end();});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));try{const address=`http://127.0.0.1:${(server.address() as {port:number}).port}`;const noRequest=child(['load-design',name],{...env,ENGINE_OPENBAO_ADDR:address});assert.equal(noRequest.status,2);assert.equal(noRequest.stderr,invalid.stderr);assert.equal(count,0);}finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}});
test('file input errors and usage are exact',()=>{const missing=path.join(directory(),'missing.json');const absent=child(['load-design',missing],bare());assert.equal(absent.status,2);assert.equal(absent.stdout,'');assert.equal(absent.stderr,`cannot read ${missing}: ENOENT\n`);const bad=path.join(directory(),'bad.json');writeFileSync(bad,'{');const parsed=child(['load-design',bad],bare());assert.equal(parsed.status,2);assert.equal(parsed.stderr,`${bad} is not JSON\n`);for(const args of [['load-design'],['load-design','a.json','b.json'],['start']]){const result=child(args,bare());assert.equal(result.status,2);assert.equal(result.stdout,'');assert.equal(result.stderr,'usage: engine [load-design <file>]\n');}});
test('missing database setting and refused OpenBao sign-in',async()=>{const {db,role,env}=await setup();const name=file(fixture());const missing={...env};delete missing.ENGINE_DATABASE_HOST;const input=child(['load-design',name],missing);assert.equal(input.status,2);assert.equal(input.stdout,'');assert.equal(input.stderr,'ENGINE_DATABASE_HOST is not set\n');noSecrets(input.stdout+input.stderr,db,role.roleId,role.secretId);await bao.destroySecretId(role.name,role.accessor);const refused=child(['load-design',name],{...env,ENGINE_DATABASE_PORT:'1'});assert.equal(refused.status,1);assert.equal(refused.stdout,'');assert.equal(refused.stderr,'load-design failed: OpenBao refused the sign-in: HTTP 400, invalid role or secret ID\n');noSecrets(refused.stdout+refused.stderr,db,role.roleId,role.secretId);});
test('several reasons are printed one per line',()=>{const design=fixture();design.design='zz';design.jobs[1]!.reason='late';const result=child(['load-design',file(design)],bare());assert.equal(result.status,2);assert.equal(result.stdout,'');assert.equal(result.stderr,'/design zz is not a job in the file\n/jobs/1/reason must be absent unless the state is dropped\n');});
test('two arguments that do not start with load-design print usage', () => {
  for (const args of [['start', 'a.json'], ['other', 'b.json']]) {
    const result = child(args, bare());
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'usage: engine [load-design <file>]\n');
  }
});
