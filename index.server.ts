import type { PluginServerContext } from "@getpaseo/plugin/server";
import { cacheStatusRpc, type CacheStatus } from "./shared/status.ts";
import { TranscriptCache, pickSessionId } from "./server/sessions.ts";
import { findTranscript, forgetScan, readCacheStatus, readDefaultOn, readLive, readStop, readWarm } from "./server/transcript.ts";

const EMPTY: Omit<CacheStatus, "supported" | "reason"> = {
  defaultOn: null,
  stop: null,
  sessionId: null,
  live: null,
  warm: null,
  cachebeatLoaded: false,
  model: null,
  ttl: null,
  cachedTokens: null,
  lastRequestAt: null,
  beat: { state: "unknown", intervalMin: null, at: null, report: null },
};

export default function contribute(server: PluginServerContext) {
  const transcripts = new TranscriptCache(findTranscript, forgetScan);

  server.handle(cacheStatusRpc, async ({ agentId }, { paseo }): Promise<CacheStatus> => {
    // The session id is re-read on every call: /clear and /resume change it under a live agent.
    const handle = paseo.agents.ref(agentId);
    await handle.refresh();
    const agent = handle.current();
    if (!agent || !String(agent.provider).startsWith("claude")) {
      transcripts.forget(agentId);
      return { supported: false, reason: "Not a Claude agent", ...EMPTY };
    }
    const sessionId = pickSessionId(handle, agent);
    if (sessionId === null) return { supported: false, reason: "No session yet", ...EMPTY };
    const path = await transcripts.resolve(agentId, sessionId);
    if (path === null) return { supported: false, reason: "Transcript not found", ...EMPTY, sessionId };
    const { cachebeatMissing, ...status } = await readCacheStatus(path);
    if (cachebeatMissing) {
      return { supported: false, reason: "cachebeat is not loaded in this session: type /reload-plugins in this chat", ...EMPTY, sessionId };
    }
    const live = await readLive(path, sessionId);
    const warm = await readWarm(path, sessionId);
    const stop = live === null && warm === null ? await readStop(agent.cwd) : null;
    return { supported: true, defaultOn: await readDefaultOn(path), stop, sessionId, live, warm, ...status };
  });

  return () => transcripts.clear();
}
