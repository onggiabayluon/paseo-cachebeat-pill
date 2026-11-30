import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { liveFromStore, parseBeatReply, stopFromStore, warmFromStore, type CacheStatus, type Live, type Ttl, type Warm } from "../shared/status.ts";

const TAIL_BYTES = 6 * 1024 * 1024;

function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

/**
 * Every Claude config dir that can hold session transcripts: the daemon's own, the default one,
 * and sibling profiles such as ~/.claude-minimal (Paseo provider `claude-minimal`).
 */
async function claudeRoots(): Promise<string[]> {
  const home = homedir();
  const dirs = new Set<string>([claudeDir(), join(home, ".claude")]);
  try {
    for (const entry of await readdir(home)) {
      if (entry.startsWith(".claude")) dirs.add(join(home, entry));
    }
  } catch {
    // home is unreadable: fall back to the two known dirs
  }
  return [...dirs].map((dir) => join(dir, "projects"));
}

/**
 * The plugin store dir of the Claude profile that holds `transcriptPath` (<profile>/projects/<slug>/<id>.jsonl),
 * resolved through symlinks (~/.claude-minimal/plugins points at ~/.claude/plugins). Null when it does not exist.
 */
export async function profileStore(transcriptPath: string): Promise<string | null> {
  try {
    return await realpath(join(dirname(dirname(dirname(transcriptPath))), "plugins", "store"));
  } catch {
    return null;
  }
}

async function cachebeatStoreFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((entry) => entry.startsWith("cachebeat_") && entry.endsWith(".json")).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * The state cachebeat last published for `sessionId`. When several store files hold it the newest `updatedAt`
 * wins; a malformed record counts as absent.
 */
export async function readLive(transcriptPath: string, sessionId: string): Promise<Live | null> {
  const dir = await profileStore(transcriptPath);
  if (dir === null) return null;
  let newest: (Live & { updatedAt: number }) | null = null;
  for (const file of await cachebeatStoreFiles(dir)) {
    try {
      const found = liveFromStore(JSON.parse(await readFile(file, "utf8")), sessionId);
      if (found && (newest === null || found.updatedAt > newest.updatedAt)) newest = found;
    } catch {
      // unreadable or half-written store: no signal from it
    }
  }
  if (newest === null) return null;
  const { updatedAt: _updatedAt, ...live } = newest;
  return live;
}

/** The beat count and last warm time cachebeat published for `sessionId`; the newest `updatedAt` wins across store files. */
export async function readWarm(transcriptPath: string, sessionId: string): Promise<Warm | null> {
  const dir = await profileStore(transcriptPath);
  if (dir === null) return null;
  let newest: (Warm & { updatedAt: number }) | null = null;
  for (const file of await cachebeatStoreFiles(dir)) {
    try {
      const found = warmFromStore(JSON.parse(await readFile(file, "utf8")), sessionId);
      if (found && (newest === null || found.updatedAt > newest.updatedAt)) newest = found;
    } catch {
      // unreadable or half-written store: no signal from it
    }
  }
  return newest === null ? null : { beats: newest.beats, at: newest.at };
}

/** cachebeat's `defaultOn` setting, or null when its settings file does not exist. */
export async function readDefaultOn(transcriptPath: string): Promise<boolean | null> {
  const dir = (await profileStore(transcriptPath)) ?? join(claudeDir(), "plugins", "store");
  try {
    const [file] = await cachebeatStoreFiles(dir);
    if (file === undefined) return null;
    const store = JSON.parse(await readFile(file, "utf8")) as { settings?: { defaultOn?: unknown } };
    return typeof store.settings?.defaultOn === "boolean" ? store.settings.defaultOn : false;
  } catch {
    return null;
  }
}

/**
 * Legacy path, for a cachebeat that publishes no `live.*` record: the newest record of cachebeat stopping
 * itself in `cwd`, from the `stops` key of its store in every Claude profile dir. Null when none, or when no
 * store is readable.
 */
export async function readStop(cwd: string): Promise<{ at: number; why: string } | null> {
  let newest: { at: number; why: string } | null = null;
  for (const root of await claudeRoots()) {
    const dir = join(dirname(root), "plugins", "store");
    let names: string[];
    try {
      names = (await readdir(dir)).filter((entry) => entry.startsWith("cachebeat_") && entry.endsWith(".json"));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const found = stopFromStore(JSON.parse(await readFile(join(dir, name), "utf8")), cwd);
        if (found && (newest === null || found.at > newest.at)) newest = found;
      } catch {
        // unreadable or half-written store: no signal from it
      }
    }
  }
  return newest;
}

/** Finds `<projects>/<cwd-slug>/<sessionId>.jsonl` without needing the cwd slug. */
export async function findTranscript(sessionId: string): Promise<string | null> {
  for (const root of await claudeRoots()) {
    let dirs: string[];
    try {
      dirs = await readdir(root);
    } catch {
      continue;
    }
    for (const dir of dirs) {
      const path = join(root, dir, `${sessionId}.jsonl`);
      try {
        await stat(path);
        return path;
      } catch {
        // not in this project directory
      }
    }
  }
  return null;
}

async function readTail(path: string): Promise<string[]> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    await file.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // the first line is cut mid-way
    return lines.filter((line) => line.length > 0);
  } finally {
    await file.close();
  }
}

/**
 * A real command-output record, not text that merely quotes one (a compaction summary and
 * api-request blobs embed old replies, and an embedded "off" would override the live state).
 */
function isCommandOutputRecord(entry: Record<string, unknown>): boolean {
  if (entry.type === "system") return entry.subtype === "local_command";
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  return entry.type === "user" && typeof content === "string" && content.startsWith("<local-command-stdout>");
}

