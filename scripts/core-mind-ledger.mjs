import {createHash} from 'node:crypto';
import {readFile,readdir,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const projectRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const recordDir=path.join(projectRoot,'core-mind','records');
const idPattern=/^[a-z0-9][a-z0-9-]{2,79}$/;

function withinProject(relative){
  if(typeof relative!=='string'||!relative||path.isAbsolute(relative))throw Error('Artifact path must be project-relative');
  const absolute=path.resolve(projectRoot,relative);
  if(!absolute.startsWith(projectRoot+path.sep))throw Error('Artifact path escapes project');
  return absolute;
}
function strings(value,name){if(!Array.isArray(value)||value.some(item=>typeof item!=='string'||!item.trim()))throw Error(`${name} must be nonempty strings`);}
export function validateShape(record){
  if(!record||typeof record!=='object'||Array.isArray(record))throw Error('Record must be an object');
  if(!idPattern.test(record.record_id))throw Error('Invalid record_id');
  if(!/^\d{2}$/.test(record.step_id))throw Error('step_id must have two digits');
  if(typeof record.module!=='string'||!/^object_[a-z0-9_]+$/.test(record.module))throw Error('Use an object-agnostic module name');
  if(!['requirement','implementation','verification','reference','correction'].includes(record.kind))throw Error('Invalid record kind');
  for(const name of ['observed','inferred','limitations'])strings(record[name],name);
  if(!Array.isArray(record.artifacts))throw Error('artifacts must be an array');
  for(const artifact of record.artifacts){withinProject(artifact.path);if(!['source','config','test','report','output'].includes(artifact.role))throw Error('Invalid artifact role');
    if(artifact.sha256!==undefined&&!/^[0-9a-f]{64}$/.test(artifact.sha256))throw Error('Invalid artifact hash');}
  if(!Array.isArray(record.evidence))throw Error('evidence must be an array');
  for(const item of record.evidence){if(typeof item.command!=='string'||!item.command.trim()||!['pass','fail','not_run'].includes(item.result))throw Error('Invalid evidence');}
  if(record.kind==='verification'&&!record.evidence.some(item=>item.result==='pass'))throw Error('Verification requires passing evidence');
  if(record.model_training!==false)throw Error('Model training must remain false until a real training run is recorded');
}
const storedKinds=['requirement','implementation','verification','reference','correction','implementation_update','status_update','current'];
function stepIdsValid(record){
  if(record.step_id!==undefined){if(!/^\d{2}$/.test(record.step_id))throw Error('step_id must have two digits');return;}
  if(Array.isArray(record.step_ids)&&record.step_ids.length&&record.step_ids.every(id=>/^\d{2}$/.test(id)))return;
  throw Error('Record needs step_id or step_ids');
}
export function validateStoredRecord(record){
  if(!record||typeof record!=='object'||Array.isArray(record))throw Error('Record must be an object');
  if(!idPattern.test(record.record_id))throw Error('Invalid record_id');
  stepIdsValid(record);
  if(record.kind!==undefined&&!storedKinds.includes(record.kind))throw Error('Invalid record kind');
  if(record.module!==undefined&&!/^object_[a-z0-9_]+$/.test(record.module))throw Error('Use an object-agnostic module name');
  for(const name of ['observed','inferred','limitations'])if(record[name]!==undefined)strings(record[name],name);
  if(record.observed===undefined)throw Error('observed must be a nonempty string array');
  if(record.artifacts!==undefined){if(!Array.isArray(record.artifacts))throw Error('artifacts must be an array');
    for(const artifact of record.artifacts){
      if(typeof artifact==='string'){withinProject(artifact);continue;}
      if(!artifact||typeof artifact!=='object')throw Error('Invalid artifact');
      withinProject(artifact.path);
      if(artifact.role!==undefined&&(typeof artifact.role!=='string'||!artifact.role.trim()))throw Error('Invalid artifact role');
      if(artifact.sha256!==undefined&&!/^[0-9a-f]{64}$/.test(artifact.sha256))throw Error('Invalid artifact hash');}}
  if(record.evidence!==undefined){if(!Array.isArray(record.evidence))throw Error('evidence must be an array');
    for(const item of record.evidence){if(typeof item.command!=='string'||!item.command.trim()||typeof item.result!=='string'||!item.result.trim())throw Error('Invalid evidence');}}
  if(record.kind==='verification'&&!(record.evidence||[]).some(item=>item.result==='pass'||/^pass\b/.test(item.result)))throw Error('Verification requires passing evidence');
  if(record.model_training!==undefined&&record.model_training!==false)throw Error('Model training must remain false until a real training run is recorded');
}
export async function prepareRecord(draft){validateShape(draft);const record=structuredClone(draft);
  for(const artifact of record.artifacts){const bytes=await readFile(withinProject(artifact.path));const actual=createHash('sha256').update(bytes).digest('hex');
    if(artifact.sha256&&artifact.sha256!==actual)throw Error(`Artifact hash mismatch: ${artifact.path}`);artifact.sha256=actual;}
  record.recorded_at=new Date().toISOString();return record;}
export async function saveRecord(draft,dir=recordDir){const record=await prepareRecord(draft);await mkdir(dir,{recursive:true});
  const target=path.join(dir,`${record.record_id}.json`);await writeFile(target,JSON.stringify(record,null,2)+'\n',{flag:'wx'});return target;}
export async function readRecords(dir=recordDir){const names=(await readdir(dir)).filter(name=>name.endsWith('.json')).sort();const records=[];
  for(const name of names){const record=JSON.parse(await readFile(path.join(dir,name),'utf8'));validateStoredRecord(record);
    if(name!==`${record.record_id}.json`)throw Error(`Record filename mismatch: ${name}`);records.push(record);}return records;}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{const action=process.argv[2];if(action==='record'){
      const draft=JSON.parse(await readFile(process.argv[3],'utf8'));console.log(await saveRecord(draft));
    }else if(action==='validate'){const records=await readRecords();console.log(`PASS: ${records.length} Core Mind records validated.`);
    }else{throw Error('Usage: node scripts/core-mind-ledger.mjs record <draft.json> | validate');}}
  catch(error){console.error(String(error));process.exitCode=1;}
}
