import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLive, profileStore } from "./transcript.ts";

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
