import type {DepthOutput} from './object-depth-workbench';
import {inspectDepth} from './core-mind-volume-tool';
import {planVolume,type VolumePlan} from './core-mind-volume-engine';

export function reviewVolume(depths:readonly DepthOutput[], views:readonly {id:string;file?:File}[],
  assignments:Record<string,string>):VolumePlan {
  const cameras=views.filter(v=>assignments[v.id]||v.file).map(v=>v.id);
  const ids=cameras.map(id=>assignments[id]).filter(Boolean);
  if(new Set(ids).size!==ids.length)return planVolume(0,[], 'Each camera needs a different Step 5 source.');
  const inputs=cameras.length?ids.map(id=>depths.find(d=>d.id===id)):depths;
  for(const input of inputs){
    const issue=input?inspectDepth(input):'Missing Step 5 source. Reassign the camera.';
    if(issue)return planVolume(0,[],issue);
  }
  return planVolume(depths.length,cameras);
}
