import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {prepareRecord,saveRecord,readRecords,validateShape} from './core-mind-ledger.mjs';

const draft={record_id:'test-record',step_id:'04',module:'object_boundary',kind:'verification',observed:['A test ran.'],
  inferred:[],limitations:[],artifacts:[{path:'engine/src/object_boundary.rs',role:'source'}],
  evidence:[{command:'cargo test',result:'pass'}],model_training:false};
const dir=await mkdtemp(path.join(tmpdir(),'object-core-mind-'));
try{
  const prepared=await prepareRecord(draft);assert.match(prepared.artifacts[0].sha256,/^[0-9a-f]{64}$/);
  await saveRecord(draft,dir);assert.equal((await readRecords(dir)).length,1);
  await assert.rejects(saveRecord(draft,dir),{code:'EEXIST'});
  assert.throws(()=>validateShape({...draft,model_training:true}),/Model training/);
  assert.throws(()=>validateShape({...draft,artifacts:[{path:'../outside',role:'source'}]}),/escapes project/);
  assert.throws(()=>validateShape({...draft,evidence:[{command:'cargo test',result:'not_run'}]}),/passing evidence/);
  console.log('PASS: Core Mind record hash, append-only IDs, path validation, and evidence claims.');
}finally{await rm(dir,{recursive:true,force:true});}
