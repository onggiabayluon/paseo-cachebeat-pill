import { test } from "node:test";
import assert from "node:assert/strict";
import {
  describe as describeStatus,
  effectiveBeat,
  estimate,
  liveFromStore,
  pillLabel,
  shouldSyncOnce,
  stopFromStore,
  warmFromStore,
  type CacheStatus,
  type Live,
} from "./status.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 10, 10, 6, 0, 0);

function status(over: Partial<CacheStatus> = {}, beat: Partial<CacheStatus["beat"]> = {}): CacheStatus {
  return {
    supported: true,
    model: "claude-opus-5-5",
    ttl: "1h",
    cachedTokens: 200_000,
    lastRequestAt: NOW - 10 * MIN,
    cachebeatLoaded: true,
    defaultOn: true,
    stop: null,
    sessionId: "S1",
    live: null,
    warm: null,
    beat: { state: "unknown", intervalMin: null, at: null, report: null, ...beat },
    ...over,
  };
}

test("a default-on guess is not shown as on", () => {
  assert.equal(effectiveBeat(status(), NOW), "default-on");
  assert.match(pillLabel(status(), estimate(status(), NOW), NOW) ?? "", /beat \(default\)/);
  assert.equal(estimate(status(), NOW).nextBeatAt, null);
});

test("no reply stays unknown when the default is null or cachebeat is not loaded", () => {
  for (const over of [{ defaultOn: null }, { cachebeatLoaded: false }]) {
    const s = status(over);
    assert.equal(effectiveBeat(s, NOW), "unknown");
    assert.match(pillLabel(s, estimate(s, NOW), NOW) ?? "", /beat \?/);
  }
});

test("a stale or untimed on reply falls back to default-on", () => {
  assert.equal(effectiveBeat(status({}, { state: "on", intervalMin: 4, at: NOW - 26 * 60 * MIN }), NOW), "default-on");
  assert.equal(effectiveBeat(status({}, { state: "on", intervalMin: 4, at: null }), NOW), "default-on");
});

test("a confirmed off reply and a self-stop beat default-on", () => {
  assert.equal(effectiveBeat(status({}, { state: "off", at: NOW - MIN }), NOW), "off");
  assert.equal(effectiveBeat(status({ stop: { at: NOW - MIN, why: "x" } }), NOW), "stopped");
});

test("a default-off guess stays off", () => {
  assert.equal(effectiveBeat(status({ defaultOn: false }), NOW), "off");
});

test("a fresh /cachebeat on reply is on", () => {
  const s = status({}, { state: "on", intervalMin: 4, at: NOW - 5 * MIN });
  assert.equal(effectiveBeat(s, NOW), "on");
});

test("an old on reply is not on", () => {
  const s = status({ defaultOn: null }, { state: "on", intervalMin: 4, at: NOW - 26 * 60 * MIN });
  assert.equal(effectiveBeat(s, NOW), "unknown");
});

test("a self-stop newer than the on reply wins", () => {
  const s = status({ stop: { at: NOW - 3 * MIN, why: "the cache was not served" } }, { state: "on", intervalMin: 4, at: NOW - 30 * MIN });
  assert.equal(effectiveBeat(s, NOW), "stopped");
  assert.equal(estimate(s, NOW).nextBeatAt, null);
  assert.match(pillLabel(s, estimate(s, NOW), NOW) ?? "", /stopped/);
});

test("a self-stop older than the latest reply is ignored", () => {
  const s = status({ stop: { at: NOW - 30 * MIN, why: "x" } }, { state: "on", intervalMin: 4, at: NOW - 2 * MIN });
  assert.equal(effectiveBeat(s, NOW), "on");
});

test("stopFromStore picks the folder's newest entry, ignoring junk", () => {
  const store = { stops: { "/a": { at: 5, why: "w" }, "/b": { at: "x" } } };
  assert.deepEqual(stopFromStore(store, "/a"), { at: 5, why: "w" });
  assert.equal(stopFromStore(store, "/b"), null);
  assert.equal(stopFromStore(store, "/c"), null);
  assert.equal(stopFromStore(null, "/a"), null);
  assert.equal(stopFromStore({ stops: 3 }, "/a"), null);
});

