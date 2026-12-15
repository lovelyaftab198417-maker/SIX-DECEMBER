import { alignOpposing } from './volume-alignment';

describe('Opposing camera masks', () => {
  const view = (id: string, x: number, y: number) => {
    const mask = new Array<number>(64 * 64).fill(0);
    for (let row = y; row < y + 32; row++) mask.fill(255, row * 64 + x, row * 64 + x + 12);
    return {id, width: 64, height: 64, mask};
  };

  it('mirrors only for comparison and recovers translations without changing area', () => {
    const ref = view('right', 16, 12);
    const other = view('left', 33, 14);
    const result = alignOpposing(ref, other);
    expect(result.after).toBe(1);
    expect(result.dx).toBe(3);
    expect(result.dy).toBe(-2);
    expect(other.mask).toEqual(view('left', 36, 12).mask);
    expect(ref.mask).toEqual(view('right', 16, 12).mask);
  });

  it('leaves aligned views intact and rejects dimension mismatches', () => {
    const a = view('front', 0, 0), b = view('back', 52, 0);
    const original = b.mask;
    expect(alignOpposing(a, b).after).toBe(1);
    expect(b.mask).toBe(original);
    expect(() => alignOpposing(a, {...b, width: 63})).toThrow(/dimensions/);
  });
});
