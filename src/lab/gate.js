// Bounded concurrency gate for detail requests. Waiting callers stay in a FIFO
// queue and are explicitly distinguished from calls currently being processed.
// A caller that gives up while queued never occupies processing capacity; a
// caller that gives up while processing releases its slot immediately.
export class DetailGate {
  constructor(capacity) {
    if (capacity !== null && (!Number.isInteger(capacity) || capacity < 1)) {
      throw new RangeError('invalid detail capacity');
    }
    this.capacity = capacity;
    this.running = 0;
    this.queue = [];
    this.maxRunning = 0;
    this.maxQueueDepth = 0;
    this.abortedQueued = 0;
    this.abortedProcessing = 0;
  }

  get limited() {
    return this.capacity !== null;
  }

  acquire(record) {
    if (!this.limited) {
      record.processingStartedMs = record.arrivedMs;
      record.waited = false;
      return Promise.resolve();
    }
    if (this.running < this.capacity) {
      this.running += 1;
      this.maxRunning = Math.max(this.maxRunning, this.running);
      record.processingStartedMs = record.arrivedMs;
      record.waited = false;
      record.running = true;
      return Promise.resolve();
    }
    record.waited = true;
    record.running = false;
    this.queue.push(record);
    this.maxQueueDepth = Math.max(this.maxQueueDepth, this.queue.length);
    return new Promise((resolve, reject) => {
      record.resume = resolve;
      record.cancel = reject;
    });
  }

  // Called when the client goes away before the response finished.
  abort(record) {
    const position = this.queue.indexOf(record);
    if (position >= 0) {
      this.queue.splice(position, 1);
      this.abortedQueued += 1;
      record.cancel(Object.assign(new Error('request aborted while queued'), {code: 'QUEUE_ABORT'}));
      return 'queued';
    }
    if (record.running) {
      this.abortedProcessing += 1;
      record.running = false;
      if (this.limited) {
        this.running -= 1;
        this.pump();
      }
      return 'processing';
    }
    return 'idle';
  }

  release(record) {
    if (!this.limited || !record.running) return;
    record.running = false;
    this.running -= 1;
    this.pump();
  }

  pump() {
    while (this.running < this.capacity && this.queue.length) {
      const next = this.queue.shift();
      this.running += 1;
      this.maxRunning = Math.max(this.maxRunning, this.running);
      next.running = true;
      next.processingStartedMs = performance.now();
      next.resume();
    }
  }

  snapshot() {
    return {
      capacity: this.capacity,
      running: this.running,
      queued: this.queue.length,
      maxRunning: this.maxRunning,
      maxQueueDepth: this.maxQueueDepth,
      abortedQueued: this.abortedQueued,
      abortedProcessing: this.abortedProcessing,
    };
  }
}

// Delay that settles as soon as the owning request is aborted so that a timed
// out user stops occupying the worker instead of sitting out the full delay.
export function cancellableDelay(durationMs, signal) {
  if (!durationMs) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, durationMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('processing cancelled'), {code: 'PROCESS_ABORT'}));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, {once: true});
  });
}
