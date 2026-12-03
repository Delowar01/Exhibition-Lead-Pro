// Test support: run `fn` with uncaught exceptions CAPTURED instead of reported (the test runner's own listeners are
// set aside for the duration and restored afterwards) and return what escaped. A stream 'error' event nobody owns
// is thrown from a process.nextTick callback, i.e. it surfaces here — the in-process stand-in for "the process
// would have terminated". Never used outside tests.
export async function uncaughtDuring(fn: () => Promise<void>, settleTurns = 3): Promise<unknown[]> {
  const escaped: unknown[] = [];
  const saved = process.rawListeners("uncaughtException") as Array<(err: Error) => void>;
  process.removeAllListeners("uncaughtException");
  const capture = (err: unknown) => void escaped.push(err);
  process.on("uncaughtException", capture);
  try {
    await fn();
    for (let i = 0; i < settleTurns; i++) await new Promise<void>((r) => setImmediate(r));
  } finally {
    process.removeListener("uncaughtException", capture);
    for (const l of saved) process.on("uncaughtException", l);
  }
  return escaped;
}
