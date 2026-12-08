import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DetailGate, cancellableDelay} from '../src/lab/gate.js';

function record(id) {
  return {id, arrivedMs: performance.now(), running: false, waited: false, processingStartedMs: null};
}

test('bounded gate keeps waiting requests distinct from processing requests', async () => {
  const gate = new DetailGate(2);
  const first = record(1);
  const second = record(2);
  const third = record(3);
  const fourth = record(4);
  await gate.acquire(first);
  await gate.acquire(second);
  assert.equal(gate.running, 2);
  const waiting = gate.acquire(third);
  gate.acquire(fourth);
  assert.equal(gate.queue.length, 2);
  assert.equal(third.waited, true);
  assert.equal(third.running, false);
  assert.equal(gate.snapshot().maxQueueDepth, 2);
  gate.release(second);
  await waiting;
  assert.equal(third.running, true);
  assert.equal(gate.running, 2);
  assert.equal(gate.queue.length, 1);
  assert.ok(third.processingStartedMs >= third.arrivedMs);
  gate.release(first);
  gate.release(third);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gate.running, 1);
  assert.equal(fourth.running, true);
  gate.release(fourth);
});

test('abort while queued never occupies capacity and rejects the waiter', async () => {
  const gate = new DetailGate(1);
  const worker = record(1);
  await gate.acquire(worker);
  const waiter = record(2);
  const acquisition = gate.acquire(waiter);
  assert.equal(gate.queue.length, 1);
  assert.equal(gate.abort(waiter), 'queued');
  await assert.rejects(acquisition, /aborted while queued/);
  assert.equal(gate.running, 1);
  assert.equal(gate.abortedQueued, 1);
  assert.equal(gate.abortedProcessing, 0);
  // A later caller still only gets one slot; the aborted waiter left no trace.
  const next = record(3);
  const parked = gate.acquire(next);
  assert.equal(gate.queue.length, 1);
  gate.release(worker);
  await parked;
  assert.equal(next.running, true);
  gate.release(next);
});

test('abort while processing frees the worker for the queued caller immediately', async () => {
  const gate = new DetailGate(1);
  const worker = record(1);
  await gate.acquire(worker);
  const waiter = record(2);
  const acquisition = gate.acquire(waiter);
  assert.equal(gate.abort(worker), 'processing');
  await acquisition;
  assert.equal(gate.abortedProcessing, 1);
  assert.equal(waiter.running, true);
  assert.equal(gate.running, 1);
  gate.release(waiter);
  assert.equal(gate.snapshot().maxRunning, 1);
});

test('unbounded gate admits every caller without queueing', async () => {
  const gate = new DetailGate(null);
  assert.equal(gate.limited, false);
  const calls = [record(1), record(2), record(3)];
  await Promise.all(calls.map(item => gate.acquire(item)));
  assert.equal(gate.queue.length, 0);
  assert.deepEqual(calls.map(item => item.waited), [false, false, false]);
  assert.throws(() => new DetailGate(0), /invalid detail capacity/);
  assert.throws(() => new DetailGate(1.5), /invalid detail capacity/);
});

test('cancellable delay resolves normally but rejects immediately on abort', async () => {
  const controller = new AbortController();
  const timer = cancellableDelay(5000, controller.signal);
  controller.abort();
  await assert.rejects(timer, /processing cancelled/);
  const controller2 = new AbortController();
  const fast = cancellableDelay(5, controller2.signal);
  await fast;
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(cancellableDelay(5000, preAborted.signal), /processing cancelled/);
});
