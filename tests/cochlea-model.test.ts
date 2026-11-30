import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { FILES, createCochleaModel } = require('../electron/cochlea-model.cjs');
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

describe('the research inner-ear model on the desktop', () => {
  async function setup() {
    const userData = await mkdtemp(path.join(tmpdir(), 'veacom-cochlea-model-')), folder = await mkdtemp(path.join(tmpdir(), 'veacom-cochlea-dev-'));
    directories.push(userData, folder);
    const bytes = Buffer.from(Array.from({ length: 2048 }, (_, i) => (i * 13 + 5) % 256));
    const entry = { file: 'f0s0_loc.onnx', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    return { userData, folder, bytes, files: { loc: entry, fine: { ...entry, file: 'f0s0_fine.onnx' } } };
  }

  it('pins the two graphs of f0s0 as exported', () => {
    assert.deepEqual(Object.keys(FILES), ['loc', 'fine']);
    assert.equal(FILES.loc.sha256, '77c753eb13d27c8be589a3a83d999e3da4b21a2776ed771faf7bc0ac93ad914d');
    assert.equal(FILES.fine.sha256, 'f4694215585875ca0d584a27b2f0f46795dfbb4b4afdd8d8b0e536539cac04aa');
  });

  it('reads a graph from userData or the development folder only when its size and SHA-256 match', async () => {
    const { userData, folder, bytes, files } = await setup();
    const model = createCochleaModel({ userData, folder, files });
    await assert.rejects(model.get('loc'), /not on this computer/);
    await writeFile(path.join(folder, 'f0s0_loc.onnx'), Buffer.concat([bytes, Buffer.from([1])]));
    await assert.rejects(model.get('loc'), /not on this computer/, 'A file of another size is not the model.');
    await writeFile(path.join(folder, 'f0s0_loc.onnx'), bytes.map(byte => byte ^ 1));
    await assert.rejects(model.get('loc'), /not on this computer/, 'A file with another hash is not the model.');
    await writeFile(path.join(folder, 'f0s0_loc.onnx'), bytes);
    assert.deepEqual(await model.get('loc'), bytes);
    await mkdir(path.join(userData, 'cochlea-model'));
    await writeFile(path.join(userData, 'cochlea-model', `${files.loc.sha256}.onnx`), bytes);
    assert.deepEqual(await createCochleaModel({ userData, folder: undefined, files }).get('loc'), bytes, 'A kept file needs no development folder.');
    for (const part of ['other', '../loc', 7]) await assert.rejects(model.get(part), /Unknown model file/);
  });
});
