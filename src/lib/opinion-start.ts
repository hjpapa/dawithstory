import type { Snapshot } from "./domain";

// A class can hit many proxy instances at once. Spread only the first wave of
// an open discussion, using the same roster order even across those instances.
const slots = 6;

export function openingSlot(view: Pick<Snapshot, "room" | "isHost" | "me" | "members" | "messages">) {
  const { room, me } = view;
  if (view.isHost || !me || room.speaker_ids || view.members.length < 20 ||
      view.messages.some(m => m.role === "member" && m.round_number === room.round_number))
    return undefined;
  const roster = view.members.filter(m => m.state === "approved" && !m.muted).map(m => m.id).sort();
  const index = roster.indexOf(me.id);
  if (roster.length < 20 || index < 0) return undefined;
  // Rotate early slots so the same students don't always wait.
  return (index + room.round_number) % slots;
}

// Never trust a client to specify an arbitrary wait duration.
export function openingDelay(action: unknown, slot: unknown) {
  return action === "message" && typeof slot === "number" &&
    Number.isInteger(slot) && slot >= 0 && slot < slots ? slot * 160 : 0;
}