test("an on reply with no timestamp is unknown, since its age cannot be told", () => {
  const s = status({ defaultOn: null }, { state: "on", intervalMin: 4, at: null });
  assert.equal(effectiveBeat(s, NOW), "unknown");
});

test("legacy path: a self-stop older than the session's last real request is a leftover from another session", () => {
  const s = status({ stop: { at: NOW - 20 * 3_600_000, why: "nothing to keep warm" }, lastRequestAt: NOW - MIN, cachebeatLoaded: true, defaultOn: true });
  assert.equal(effectiveBeat(s, NOW), "default-on");
});

test("legacy path: a self-stop after the last real request still wins", () => {
  const s = status({ stop: { at: NOW - MIN, why: "x" }, lastRequestAt: NOW - 10 * MIN });
  assert.equal(effectiveBeat(s, NOW), "stopped");
});

const SINCE = NOW - 3 * 3_600_000;
function live(over: Partial<Live> = {}): Live {
  return { enabled: true, paused: false, stopped: null, intervalMin: 12, stopAfterHours: 8, since: SINCE, ...over };
}

test("live stopped shows the live reason and time, even with a newer foreign legacy stop", () => {
  const s = status({ live: live({ enabled: false, stopped: { at: NOW - 5 * MIN, why: "cache not served" } }), stop: { at: NOW - MIN, why: "other session" } });
  const d = describeStatus(s, NOW);
  assert.equal(d.beat, "stopped");
  assert.equal(d.row, "stopped itself 5m ago: cache not served");
  assert.match(d.label ?? "", /beats stopped/);
});

test("live stopped with no legacy stop still shows stopped", () => {
  const s = status({ live: live({ enabled: false, stopped: { at: NOW - MIN, why: "x" } }), stop: null });
  assert.equal(describeStatus(s, NOW).beat, "stopped");
});

test("live off with no replies is off and never says default", () => {
  const s = status({ live: live({ enabled: false }), defaultOn: true });
  const d = describeStatus(s, NOW);
  assert.equal(d.beat, "off");
  assert.equal(d.row, "off");
  assert.doesNotMatch(d.label ?? "", /default|\?/);
});

test("live on but paused (a resumed session): no beat countdown, only the cache timing, and a cold cache says cold", () => {
  const cold = describeStatus(status({ live: live({ paused: true, intervalMin: 50 }), ttl: "5m", lastRequestAt: NOW - 116 * MIN }), NOW);
  assert.equal(cold.beat, "on");
  assert.equal(cold.label, "cache cold");
  assert.equal(cold.row, "on, waits for your next turn");
  assert.equal(cold.estimate.nextBeatAt, null);
  const warm = describeStatus(status({ live: live({ paused: true }), ttl: "5m", lastRequestAt: NOW - 2 * MIN }), NOW);
  assert.equal(warm.label, "5m \u00b7 3m");
  assert.equal(warm.estimate.nextBeatAt, null);
  const running = describeStatus(status({ live: live({ paused: false, intervalMin: 4 }), ttl: "5m", lastRequestAt: NOW - 2 * MIN }), NOW);
  assert.notEqual(running.estimate.nextBeatAt, null);
});

test("a 0.9.5 live record with no paused field reads as not paused; a malformed one is rejected", () => {
  const rec = { v: 1, enabled: true, stopped: null, intervalMin: 4, stopAfterHours: 8, since: 1, updatedAt: 2 };
  assert.equal(liveFromStore({ "live.S": rec }, "S")?.paused, false);
  assert.equal(liveFromStore({ "live.S": { ...rec, paused: true } }, "S")?.paused, true);
  assert.equal(liveFromStore({ "live.S": { ...rec, paused: "yes" } }, "S"), null);
});

