// Each warm proxy instance can absorb part of a classroom burst before it
// reaches PostgREST. This is local backpressure, never an authorization gate
// or a global limit. No payload, token or response is shared between users.
const rooms = new Map<string, { active: number; queue: Set<() => void> }>();

export async function enterRoomRequest(
  roomId: unknown, action: unknown, signal: AbortSignal,
): Promise<(() => void) | null> {
  const read = action === "snapshot";
  if ((!read && action !== "message" && action !== "edit_message") ||
      typeof roomId !== "string" || roomId.length !== 36) return () => {};
  if (signal.aborted) return null;
  // Background reads must not queue a student's send or the teacher's controls.
  const key = (read ? "read:" : "write:") + roomId;
  const lane = rooms.get(key) ?? { active: 0, queue: new Set<() => void>() };
  const limit = read ? 4 : 8;
  if (lane.active < limit) {
    lane.active++;
    rooms.set(key, lane);
  } else {
    if (lane.queue.size >= 48) return null;
    const admitted = await new Promise<boolean>((resolve) => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        lane.queue.delete(enter);
        resolve(ok);
      };
      const enter = () => finish(true);
      const cancel = () => finish(false);
      // Leave room for the 50s upstream timeout within the 60s route budget.
      const timer = setTimeout(cancel, 6500);
      signal.addEventListener("abort", cancel, { once: true });
      lane.queue.add(enter);
    });
    if (!admitted) return null;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = lane.queue.values().next().value;
    if (next) next(); // transfer this active slot directly to the oldest waiter
    else if (--lane.active === 0) rooms.delete(key);
  };
}
