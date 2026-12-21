import type { Message, Room } from "./domain";

// A classmate's visible opinion, with the room scope at the commit that saved it.
export type PeerOpinionEvent = Pick<
  Room,
  "id" | "revision" | "state" | "messages_epoch" | "round_number" | "round_open" | "speaker_ids"
> & { message: Message };

// The private channel that carries classmates' visible opinions. A database
// without the peer broadcast migration sends no peer_epoch, and the room then
// keeps reading new opinions incrementally.
export function peerChannelTopic(room: Pick<Room, "id" | "peer_epoch">) {
  return Number.isSafeInteger(room.peer_epoch) ? `story-room:${room.id}:peers:${room.peer_epoch}` : null;
}

// Only a confirmed subscription to this exact peer epoch can replace the
// per-opinion room notifications. A null column still means the DB supports it.
export function roomChangeColumn(room: Room | undefined, peerTopic: string | null, readyTopic: string | null) {
  return room && room.control_room_id !== undefined && peerTopic && peerTopic === readyTopic &&
    peerTopic === peerChannelTopic(room) ? "control_room_id" : "id";
}

// Accepts only what the database sends: a visible member opinion of this room
// and the scope it was saved in. Unknown fields are dropped.
export function readPeerOpinion(payload: unknown, roomId: string): PeerOpinionEvent | null {
  const event = payload as Partial<Record<keyof PeerOpinionEvent, unknown>> | null;
  const message = event?.message as Partial<Record<keyof Message, unknown>> | undefined;
  if (!event || event.id !== roomId || !Number.isSafeInteger(event.revision) ||
      typeof event.state !== "string" || !Number.isSafeInteger(event.messages_epoch) ||
      !Number.isSafeInteger(event.round_number) || typeof event.round_open !== "boolean" ||
      !(event.speaker_ids == null || Array.isArray(event.speaker_ids)) ||
      !message || message.room_id !== roomId || message.role !== "member" ||
      message.visibility !== "visible" || !Number.isSafeInteger(message.id) ||
      typeof message.member_id !== "string" || message.round_number !== event.round_number ||
      typeof message.content !== "string" || typeof message.nickname !== "string" ||
      typeof message.avatar !== "string" || typeof message.created_at !== "string")
    return null;
  return {
    id: roomId,
    revision: event.revision as number,
    state: event.state as Room["state"],
    messages_epoch: event.messages_epoch as number,
    round_number: event.round_number as number,
    round_open: event.round_open,
    speaker_ids: (event.speaker_ids ?? null) as string[] | null,
    message: {
      id: message.id as number,
      room_id: roomId,
      role: "member",
      member_id: message.member_id,
      nickname: message.nickname,
      avatar: message.avatar,
      content: message.content,
      stance: typeof message.stance === "string" ? message.stance : undefined,
      visibility: "visible",
      round_number: message.round_number as number,
      created_at: message.created_at,
      edited_at: typeof message.edited_at === "string" ? message.edited_at : null,
    },
  };
}

// True when broadcasts explained every revision after base up to target, so
// no other change is left for a read to find.
export function broadcastsCover(revisions: ReadonlySet<number>, base: number, target: number) {
  if (target <= base) return true;
  if (target - base > revisions.size) return false;
  for (let revision = base + 1; revision <= target; revision += 1)
    if (!revisions.has(revision)) return false;
  return true;
}

type Probe = Pick<Room, "revision" | "messages_epoch" | "state" | "ai_error" | "peer_epoch">;

// A peer event explains only a visible insert, never a moderation, access
// or classroom control change. A gap (including a missed final event) must
// still fetch the authoritative snapshot. Do not advance the message cursor.
export function peerVersionCovered(base: Probe, probe: Probe | null, revisions: ReadonlySet<number>) {
  return !!probe && probe.state === "active" && base.state === probe.state &&
    probe.messages_epoch === base.messages_epoch && probe.peer_epoch === base.peer_epoch &&
    probe.ai_error === base.ai_error && Number.isSafeInteger(probe.revision) &&
    probe.revision >= base.revision && broadcastsCover(revisions, base.revision, probe.revision);
}