test("live on past the estimated deadline keeps cache timing, never beats stopped", () => {
  const warm = describeStatus(status({ live: live(), lastRequestAt: NOW - 8.5 * 3_600_000 }), NOW);
  assert.equal(warm.beat, "on");
  assert.equal(warm.label, "1h \u00b7 30m");
  assert.equal(warm.row, "on, every 12m");
  const cold = describeStatus(status({ live: live(), lastRequestAt: NOW - 10 * 3_600_000 }), NOW);
  assert.equal(cold.label, "cache cold");
  assert.doesNotMatch(cold.row, /stopped/);
});

test("live interval and stop-after come from live, not an old reply", () => {
  const s = status({ live: live({ intervalMin: 12, stopAfterHours: 12 }), lastRequestAt: NOW - MIN }, { state: "on", intervalMin: 4, at: NOW - 2 * MIN });
  const d = describeStatus(s, NOW);
  assert.equal(d.row, "on, every 12m");
  assert.equal(d.estimate.intervalMin, 12);
  assert.equal(d.estimate.beatsStopAt, NOW - MIN + 12 * 3_600_000);
});

test("a live record beats a stale off reply and an on-by-default guess (resume case)", () => {
  const s = status({ live: live() }, { state: "off", intervalMin: null, at: NOW - 5 * 3_600_000 });
  assert.equal(describeStatus(s, NOW).beat, "on");
});

test("a report older than since, or untimed, is hidden; a newer one shows", () => {
  const rep = (at: number | null) => ({ at, beats: 3, nextIn: "2m" });
  const mk = (at: number | null) => status({ live: live() }, { state: "on", at, report: rep(at) });
  assert.equal(describeStatus(mk(SINCE - MIN), NOW).report, null);
  assert.equal(describeStatus(mk(null), NOW).report, null);
  assert.equal(describeStatus(mk(SINCE + MIN), NOW).report?.beats, 3);
});

test("unknown cache facts: no ttl or request gives 'cache ?' and keeps the live row", () => {
  const s = status({ live: live(), ttl: null, lastRequestAt: null });
  const d = describeStatus(s, NOW);
  assert.equal(d.label, "cache ?");
  assert.equal(d.row, "on, every 12m");
  assert.equal(d.estimate.phase, "unknown");
  assert.equal(describeStatus(status({ supported: false }), NOW).label, null);
});

test("legacy describe: (default) appears only on the legacy path", () => {
  const off = status({ defaultOn: false });
  assert.equal(describeStatus(off, NOW).row, "off (default)");
  const unknown = status({ defaultOn: null });
  assert.equal(describeStatus(unknown, NOW).row, "unknown, press Sync exact state");
  assert.equal(describeStatus(status(), NOW).row, "on by default (not synced yet)");
  const stopped = status({ stop: { at: NOW - MIN, why: "w" } });
  assert.equal(describeStatus(stopped, NOW).row, "stopped itself 1m ago: w");
  const on = status({}, { state: "on", intervalMin: 4, at: NOW - MIN, report: { at: NOW - MIN, beats: 1, nextIn: null } });
  assert.equal(describeStatus(on, NOW).row, "on, every 4m");
  assert.equal(describeStatus(on, NOW).report?.beats, 1);
});

test("liveFromStore validates the record and the key", () => {
  const rec = { v: 1, enabled: true, stopped: null, intervalMin: 12, stopAfterHours: 8, since: 5, updatedAt: 9 };
  assert.deepEqual(liveFromStore({ "live.S1": rec }, "S1"), { enabled: true, paused: false, stopped: null, intervalMin: 12, stopAfterHours: 8, since: 5, updatedAt: 9 });
  assert.equal(liveFromStore({ "live.S1": rec }, "S2"), null);
  assert.equal(liveFromStore(null, "S1"), null);
  const bad: unknown[] = [
    { ...rec, v: 2 },
    { ...rec, enabled: "yes" },
    { ...rec, stopped: { at: "x", why: "w" } },
    { ...rec, stopped: { at: 1 } },
    { ...rec, intervalMin: 0 },
    { ...rec, intervalMin: "12" },
    { ...rec, stopAfterHours: -1 },
    { ...rec, since: null },
    { ...rec, updatedAt: undefined },
    "junk",
    7,
  ];
  for (const b of bad) assert.equal(liveFromStore({ "live.S1": b }, "S1"), null, JSON.stringify(b));
  const stopped = { ...rec, enabled: false, stopped: { at: 3, why: "w" } };
  assert.deepEqual(liveFromStore({ "live.S1": stopped }, "S1")?.stopped, { at: 3, why: "w" });
});

