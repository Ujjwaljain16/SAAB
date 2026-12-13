import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoalescedRunner, runWithDeadline, ProblemTimeoutError } from '../concurrency_utils.js';

test('createCoalescedRunner runs leader once for concurrent callers and resets after settlement or error', async () => {
  let invocations = 0;
  let shouldFail = false;

  const coalesced = createCoalescedRunner(async (tag) => {
    invocations += 1;
    await new Promise((r) => setTimeout(r, 35));
    if (shouldFail) throw new Error(`auth failed (${tag})`);
    return `ok:${tag}`;
  });

  // Four concurrent callers must trigger only 1 execution
  const results = await Promise.all([
    coalesced('w0'),
    coalesced('w1'),
    coalesced('w2'),
    coalesced('w3')
  ]);

  assert.equal(invocations, 1);
  assert.equal(results.filter((r) => r.leader).length, 1);
  assert.equal(results.filter((r) => !r.leader).length, 3);

  // If leader rejects, subsequent attempts must NOT stay stuck on failed promise
  shouldFail = true;
  await assert.rejects(() => coalesced('retry1'), /auth failed/);
  shouldFail = false;
  const recovered = await coalesced('retry2');
  assert.equal(recovered.leader, true);
  assert.equal(recovered.result, 'ok:retry2');
  assert.equal(invocations, 3);
});

test('runWithDeadline resolves fast tasks normally and invokes onTimeout before rejecting stalled work', async () => {
  const ok = await runWithDeadline(async () => 'done', { timeoutMs: 200, label: 'fast' });
  assert.equal(ok, 'done');

  let cleanupCalled = false;
  await assert.rejects(
    () =>
      runWithDeadline(
        () => new Promise(() => {}), // never resolves
        {
          timeoutMs: 30,
          label: 'Hung Q99',
          onTimeout: async () => {
            cleanupCalled = true;
          }
        }
      ),
    (err) => err instanceof ProblemTimeoutError && err.code === 'PROBLEM_TIMEOUT' && /Hung Q99/.test(err.message)
  );
  assert.equal(cleanupCalled, true);
});
