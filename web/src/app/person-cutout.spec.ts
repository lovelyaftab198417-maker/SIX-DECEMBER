import { preparePersonCutout } from './person-cutout';

describe('person cutout', () => {
  it('rejects non-PNG files before decoding', async () => {
    const file = new File(['image'], 'photo.jpg', { type: 'image/jpeg' });
    await expect(preparePersonCutout(file)).rejects.toThrow('Choose a PNG image.');
  });

  it('rejects files over the preparation limit before decoding', async () => {
    const file = new File([new Uint8Array(16 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' });
    await expect(preparePersonCutout(file)).rejects.toThrow('Image exceeds the 16 MiB preparation limit.');
  });
});
