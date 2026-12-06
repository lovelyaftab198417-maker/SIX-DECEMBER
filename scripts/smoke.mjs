import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import path from 'node:path';

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, check]);
}

function objectPng(kind) {
  const width = 96, height = 96;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inside = kind === 'rounded'
        ? ((x - 48) ** 2 / 32 ** 2 + (y - 48) ** 2 / 34 ** 2 < 1)
        : x >= 22 && x <= 74 && y >= 14 && y <= 81;
      const offset = y * (1 + width * 4) + 1 + x * 4;
      raw[offset] = kind === 'rounded' ? 45 : 230;
      raw[offset + 1] = kind === 'rounded' ? 162 : 140;
      raw[offset + 2] = kind === 'rounded' ? 224 : 55;
      raw[offset + 3] = inside ? 255 : 0;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const origin = process.env.OBJECT_ENGINE_URL || 'http://127.0.0.1:8789';
const health = await fetch(`${origin}/api/health`);
assert.equal(health.status, 200, 'Start the local Rust service first.');
const manifest = {
  bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
  resolution: [24, 24, 24],
  views: [
    { id: 'camera_z', projection: { horizontal: [1, 0, 0], vertical: [0, 1, 0], outward: [0, 0, 1], horizontal_range: [-1, 1], vertical_range: [-1, 1] } },
    { id: 'camera_x', projection: { horizontal: [0, 0, -1], vertical: [0, 1, 0], outward: [1, 0, 0], horizontal_range: [-1, 1], vertical_range: [-1, 1] } },
  ],
  material: { base_color: [1, 1, 1, 1], roughness: 0.8, metallic: 0 },
};
const body = new FormData();
body.append('manifest', JSON.stringify(manifest));
body.append('view:camera_z', new Blob([objectPng('rounded')], { type: 'image/png' }), 'camera_z.png');
body.append('view:camera_x', new Blob([objectPng('box')], { type: 'image/png' }), 'camera_x.png');
const response = await fetch(`${origin}/api/objects/reconstruct`, { method: 'POST', body });
const bytes = Buffer.from(await response.arrayBuffer());
assert.equal(response.status, 200, bytes.toString('utf8', 0, 500));
assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
assert.equal(bytes.readUInt32LE(8), bytes.length);
const jsonLength = bytes.readUInt32LE(12);
const document = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLength));
assert.equal(document.asset.version, '2.0');
assert.equal(document.images.length, 2);
assert(document.meshes[0].primitives.length > 0);
assert(document.meshes[0].extras.geometryEvidence.inferredFaces > 0);
const output = path.resolve('outputs/object-smoke.glb');
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, bytes);
console.log(`PASS: local Rust API exported ${response.headers.get('x-object-faces')} triangles to ${output}`);
