// glTF uses one index for all attributes. Each atlas corner has a distinct UV.
export async function finishedGlb(positions:Float32Array,normals:Float32Array,uv:Float32Array,
  image:HTMLImageElement,roughness:number,metallic:number,opacity:number,estimated:boolean){
  if(positions.length/3*32+image.width*image.height*4>256*1048576)throw Error('Reduce mesh or atlas size for GLB export.');
  const canvas=document.createElement('canvas');
  canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;
  const context=canvas.getContext('2d');
  if(!context)throw Error('Texture export unavailable.');
  context.fillStyle='#8b959e';context.fillRect(0,0,canvas.width,canvas.height);
  context.drawImage(image,0,0);
  const png=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('PNG encoding failed.'))));
  canvas.width=canvas.height=0;
  return packSurface(positions,normals,uv,png,roughness,metallic,opacity,estimated);
}

export function packSurface(positions:Float32Array,normals:Float32Array,uv:Float32Array,
  png:Blob,roughness:number,metallic:number,opacity:number,estimated:boolean){
  const count=positions.length/3;
  if(!count||count%3||normals.length!==positions.length||uv.length!==2*count||
    ![roughness,metallic,opacity].every(x=>Number.isFinite(x)&&x>=0&&x<=1))
    throw Error('Invalid surface or material values.');
  const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
  const coords=uv.slice();
  for(let i=0;i<count;i++){
    coords[i*2+1]=1-coords[i*2+1];
    for(let k=0;k<3;k++){
      const value=positions[i*3+k];
      min[k]=Math.min(min[k],value);max[k]=Math.max(max[k],value);
    }
  }
  const padding=(4-png.size%4)%4;
  const size=count*32+png.size+padding;
  const json={
    asset:{version:'2.0',generator:'Object Reconstruction Engine',extras:{objectScale:{scaleMethod:'unknown'},estimatedColors:estimated,missingColor:'neutral gray'}},
    scene:0,scenes:[{nodes:[0]}],nodes:[{mesh:0}],
    meshes:[{primitives:[{attributes:{POSITION:0,NORMAL:1,TEXCOORD_0:2},material:0,
      extras:{faceCount:count/3,geometryEvidence:'inferred'}}]}],
    materials:[{doubleSided:true,alphaMode:opacity<1?'BLEND':'OPAQUE',pbrMetallicRoughness:{
      baseColorTexture:{index:0},baseColorFactor:[1,1,1,opacity],roughnessFactor:roughness,metallicFactor:metallic}}],
    textures:[{source:0,sampler:0}],images:[{bufferView:3,mimeType:'image/png'}],
    samplers:[{magFilter:9729,minFilter:9729,wrapS:33071,wrapT:33071}],
    accessors:[{bufferView:0,componentType:5126,count,type:'VEC3',min,max},
      {bufferView:1,componentType:5126,count,type:'VEC3'},{bufferView:2,componentType:5126,count,type:'VEC2'}],
    buffers:[{byteLength:size}],bufferViews:[
      {buffer:0,byteOffset:0,byteLength:count*12},{buffer:0,byteOffset:count*12,byteLength:count*12},
      {buffer:0,byteOffset:count*24,byteLength:count*8},{buffer:0,byteOffset:count*32,byteLength:png.size}]
  };
  const raw=JSON.stringify(json);
  const text=raw.padEnd(Math.ceil(raw.length/4)*4,' ');
  const header=new Uint32Array([0x46546c67,2,28+text.length+size,text.length,0x4e4f534a]);
  return new Blob([header,text,new Uint32Array([size,0x004e4942]),positions.slice(),normals.slice(),coords,png,new Uint8Array(padding)],
    {type:'model/gltf-binary'});
}
