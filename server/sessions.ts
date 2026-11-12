/** The session id Paseo reports: runtimeInfo fills in late on a new agent, while persistence already names it. */
export function pickSessionId(
  handle: { runtimeInfo?: { sessionId?: string | null } | null },
  agent: { persistence?: { sessionId?: string | null } | null },
): string | null {
  const id = handle.runtimeInfo?.sessionId || agent.persistence?.sessionId || null;
  return id ? id : null;
}

/** Per-agent transcript paths. The path is re-found whenever the agent's session id differs from the cached one. */
export class TranscriptCache {
  private entries = new Map<string, { sessionId: string; path: string }>();
  private latest = new Map<string, number>();
  private seq = 0;

  private find: (sessionId: string) => Promise<string | null>;
  private onEvict: (path: string) => void;

  constructor(find: (sessionId: string) => Promise<string | null>, onEvict: (path: string) => void = () => {}) {
    this.find = find;
    this.onEvict = onEvict;
  }

  async resolve(agentId: string, sessionId: string): Promise<string | null> {
    const cached = this.entries.get(agentId);
    if (cached?.sessionId === sessionId) return cached.path;
    const ticket = ++this.seq;
    this.latest.set(agentId, ticket);
    if (cached) this.evict(agentId);
    const path = await this.find(sessionId);
    // a newer resolve for this agent started meanwhile: its answer wins
    if (this.latest.get(agentId) !== ticket) return path;
    if (path === null) return null;
    this.entries.set(agentId, { sessionId, path });
    return path;
  }

  forget(agentId: string): void {
    this.latest.delete(agentId);
    this.evict(agentId);
  }

  clear(): void {
    for (const agentId of [...this.entries.keys()]) this.evict(agentId);
    this.latest.clear();
  }

  private evict(agentId: string): void {
    const cached = this.entries.get(agentId);
    this.entries.delete(agentId);
    if (cached) this.onEvict(cached.path);
  }
}
