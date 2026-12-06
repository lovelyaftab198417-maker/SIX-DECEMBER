// Drive installed local Chrome through CDP; no third-party browser library.
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const source=JSON.parse(await readFile('outputs/step-06/object-volume-report.json','utf8'));
const mode=process.argv[2]||'original';
if(!['original','balanced','high_quality'].includes(mode))throw Error('Unknown quality mode');
const [height,width,depth]=source.shape_yxz;
const metadata={method:'single_view',axis_order:'YXZ',coordinate_system:'right_handed_x_right_y_up_z_depth_image_top_left',
  dimensions:[width,height,depth],bounds_min:[-1,-1,-1],bounds_max:[1,1,1],occupied:source.occupied,
  observed_views:['front'],inferred_geometry:true,observed_empty_voxels:0,inferred_occupied_voxels:source.occupied,
  unknown_voxels:0,reprojection:[],estimated_peak_bytes:0,elapsed_ms:0,limitations:[]};
const metadataPath=resolve('outputs/step-07/browser-volume-metadata.json');
await writeFile(metadataPath,JSON.stringify(metadata));
const tabs=await (await fetch('http://127.0.0.1:9223/json')).json();
const page=tabs.find(tab=>tab.type==='page'&&tab.url.startsWith('http://127.0.0.1:4200'));
if(!page)throw Error('Local Angular tab missing in headless Chrome');
const ws=new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolveOpen,reject)=>{ws.onopen=resolveOpen;ws.onerror=reject;});
let serial=0;const pending=new Map();
ws.onmessage=event=>{const value=JSON.parse(event.data);if(!value.id)return;
  const item=pending.get(value.id);if(!item)return;pending.delete(value.id);
  if(value.error)item.reject(Error(JSON.stringify(value.error)));else item.resolve(value.result);};
function call(method,params={}){const id=++serial;return new Promise((resolveCall,reject)=>{
  pending.set(id,{resolve:resolveCall,reject});ws.send(JSON.stringify({id,method,params}));});}
async function evaluate(expression){const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
  if(result.exceptionDetails)throw Error(JSON.stringify(result.exceptionDetails));return result.result.value;}
async function waitFor(predicate,timeout=30000){const deadline=Date.now()+timeout;while(Date.now()<deadline){
  const value=await evaluate(predicate);if(value)return value;await new Promise(r=>setTimeout(r,300));}
  throw Error(`Timed out: ${predicate}`);}
await call('Runtime.enable');await call('DOM.enable');
await waitFor("document.querySelector('app-object-geometry-workbench') !== null");
const document=await call('DOM.getDocument',{depth:-1});
const inputs=await call('DOM.querySelectorAll',{nodeId:document.root.nodeId,selector:'app-object-geometry-workbench input[type=file]'});
if(inputs.nodeIds.length!==2)throw Error(`Expected 2 geometry file inputs; found ${inputs.nodeIds.length}`);
await call('DOM.setFileInputFiles',{nodeId:inputs.nodeIds[0],files:[resolve('outputs/step-07/source-volume-bits.bin')]});
await call('DOM.setFileInputFiles',{nodeId:inputs.nodeIds[1],files:[metadataPath]});
await evaluate("Array.from(document.querySelectorAll('app-object-geometry-workbench input[type=file]')).forEach(e=>e.dispatchEvent(new Event('change',{bubbles:true})))");
await evaluate(`(()=>{const p=document.querySelector('app-object-geometry-workbench');const s=Array.from(p.querySelectorAll('select')).find(e=>e.parentElement.textContent.includes('Quality'));s.value=${JSON.stringify(mode)};s.dispatchEvent(new Event('change',{bubbles:true}));return s.value})()`);
await evaluate("Array.from(document.querySelectorAll('app-object-geometry-workbench button')).find(e=>e.textContent.includes('Generate 3D Geometry')).click()");
await waitFor("(document.querySelector('app-object-geometry-workbench [role=status]')?.textContent||'').includes('processing')",10000);
const status=await waitFor("(()=>{const t=document.querySelector('app-object-geometry-workbench [role=status]')?.textContent||'';return t.includes('Mesh validation')||t.includes('Error')?t:false})()",60000);
const result=await evaluate("(()=>{const p=document.querySelector('app-object-geometry-workbench');const c=p.querySelector('canvas');return {status:p.querySelector('[role=status]')?.textContent,quality:Array.from(p.querySelectorAll('select')).find(e=>e.parentElement.textContent.includes('Quality'))?.value,canvasPresent:!!c,canvasWidth:c?.width,canvasHeight:c?.height,canvasData:c?.toDataURL()?.length,summary:p.textContent.match(/\\d+ vertices[^]*?estimated peak geometry memory/)?.[0]||''}})()");
console.log(JSON.stringify(result,null,2));
if(!status.includes('PASS')||result.quality!==mode||!result.canvasPresent||result.canvasData<1000)throw Error('Browser mesh or canvas validation failed');
const rect=await evaluate("(()=>{const r=document.querySelector('app-object-geometry-workbench').getBoundingClientRect();return {x:r.left,y:r.top+scrollY,width:r.width,height:r.height}})()");
const image=await call('Page.captureScreenshot',{format:'png',clip:{...rect,scale:1},captureBeyondViewport:true});
await writeFile(`outputs/step-07/browser-geometry-${mode}.png`,Buffer.from(image.data,'base64'));
const wire=await evaluate("(()=>{const p=document.querySelector('app-object-geometry-workbench');const s=Array.from(p.querySelectorAll('select')).find(e=>e.parentElement.textContent.includes('View'));s.value='wireframe';s.dispatchEvent(new Event('change',{bubbles:true}));return {mode:s.value,canvasData:p.querySelector('canvas').toDataURL().length}})()");
if(wire.mode!=='wireframe'||wire.canvasData<1000)throw Error('Browser wireframe control failed');
const wireImage=await call('Page.captureScreenshot',{format:'png',clip:{...rect,scale:1},captureBeyondViewport:true});
await writeFile(`outputs/step-07/browser-geometry-${mode}-wireframe.png`,Buffer.from(wireImage.data,'base64'));
console.log(JSON.stringify({wireframe:wire},null,2));
ws.close();
