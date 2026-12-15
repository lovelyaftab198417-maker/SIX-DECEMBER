// Keep triangle order fixed. Step 08 stores independent UVs for every corner.
type Job={step:9|10; vertices:Float32Array; faces:Uint32Array};

function normal(p:Float32Array,a:number,b:number,c:number){
  const x=p[b]-p[a],y=p[b+1]-p[a+1],z=p[b+2]-p[a+2];
  const u=p[c]-p[a],v=p[c+1]-p[a+1],w=p[c+2]-p[a+2];
  return [y*w-z*v,z*u-x*w,x*v-y*u];
}

function refine(p:Float32Array,f:Uint32Array){
  const n=p.length/3, sums=new Float64Array(p.length), axes=new Float32Array(p.length);
  const count=new Uint32Array(n), limit=new Float32Array(n).fill(Infinity);
  for(let i=0;i<f.length;i+=3){
    const [x,y,z]=normal(p,3*f[i],3*f[i+1],3*f[i+2]);
    const area=Math.hypot(x,y,z);
    if(!(area>0))throw Error('Degenerate source triangle. Check Step 07.');
    for(let j=0;j<3;j++){
      const id=f[i+j],a=id*3,b=3*f[i+(j+1)%3],c=3*f[i+(j+2)%3];
      // Limit movement by the narrowest incident altitude, including slivers.
      const edge=Math.hypot(p[b]-p[c],p[b+1]-p[c+1],p[b+2]-p[c+2]);
      limit[id]=Math.min(limit[id],0.12*area/edge);
      axes[a]+=x/area;axes[a+1]+=y/area;axes[a+2]+=z/area;
      count[id]++;
      for(let k=0;k<3;k++)sums[a+k]+=p[b+k]+p[c+k]-2*p[a+k];
    }
  }
  const vertices=p.slice();
  let moved=0,maxShift=0;
  for(let id=0;id<n;id++){
    const a=id*3;
    if(count[id]<3)continue;
    const coherence=Math.hypot(axes[a],axes[a+1],axes[a+2])/count[id];
    // Suppress smoothing at creases. Never change the texture or UVs.
    if(coherence<=0.8)continue;
    const len=Math.hypot(sums[a],sums[a+1],sums[a+2]);
    if(!len)continue;
    const factor=Math.min(limit[id]/len,0.25*(coherence-0.8)/0.2/(2*count[id]));
    for(let k=0;k<3;k++)vertices[a+k]+=factor*sums[a+k];
    const shift=Math.hypot(vertices[a]-p[a],vertices[a+1]-p[a+1],vertices[a+2]-p[a+2]);
    if(shift>0)moved++;
    maxShift=Math.max(maxShift,shift);
  }
  for(let i=0;i<f.length;i+=3){
    const a=3*f[i],b=3*f[i+1],c=3*f[i+2];
    const [x,y,z]=normal(p,a,b,c),[u,v,w]=normal(vertices,a,b,c);
    if(!(x*u+y*v+z*w>0))throw Error('Surface orientation changed. Original mesh retained.');
  }
  return {vertices,faces:f,moved,maxShift};
}

function optimize(p:Float32Array,f:Uint32Array){
  // First-use ordering improves locality without welding nearby but distinct points.
  const map=new Int32Array(p.length/3).fill(-1),vertices=new Float32Array(p.length);
  const faces=new Uint32Array(f.length);
  let used=0;
  for(let i=0;i<f.length;i++){
    const id=f[i];
    if(map[id]===-1){
      map[id]=used++;
      for(let k=0;k<3;k++)vertices[3*map[id]+k]=p[3*id+k];
    }
    faces[i]=map[id];
    for(let k=0;k<3;k++)if(vertices[3*faces[i]+k]!==p[3*id+k])
      throw Error('Position remap failed.');
  }
  return {vertices:vertices.subarray(0,3*used),faces};
}

self.onmessage=({data}:MessageEvent<Job>)=>{
  try{
    const result=(data.step===9?refine:optimize)(data.vertices,data.faces);
    self.postMessage(result,{transfer:[result.vertices.buffer,result.faces.buffer]});
  }catch(error){self.postMessage({error:String(error)});}
};
export {};
