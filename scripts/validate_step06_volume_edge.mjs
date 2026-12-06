import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const maskPath=process.argv[2]&&path.resolve(process.argv[2]),depthPath=process.argv[3]&&path.resolve(process.argv[3]);if(!maskPath||!depthPath)throw Error('Usage: node scripts/validate_step06_volume_edge.mjs <clean-mask.png> <depth-f32le.bin>');
await access(maskPath);await access(depthPath);const port=4226,base=`http://127.0.0.1:${port}`,profile=await mkdtemp(path.join(tmpdir(),'object-step06-edge-'));
const server=spawn('python',['-m','http.server',String(port),'--bind','127.0.0.1','--directory','web/dist/object-engine-web/browser'],{stdio:'ignore',windowsHide:true});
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
  await mkdir('outputs/step-06',{recursive:true});for(const side of ['front','back','right']){const output=path.resolve(`outputs/step-06/confident-man-green-suit-${side}.png`);await writeFile(output,Buffer.from(result[side].split(',')[1],'base64'));result[side]=output;}
  const downloads=path.join(profile,'downloads');await mkdir(downloads);await send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
  await evaluate(`(()=>{const p=${panel},b=p.querySelectorAll('button');for(const button of [...b].filter(x=>x.textContent.includes('Download')))button.click();})()`);
  let files;for(let i=0;i<100;i++){try{files=await Promise.all(['object-volume.rle','object-volume-bitpacked.bin','object-volume-evidence-u8.bin','object-volume-metadata.json'].map(name=>readFile(path.join(downloads,name))));break;}catch{await pause(100);}}
  assert(files,'Volume exports missing');const json=JSON.parse(files[3].toString());
  assert(json.reprojection[0].iou>0.95,'Front reprojection IoU fell below 0.95');
  assert.equal(json.method,'single_view');assert.equal(json.inferred_geometry,true);
  result.metadata=json;result.exports={rleBytes:files[0].length,bitsBytes:files[1].length,evidenceBytes:files[2].length};
  await writeFile('outputs/step-06/confident-man-green-suit-metadata.json',files[3]);
  await writeFile('outputs/step-06/confident-man-green-suit-bitpacked.bin',files[1]);
  await evaluate(`${panel}.querySelector('.volume-views input[type=file]').dispatchEvent(new Event('change',{bubbles:true}))`);
  await evaluate(`document.querySelector('app-object-geometry-workbench button').click()`);
  let downstream='';for(let i=0;i<30;i++){downstream=await evaluate("document.querySelector('app-object-geometry-workbench [role=status]').textContent");if(downstream.includes('No Step 06 volume'))break;await pause(100);}
  assert.match(downstream,/No Step 06 volume/,'Step 7 retained a stale Step 6 volume after input change');
  result.staleVolumeCleared=true;
  console.log(JSON.stringify(result));
}finally{ws?.close();edge?.kill();server.kill();await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200}).catch(()=>{});}
process.exit(0);
