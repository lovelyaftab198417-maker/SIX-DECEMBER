import { RAM_LIMITS, RAM_PROFILE_KEYS } from './ram-profile';
import { batchFrame, insideFrame, sourceSize } from './step-one-frame';

describe('Step 1 image alignment', () => {
  it('preserves dimensions for views that already match', () => {
    const size = { width: 512, height: 768 };
    expect(batchFrame(Array(6).fill(size), RAM_LIMITS['8gb'])).toEqual(size);
    expect(insideFrame(size, size)).toEqual({...size, x: 0, y: 0});
  });

  it('centers mixed orientations without stretching or cropping', () => {
    const wide = {width: 800, height: 400};
    const tall = {width: 400, height: 800};
    const frame = batchFrame([wide, tall], RAM_LIMITS['8gb']);
    expect(frame).toEqual(batchFrame([tall, wide], RAM_LIMITS['8gb']));
    expect(insideFrame(wide, frame)).toEqual({...wide, x: 0, y: 200});
    expect(insideFrame(tall, frame)).toEqual({...tall, x: 200, y: 0});
  });

  it('checks the combined frame against both RAM limits at all tiers', () => {
    for (const tier of RAM_PROFILE_KEYS) {
      const limits = RAM_LIMITS[tier];
      const frame = batchFrame([{width: 4000, height: 500}, {width: 500, height: 4000}], limits);
      expect(frame.width * frame.height).toBeLessThanOrEqual(limits.maxImagePixels);
      expect(Math.max(frame.width,frame.height)).toBeLessThanOrEqual(limits.maxImageSide);
      const thin = insideFrame({width: 1, height: 16000}, frame);
      expect(thin.width).toBe(1);
      expect(thin.y + thin.height).toBeLessThanOrEqual(frame.height);
    }
  });

  it('rejects empty files before allocating a bitmap', async () => {
    await expect(sourceSize(new File([], 'empty.png'))).rejects.toThrow('Empty image');
  });
});
