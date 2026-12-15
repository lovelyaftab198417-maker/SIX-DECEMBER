export type Projection = {
  horizontal: number[]; vertical: number[]; outward: number[];
  horizontal_range: number[]; vertical_range: number[];
};

export type TextureSource = {
  id: string; image: File; width: number; height: number;
  validity: Uint8Array; dx: number; dy: number; projection: Projection;
};

export type UvMesh = { vertices: Float32Array; faces: Uint32Array; sources: readonly TextureSource[] };

type Camera = { origin:number[]; right:number[]; up:number[]; forward:number[]; scale_or_focal:number[] };

export function orthographicProjection(camera:Camera): Projection {
  const range = (axis:number[], span:number) => {
    const center = axis.reduce((sum,n,i)=>sum+n*camera.origin[i],0);
    return [center-span/2,center+span/2];
  };
  return {
    horizontal:camera.right, vertical:camera.up, outward:camera.forward.map(n=>-n),
    horizontal_range:range(camera.right,camera.scale_or_focal[0]),
    vertical_range:range(camera.up,camera.scale_or_focal[1])
  };
}

// Match the centered aspect fit used by the depth engine, including odd padding.
export function textureRect(sw:number,sh:number,w:number,h:number) {
  const scale=Math.min(w/sw,h/sh);
  const width=Math.max(1,Math.round(sw*scale)),height=Math.max(1,Math.round(sh*scale));
  return {x:Math.floor((w-width)/2),y:Math.floor((h-height)/2),width,height};
}

export function atlasPlan(faces:number, pixels:number, budgetMiB:number, requested:number) {
  if(!Number.isSafeInteger(faces)||faces<1||!Number.isSafeInteger(pixels)||pixels<1 ||
    !Number.isInteger(requested)||requested<4||requested>64 || !Number.isInteger(budgetMiB)||budgetMiB<1)
    throw Error('Check the triangle count, tile size (4–64) and atlas budget.');
  const columns=Math.ceil(Math.sqrt(faces)),rows=Math.ceil(faces/columns);
  const remaining=budgetMiB*1048576-pixels*16;
  const tile=Math.min(requested,Math.floor(8192/columns),Math.floor(Math.sqrt(Math.max(0,remaining)/(4*columns*rows))));
  if(tile<4)throw Error('The smallest UV tiles exceed the atlas or visibility budget. Increase the budget or use a smaller mesh or images.');
  return {tile,width:columns*tile,height:rows*tile};
}
