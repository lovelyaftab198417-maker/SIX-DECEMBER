// The worker receives a structured clone. Only its private YXZ occupancy is edited.
export function removeSmallIslands(bits: Uint8Array, dims: number[], occupied: number, budget: number): number {
  const [x,y,z]=dims, row=x*z, cells=row*y;
  if (!Number.isSafeInteger(cells) || cells<1 || cells>128_000_000 ||
      bits.length!==Math.ceil(cells/8) || !Number.isSafeInteger(occupied) || occupied<1 || occupied>cells)
    throw Error('Invalid source volume for island filtering.');
  const limit=Math.floor(occupied/10000);
  if (!limit) return 0;
  if (2*bits.byteLength+occupied*4>budget) throw Error('Island filtering exceeds the geometry budget.');
  const visited=new Uint8Array(bits.length), queue=new Uint32Array(occupied);
  let count=0, total=0, removed=0;
  function visit(i:number) {
    const offset=i>>>3, mask=1<<(i&7);
    if (!(bits[offset]&mask) || (visited[offset]&mask)) return;
    if (++total>occupied) throw Error('Source occupancy differs from metadata.');
    visited[offset]|=mask;
    queue[count++]=i;
  }
  for (let seed=0;seed<cells;seed++) {
    if (!(bits[seed>>>3]&(1<<(seed&7))))continue;
    count=0;
    visit(seed);
    if (!count)continue;
    for(let head=0;head<count;head++){
      const i=queue[head], col=i%row, layer=i%z;
      if(layer>0)visit(i-1);
      if(layer+1<z)visit(i+1);
      if(col>=z)visit(i-z);
      if(col+z<row)visit(i+z);
      if(i>=row)visit(i-row);
      if(i+row<cells)visit(i+row);
    }
    if(count<=limit){
      for(let j=0;j<count;j++){
        const i=queue[j];
        bits[i>>>3]&=~(1<<(i&7));
      }
      removed+=count;
    }
  }
  if(total!==occupied || removed===total)throw Error('Check the original volume before filtering islands.');
  return removed;
}
