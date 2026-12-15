import {atlasPlan, orthographicProjection, textureRect} from './uv-input';

describe('Step 08 UV inputs', () => {
  it('fits atlas and visibility buffers together without changing face count', () => {
    const p=atlasPlan(120000, 1024*1024, 32, 8);
    expect(p.tile).toBe(5);
    expect(p.width*p.height*4+16*1024*1024).toBeLessThanOrEqual(32*1048576);
    const small=atlasPlan(4,16,8,8);
    expect([small.width,small.height]).toEqual([16,16]);
  });
  it('rejects unaffordable atlas sizes and invalid tiles', () => {
    expect(()=>atlasPlan(1000000, 100, 8, 8)).toThrow(/budget/);
    expect(()=>atlasPlan(4,16,16,2)).toThrow(/tile/);
  });
  it('carries through camera orientation and off-center orthographic ranges', () => {
    const p=orthographicProjection({origin:[4,1,-2],right:[0,0,-1],up:[0,1,0],
      forward:[-1,0,0],scale_or_focal:[4,6]});
    expect(p.horizontal_range).toEqual([0,4]);
    expect(p.vertical_range).toEqual([-2,4]);
    expect(p.outward[0]).toBe(1);
    expect(p.horizontal).toEqual([0,0,-1]);
  });
  it('uses the same centered placement as the depth mask for odd padding', () => {
    expect(textureRect(80,40,101,100)).toEqual({x:0,y:24,width:101,height:51});
    expect(textureRect(100,100,200,150)).toEqual({x:25,y:0,width:150,height:150});
  });
});
