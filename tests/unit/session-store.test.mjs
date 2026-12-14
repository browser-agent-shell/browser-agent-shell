// Session state has one writer: concurrent updates must all survive.
import assert from 'node:assert/strict';
import test from 'node:test';

const store = {};
const delay = () => new Promise((r) => setTimeout(r, Math.random() * 5));
globalThis.chrome = {
  storage: {
    session: {
      async get(key) {
        await delay();
        return { [key]: store[key] === undefined ? undefined : structuredClone(store[key]) };
      },
      async set(items) {
        await delay();
        Object.assign(store, structuredClone(items));
      },
    },
  },
};

const { readSession, updateSession } = await import('../../extension/src/session-store.js');

test('updates started together all survive (pause and ownership at once)', async () => {
  await Promise.all([
    updateSession({ lease: { paused: true } }),
    updateSession((s) => ({ owned: { ...(s.owned ?? {}), 7: { owned: true } } })),
    updateSession((s) => ({ owned: { ...(s.owned ?? {}), 8: { owned: true } } })),
    updateSession({ plan: { steps: [] } }),
  ]);
  const state = await readSession();
  assert.equal(state.lease?.paused, true);
  assert.deepEqual(Object.keys(state.owned).sort(), ['7', '8']);
  assert.deepEqual(state.plan, { steps: [] });
});

test('a failed update does not block the next one', async () => {
  await assert.rejects(updateSession(() => { throw new Error('boom'); }), /boom/);
  await updateSession({ after: 1 });
  assert.equal((await readSession()).after, 1);
});