interface ReplyScan {
  offset: number;
  reply: ReturnType<typeof parseBeatReply>;
  replyAt: number | null;
  sawStateReply: boolean;
  /**
   * Whether cachebeat is loaded in this session: true once its tools or a reply of its own show up,
   * false once Claude Code reported `/cachebeat` as an unknown command (a session started without
   * plugins or slash commands), null while the transcript shows neither.
   */
  loaded: boolean | null;
}

/** The attachment Claude Code records when `/cachebeat` was sent but no such command exists. */
function isUnknownCachebeat(entry: Record<string, unknown>): boolean {
  const attachment = entry.attachment as { type?: unknown; commandName?: unknown } | undefined;
  return entry.type === "attachment" && attachment?.type === "unknown_command_fallback" && attachment.commandName === "cachebeat";
}

/** A tool or MCP listing attachment that names cachebeat's own MCP tools. */
function listsCachebeatTools(entry: Record<string, unknown>): boolean {
  const attachment = entry.attachment as { type?: unknown } | undefined;
  return (
    entry.type === "attachment" &&
    (attachment?.type === "deferred_tools_delta" || attachment?.type === "mcp_instructions_delta") &&
    JSON.stringify(attachment).includes("mcp__cachebeat__")
  );
}

const SCAN_CHUNK = 4 * 1024 * 1024;
const scans = new Map<string, ReplyScan>();

/** Drops the reply scan cached for a transcript the pill no longer follows. */
export function forgetScan(path: string): void {
  scans.delete(path);
}

/**
 * Newest genuine cachebeat reply in the whole transcript. A long session pushes its last reply far
 * out of any tail window, so the file is read once and afterwards only the bytes appended since.
 */
async function scanReplies(path: string): Promise<ReplyScan> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    let scan = scans.get(path);
    if (!scan || scan.offset > size) scan = { offset: 0, reply: null, replyAt: null, sawStateReply: false, loaded: null };
    let carry = "";
    while (scan.offset < size) {
      const buffer = Buffer.alloc(Math.min(SCAN_CHUNK, size - scan.offset));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, scan.offset);
      if (bytesRead === 0) break;
      const text = carry + buffer.toString("utf8", 0, bytesRead);
      const end = text.lastIndexOf("\n");
      if (end === -1) {
        // no complete line yet: at the end of the file it is still being written, so re-read it next time
        if (scan.offset + bytesRead >= size) break;
        carry = text;
        scan.offset += bytesRead;
        continue;
      }
      for (const line of text.slice(0, end).split("\n")) {
        const isReply = line.includes("local-command-stdout>cachebeat:");
        const isUnknown = line.includes('"unknown_command_fallback"') && line.includes('"commandName":"cachebeat"');
        const isListing = scan.loaded !== true && line.includes("mcp__cachebeat__");
        if (!isReply && !isUnknown && !isListing) continue;
        let entry: Record<string, unknown>;
        try {
          entry = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (isUnknown && isUnknownCachebeat(entry)) {
          scan.loaded = false;
          continue;
        }
        if (isListing && listsCachebeatTools(entry)) {
          scan.loaded = true;
          continue;
        }
        if (!isReply || !isCommandOutputRecord(entry)) continue;
        scan.loaded = true;
        // Only the newest cachebeat output counts; an older "on" must not outlive a newer line we can't parse.
        const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
        scan.reply = parseBeatReply(line);
        scan.replyAt = Number.isNaN(at) ? null : at;
        scan.sawStateReply = scan.reply !== null;
      }
      carry = text.slice(end + 1);
      scan.offset += bytesRead;
      // bytes of the unfinished last line are re-read next time
      scan.offset -= Buffer.byteLength(carry);
      carry = "";
      if (scan.offset >= size) break;
    }
    scans.set(path, scan);
    return scan;
  } finally {
    await file.close();
  }
}

interface Usage {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number };
}

/** Reads cache facts for one session from the tail of its Claude Code transcript. */
export async function readCacheStatus(
  path: string,
): Promise<Omit<CacheStatus, "supported" | "reason" | "defaultOn" | "stop" | "sessionId" | "live" | "warm"> & { cachebeatMissing: boolean }> {
  const lines = await readTail(path);
  let model: string | null = null;
  let cachedTokens: number | null = null;
  let lastRequestAt: number | null = null;
  let ttl: Ttl | null = null;
  const { reply, replyAt, sawStateReply, loaded } = await scanReplies(path);

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"usage"')) continue;
    if (lastRequestAt !== null && ttl !== null) break;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    const message = entry.message as { usage?: Usage; model?: string } | undefined;
    if (entry.type === "assistant" && message?.usage && entry.isSidechain !== true) {
      const usage = message.usage;
      const written = usage.cache_creation;
      if (ttl === null && written) {
        if ((written.ephemeral_1h_input_tokens ?? 0) > 0) ttl = "1h";
        else if ((written.ephemeral_5m_input_tokens ?? 0) > 0) ttl = "5m";
      }
      if (lastRequestAt === null && !Number.isNaN(at)) {
        lastRequestAt = at;
        model = message.model ?? null;
        cachedTokens =
          (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      }
    }
  }

  return {
    cachebeatMissing: loaded === false,
    cachebeatLoaded: loaded === true,
    model,
    ttl,
    cachedTokens,
    lastRequestAt,
    beat: {
      state: reply?.state ?? "unknown",
      at: reply ? replyAt : null,
      intervalMin: reply?.intervalMin ?? null,
      report: sawStateReply && reply && (reply.beats !== null || reply.nextIn !== null) ? { at: replyAt, beats: reply.beats, nextIn: reply.nextIn } : null,
    },
  };
}
