import test from 'node:test';
import assert from 'node:assert/strict';
import { settleBroadcastPageResources } from '../src/lib/broadcast-page-resources.ts';

const success = data => Promise.resolve({ success: true, data });
const rejected = () => Promise.reject(new Error('API error: 403'));

test('staff: rejected emergency status cannot hide available broadcast data', async () => {
  const results = await settleBroadcastPageResources(
    success([{ id: 'draft-a' }]), success([{ id: 'tag-a' }]), success([{ id: 'segment-a' }]), rejected()
  );
  assert.deepEqual(results.slice(0, 3).map(result => result.value.data), [
    [{ id: 'draft-a' }], [{ id: 'tag-a' }], [{ id: 'segment-a' }],
  ]);
  assert.equal(results[3].status, 'rejected');
});

test('each fallible API preserves all other fulfilled results', async () => {
  for (let failed = 0; failed < 4; failed++) {
    const inputs = Array.from({ length: 4 }, (_, index) => index === failed ? rejected() : success(index));
    const results = await settleBroadcastPageResources(...inputs);
    results.forEach((result, index) => {
      assert.equal(result.status, index === failed ? 'rejected' : 'fulfilled');
      if (result.status === 'fulfilled') assert.equal(result.value.data, index);
    });
  }
});

test('paused and unpaused remain distinct; neither is fabricated on failure', async () => {
  for (const paused of [true, false]) {
    const results = await settleBroadcastPageResources(success([]), success([]), success([]), success({ paused }));
    assert.deepEqual(results[3], { status: 'fulfilled', value: { success: true, data: { paused } } });
  }
});
