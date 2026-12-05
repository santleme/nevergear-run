// Rewrites the Quaternius animation library with only the clips the game plays (no meshes either).
import { readFileSync, writeFileSync } from 'node:fs';

const KEEP = ['Idle_Loop', 'Walk_Loop', 'Jog_Fwd_Loop', 'Sprint_Loop', 'Dance_Loop'];
const ROOT = new URL('../public/assets/quaternius/animations/', import.meta.url);

const source = readFileSync(new URL('UAL1_Standard.glb', ROOT));
const jsonLength = source.readUInt32LE(12);
const gltf = JSON.parse(source.subarray(20, 20 + jsonLength).toString());
const binary = source.subarray(20 + jsonLength + 8);

gltf.animations = KEEP.map((name) => {
  const clip = gltf.animations.find((a) => a.name === name);
  if (!clip) throw new Error(`Clip ausente: ${name}`);
  return clip;
});
for (const node of gltf.nodes) {
  delete node.mesh;
  delete node.skin;
}
for (const key of ['meshes', 'skins', 'materials', 'textures', 'images', 'samplers']) delete gltf[key];

const accessors = [];
const views = [];
const chunks = [];
const moved = new Map();
let offset = 0;
const keep = (index) => {
  if (moved.has(index)) return moved.get(index);
  const accessor = gltf.accessors[index];
  const view = gltf.bufferViews[accessor.bufferView];
  const size = { SCALAR: 1, VEC3: 3, VEC4: 4 }[accessor.type] * { 5126: 4, 5122: 2, 5120: 1, 5123: 2, 5121: 1 }[accessor.componentType];
  if (view.byteStride && view.byteStride !== size) throw new Error('Accessor intercalado não suportado');
  const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const length = size * accessor.count;
  const padded = Buffer.alloc(Math.ceil(length / 4) * 4);
  binary.copy(padded, 0, start, start + length);
  chunks.push(padded);
  views.push({ buffer: 0, byteOffset: offset, byteLength: length });
  offset += padded.length;
  accessors.push({ ...accessor, bufferView: views.length - 1, byteOffset: 0 });
  moved.set(index, accessors.length - 1);
  return accessors.length - 1;
};
for (const animation of gltf.animations)
  for (const sampler of animation.samplers) {
    sampler.input = keep(sampler.input);
    sampler.output = keep(sampler.output);
  }
gltf.accessors = accessors;
gltf.bufferViews = views;
gltf.buffers = [{ byteLength: offset }];

const text = Buffer.from(JSON.stringify(gltf));
const json = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, ' ')]);
const body = Buffer.concat(chunks);
const header = (length, type) => {
  const result = Buffer.alloc(8);
  result.writeUInt32LE(length, 0);
  result.write(type, 4, 'latin1');
  return result;
};
const magic = Buffer.alloc(12);
magic.write('glTF', 0);
magic.writeUInt32LE(2, 4);
magic.writeUInt32LE(12 + 16 + json.length + body.length, 8);
const out = Buffer.concat([magic, header(json.length, 'JSON'), json, header(body.length, 'BIN\0'), body]);
writeFileSync(new URL('UAL1_Locomotion.glb', ROOT), out);
console.log(`UAL1_Locomotion.glb: ${(out.length / 1024).toFixed(0)} KB (original ${(source.length / 1024).toFixed(0)} KB)`);
