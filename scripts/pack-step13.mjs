import {readFile,writeFile} from 'node:fs/promises';
import {BufferGeometry,BufferAttribute} from '../web/node_modules/three/build/three.module.js';
import {surfaceNormals} from '../web/src/app/surface-normals.ts';
import {packSurface} from '../web/src/app/finished-glb.ts';

const [, , source, texture, target]=process.argv;
const ply=await readFile(source);
const offset=ply.indexOf('end_header\n')+11;
const header=ply.toString('ascii',0,offset);
const n=Number(header.match(/element vertex (\d+)/)[1]);
const faces=Number(header.match(/element face (\d+)/)[1]);
if(!header.includes('format binary_little_endian')||ply.length!==offset+n*12+faces*38)
  throw Error('Expected a Step 10 textured PLY');
const p=new Float32Array(n*3),pos=new Float32Array(faces*9),uv=new Float32Array(faces*6);
const indices=new Uint32Array(faces*3);
let cursor=offset;
for(let i=0;i<p.length;i++,cursor+=4)p[i]=ply.readFloatLE(cursor);
for(let i=0;i<faces;i++){
  if(ply[cursor++]!==3)throw Error('Invalid triangle');
  for(let k=0;k<3;k++,cursor+=4){
    const j=ply.readUInt32LE(cursor);
    if(j>=n)throw Error('Invalid vertex');
    indices[i*3+k]=j;
    pos.set(p.subarray(j*3,j*3+3),i*9+3*k);
  }
  if(ply[cursor++]!==6)throw Error('Missing corner UVs');
  for(let k=0;k<6;k++,cursor+=4)uv[i*6+k]=ply.readFloatLE(cursor);
}
const geometry=new BufferGeometry();
geometry.setAttribute('position',new BufferAttribute(p,3));
geometry.setIndex(new BufferAttribute(indices,1));
geometry.computeVertexNormals();
const normals=surfaceNormals(geometry.attributes.normal.array,indices);
const glb=packSurface(pos,normals,uv,new Blob([await readFile(texture)]),0.82,0,1,true);
await writeFile(target,new Uint8Array(await glb.arrayBuffer()));
console.log({faces,bytes:glb.size});
