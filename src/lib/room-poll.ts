import type { Snapshot } from "./domain";
import { broadcastsCover, type PeerOpinionEvent } from "./peer-broadcast";
import { canPreviewPeerOpinions, sameRealtimeScope, type OwnAcknowledgement } from "./room-sync";

// Polls recover missed events. They never replace a reconnect or an access check.
// Keep the first check prompt, then space out matching probes in a quiet room.
export function roomPollDelay(
  mode: "reconnecting" | "regular" | "host" | "peer",
  snapshotAge: number,
  matched: boolean,
  random = Math.random(),
) {
  if (mode === "reconnecting") return 4500 + random * 1500;
  if (mode === "regular") return 14000 + random * 2000;
  // Healthy hosts have their own version probe in addition to two push paths.
  if (mode === "host") return 48000 + random * 12000;
  if (!matched || snapshotAge >= 60000) return 12000 + random * 7000;
  // Bound full revalidation even when every lightweight check succeeds.
  return Math.max(1000, Math.min(24000 + random * 6000, 60000 + random * 9000 - snapshotAge));
}

// Only an exact echo of a new, visible, committed opinion can replace the
// optional post-save read. A hidden, held or edited message needs a snapshot.
export function confirmedOwnOpinion(
  current: Snapshot | null, ack: OwnAcknowledgement | null,
  echo: PeerOpinionEvent | undefined, revisions: ReadonlySet<number>,
  latest: number,
) {
  if (!canPreviewPeerOpinions(current) || !ack || ack.invalidated || !echo ||
      !sameRealtimeScope(current.room, echo)) return false;
  const saved = ack.message;
  const received = echo.message;
  return saved.visibility === "visible" && received.visibility === "visible" &&
    !saved.edited_at && !received.edited_at &&
    saved.role === "member" && saved.room_id === current.room.id &&
    saved.member_id === current.me.id && received.member_id === saved.member_id &&
    saved.id === received.id && saved.content === received.content &&
    (saved.stance ?? null) === (received.stance ?? null) &&
    saved.round_number === current.room.round_number &&
    echo.revision > current.room.revision &&
    broadcastsCover(revisions, current.room.revision, Math.max(echo.revision, latest));
}
