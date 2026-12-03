import { createRequire } from 'node:module';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { EARS, createExampleEars } = require('../electron/example-ears.cjs');
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

describe('the example ears on the desktop', () => {
  async function setup() {
    const userData = await mkdtemp(path.join(tmpdir(), 'veacom-example-ears-')), folder = await mkdtemp(path.join(tmpdir(), 'veacom-example-dev-'));
    directories.push(userData, folder);
    return { userData, folder };
  }

  it('knows two ears by fixed names', () => {
    assert.deepEqual(EARS, { GAMMA: 'ear_GAMMA.json', ZETA: 'ear_ZETA.json' });
  });

  it('reads an ear from userData first, then the development folder, and says when it is not there', async () => {
    const { userData, folder } = await setup();
    const ears = createExampleEars({ userData, folder });
    assert.equal(await ears.get('GAMMA'), null);
    await writeFile(path.join(folder, 'ear_GAMMA.json'), '{"from":"folder"}');
    assert.equal(String(await ears.get('GAMMA')), '{"from":"folder"}');
    await mkdir(path.join(userData, 'example-ears'));
    await writeFile(path.join(userData, 'example-ears', 'ear_GAMMA.json'), '{"from":"userData"}');
    assert.equal(String(await ears.get('GAMMA')), '{"from":"userData"}');
    assert.equal(await createExampleEars({ userData: folder, folder: '' }).get('ZETA'), null, 'No folder named: userData only.');
    const plain = path.join(folder, 'plain-file');
    await writeFile(plain, '');
    assert.equal(await createExampleEars({ userData: plain, folder: '' }).get('GAMMA'), null, 'A path through a file holds no ear either.');
  });

  it('says why it could not read an ear that is there, rather than that it is not there',
    { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'chmod cannot deny reading here' : false }, async () => {
      const { userData, folder } = await setup();
      const file = path.join(folder, 'ear_GAMMA.json');
      await writeFile(file, '{}');
      await chmod(file, 0);
      // The page is told the system's error code and never the file's path.
      await assert.rejects(createExampleEars({ userData, folder }).get('GAMMA'), { message: 'unreadable EACCES' });
    });

  it('takes no other name and no file over the limit', async () => {
    const { userData, folder } = await setup();
    const ears = createExampleEars({ userData, folder, maxBytes: 8 });
    for (const name of ['../ear_GAMMA', 'ear_GAMMA.json', 'toString', 7]) await assert.rejects(ears.get(name), /Unknown example ear/);
    await writeFile(path.join(folder, 'ear_ZETA.json'), '0123456789');
    await assert.rejects(ears.get('ZETA'), { message: 'size' });
  });
});
