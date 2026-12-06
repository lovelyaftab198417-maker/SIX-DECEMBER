import type { ImageSegmenter } from '@mediapipe/tasks-vision';

const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite';
let segmenter: Promise<ImageSegmenter> | undefined;

async function getSegmenter(): Promise<ImageSegmenter> {
  if (!segmenter) {
    segmenter = (async () => {
      const { FilesetResolver, ImageSegmenter } = await import('@mediapipe/tasks-vision');
      const fileset = await FilesetResolver.forVisionTasks('/mediapipe/wasm');
      return ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_URL, delegate: 'CPU' },
        runningMode: 'IMAGE',
        outputConfidenceMasks: true,
        outputCategoryMask: false,
      });
    })().catch(error => {
      segmenter = undefined;
      throw error;
    });
  }
  return segmenter;
}

export async function preparePersonCutout(file: File): Promise<File> {
  if (file.type !== 'image/png') throw new Error('Choose a PNG image.');
  if (file.size > 16 * 1024 * 1024) throw new Error('Image exceeds the 16 MiB preparation limit.');
  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width * bitmap.height > 16_777_216) throw new Error('Image exceeds 16 million pixels.');
    const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    if (canvas.width < 8 || canvas.height < 8) throw new Error('Prepared image must be at least 8 pixels on each side.');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Image canvas is unavailable.');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    let existingForeground = 0;
    let existingBackground = 0;
    for (let i = 3; i < image.data.length; i += 4) {
      if (image.data[i] >= 128) existingForeground++; else existingBackground++;
    }
    if (!existingForeground) throw new Error('The PNG has no visible person.');
    if (!existingBackground) {
      const result = (await getSegmenter()).segment(canvas);
      try {
        const masks = result.confidenceMasks;
        const mask = masks?.length === 1 ? masks[0] : masks?.length === 2 ? masks[1] : undefined;
        if (!mask || mask.width !== canvas.width || mask.height !== canvas.height) {
          throw new Error('Person segmentation returned an unexpected mask.');
        }
        const confidence = mask.getAsFloat32Array();
        let foreground = 0;
        let background = 0;
        for (let i = 0; i < confidence.length; i++) {
          const alpha = Math.round(Math.max(0, Math.min(1, confidence[i])) * image.data[i * 4 + 3]);
          image.data[i * 4 + 3] = alpha;
          if (alpha >= 128) foreground++; else background++;
        }
        if (!foreground || !background) throw new Error('Could not separate a person from the background.');
        context.putImageData(image, 0, 0);
      } finally {
        result.close();
      }
    }
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      value => value ? resolve(value) : reject(new Error('Could not encode the transparent PNG.')), 'image/png'));
    if (blob.size > 4 * 1024 * 1024) throw new Error('Prepared PNG exceeds the 4 MiB upload limit.');
    return new File([blob], 'person-cutout.png', { type: 'image/png' });
  } finally {
    bitmap.close();
  }
}
