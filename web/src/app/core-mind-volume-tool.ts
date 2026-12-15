import type {DepthOutput} from './object-depth-workbench';

export function inspectDepth(input:DepthOutput):string | undefined {
  const {width,height,validity,normalized,id}=input;
  if(width<1 || height<1 || !Number.isInteger(width) || !Number.isInteger(height) ||
    width*height!==validity.length || validity.length!==normalized.length)
    return id+' has inconsistent depth dimensions. Rebuild Step 5.';
  let foreground=0;
  for(let i=0;i<validity.length;i++){
    const value=normalized[i];
    if(!Number.isFinite(value)||value<0||value>1)return id+' needs normalized depth from Step 5.';
    if(validity[i])foreground++;
  }
  if(!foreground || (input.validPixels!==undefined && foreground!==input.validPixels))
    return id+' has an empty or inconsistent mask. Check Steps 2 and 5.';
  return undefined;
}
