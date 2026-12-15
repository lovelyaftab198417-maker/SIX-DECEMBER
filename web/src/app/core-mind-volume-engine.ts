export interface VolumePlan {
  action:'stop'|'single'|'compare'|'hull';
  reason:string;
}

export function planVolume(count:number, cameras:string[], issue?:string):VolumePlan {
  if(issue)return {action:'stop',reason:issue};
  if(cameras.length===1)return {action:'stop',reason:'Assign at least one more calibrated view or clear this assignment.'};
  if(cameras.length>=2)return {action:'hull',reason:'Use visual hull with '+cameras.join(', ')+'. Verify camera alignment before running.'};
  if(!count)return {action:'stop',reason:'Process a depth map in Step 5 or assign calibrated masks in Multi-view mode.'};
  if(count===1)return {action:'single',reason:'Estimate thickness from the available depth map.'};
  return {action:'compare',reason:'Compare '+count+' independent volumes. To combine views, assign calibrated cameras in Multi-view mode.'};
}
