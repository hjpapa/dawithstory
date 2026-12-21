import { test } from "node:test";
import assert from "node:assert/strict";
import type { Member, Room, Message } from "../src/lib/domain";
import { openingDelay, openingSlot } from "../src/lib/opinion-start";

function classroom() {
  const members = Array.from({ length: 30 }, (_, i) =>
    ({ id: String(i), state: "approved", muted: false } as Member));
  return {
    isHost: false, room: { round_number: 1 } as Room,
    members, me: members[0], messages: [] as Message[],
  };
}

test("30 opening opinions spread evenly across six slots independent of roster order", () => {
  const view = classroom();
  const waits = view.members.map((me, i) => openingDelay("message", openingSlot({
    ...view, me, members: i % 2 ? [...view.members].reverse() : view.members,
  })));
  assert.deepEqual(waits.sort((a, b) => a - b), waits.map((_, i) => Math.floor(i / 5) * 160));
  const first = openingSlot(view);
  view.room.round_number++;
  assert.notEqual(openingSlot(view), first);
});

test("small groups, hosts, presentations and ongoing discussions bypass pacing", () => {
  const view = classroom();
  assert.equal(openingSlot({ ...view, members: view.members.slice(0, 19) }), undefined);
  assert.equal(openingSlot({ ...view, isHost: true }), undefined);
  view.room.speaker_ids = [view.me.id];
  assert.equal(openingSlot(view), undefined);
  view.room.speaker_ids = null;
  view.messages.push({ role: "member", round_number: 1 } as Message);
  assert.equal(openingSlot(view), undefined);
  view.room.round_number++;
  assert.notEqual(openingSlot(view), undefined);
  view.members.slice(19).forEach(m => { m.muted = true; });
  assert.equal(openingSlot(view), undefined);
});

test("invalid hints cannot extend the deadline or delay other actions", () => {
  for (const bad of [null, undefined, 6, -1, 2.5, 1e8, "4", [1]])
    assert.equal(openingDelay("message", bad), 0);
  for (const action of ["snapshot", "heartbeat", "room_state", "ask_ai", "edit_message"])
    assert.equal(openingDelay(action, 5), 0);
});
