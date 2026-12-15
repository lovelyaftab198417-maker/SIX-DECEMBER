import { removeSmallIslands } from './geometry-islands';

describe('Geometry island filtering', () => {
  it('keeps the main part and removes only an isolated voxel without wrapping rows', () => {
    const bits = new Uint8Array(16 * 32 * 32 / 8);
    // 10 complete rows plus an isolated voxel after a full empty row.
    bits.fill(255, 0, 1280);
    bits[1535] = 128;
    const original = bits.slice();
    const count = removeSmallIslands(bits, [32, 16, 32], 10241, 1048576);
    expect(count).toBe(1);
    expect(bits[1535]).toBe(0);
    expect(bits.slice(0,1280)).toEqual(original.slice(0,1280));
  });
  it('rejects an undersized scratch budget before allocating the queue', () => {
    const bits = new Uint8Array(2048).fill(255);
    expect(() => removeSmallIslands(bits,[32,16,32],16384,100)).toThrow(/budget/);
  });
});
