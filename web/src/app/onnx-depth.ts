import * as ort from 'onnxruntime-web';

let sessionPromise: Promise<ort.InferenceSession> | undefined;

function getSession(): Promise<ort.InferenceSession> {
  if (!sessionPromise) {
    // Cross-origin isolation is not guaranteed in every deployment. Keep a
    // deterministic single-thread fallback unless the browser explicitly
    // exposes the safe shared-memory capability.
    ort.env.wasm.numThreads = globalThis.crossOriginIsolated ? Math.min(4, globalThis.navigator?.hardwareConcurrency || 1) : 1;
    ort.env.wasm.simd = true;
    ort.env.wasm.proxy = false;
    ort.env.wasm.wasmPaths = '/ort/';
    sessionPromise = ort.InferenceSession.create('/models/depth/model_quantized.onnx', {executionProviders: ['wasm']});
  }
  return sessionPromise;
}

export async function inferDepth(rgba: Uint8Array, width: number, height: number, binary?: Uint8Array): Promise<{values: Float32Array; validity: Uint8Array}> {
  const targetShortEdge = 518;
  const scale = targetShortEdge / Math.min(width, height);
  const roundPatch = (value: number) => Math.max(14, Math.round(value / 14) * 14);
  const inputWidth = roundPatch(width * scale), inputHeight = roundPatch(height * scale);
  ort.env.wasm.wasmPaths = '/ort/';
  const session = await getSession();
  const source = new OffscreenCanvas(width, height), sourceContext = source.getContext('2d');
  if (!sourceContext) throw new Error('Depth source canvas unavailable');
  sourceContext.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  const inputCanvas = new OffscreenCanvas(inputWidth, inputHeight), inputContext = inputCanvas.getContext('2d', {willReadFrequently: true});
  if (!inputContext) throw new Error('Depth input canvas unavailable');
  inputContext.drawImage(source, 0, 0, inputWidth, inputHeight);
  const pixels = inputContext.getImageData(0, 0, inputWidth, inputHeight).data, input = new Float32Array(3 * inputWidth * inputHeight);
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  for (let i = 0; i < inputWidth * inputHeight; i++) for (let c = 0; c < 3; c++) input[c * inputWidth * inputHeight + i] = (pixels[i * 4 + c] / 255 - mean[c]) / std[c];
  const output = await session.run({pixel_values: new ort.Tensor('float32', input, [1, 3, inputHeight, inputWidth])});
  const data = output['predicted_depth']?.data;
  const outputDims = output['predicted_depth']?.dims || [];
  const outputHeight = Number(outputDims[outputDims.length - 2]), outputWidth = Number(outputDims[outputDims.length - 1]);
  if (!(data instanceof Float32Array) || !Number.isInteger(outputWidth) || !Number.isInteger(outputHeight) || data.length !== outputWidth * outputHeight) throw new Error('Unexpected depth model output');
  let min = Infinity, max = -Infinity; for (const value of data) { min = Math.min(min, value); max = Math.max(max, value); }
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) throw new Error('Depth output has no usable finite range');
  const map = new Uint8ClampedArray(outputWidth * outputHeight * 4);
  for (let i = 0; i < data.length; i++) { const raw = Number(data[i]); if (!Number.isFinite(raw)) throw new Error('Depth output contains NaN or Infinity'); const value = Math.round((raw - min) / (max - min) * 255); map.set([value, value, value, 255], i * 4); }
  const depthCanvas = new OffscreenCanvas(outputWidth, outputHeight), depthContext = depthCanvas.getContext('2d');
  if (!depthContext) throw new Error('Depth output canvas unavailable');
  depthContext.putImageData(new ImageData(map, outputWidth, outputHeight), 0, 0);
  sourceContext.clearRect(0, 0, width, height); sourceContext.drawImage(depthCanvas, 0, 0, width, height);
  const resized = sourceContext.getImageData(0, 0, width, height).data, values = new Float32Array(width * height), validity = new Uint8Array(width * height);
  for (let i = 0; i < values.length; i++) { const valid = binary ? binary[i] >= 128 : rgba[i * 4 + 3] >= 128; values[i] = valid ? resized[i * 4] / 255 : 0; validity[i] = valid ? 255 : 0; }
  return {values, validity};
}
