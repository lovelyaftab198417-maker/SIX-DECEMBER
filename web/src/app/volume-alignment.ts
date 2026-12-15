type Silhouette = { id: string; width: number; height: number; mask: number[] };

// Opposing orthographic cameras have reversed horizontal axes. Search translations
// only. Never stretch a silhouette or discard foreground outside the image.
export function alignOpposing(reference: Silhouette, opposite: Silhouette) {
  const {width: w, height: h, mask: a} = reference;
  const b = opposite.mask;
  if (w !== opposite.width || h !== opposite.height || a.length !== w*h || b.length !== w*h)
    throw Error('Opposing masks must have the same dimensions.');
  let left=w, right=-1, top=h, bottom=-1, total=0, overlap=0;
  for (let i=0; i<b.length; i++) {
    if (a[i]) total++;
    if (!b[i]) continue;
    total++;
    const x=i%w, y=Math.floor(i/w);
    left=Math.min(left,x); right=Math.max(right,x);
    top=Math.min(top,y); bottom=Math.max(bottom,y);
    if (a[y*w+w-1-x]) overlap++;
  }
  if (right<0 || !total) throw Error('Empty opposing mask.');
  const limitX=Math.ceil(w*.08), limitY=Math.ceil(h*.08);
  let dx=0, dy=0;
  // Use a coarse grid first, then refine the best translation at pixel resolution.
  for (let step=2**Math.max(0,Math.ceil(Math.log2(Math.max(w,h)/96)));step>=1;step/=2) {
    const sx=dx, sy=dy, stride=Math.max(step,Math.ceil(Math.max(w,h)/768));
    const radius=step*8>=Math.max(limitX,limitY) ? 8 : 2;
    let best=-1;
    for(let y=sy-radius*step;y<=sy+radius*step;y+=step) {
      if(Math.abs(y)>limitY || top+y<0 || bottom+y>=h) continue;
      for(let x=sx-radius*step;x<=sx+radius*step;x+=step) {
        if(Math.abs(x)>limitX || left+x<0 || right+x>=w) continue;
        let count=0;
        for(let v=top;v<=bottom;v+=stride) {
          const row=v*w, mirrored=(v+y+1)*w-1-x;
          for(let u=left;u<=right;u+=stride) if(b[row+u] && a[mirrored-u]) count++;
        }
        if(count>best || (count===best && x*x+y*y<dx*dx+dy*dy)) {
          best=count; dx=x; dy=y;
        }
      }
    }
  }
  let matched=0;
  const moved=new Array<number>(w*h).fill(0);
  for(let i=0;i<b.length;i++) if(b[i]) {
    const j=i+dy*w+dx;
    moved[j]=b[i];
    if(a[j+w-1-2*(j%w)]) matched++;
  }
  if(matched<=overlap) { dx=dy=0; matched=overlap; }
  else opposite.mask=moved;
  return {reference:reference.id, view:opposite.id, dx, dy,
    before:overlap/(total-overlap), after:matched/(total-matched)};
}
