import assert from 'node:assert/strict';
import test from 'node:test';
import { InvalidOsteotomySurface, saveOsteotomyExport } from '../src/imaging/surgical/osteotomyExport';
import { translate } from '../src/i18n';

const data = new ArrayBuffer(1084);
const archive = { suffix: '-fragments.zip' as const, data, possibleOverlap: true };
const surface = { suffix: '.stl' as const, data, possibleOverlap: false };
const name = 'veacom-osteotomy-r-femur';
const current = () => true;

test('reports desktop save, cancellation and write failure from the file bridge', async () => {
  const notice = await saveOsteotomyExport(Promise.resolve(archive), name, 2, {
    async saveFile(path, bytes) {
      assert.equal(path, name + '-fragments.zip');
      assert.equal(bytes, data);
      return path;
    },
  }, current);
  assert.ok(notice);
  assert.equal(translate('en', notice.key, notice.params), 'Exported 2 separate STL files. The fragments may overlap.');

  const cancelled = await saveOsteotomyExport(Promise.resolve(archive), name, 2, { saveFile: async () => null }, current);
  assert.equal(cancelled?.key, 'view3d.exportCancelled');
  const failed = await saveOsteotomyExport(Promise.resolve(surface), name, 1, {
    async saveFile() { throw new Error('disk full'); },
  }, current);
  assert.deepEqual(failed, { key: 'view3d.stlFailed', params: { error: 'disk full' } });

  const invalid = await saveOsteotomyExport(Promise.reject(new InvalidOsteotomySurface('open edge')), name, 2, {
    saveFile: () => assert.fail('invalid geometry must never reach the file dialog'),
  }, current);
  assert.equal(invalid?.key, 'ortho3d.ost.invalidExportSurface');
});

test('reports download dispatch on the browser and keeps the fragment overlap notice', async () => {
  const bridge = { web: true, saveFile: async (path: string) => path };
  const stl = await saveOsteotomyExport(Promise.resolve(surface), name, 1, bridge, current);
  assert.equal(stl?.key, 'ortho3d.ost.stlDownloadStarted');
  const zip = await saveOsteotomyExport(Promise.resolve(archive), name, 2, bridge, current);
  assert.ok(zip);
  assert.match(translate('en', zip.key, zip.params), /Download started.*fragments may overlap/i);
});

test('a plan change before save suppresses the dialog and one during save suppresses the old result', async () => {
  let revision = 1;
  const preparing = Promise.resolve().then(() => { revision++; return archive; });
  const pending = saveOsteotomyExport(preparing, name, 2, {
    saveFile: () => assert.fail('must not open a save dialog for a replaced plan'),
  }, () => revision === 1);
  assert.equal(await pending, null);

  const saving = saveOsteotomyExport(Promise.resolve(archive), name, 2, {
    async saveFile() { revision++; return name + archive.suffix; },
  }, () => revision === 2);
  assert.equal(await saving, null);
  assert.equal(revision, 3);
});
