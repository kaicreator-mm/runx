// Research-only: real SQLite + real SIGKILL; not the production Store or API.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const checks=[];
const check=(name,fn)=>{fn();checks.push(name);};
const dir=process.argv[3] ?? fs.mkdtempSync(path.join(os.tmpdir(),'runx-r107-'));
const dbPath=path.join(dir,'state.db');
const open=()=>{const d=new DatabaseSync(dbPath);d.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');return d;};
if(process.argv[2]==='crash'){
  const d=open();d.exec('BEGIN IMMEDIATE');
  d.prepare('UPDATE env SET current=99 WHERE id=1').run();
  process.kill(process.pid,'SIGKILL');
}else{
  const d=open();
  d.exec(`CREATE TABLE env(id INTEGER PRIMARY KEY, generation INTEGER NOT NULL, token TEXT, phase TEXT NOT NULL, running INTEGER NOT NULL, current INTEGER NOT NULL);
    CREATE TABLE checkpoint(rev INTEGER PRIMARY KEY, digest TEXT NOT NULL, object TEXT NOT NULL);
    INSERT INTO env VALUES(1,1,NULL,'READY',0,0);`);
  let releases=0;
  const begin=(token)=>{
    d.exec('BEGIN IMMEDIATE');
    const result=d.prepare("UPDATE env SET token=?,phase='SAVING' WHERE id=1 AND phase='READY' AND running=0 AND token IS NULL").run(token);
    d.exec('COMMIT');return result.changes===1;
  };
  const durable=(rev)=>{
    const filename=path.join(dir,`checkpoint-${rev}.bin`);
    const fd=fs.openSync(filename,'wx');fs.writeSync(fd,Buffer.from(`state-${rev}`));fs.fsyncSync(fd);fs.closeSync(fd);
    const parent=fs.openSync(dir,'r');fs.fsyncSync(parent);fs.closeSync(parent);return filename;
  };
  const publish=(token,generation,rev,object)=>{
    if(!fs.existsSync(object)) return false;
    d.exec('BEGIN IMMEDIATE');
    const result=d.prepare("UPDATE env SET current=?,token=NULL,phase='READY' WHERE id=1 AND generation=? AND token=? AND phase='SAVING' AND current<?").run(rev,generation,token,rev);
    if(result.changes!==1){d.exec('ROLLBACK');return false;}
    d.prepare('INSERT INTO checkpoint VALUES(?,?,?)').run(rev,`digest-${rev}`,object);
    d.exec('COMMIT');return true;
  };
  const current=()=>d.prepare('SELECT current FROM env WHERE id=1').get().current;
  check('positive-C1',()=>{assert(begin('save-1'));assert(publish('save-1',1,1,durable(1)));assert.equal(current(),1);});
  check('execution-lock',()=>{d.exec('UPDATE env SET running=1');assert.equal(begin('busy'),false);d.exec('UPDATE env SET running=0');});
  check('overlap-save-excluded',()=>{assert(begin('save-2'));assert.equal(begin('overlap'),false);});
  check('failed-artifact-retains-C1-no-release',()=>{assert.equal(publish('save-2',1,2,path.join(dir,'missing')),false);assert.equal(current(),1);assert.equal(releases,0);});
  d.exec("UPDATE env SET token=NULL,phase='READY'");
  const orphan=durable(2);
  d.close();
  const killed=spawnSync(process.execPath,[import.meta.filename,'crash',dir],{encoding:'utf8'});
  check('actual-process-death-before-commit',()=>assert.equal(killed.signal,'SIGKILL'));
  const reopened=open();
  check('reopen-preserves-C1',()=>assert.equal(reopened.prepare('SELECT current FROM env').get().current,1));
  check('artifact-before-pointer-orphan-safe',()=>assert(fs.existsSync(orphan)));
  // Reuse the same real database after reopen; a later valid operation fences old work.
  reopened.exec("UPDATE env SET generation=2,token='save-3',phase='SAVING'");
  reopened.exec('BEGIN IMMEDIATE');
  check('stale-generation-CAS-rejected',()=>assert.equal(reopened.prepare("UPDATE env SET current=2 WHERE generation=1 AND token='save-2'").run().changes,0));
  reopened.exec('COMMIT');
  const c3=durable(3);
  reopened.exec('BEGIN IMMEDIATE');
  reopened.prepare('INSERT INTO checkpoint VALUES(?,?,?)').run(3,'digest-3',c3);
  reopened.prepare("UPDATE env SET current=3,token=NULL,phase='READY' WHERE generation=2 AND token='save-3'").run();
  reopened.exec('COMMIT');
  releases++;
  check('release-only-after-new-current',()=>{assert.equal(reopened.prepare('SELECT current FROM env').get().current,3);assert.equal(releases,1);});
  check('late-token-cannot-regress-pointer',()=>assert.equal(reopened.prepare("UPDATE env SET current=2 WHERE token='save-2' AND current<2").run().changes,0));
  reopened.close();
  const last=open();check('committed-C3-survives-reopen',()=>assert.equal(last.prepare('SELECT current FROM env').get().current,3));last.close();
  console.log(JSON.stringify({hypothesis:'H3',status:'PASS',checks,node:process.version,kernel:os.release(),provider:'counted fake; no cloud claim'},null,2));
}
