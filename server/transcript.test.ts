import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLive, readWarm, profileStore } from "./transcript.ts";

const rec = (updatedAt: number, enabled = true) => ({ v: 1, enabled, stopped: null, intervalMin: 12, stopAfterHours: 8, since: 1, updatedAt });

test("readLive follows a symlinked profile plugins dir and picks the newest updatedAt", async () => {
  const root = await mkdtemp(join(tmpdir(), "cbpill-"));
  const shared = join(root, "shared-plugins");
  await mkdir(join(shared, "store"), { recursive: true });
  await writeFile(join(shared, "store", "cachebeat_a.json"), JSON.stringify({ "live.S1": rec(5, false) }));
  await writeFile(join(shared, "store", "cachebeat_b.json"), JSON.stringify({ "live.S1": rec(9, true) }));
  await writeFile(join(shared, "store", "other_c.json"), JSON.stringify({ "live.S1": rec(99, false) }));
  await writeFile(join(shared, "store", "cachebeat_bad.json"), "{not json");
  const profile = join(root, ".claude-minimal");
  await mkdir(join(profile, "projects", "slug"), { recursive: true });
  await symlink(shared, join(profile, "plugins"));
  const transcript = join(profile, "projects", "slug", "S1.jsonl");
  assert.equal(await profileStore(transcript), join(shared, "store"));
  const live = await readLive(transcript, "S1");
  assert.deepEqual(live, { enabled: true, paused: false, stopped: null, intervalMin: 12, stopAfterHours: 8, since: 1 });
  assert.equal(await readLive(transcript, "S2"), null);
});

test("readLive is null when the store dir is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "cbpill-"));
  const transcript = join(root, "projects", "slug", "S1.jsonl");
  assert.equal(await profileStore(transcript), null);
  assert.equal(await readLive(transcript, "S1"), null);
});

test("readWarm follows the profile store, picks the newest updatedAt, and is null for an id without one", async () => {
  const root = await mkdtemp(join(tmpdir(), "cbpill-"));
  const store = join(root, ".claude", "plugins", "store");
  await mkdir(store, { recursive: true });
  await mkdir(join(root, ".claude", "projects", "slug"), { recursive: true });
  const warm = (updatedAt: number, beats: number) => ({ v: 1, beats, at: updatedAt, updatedAt });
  await writeFile(join(store, "cachebeat_a.json"), JSON.stringify({ "warm.S1": warm(5, 2), "live.S1": rec(5) }));
  await writeFile(join(store, "cachebeat_b.json"), JSON.stringify({ "warm.S1": warm(9, 7) }));
  await writeFile(join(store, "cachebeat_bad.json"), "{not json");
  const transcript = join(root, ".claude", "projects", "slug", "S1.jsonl");
  assert.deepEqual(await readWarm(transcript, "S1"), { beats: 7, at: 9 });
  assert.equal(await readWarm(transcript, "S2"), null);
  assert.equal(await readWarm(join(root, "nowhere", "projects", "slug", "S1.jsonl"), "S1"), null);
});
