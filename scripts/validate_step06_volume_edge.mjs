import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const maskPath=process.argv[2]&&path.resolve(process.argv[2]);let depthPath=process.argv[3]&&path.resolve(process.argv[3]);
const sourceImagePath=process.argv[4]&&path.resolve(process.argv[4]);
if(!maskPath||(!depthPath&&!sourceImagePath))throw Error('Usage: node scripts/validate_step06_volume_edge.mjs <clean-mask.png> <depth-f32le.bin|-> [source-image.png]');
const webRoot=process.env.OBJECT_ENGINE_WEB_ROOT||'web/dist/object-engine-web/browser';
const evidenceDir=path.resolve(process.env.STEP06_EVIDENCE_DIR||'outputs/step-06/browser-evidence');
await access(maskPath);if(sourceImagePath)await access(sourceImagePath);else await access(depthPath);const port=4226,base=`http://127.0.0.1:${port}`,profile=await mkdtemp(path.join(tmpdir(),'object-step06-edge-'));
const server=spawn('python',['-m','http.server',String(port),'--bind','127.0.0.1','--directory',webRoot],{stdio:'ignore',windowsHide:true});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));let edge,ws;
try{
  let ready=false;for(let i=0;i<100;i++){try{ready=(await fetch(base)).ok;if(ready)break;}catch{}await pause(100);}assert(ready,'Angular build unavailable');
  edge=spawn('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',['--headless=new','--no-sandbox','--disable-gpu','--no-first-run',`--user-data-dir=${profile}`,'--remote-debugging-port=0',base],{stdio:'ignore',windowsHide:true});
  let debugPort;for(let i=0;i<100;i++){try{debugPort=Number((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);break;}catch{await pause(100);}}assert(debugPort);
  const target=(await(await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(item=>item.type==='page'&&item.url.includes(String(port)));assert(target);
  ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  let sequence=0;const pending=new Map();ws.addEventListener('message',event=>{const response=JSON.parse(event.data);if(!pending.has(response.id))return;const item=pending.get(response.id);pending.delete(response.id);response.error?item.reject(Error(response.error.message)):item.resolve(response.result);});
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const answer=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(answer.exceptionDetails)throw Error(answer.exceptionDetails.exception?.description||answer.exceptionDetails.text);return answer.result.value;};
  const panel="document.querySelector('app-object-volume-workbench')";
  const downloads=path.join(profile,'downloads');await mkdir(downloads);await send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
  let depthEvidence;
  if(sourceImagePath){
    const depthPanel="document.querySelector('app-object-depth-workbench')";
    for(let i=0;i<100;i++){if(await evaluate(`!!${depthPanel}?.querySelector('input[type=file]')`))break;await pause(100);}
    const depthDoc=await send('DOM.getDocument');
    const sourceInput=await send('DOM.querySelector',{nodeId:depthDoc.root.nodeId,selector:'app-object-depth-workbench input[type=file]'});assert(sourceInput.nodeId);
    await send('DOM.setFileInputFiles',{nodeId:sourceInput.nodeId,files:[sourceImagePath]});
    let state='';for(let i=0;i<100;i++){state=await evaluate(`${depthPanel}.querySelector('[role=status]').textContent`);if(state.includes('image ready'))break;await pause(100);}assert.match(state,/image ready/);
    const dimensions=state.match(/(\d+) × (\d+) local image ready/);assert(dimensions);
    await evaluate(`(()=>{const inputs=${depthPanel}.querySelectorAll('.controls input[type=number]');for(const [i,v] of [[0,${Number(dimensions[1])}],[1,${Number(dimensions[2])}]]){inputs[i].value=String(v);inputs[i].dispatchEvent(new Event('input',{bubbles:true}));}})()`);
    await evaluate(`${depthPanel}.querySelector('button').click()`);
    for(let i=0;i<600;i++){state=await evaluate(`${depthPanel}.querySelector('[role=status]').textContent`);if(state.includes('complete')||state.includes('failed')||state.includes('Error'))break;await pause(250);}
    assert.match(state,/Depth processing complete/);
    depthEvidence={status:state,previewSize:await evaluate(`(()=>{const c=${depthPanel}.querySelector('canvas');return [c.width,c.height]})()`)};
    await evaluate(`(()=>{const p=${depthPanel};[...p.querySelectorAll('button')].find(b=>b.textContent.includes('Download float32 depth')).click()})()`);
    depthPath=path.join(downloads,'object-depth-f32le.bin');
    let ready=false;for(let i=0;i<100;i++){try{const data=await readFile(depthPath);ready=data.length===depthEvidence.previewSize[0]*depthEvidence.previewSize[1]*4;if(ready)break;}catch{}await pause(100);}assert(ready,'Live depth export missing');
    await mkdir(evidenceDir,{recursive:true});await writeFile(path.join(evidenceDir,'live-depth-f32le.bin'),await readFile(depthPath));
  }
  for(let i=0;i<100;i++){if(await evaluate(`!!${panel}?.querySelector('input[type=file]')`))break;await pause(100);}
  const doc=await send('DOM.getDocument');
  const maskInput=await send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'app-object-volume-workbench .volume-views input[type=file]'});assert(maskInput.nodeId);
  const depthInput=await send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'app-object-volume-workbench > section > label input[type=file]'});assert(depthInput.nodeId);
  await send('DOM.setFileInputFiles',{nodeId:maskInput.nodeId,files:[maskPath]});
  await send('DOM.setFileInputFiles',{nodeId:depthInput.nodeId,files:[depthPath]});
  await evaluate(`${panel}.querySelector('button').click()`);
  let status='';for(let i=0;i<600;i++){status=await evaluate(`${panel}.querySelector('[role=status]').textContent`);if(status.includes('ready')||status.includes('Error')||status.includes('Invalid')||status.includes('failed'))break;await pause(250);}
  const result=await evaluate(`(()=>{const p=${panel},c=p.querySelectorAll('.volume-previews canvas');return {status:p.querySelector('[role=status]').textContent,summary:p.textContent.slice(-650),front:c[0]?.toDataURL('image/png'),back:c[1]?.toDataURL('image/png'),right:c[2]?.toDataURL('image/png')};})()`);
  assert.match(status,/Volume and projections ready/);
  await mkdir(evidenceDir,{recursive:true});for(const side of ['front','back','right']){const output=path.join(evidenceDir,`confident-man-green-suit-${side}.png`);await writeFile(output,Buffer.from(result[side].split(',')[1],'base64'));result[side]=output;}
  await evaluate(`(()=>{const p=${panel},b=p.querySelectorAll('button');for(const button of [...b].filter(x=>x.textContent.includes('Download')))button.click();})()`);
  let files;for(let i=0;i<100;i++){try{files=await Promise.all(['object-volume.rle','object-volume-bitpacked.bin','object-volume-evidence-u8.bin','object-volume-metadata.json'].map(name=>readFile(path.join(downloads,name))));break;}catch{await pause(100);}}
  assert(files,'Volume exports missing');const json=JSON.parse(files[3].toString());
  assert(json.reprojection[0].iou>0.95,'Front reprojection IoU fell below 0.95');
  assert.equal(json.method,'single_view');assert.equal(json.inferred_geometry,true);
  result.metadata=json;result.exports={rleBytes:files[0].length,bitsBytes:files[1].length,evidenceBytes:files[2].length};
  if(depthEvidence)result.depth=depthEvidence;
  await writeFile(path.join(evidenceDir,'confident-man-green-suit-metadata.json'),files[3]);
  await writeFile(path.join(evidenceDir,'confident-man-green-suit-bitpacked.bin'),files[1]);
  console.log(JSON.stringify(result));
}finally{ws?.close();edge?.kill();server.kill();await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200}).catch(()=>{});}
process.exit(0);
