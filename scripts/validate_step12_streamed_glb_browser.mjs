import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

const root=path.resolve('.');
const glbArg=process.argv[2]||'v1-streamed-synthetic-texture.glb';
const glbPath=glbArg.includes('/')||glbArg.includes('\\')?glbArg:path.join('outputs/step-12',glbArg);
const out=path.join(root,path.dirname(glbPath));
const glbName=path.basename(glbPath);
const tag=glbName.replace(/\.glb$/,'')+'-browser';
const profile=await mkdtemp(path.join(tmpdir(),'step12-browser-'));
const html=`<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/addons/":"/three/examples/jsm/"}}</script></head><body style="margin:0;background:black"><script type="module">
import * as THREE from 'three';import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
const renderer=new THREE.WebGLRenderer({antialias:true,preserveDrawingBuffer:true});renderer.setSize(640,960);renderer.setPixelRatio(1);renderer.setClearColor(0x000000);renderer.outputColorSpace=THREE.SRGBColorSpace;document.body.appendChild(renderer.domElement);
const scene=new THREE.Scene();scene.add(new THREE.AmbientLight(0xffffff,2));
const camera=new THREE.OrthographicCamera(-0.7,0.7,1.05,-1.05,0.1,10);
const gltf=await new GLTFLoader().loadAsync('/model.glb');scene.add(gltf.scene);
window.step12={status:'ready',meshes:[],materials:[],render(side){const p={front:[0,0,3],right:[3,0,0],back:[0,0,-3]}[side];camera.position.set(...p);camera.lookAt(0,0,0);camera.updateProjectionMatrix();renderer.render(scene,camera);return renderer.domElement.toDataURL('image/png');},diagnostic(){renderer.render(scene,camera);const gl=renderer.getContext(),data=new Uint8Array(4);gl.readPixels(320,480,1,1,gl.RGBA,gl.UNSIGNED_BYTE,data);return {triangles:renderer.info.render.triangles,drawCalls:renderer.info.render.calls,pixel:[...data],glError:gl.getError(),camera:camera.position.toArray()}}};
gltf.scene.traverse(o=>{if(o.isMesh){window.step12.meshes.push({name:o.name,faces:o.geometry.index?o.geometry.index.count/3:o.geometry.attributes.position.count/3,visible:o.visible});window.step12.materials.push({hasMap:!!o.material.map,flipY:o.material.map?.flipY??null,metalness:o.material.metalness,side:o.material.side});}});
window.step12.render('front');</script></body></html>`;
const server=createServer(async(req,res)=>{try{let file,mime='application/octet-stream';if(req.url==='/'){res.setHeader('content-type','text/html');res.end(html);return;}if(req.url==='/model.glb')file=path.join(out,glbName);else if(req.url?.startsWith('/three/')){file=path.join(root,'web/node_modules/three',req.url.slice(7));mime='text/javascript';}else{res.writeHead(404);res.end();return;}res.setHeader('content-type',mime);res.end(await readFile(file));}catch(e){res.writeHead(500);res.end(String(e));}});
await new Promise(resolve=>server.listen(4329,'127.0.0.1',resolve));
const chrome=spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',['--headless=new','--no-sandbox','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--no-first-run',`--user-data-dir=${profile}`,'--remote-debugging-port=0','http://127.0.0.1:4329/'],{stdio:'ignore',windowsHide:true});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let ws;
try{
 let port;for(let i=0;i<150;i++){try{port=Number((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);break;}catch{await sleep(100);}}if(!port)throw Error('Chrome debugging unavailable');
 let target;for(let i=0;i<150;i++){const tabs=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json();target=tabs.find(t=>t.type==='page'&&t.url.includes('4329'));if(target)break;await sleep(100);}if(!target)throw Error('Viewer tab unavailable');
 ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});let serial=0;const pending=new Map();ws.addEventListener('message',e=>{const d=JSON.parse(e.data);if(pending.has(d.id)){const p=pending.get(d.id);pending.delete(d.id);d.error?p.reject(Error(d.error.message)):p.resolve(d.result);}});
 const call=(method,params={})=>new Promise((resolve,reject)=>{let id=++serial;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});const evaljs=async expression=>{let v=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(v.exceptionDetails)throw Error(v.exceptionDetails.text);return v.result.value;};
 await call('Runtime.enable');let ready=false;for(let i=0;i<300;i++){ready=await evaljs("window.step12?.status==='ready'");if(ready)break;await sleep(200);}if(!ready)throw Error('GLB viewer did not load');
 const info=await evaljs('({meshes:step12.meshes,materials:step12.materials,diagnostic:step12.diagnostic()})');
 for(const side of ['front','right','back']){const data=await evaljs(`step12.render('${side}')`);await writeFile(path.join(out,`${tag}-browser-${side}.png`),Buffer.from(data.split(',')[1],'base64'));}
 const faces=info.meshes.reduce((n,m)=>n+m.faces,0);
 const textured=info.materials.some(m=>m.hasMap);
 const d=info.diagnostic;
 const lit=d.pixel[0]!==0||d.pixel[1]!==0||d.pixel[2]!==0;
 if(faces!==754180||!textured||!lit||d.glError!==0){console.log(JSON.stringify(info));throw Error(`Browser validation failed: faces=${faces} textured=${textured} lit=${lit} glError=${d.glError}`);}
 console.log(JSON.stringify(info));
}finally{ws?.close();chrome.kill();server.close();await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200}).catch(()=>{});}
