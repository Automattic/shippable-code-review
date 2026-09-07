// Per-changeset event bus for GET /api/changesets/:id/stream (step 8, §4.3).
// In-memory on purpose: SQLite is the source of truth, the stream is delivery.
// A restart drops the rings; reconnecting clients get `resync` and refetch.

export interface BusEvent {
  id: number;
  event: string;
  data: unknown;
}

export interface Subscription {
  /** Ring events newer than the caller's Last-Event-Id, oldest first. */
  replay: BusEvent[];
  /** True when the caller's Last-Event-Id can't be bridged from the ring —
   *  it predates retention, or came from a previous server run. The caller
   *  must refetch the changeset snapshot. */
  resync: boolean;
  /** Highest id emitted on this channel so far (0 when none). The resync
   *  frame carries it so the client's cursor lands on the present instead
   *  of re-triggering resync on every reconnect. */
  latestId: number;
  unsubscribe: () => void;
}

const RING_SIZE = 256;

interface Channel {
  nextId: number;
  ring: BusEvent[];
  listeners: Set<(e: BusEvent) => void>;
  /** The changeset's worktree path, resolved by the stream endpoint at
   *  subscribe time. Routes channel-scoped emits (agent posts, presence)
   *  that know a worktree path but not a changeset id. */
  channelPath?: string;
}

const channels = new Map<string, Channel>();

function channelFor(changesetId: string): Channel {
  let ch = channels.get(changesetId);
  if (!ch) {
    ch = { nextId: 1, ring: [], listeners: new Set() };
    channels.set(changesetId, ch);
  }
  return ch;
}

export function emit(changesetId: string, event: string, data: unknown): void {
  const ch = channelFor(changesetId);
  const e: BusEvent = { id: ch.nextId++, event, data };
  ch.ring.push(e);
  if (ch.ring.length > RING_SIZE) ch.ring.shift();
  for (const listener of [...ch.listeners]) {
    try {
      listener(e);
    } catch {
      // A throwing listener is a dead connection; drop it so one broken
      // socket can't take emits down for everyone else.
      ch.listeners.delete(listener);
    }
  }
}

/** Bind a changeset to its worktree path so channel-scoped emits reach it.
 *  Events written to a path before any binding exists are not delivered —
 *  the client's snapshot fetch on changeset load covers that window. */
export function bindChannelPath(changesetId: string, channelPath: string): void {
  channelFor(changesetId).channelPath = channelPath;
}

/** Emit into every changeset currently bound to `channelPath`. */
export function emitToChannelPath(
  channelPath: string,
  event: string,
  data: unknown,
): void {
  for (const [changesetId, ch] of channels) {
    if (ch.channelPath === channelPath) emit(changesetId, event, data);
  }
}

export function subscribe(
  changesetId: string,
  listener: (e: BusEvent) => void,
  lastEventId?: number,
): Subscription {
  const ch = channelFor(changesetId);
  ch.listeners.add(listener);
  const unsubscribe = () => ch.listeners.delete(listener);
  const latestId = ch.nextId - 1;

  if (lastEventId === undefined) {
    return { replay: [], resync: false, latestId, unsubscribe };
  }
  if (lastEventId > latestId) {
    // Ahead of this run's counter — the id belongs to a previous process.
    return { replay: [], resync: true, latestId, unsubscribe };
  }
  const oldestRetained = ch.ring.length > 0 ? ch.ring[0].id : ch.nextId;
  if (lastEventId < oldestRetained - 1) {
    return { replay: [], resync: true, latestId, unsubscribe };
  }
  return {
    replay: ch.ring.filter((e) => e.id > lastEventId),
    resync: false,
    latestId,
    unsubscribe,
  };
}

/** Test-only: drop every channel, ring, and subscriber. */
export function resetForTests(): void {
  channels.clear();
}

/** Test-only: live subscriber count — lets the stream test prove that a
 *  disconnect actually unsubscribes. */
export function subscriberCountForTests(changesetId: string): number {
  return channels.get(changesetId)?.listeners.size ?? 0;
}