test("legacy stop: a newer off reply, including 'already off', keeps stopped", () => {
  for (const state of ["off"] as const) {
    const s = status({ stop: { at: NOW - 2 * MIN, why: "w" }, lastRequestAt: NOW - 10 * MIN }, { state, at: NOW - MIN, report: { at: NOW - MIN, beats: null, nextIn: null } });
    assert.equal(effectiveBeat(s, NOW), "stopped");
    const d = describeStatus(s, NOW);
    assert.equal(d.beat, "stopped");
    assert.equal(d.row, "stopped itself 2m ago: w");
    assert.match(d.label ?? "", /stopped/);
  }
});

test("legacy stop: a newer on reply gives on", () => {
  const s = status({ stop: { at: NOW - 5 * MIN, why: "w" }, lastRequestAt: NOW - 10 * MIN }, { state: "on", intervalMin: 4, at: NOW - MIN });
  assert.equal(effectiveBeat(s, NOW), "on");
  const d = describeStatus(s, NOW);
  assert.equal(d.row, "on, every 4m");
  assert.doesNotMatch(d.label ?? "", /stopped/);
});

test("legacy stop: an older on reply keeps stopped", () => {
  const s = status({ stop: { at: NOW - MIN, why: "w" }, lastRequestAt: NOW - 10 * MIN }, { state: "on", intervalMin: 4, at: NOW - 5 * MIN });
  assert.equal(describeStatus(s, NOW).beat, "stopped");
});

test("legacy stop: an untimed reply never clears it", () => {
  for (const state of ["on", "off"] as const) {
    const s = status({ stop: { at: NOW - MIN, why: "w" }, lastRequestAt: NOW - 10 * MIN }, { state, intervalMin: 4, at: null });
    const d = describeStatus(s, NOW);
    assert.equal(d.beat, "stopped");
    assert.equal(d.row, "stopped itself 1m ago: w");
  }
});

test("isBeating: true only when on, not paused, and the cache is not cold", () => {
  const base = { ttl: "5m" as const, lastRequestAt: NOW - 2 * MIN };
  assert.equal(describeStatus(status({ live: live({ intervalMin: 4 }), ...base }), NOW).isBeating, true);
  assert.equal(describeStatus(status({ live: live({ paused: true }), ...base }), NOW).isBeating, false);
  assert.equal(describeStatus(status({ live: live({ paused: true }), ttl: "5m", lastRequestAt: NOW - 116 * MIN }), NOW).isBeating, false);
  assert.equal(describeStatus(status({ live: live(), lastRequestAt: NOW - 10 * 3_600_000 }), NOW).isBeating, false);
  const stopped = live({ enabled: false, stopped: { at: NOW - MIN, why: "x" } });
  assert.equal(describeStatus(status({ live: stopped, ...base }), NOW).isBeating, false);
  assert.equal(describeStatus(status({ live: live({ enabled: false }), ...base }), NOW).isBeating, false);
});

// What cachebeat publishes under warm.<id>: the beat count and when the cache was last warm. It outlives the Claude process.
test("a resumed session whose cache the old process kept warm is not shown cold (the 0 beats / cache cold report)", () => {
  // 65 minutes since the last request, but beats kept the cache warm until a minute ago; the new process only waits for the next turn
  const s = status({
    live: live({ paused: true, intervalMin: 4 }),
    ttl: "5m",
    lastRequestAt: NOW - 65 * MIN,
    warm: { beats: 15, at: NOW - MIN },
    beat: { state: "on", intervalMin: 4, at: NOW - 30 * MIN, report: { at: NOW - 30 * MIN, beats: 0, nextIn: null } },
  });
  const d = describeStatus(s, NOW);
  assert.equal(d.label, "5m \u00b7 4m");
  assert.equal(d.estimate.phase, "warm");
  assert.equal(d.estimate.expiresAt, NOW + 4 * MIN);
  assert.equal(d.row, "on, waits for your next turn");
  assert.equal(d.beats, 15);
  assert.equal(d.lastWarmAt, NOW - MIN);
  assert.equal(d.report, null); // this process's own "0 beats" must not stand against the carried count
  const later = describeStatus(s, NOW + 5 * MIN);
  assert.equal(later.label, "cache cold");
});

