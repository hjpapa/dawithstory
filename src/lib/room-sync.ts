import type { Message, Room, Snapshot } from "./domain";

// Rules that decide how snapshots, Realtime changes and live opinions combine
// on screen. They hold no state, so tests can replay events in any order.

export type RoomVersion = Pick<Room, "revision" | "state" | "messages_epoch" | "ai_error">;
export type RoomScope = Pick<Room, "id" | "state" | "round_number" | "messages_epoch" | "round_open" | "speaker_ids">;
export type ParticipantOpinionRead = RoomScope & Pick<Room, "revision"> & { messages: Message[] };
export type SnapshotResult = Snapshot & { waiting?: boolean; unchanged?: boolean };
export type Selection = { message: Message; type: "praise" | "report" } | null;

// A student's own saved opinion, shown until a later snapshot includes it.
export type OwnAcknowledgement = {
  message: Message;
  refreshId: number;
  invalidated: boolean;
};

export function sameRoomVersion(left: RoomVersion, right: RoomVersion) {
  return left.revision === right.revision &&
    left.state === right.state &&
    left.messages_epoch === right.messages_epoch &&
    left.ai_error === right.ai_error;
}

export function sameOpinionRound(left: RoomScope, right: RoomScope) {
  return left.id === right.id &&
    left.state === right.state &&
    left.round_number === right.round_number &&
    left.messages_epoch === right.messages_epoch;
}

export function sameRealtimeScope(left: RoomScope, right: RoomScope) {
  return sameOpinionRound(left, right) && left.round_open === right.round_open &&
    JSON.stringify(left.speaker_ids ?? null) === JSON.stringify(right.speaker_ids ?? null);
}

export function canPreviewPeerOpinions(snapshot: Snapshot | null): snapshot is Snapshot & { me: NonNullable<Snapshot["me"]> } {
  return !!snapshot && !snapshot.isHost && snapshot.me?.state === "approved" && snapshot.room.state === "active";
}

// True when a Realtime row differs from the room on screen only by a newer
// revision, which a saved opinion or other activity causes.
export function revisionOnlyActivity(left: Room, right: Room) {
  if (left.id !== right.id || left.revision <= right.revision) return false;
  const before = right as unknown as Record<string, unknown>;
  const after = left as unknown as Record<string, unknown>;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].every((key) =>
    // Rows from a database without the host presence migration still carry host_seen_at.
    key === "revision" || key === "host_seen_at" || key === "control_room_id" ||
    JSON.stringify(before[key]) === JSON.stringify(after[key]),
  );
}

// The room as shown: the confirmed snapshot plus current-round live opinions
// and the student's own saved opinion. Only the server snapshot advances the
// cursor, so a missed Realtime event can still arrive in the next snapshot.
export function liveView(snapshot: Snapshot | null, liveOpinions: Message[], ownAcknowledgement: OwnAcknowledgement | null) {
  if (!snapshot) return snapshot;
  const canShowLive = snapshot.isHost
    ? snapshot.canHeartbeat && snapshot.room.state === "active"
    : canPreviewPeerOpinions(snapshot);
  let additions: Message[] = [];
  if (canShowLive && liveOpinions.length) {
    const known = new Set(snapshot.messages.map((message) => message.id));
    additions = liveOpinions.filter((message) =>
      message.room_id === snapshot.room.id && message.round_number === snapshot.room.round_number && !known.has(message.id),
    );
  }
  const own = ownAcknowledgement?.message;
  if (ownAcknowledgement && !snapshot.isHost && own?.room_id === snapshot.room.id &&
      own.member_id === snapshot.me?.id && own.round_number === snapshot.room.round_number) {
    const messages = [...snapshot.messages, ...additions].filter((message) => message.id !== own.id);
    if (!ownAcknowledgement.invalidated && own.visibility === "visible") messages.push(own);
    return {
      ...snapshot,
      messages: messages.sort((a, b) => a.id - b.id),
      myRoundSubmitted: true,
      myRoundMessage: ownAcknowledgement.invalidated || own.visibility === "hidden" ? null : own,
    };
  }
  if (!additions.length) return snapshot;
  return {
    ...snapshot,
    messages: [...snapshot.messages, ...additions].sort((a, b) => a.id - b.id),
  };
}

// A response older than the room a teacher's own change returned, or older
// than a Realtime change to another scope, would undo what is on screen.
export function staleSnapshot(
  result: SnapshotResult,
  confirmed: Pick<Room, "id" | "revision"> | null,
  observed: Room | null,
) {
  if (!result.waiting && confirmed?.id === result.room.id && result.room.revision < confirmed.revision)
    return true;
  return observed?.id === result.room.id &&
    result.room.revision < observed.revision &&
    !sameRealtimeScope(result.room, observed);
}

// An incremental snapshot carries only messages after the cursor, so keep the
// earlier ones it did not resend.
export function snapshotMessages(previous: Snapshot | null, result: SnapshotResult, roomId: string) {
  if (result.messagesReset !== false || previous?.room.id !== roomId) return result.messages;
  const messages = new Map(previous.messages.map((message) => [message.id, message]));
  for (const message of result.messages) messages.set(message.id, message);
  return [...messages.values()].sort((a, b) => a.id - b.id);
}

// The own opinion stays until a snapshot requested after the save arrives, or
// until the room moves to another round.
export function ownAcknowledgementExpired(acknowledged: OwnAcknowledgement, requestId: number, result: Snapshot) {
  return requestId > acknowledged.refreshId ||
    acknowledged.message.room_id !== result.room.id ||
    acknowledged.message.round_number !== result.room.round_number;
}

// Live opinions the new snapshot does not include yet stay on screen while the
// viewer and the opinion scope are unchanged.
export function liveOpinionsAfterSnapshot(current: Message[], previous: Snapshot | null, result: Snapshot) {
  if (!current.length) return current;
  if (!previous || previous.isHost !== result.isHost ||
      (result.isHost
        ? !result.canHeartbeat || !sameOpinionRound(previous.room, result.room)
        : !canPreviewPeerOpinions(result) || previous.me?.id !== result.me.id ||
          !sameRealtimeScope(previous.room, result.room)))
    return [];
  const received = new Set(result.messages.map((message) => message.id));
  return current.filter((message) => !received.has(message.id));
}

// A praise or report form stays open only while its opinion is unchanged.
export function keptSelection(current: Selection, result: Snapshot): Selection {
  if (!current) return null;
  const latest = result.messages?.find((message) => message.id === current.message.id);
  if (!latest) return result.isHost ? current : null;
  return (latest.edited_at ?? null) === (current.message.edited_at ?? null) &&
    (!current.message.edit_client_id || latest.edit_client_id === current.message.edit_client_id)
    ? current
    : null;
}
