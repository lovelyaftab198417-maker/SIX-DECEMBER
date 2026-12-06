import {createHash} from 'node:crypto';
import {readFile,readdir,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readRecords} from './core-mind-ledger.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const examplesDir=path.join(root,'core-mind','training','examples');
const idPattern=/^[a-z0-9][a-z0-9-]{2,79}$/;
const accepted=['accept','reject','needs_review'];

function projectPath(relative){if(typeof relative!=='string'||!relative||path.isAbsolute(relative))throw Error('Use a project-relative artifact path');
  const absolute=path.resolve(root,relative);if(!absolute.startsWith(root+path.sep))throw Error('Artifact path escapes project');return absolute;}
function nonempty(value,name){if(typeof value!=='string'||!value.trim())throw Error(`${name} is required`);}
export function validateExample(example,records){
  if(!example||typeof example!=='object'||Array.isArray(example))throw Error('Training example must be an object');
  if(!idPattern.test(example.example_id))throw Error('Invalid example_id');
  const source=records.get(example.source_record_id);if(!source)throw Error('Unknown source record');
  if(!['object_mask','object_segmentation','object_boundary','object_depth','object_reconstruction'].includes(example.module))throw Error('Unknown object module');
  if(example.module!==source.module)throw Error('Example module differs from source record');
  nonempty(example.input_summary,'input_summary');nonempty(example.expected_decision,'expected_decision');
  if(!accepted.includes(example.review.verdict))throw Error('Invalid review verdict');
  nonempty(example.review.reason,'review reason');
  if(example.review.verdict!=='needs_review')nonempty(example.review.reviewer,'reviewer');
  if(typeof example.review.approved_for_training!=='boolean')throw Error('Explicit training approval flag required');
  if(example.review.approved_for_training&&example.review.verdict!=='accept')throw Error('Only accepted examples can be training-approved');
  if(!Array.isArray(example.artifacts))throw Error('artifacts must be an array');
  for(const item of example.artifacts){projectPath(item.path);if(!['input','expected_output','evidence'].includes(item.role))throw Error('Invalid artifact role');
    if(item.sha256!==undefined&&!/^[0-9a-f]{64}$/.test(item.sha256))throw Error('Invalid SHA-256');}
  if(example.data_kind!=='decision_example')throw Error('Only Core Mind decision examples belong here');
}
export async function prepareExample(draft,records){records??=await readRecords();
  validateExample(draft,new Map(records.map(record=>[record.record_id,record])));const example=structuredClone(draft);
  for(const item of example.artifacts){const bytes=await readFile(projectPath(item.path));const hash=createHash('sha256').update(bytes).digest('hex');
    if(item.sha256&&item.sha256!==hash)throw Error(`Artifact hash mismatch: ${item.path}`);item.sha256=hash;}
  example.recorded_at=new Date().toISOString();return example;}
export async function saveExample(draft,dir=examplesDir){const example=await prepareExample(draft);await mkdir(dir,{recursive:true});
  const target=path.join(dir,`${example.example_id}.json`);await writeFile(target,JSON.stringify(example,null,2)+'\n',{flag:'wx'});return target;}
export async function readExamples(dir=examplesDir){const records=await readRecords();const ids=new Map(records.map(record=>[record.record_id,record]));
  const names=(await readdir(dir)).filter(name=>name.endsWith('.json')).sort();const examples=[];
  for(const name of names){const example=JSON.parse(await readFile(path.join(dir,name),'utf8'));validateExample(example,ids);
    if(name!==`${example.example_id}.json`)throw Error('Example filename mismatch');
    for(const item of example.artifacts){if(!item.sha256)throw Error(`Unhashed training artifact: ${item.path}`);
      const hash=createHash('sha256').update(await readFile(projectPath(item.path))).digest('hex');
      if(hash!==item.sha256)throw Error(`Training artifact changed: ${item.path}`);}
    examples.push(example);}return examples;}
export async function exportApproved(target,dir=examplesDir){const examples=(await readExamples(dir)).filter(example=>example.review.approved_for_training);
  const lines=examples.map(example=>JSON.stringify({input:example.input_summary,expected:example.expected_decision,
    source_record_id:example.source_record_id,example_id:example.example_id}));await writeFile(target,lines.length?lines.join('\n')+'\n':'');return examples.length;}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{const action=process.argv[2];if(action==='add'){const draft=JSON.parse(await readFile(process.argv[3],'utf8'));console.log(await saveExample(draft));}
    else if(action==='validate'){const examples=await readExamples();console.log(`PASS: ${examples.length} decision examples validated; ${examples.filter(e=>e.review.approved_for_training).length} approved for training.`);}
    else if(action==='export'){console.log(`${await exportApproved(process.argv[3])} approved examples exported.`);}
    else throw Error('Usage: node scripts/core-mind-training.mjs add <draft.json> | validate | export <output.jsonl>');
  }catch(error){console.error(String(error));process.exitCode=1;}
}
