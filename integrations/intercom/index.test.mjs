import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { startCompatibilityModules } from '../../src/compat/compatibility.mjs';
import { CompatibilityServices } from '../../src/compat/compatibility-services.mjs';

const intercom = fileURLToPath(new URL('./index.mjs', import.meta.url));

test('Intercom maps its custom messages as inputs until shutdown', async () => {
  const services = new CompatibilityServices(),
    manager = startCompatibilityModules([{ module: intercom }], services);
  await manager.ready;
  try {
    assert.deepEqual(services.readInputs.snapshot(), [
      { id: 'pi-intercom', inputCustomTypes: ['intercom_message'] },
    ]);
    assert.throws(
      () => services.readInputs.register('conflict', ['intercom_message']),
      /INVALID_READ_ADAPTER/,
    );
  } finally {
    await manager.stop();
  }
  assert.deepEqual(services.readInputs.snapshot(), []);
});