test("a warm time older than the last request never pulls the lapse back, and no warm record changes nothing", () => {
  const s = status({ live: live({ paused: true }), ttl: "5m", lastRequestAt: NOW - 2 * MIN, warm: { beats: 2, at: NOW - 20 * MIN } });
  assert.equal(describeStatus(s, NOW).estimate.expiresAt, NOW + 3 * MIN);
  assert.equal(describeStatus(s, NOW).lastWarmAt, NOW - 2 * MIN);
  const bare = describeStatus(status({ live: live({ paused: true }), ttl: "5m", lastRequestAt: NOW - 2 * MIN }), NOW);
  assert.equal(bare.beats, null);
  assert.equal(bare.lastWarmAt, NOW - 2 * MIN);
});

test("a warm record with no request in the transcript still estimates the cache", () => {
  const s = status({ live: live({ paused: true }), ttl: "5m", lastRequestAt: null, warm: { beats: 1, at: NOW - 2 * MIN } });
  assert.equal(describeStatus(s, NOW).label, "5m \u00b7 3m");
  assert.equal(describeStatus(status({ live: live(), ttl: "5m", lastRequestAt: null, warm: { beats: 0, at: null } }), NOW).label, "cache ?");
});

test("warm record and no live record: the Claude process is gone, no beats can happen, and the pill says so", () => {
  const warm = status({ ttl: "5m", lastRequestAt: NOW - 65 * MIN, warm: { beats: 15, at: NOW - 2 * MIN } });
  const d = describeStatus(warm, NOW);
  assert.equal(d.beat, "gone");
  assert.equal(d.row, "Claude process is gone: no beats until your next message");
  assert.equal(d.label, "no beats \u00b7 3m");
  assert.equal(d.estimate.phase, "warm");
  assert.equal(d.estimate.nextBeatAt, null);
  assert.equal(d.isBeating, false);
  assert.equal(d.processGone, true);
  const cold = describeStatus(warm, NOW + 10 * MIN);
  assert.equal(cold.label, "cache cold");
  assert.equal(cold.estimate.phase, "cold");
  // a live record beside the warm one means a process is there
  assert.equal(describeStatus({ ...warm, live: live({ paused: true }) }, NOW).processGone, false);
  // no warm record: nothing says the process was ever there, so nothing is claimed
  assert.equal(describeStatus(status({ ttl: "5m" }), NOW).processGone, false);
});

test("a session whose process is gone is never sent a background /cachebeat, which would resume it", () => {
  const base = status({ beat: { state: "unknown", intervalMin: null, at: null, report: null } });
  assert.equal(shouldSyncOnce(base), true);
  assert.equal(shouldSyncOnce({ ...base, warm: { beats: 1, at: NOW } }), false);
  assert.equal(shouldSyncOnce({ ...base, live: live() }), false);
});

test("warmFromStore validates the record and the key", () => {
  const rec = { v: 1, beats: 3, at: 7, updatedAt: 9 };
  assert.deepEqual(warmFromStore({ "warm.S1": rec }, "S1"), { beats: 3, at: 7, updatedAt: 9 });
  assert.deepEqual(warmFromStore({ "warm.S1": { ...rec, at: null } }, "S1"), { beats: 3, at: null, updatedAt: 9 });
  assert.equal(warmFromStore({ "warm.S1": rec }, "S2"), null);
  assert.equal(warmFromStore({ "warm.S1": { ...rec, v: 2 } }, "S1"), null);
  assert.equal(warmFromStore({ "warm.S1": { ...rec, beats: "3" } }, "S1"), null);
  assert.equal(warmFromStore(null, "S1"), null);
});
