import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {readExamples,validateExample,exportApproved,prepareExample} from './core-mind-training.mjs';
import {readRecords} from './core-mind-ledger.mjs';

const records=await readRecords();const ids=new Map(records.map(record=>[record.record_id,record]));
const examples=await readExamples();assert.equal(examples.length,3);
assert(examples.every(example=>example.review.verdict==='needs_review'&&!example.review.approved_for_training));
for(const example of examples)await prepareExample(example,records);
const invalid=structuredClone(examples[0]);invalid.review.approved_for_training=true;
assert.throws(()=>validateExample(invalid,ids),/Only accepted/);
invalid.review.verdict='accept';invalid.review.reviewer='';
assert.throws(()=>validateExample(invalid,ids),/reviewer/);
invalid.review.reviewer='Human Reviewer';validateExample(invalid,ids);
const dir=await mkdtemp(path.join(tmpdir(),'core-mind-export-'));
try{const output=path.join(dir,'approved.jsonl');assert.equal(await exportApproved(output),0);
  assert.equal(await readFile(output,'utf8'),'');
  await writeFile(path.join(dir,`${invalid.example_id}.json`),JSON.stringify(invalid));
  assert.equal(await exportApproved(output,dir),1);
  const row=JSON.parse((await readFile(output,'utf8')).trim());assert.equal(row.example_id,invalid.example_id);
  const mismatched=structuredClone(examples[0]);mismatched.module='object_mask';
  assert.throws(()=>validateExample(mismatched,ids),/differs from source/);
  const tampered=structuredClone(examples[0]);tampered.artifacts[0].sha256='0'.repeat(64);
  await writeFile(path.join(dir,`${tampered.example_id}.json`),JSON.stringify(tampered));
  await assert.rejects(readExamples(dir),/Training artifact changed/);
  console.log('PASS: 3 pending examples validated; unreviewed examples are excluded from training export.');
}finally{await rm(dir,{recursive:true,force:true});}
