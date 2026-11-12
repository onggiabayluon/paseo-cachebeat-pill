import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRunner, createRunnerSet } from "./refresher.ts";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 }));
afterEach(() => mock.timers.reset());

test("only one call is in flight, a burst during a call gives one trailing call", async () => {
  const calls: ReturnType<typeof deferred<number>>[] = [];
  const applied: number[] = [];
  const runner = createRunner(() => { const d = deferred<number>(); calls.push(d); return d.promise; }, (v) => applied.push(v), { gapMs: 2000 });
  runner.request();
  runner.request();
  runner.request();
  assert.equal(calls.length, 1);
  calls[0].resolve(1);
  await flush();
  assert.deepEqual(applied, [1]);
  assert.equal(calls.length, 1, "trailing call waits for the gap");
  mock.timers.tick(2000);
  assert.equal(calls.length, 2);
  calls[1].resolve(2);
  await flush();
  mock.timers.tick(10_000);
  assert.equal(calls.length, 2, "a burst gives exactly one trailing call");
  assert.deepEqual(applied, [1, 2]);
});

test("the gap is start to start", async () => {
  const calls: ReturnType<typeof deferred<number>>[] = [];
  const runner = createRunner(() => { const d = deferred<number>(); calls.push(d); return d.promise; }, () => {}, { gapMs: 2000 });
  runner.request();
  runner.request();
  mock.timers.tick(1500);
  calls[0].resolve(1); // completes 1.5 s after start
  await flush();
  mock.timers.tick(499);
  assert.equal(calls.length, 1);
  mock.timers.tick(1);
  assert.equal(calls.length, 2, "starts 2 s after the previous start, not 2 s after completion");
  calls[1].resolve(2);
  await flush();
  // a slow call finishing after the gap lets the trailing call start at once
  runner.request();
  mock.timers.tick(2000);
  assert.equal(calls.length, 3);
  runner.request();
  mock.timers.tick(5000);
  calls[2].resolve(3);
  await flush();
  assert.equal(calls.length, 4);
});

test("a rejection is not applied and the next request runs normally", async () => {
  const calls: ReturnType<typeof deferred<number>>[] = [];
  const applied: number[] = [];
  const runner = createRunner(() => { const d = deferred<number>(); calls.push(d); return d.promise; }, (v) => applied.push(v), { gapMs: 2000 });
  runner.request();
  calls[0].reject(new Error("boom"));
  await flush();
  assert.deepEqual(applied, []);
  mock.timers.tick(2000);
  runner.request();
  assert.equal(calls.length, 2);
  calls[1].resolve(7);
  await flush();
  assert.deepEqual(applied, [7]);
});

test("dispose cancels the trailing call and ignores an in-flight result", async () => {
  const calls: ReturnType<typeof deferred<number>>[] = [];
  const applied: number[] = [];
  const runner = createRunner(() => { const d = deferred<number>(); calls.push(d); return d.promise; }, (v) => applied.push(v), { gapMs: 2000 });
  runner.request();
  runner.request();
  runner.dispose();
  calls[0].resolve(1);
  await flush();
  mock.timers.tick(10_000);
  assert.equal(calls.length, 1);
  assert.deepEqual(applied, []);
  runner.request();
  assert.equal(calls.length, 1, "a disposed runner never runs again");
});

test("drop then retrack: the old runner cannot apply into the new entry", async () => {
  const calls: { id: string; d: ReturnType<typeof deferred<string>> }[] = [];
  const applied: string[] = [];
  const set = createRunnerSet<string>({
    run: (id) => { const d = deferred<string>(); calls.push({ id, d }); return d.promise; },
    apply: (id, v) => applied.push(`${id}:${v}`),
    gapMs: 2000,
  });
  set.track("a");
  set.request("a");
  set.drop("a");
  set.track("a");
  set.request("a");
  assert.equal(calls.length, 2);
  calls[1].d.resolve("new");
  calls[0].d.resolve("old");
  await flush();
  assert.deepEqual(applied, ["a:new"]);
});

test("a delayed request for a dropped or disposed id cannot recreate a runner", async () => {
  const calls: string[] = [];
  const set = createRunnerSet<string>({ run: async (id) => { calls.push(id); return id; }, apply: () => {}, gapMs: 2000 });
  set.request("ghost");
  assert.deepEqual(calls, []);
  set.track("a");
  set.drop("a");
  set.request("a");
  assert.deepEqual(calls, []);
  set.track("b");
  set.dispose();
  set.request("b");
  set.track("b");
  set.request("b");
  assert.deepEqual(calls, []);
});
