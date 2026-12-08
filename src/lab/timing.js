// Shared derivation of detail request timing from raw server timestamps.
// Used both when building evidence and when re-verifying a stored report so
// the queue/processing decomposition can never drift between the two paths.
export function deriveDetailTiming(record) {
  const neverProcessed = record.processingStartedMs === null;
  const started = neverProcessed ? null : record.processingStartedMs - record.arrivedMs;
  // A request aborted while queued never occupies a worker: its whole
  // lifetime is queue waiting and its processing time is zero.
  const queueWaitMs = neverProcessed && record.finishedMs !== null
    ? record.finishedMs - record.arrivedMs
    : started;
  const processingMs = record.finishedMs === null || neverProcessed
    ? 0
    : record.finishedMs - record.processingStartedMs;
  const totalMs = record.finishedMs === null ? null : record.finishedMs - record.arrivedMs;
  return {queueWaitMs, processingMs, totalMs};
}
