export function surfaceNormals(base:Float32Array,indices:Uint32Array){
  // Voxel terraces produce alternating normals even on flat cloth.
  // Diffuse lighting directions only across incident edges, never across separate shells.
  const sums=new Float32Array(base.length);
  const count=new Uint32Array(base.length/3);
  for(let i=0;i<indices.length;i++)count[indices[i]]++;
  for(let pass=0;pass<10;pass++){
    sums.fill(0);
    for(let i=0;i<indices.length;i+=3){
      const a=indices[i]*3,b=indices[i+1]*3,c=indices[i+2]*3;
      for(let k=0;k<3;k++){
        const total=base[a+k]+base[b+k]+base[c+k];
        sums[a+k]+=total;sums[b+k]+=total;sums[c+k]+=total;
      }
    }
    for(let i=0;i<base.length;i+=3){
      const n=count[i/3];
      const x=sums[i]+base[i]*n,y=sums[i+1]+base[i+1]*n,z=sums[i+2]+base[i+2]*n;
      const len=Math.sqrt(x*x+y*y+z*z);
      if(len>0){base[i]=x/len;base[i+1]=y/len;base[i+2]=z/len;}
    }
  }
  const normals=new Float32Array(indices.length*3);
  for(let i=0;i<indices.length;i++){
    const j=indices[i]*3;
    for(let k=0;k<3;k++)normals[3*i+k]=base[j+k];
  }
  return normals;
}
