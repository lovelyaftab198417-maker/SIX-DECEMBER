import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sourcePath=process.argv[2];if(!sourcePath)throw Error('Usage: node scripts/validate_step05_depth_edge.mjs <image.png>');
const webRoot=process.env.OBJECT_ENGINE_WEB_ROOT||'web/dist/object-engine-web/browser';
await access(sourcePath);const port=4225,base=`http://127.0.0.1:${port}`,profile=await mkdtemp(path.join(tmpdir(),'object-step05-edge-'));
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
  const panel="document.querySelector('app-object-depth-workbench')";
  for(let i=0;i<100;i++){if(await evaluate(`!!${panel}?.querySelector('input[type=file]')`))break;await pause(100);}
  const doc=await send('DOM.getDocument');const input=await send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'app-object-depth-workbench input[type=file]'});assert(input.nodeId);
  await send('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[sourcePath]});
  for(let i=0;i<100;i++){if((await evaluate(`${panel}.querySelector('[role=status]').textContent`)).includes('image ready'))break;await pause(100);}
  await evaluate(`(()=>{const p=${panel},s=p.querySelector('select');s.value='intelligent';s.dispatchEvent(new Event('change',{bubbles:true}));p.querySelector('button').click();})()`);
  let status='';for(let i=0;i<600;i++){status=await evaluate(`${panel}.querySelector('[role=status]').textContent`);if(status.includes('complete')||status.includes('failed')||status.includes('Error'))break;await pause(250);}
  assert.match(status,/Depth processing complete/);
  const result=await evaluate(`(()=>{const p=${panel},c=p.querySelector('canvas');return {status:p.querySelector('[role=status]').textContent,summary:p.querySelector('[role=status]').nextElementSibling.textContent,size:[c.width,c.height],image:c.toDataURL('image/png')};})()`);
  await mkdir('outputs/step-05',{recursive:true});const output=path.resolve('outputs/step-05/confident-man-green-suit-edge-depth.png');await writeFile(output,Buffer.from(result.image.split(',')[1],'base64'));delete result.image;result.preview=output;
  await evaluate(`(()=>{const p=${panel},s=p.querySelectorAll('select')[4];s.value='validity';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  result.validity=await evaluate(`(()=>{const c=${panel}.querySelector('canvas'),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let count=0;for(let i=0;i<d.length;i+=4)if(d[i])count++;const at=(x,y)=>d[4*(y*c.width+x)];return {foreground:count,removed:[at(577,34),at(578,34)],blackShoe:at(390,1460),grayShoe:at(700,1460)};})()`);
  assert.equal(result.validity.foreground,425599);assert.deepEqual(result.validity.removed,[0,0]);assert.equal(result.validity.blackShoe,255);assert.equal(result.validity.grayShoe,255);
  const validityImage=await evaluate(`${panel}.querySelector('canvas').toDataURL('image/png')`);
  result.validityPreview=path.resolve('outputs/step-05/confident-man-green-suit-edge-validity.png');await writeFile(result.validityPreview,Buffer.from(validityImage.split(',')[1],'base64'));
  const downloads=path.join(profile,'downloads');await mkdir(downloads);await send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
  await evaluate(`(()=>{const p=${panel},b=p.querySelectorAll('button');b[b.length-3].click();b[b.length-2].click();b[b.length-1].click();})()`);
  let files;for(let i=0;i<100;i++){try{files=await Promise.all(['object-depth-f32le.bin','object-depth-validity.png','object-depth-metadata.json'].map(name=>readFile(path.join(downloads,name))));break;}catch{await pause(100);}}
  assert(files,'Depth exports missing');const json=JSON.parse(files[2].toString());assert.equal(json.width,1024);assert.equal(json.height,1536);assert.equal(json.valid_pixels,425599);
  await writeFile('outputs/step-05/confident-man-green-suit-depth-f32le.bin',files[0]);
  await writeFile('outputs/step-05/confident-man-green-suit-depth-metadata.json',files[2]);
  result.exports={f32Bytes:files[0].length,validityPngBytes:files[1].length,jsonBytes:files[2].length,method:json.method,units:json.units};
  console.log(JSON.stringify(result));
}finally{ws?.close();edge?.kill();server.kill();await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200}).catch(()=>{});}
process.exit(0);
