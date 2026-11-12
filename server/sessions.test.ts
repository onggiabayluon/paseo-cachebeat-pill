import { test } from "node:test";
import assert from "node:assert/strict";
import { TranscriptCache, pickSessionId } from "./sessions.ts";

test("pickSessionId prefers runtimeInfo, then persistence, else null", () => {
  assert.equal(pickSessionId({ runtimeInfo: { sessionId: "R" } }, { persistence: { sessionId: "P" } }), "R");
  assert.equal(pickSessionId({ runtimeInfo: null }, { persistence: { sessionId: "P" } }), "P");
  assert.equal(pickSessionId({}, { persistence: null }), null);
  assert.equal(pickSessionId({ runtimeInfo: { sessionId: "" } }, {}), null);
});

test("TranscriptCache re-finds when the id changes, including A to B to A", async () => {
  const finds: string[] = [];
  const evicted: string[] = [];
  const cache = new TranscriptCache(async (id) => { finds.push(id); return `/p/${id}.jsonl`; }, (p) => evicted.push(p));
  assert.equal(await cache.resolve("agent", "A"), "/p/A.jsonl");
  assert.equal(await cache.resolve("agent", "A"), "/p/A.jsonl");
  assert.deepEqual(finds, ["A"]);
  assert.equal(await cache.resolve("agent", "B"), "/p/B.jsonl");
  assert.equal(await cache.resolve("agent", "A"), "/p/A.jsonl");
  assert.deepEqual(finds, ["A", "B", "A"]);
  assert.deepEqual(evicted, ["/p/A.jsonl", "/p/B.jsonl"]);
});

test("TranscriptCache returns null and forgets when the transcript is missing", async () => {
  let exists = false;
  const cache = new TranscriptCache(async (id) => (exists ? `/p/${id}.jsonl` : null));
  assert.equal(await cache.resolve("a", "A"), null);
  exists = true;
  assert.equal(await cache.resolve("a", "A"), "/p/A.jsonl");
  cache.clear();
});

test("a slow find for an older id cannot overwrite a newer one", async () => {
  const gates = new Map<string, () => void>();
  const finds: string[] = [];
  const cache = new TranscriptCache((id) => new Promise((res) => { finds.push(id); gates.set(id, () => res(`/p/${id}.jsonl`)); }));
  const first = cache.resolve("a", "A");
  const second = cache.resolve("a", "B");
  gates.get("B")!();
  await second;
  gates.get("A")!();
  await first;
  await cache.resolve("a", "B");
  assert.deepEqual(finds, ["A", "B"], "B is served from the cache");
});
