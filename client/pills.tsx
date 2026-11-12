import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { cacheStatusRpc, describe, type CacheStatus } from "../shared/status.ts";
import { HeartFilled, HeartOutline } from "./heart.tsx";
import { takeQueuedCommand } from "./pending.ts";
import { CachePopover } from "./popover.tsx";
import { createRunnerSet } from "./refresher.ts";

const POLL_MS = 20_000;
const GAP_MS = 2000;

interface Tracked {
  workspaceId: string;
  registration: PluginButtonRegistration | null;
}

function pillTitle(status: CacheStatus): string {
  return `Prompt cache${status.ttl ? ` (${status.ttl})` : ""}`;
}

/** One composer pill per Claude agent, labelled with the cachebeat countdown. */
export function contributeCachePills(client: PluginClientContext): () => void {
  const tracked = new Map<string, Tracked>();
  const lifetime = new AbortController();
  const agentStatus = new Map<string, string>();
  const synced = new Set<string>();
  // Every status read goes through the agent's runner: one call in flight, bursts merged.
  const runners = createRunnerSet<CacheStatus>({
    run: (agentId) => client.rpc(cacheStatusRpc, { agentId }),
    apply: (agentId, status) => applyStatus(agentId, status),
    gapMs: GAP_MS,
  });

  /** Delayed callbacks come through here, so they only ever reach the currently tracked entry. */
  function refreshLater(agentId: string, ms: number): void {
    setTimeout(() => {
      if (!lifetime.signal.aborted) runners.request(agentId);
    }, ms);
  }

  function drop(agentId: string): void {
    runners.drop(agentId);
    tracked.get(agentId)?.registration?.remove();
    tracked.delete(agentId);
    agentStatus.delete(agentId);
    for (const key of [...synced]) if (key.startsWith(`${agentId}:`)) synced.delete(key);
  }

  /**
   * A session with cachebeat loaded but no /cachebeat reply in its transcript is asked once, while
   * idle (a message sent mid-turn interrupts it). A session without cachebeat (a minimal provider
   * that skips plugins or slash commands) is never asked. The reply lands in the transcript, so it is never asked again, and the
   * timeline transformer keeps the exchange out of the chat.
   */
  function syncOnce(agentId: string, status: CacheStatus): void {
    const key = `${agentId}:${status.sessionId}`;
    const needed =
      status.live === null &&
      status.supported &&
      status.cachebeatLoaded &&
      status.beat.state === "unknown" &&
      status.defaultOn !== null &&
      status.lastRequestAt !== null;
    if (!needed || agentStatus.get(agentId) !== "idle" || synced.has(key)) return;
    synced.add(key);
    client.paseo.agents
      .ref(agentId)
      .send("/cachebeat")
      .then(() => refreshLater(agentId, 2500))
      .catch((error: unknown) => console.error("[cachebeat-pill] background sync failed", error));
  }

  function applyStatus(agentId: string, status: CacheStatus): void {
    const entry = tracked.get(agentId);
    if (!entry || lifetime.signal.aborted) return;
    syncOnce(agentId, status);
    const { label, beat } = describe(status, Date.now());
    if (label === null) {
      entry.registration?.remove();
      entry.registration = null;
      return;
    }
    const icon = beat === "on" || beat === "default-on" ? HeartFilled : HeartOutline;
    if (entry.registration) {
      entry.registration.update({ label, title: pillTitle(status), icon });
      return;
    }
    entry.registration = client.addComposerPill({
      id: "cache",
      workspaceId: entry.workspaceId,
      agentId,
      button: {
        title: pillTitle(status),
        label,
        icon,
        behavior: { kind: "popover", Content: CachePopover },
      },
    });
  }

  /** Sends the command a user pressed mid-turn, now that the agent no longer runs. */
  async function flushQueued(agentId: string): Promise<void> {
    const text = takeQueuedCommand(agentId);
    if (text === undefined) return;
    try {
      await client.paseo.agents.ref(agentId).send(text);
      refreshLater(agentId, 2500);
    } catch (error) {
      console.error("[cachebeat-pill] queued command failed", error);
    }
  }

  function track(agent: { id: string; status: string; workspaceId?: string | null; provider?: string | null }): void {
    if (!agent.workspaceId || !String(agent.provider ?? "").startsWith("claude")) return;
    agentStatus.set(agent.id, agent.status);
    if (tracked.has(agent.id)) return;
    tracked.set(agent.id, { workspaceId: agent.workspaceId, registration: null });
    runners.track(agent.id);
    runners.request(agent.id);
  }

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          for (const { agent } of entries) track(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") {
            track(update.agent);
            runners.request(update.agent.id);
            if (update.agent.status !== "running") void flushQueued(update.agent.id);
            return;
          }
          takeQueuedCommand(update.agentId);
          drop(update.agentId);
        },
      });
      return undefined;
    })
    .catch((error: unknown) => {
      if (!lifetime.signal.aborted) console.error("[cachebeat-pill] agent observation failed", error);
    });

  const timer = setInterval(() => {
    for (const agentId of tracked.keys()) runners.request(agentId);
  }, POLL_MS);

  return () => {
    lifetime.abort();
    clearInterval(timer);
    for (const agentId of [...tracked.keys()]) drop(agentId);
    runners.dispose();
  };
}
