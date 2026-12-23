import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message, Room, Snapshot } from "../src/lib/domain";
import { broadcastsCover, peerChannelTopic, readPeerOpinion, roomChangeColumn } from "../src/lib/peer-broadcast";
import { confirmedOwnOpinion, roomPollDelay } from "../src/lib/room-poll";
import {
  keptSelection, liveOpinionsAfterSnapshot, liveView, ownAcknowledgementExpired, revisionOnlyActivity,
  sameRealtimeScope, snapshotMessages, staleSnapshot,
} from "../src/lib/room-sync";

const roomId = "10000000-0000-4000-8000-000000000001";
const now = "2026-12-03T09:00:00+09:00";
const room = (change: Partial<Room> = {}): Room => ({
  id: roomId, owner_id: "host", title: "가상 방", topic: "가상 주제", kind: "discussion", code: "CHECK",
  state: "active", ai_mode: "balanced", created_at: now, ended_at: null, ai_error: null, revision: 5,
  is_demo: false, round_number: 1, round_open: true, round_prompt: "", speaker_ids: null, messages_epoch: 0,
  peer_epoch: 0, ...change,
});
const me = { id: "me", user_id: "u-me", room_id: roomId, nickname: "구름토끼", avatar: "🐰", state: "approved", muted: false, can_ask_ai: false };
const opinion = (id: number, change: Partial<Message> = {}): Message => ({
  id, room_id: roomId, role: "member", member_id: "peer", nickname: "초코곰", avatar: "🐻",
  content: `의견 ${id}`, visibility: "visible", round_number: 1, created_at: now, ...change,
});
const student = (change: Partial<Snapshot> = {}): Snapshot => ({
  version: "v", room: room(), me, isHost: false, members: [me], messages: [opinion(1)], summary: null,
  praise: [], jobs: [], reports: [], aiEnabled: false, myPoints: 0, ...change,
});
const teacher = (change: Partial<Snapshot> = {}): Snapshot =>
  student({ me: null, isHost: true, canHeartbeat: true, ...change });

test("quiet polling backs off only after a match and bounds full revalidation", () => {
  for (const random of [0, 0.25, 0.5, 0.75, 1]) {
    assert.ok(roomPollDelay("reconnecting", 2000, true, random) <= 6000);
    assert.ok(roomPollDelay("regular", 2000, true, random) <= 16000);
    assert.ok(roomPollDelay("host", 2000, true, random) <= 60000);
    const first = roomPollDelay("peer", 0, false, random);
    assert.ok(first >= 12000 && first <= 19000);
    const next = roomPollDelay("peer", first, true, random);
    assert.ok(next >= 24000 && next <= 30000);
    let age = first + next;
    while (age < 60000) age += roomPollDelay("peer", age, true, random);
    assert.ok(age <= 69000);
  }
});

test("only a matching visible echo with a complete revision sequence can skip a sender read", () => {
  const message = opinion(7, { member_id: me.id });
  const ack = { message, refreshId: 3, invalidated: false };
  const echo = { ...room({ revision: 7 }), message };
  const seen = new Set([6, 7, 8]);
  assert.ok(confirmedOwnOpinion(student(), ack, echo, seen, 8));
  assert.ok(!confirmedOwnOpinion(student(), ack, undefined, seen, 8));
  assert.ok(!confirmedOwnOpinion(student(), ack, echo, new Set([7, 8]), 8));
  assert.ok(!confirmedOwnOpinion(student(), ack, echo, seen, 9));
  assert.ok(!confirmedOwnOpinion(student(), { ...ack, invalidated: true }, echo, seen, 8));
  assert.ok(!confirmedOwnOpinion(student(), ack, { ...echo, round_number: 2 }, seen, 8));
  assert.ok(!confirmedOwnOpinion(student(), ack, { ...echo, messages_epoch: 1 }, seen, 8));
  assert.ok(!confirmedOwnOpinion(teacher(), ack, echo, seen, 8));
  assert.ok(!confirmedOwnOpinion(student({ me: { ...me, state: "kicked" } }), ack, echo, seen, 8));
  for (const change of [{ visibility: "hidden" }, { visibility: "held" }, { edited_at: now },
    { member_id: "other" }, { content: "changed" }, { id: 10 }, { stance: "agree" }]) {
    const other = { ...message, ...change };
    assert.ok(!confirmedOwnOpinion(student(), { ...ack, message: other }, echo, seen, 8));
    assert.ok(!confirmedOwnOpinion(student(), ack, { ...echo, message: other }, seen, 8));
  }
});

test("only a connected peer in the current channel can skip duplicate room updates", () => {
  const current = room({ control_room_id: null });
  const topic = peerChannelTopic(current);
  assert.equal(roomChangeColumn(current, topic, topic), "control_room_id");
  assert.equal(roomChangeColumn(room({ control_room_id: roomId }), topic, topic), "control_room_id");
  assert.equal(roomChangeColumn(room(), topic, topic), "id", "older schema");
  assert.equal(roomChangeColumn(current, null, null), "id", "teacher or waiting");
  assert.equal(roomChangeColumn(current, topic, null), "id", "disconnected");
  const rotated = room({ ...current, peer_epoch: 1 });
  assert.equal(roomChangeColumn(rotated, peerChannelTopic(rotated), topic), "id", "rejoining after a kick");
  assert.equal(roomChangeColumn(rotated, topic, topic), "id", "stale subscription");
  assert.equal(revisionOnlyActivity({ ...current, revision: 6, control_room_id: roomId }, current), true);
  assert.equal(revisionOnlyActivity({ ...current, revision: 6, messages_epoch: 1 }, current), false);
});

test("an older snapshot cannot undo the room a teacher's change returned", () => {
  const confirmed = { id: roomId, revision: 6 };
  assert.equal(staleSnapshot(student({ room: room({ revision: 5 }) }), confirmed, null), true);
  assert.equal(staleSnapshot(student({ room: room({ revision: 6 }) }), confirmed, null), false);
  // A waiting response has no full room to compare.
  assert.equal(staleSnapshot({ ...student({ room: room({ revision: 5 }) }), waiting: true }, confirmed, null), false);
});

test("a snapshot older than a Realtime change is skipped only when the scope moved on", () => {
  const behind = student({ room: room({ revision: 5 }) });
  assert.equal(staleSnapshot(behind, null, room({ revision: 6, round_number: 2 })), true);
  assert.equal(staleSnapshot(behind, null, room({ revision: 6, round_open: false })), true);
  // Activity in the same scope keeps the older snapshot, and a later read catches up.
  assert.equal(staleSnapshot(behind, null, room({ revision: 6 })), false);
});

test("incremental snapshots keep earlier messages and replace resent ones", () => {
  const previous = student({ messages: [opinion(1), opinion(2)] });
  const delta = { ...student({ messages: [opinion(2, { content: "고친 의견" }), opinion(3)] }), messagesReset: false };
  assert.deepEqual(snapshotMessages(previous, delta, roomId).map((m) => [m.id, m.content]),
    [[1, "의견 1"], [2, "고친 의견"], [3, "의견 3"]]);
  const reset = { ...delta, messagesReset: true };
  assert.equal(snapshotMessages(previous, reset, roomId), reset.messages);
  assert.equal(snapshotMessages(previous, delta, "other-room"), delta.messages);
});

test("live opinions outlast a snapshot that lacks them, but not a change of scope or viewer", () => {
  const previous = student();
  const live = [opinion(2), opinion(3)];
  const caughtUp = student({ messages: [opinion(1), opinion(2)] });
  assert.deepEqual(liveOpinionsAfterSnapshot(live, previous, caughtUp).map((m) => m.id), [3]);
  assert.deepEqual(liveOpinionsAfterSnapshot(live, previous, student({ room: room({ round_number: 2 }) })), []);
  assert.deepEqual(liveOpinionsAfterSnapshot(live, previous, student({ room: room({ round_open: false }) })), []);
  assert.deepEqual(liveOpinionsAfterSnapshot(live, previous, student({ me: { ...me, state: "kicked" } })), []);
  assert.deepEqual(liveOpinionsAfterSnapshot(live, previous, teacher()), []);
  assert.deepEqual(liveOpinionsAfterSnapshot(live, teacher(), teacher({ canHeartbeat: false })), []);
  // A teacher's preview does not depend on round_open, only on the round itself.
  assert.deepEqual(liveOpinionsAfterSnapshot(live, teacher(), teacher({ room: room({ round_open: false }) })).map((m) => m.id), [2, 3]);
});

test("the view adds only current-round live opinions the snapshot lacks, in id order", () => {
  const view = liveView(student(), [opinion(4), opinion(2), opinion(1), opinion(3, { round_number: 2 })], null);
  assert.deepEqual(view?.messages.map((m) => m.id), [1, 2, 4]);
  // A student waiting for approval or a paused room shows no previews.
  assert.deepEqual(liveView(student({ me: { ...me, state: "waiting" } }), [opinion(2)], null)?.messages.map((m) => m.id), [1]);
  assert.deepEqual(liveView(student({ room: room({ state: "paused" }) }), [opinion(2)], null)?.messages.map((m) => m.id), [1]);
});

test("a student's own opinion shows until a snapshot requested after the save", () => {
  const own = opinion(9, { member_id: me.id, nickname: me.nickname });
  const shown = liveView(student(), [], { message: own, refreshId: 3, invalidated: false });
  assert.deepEqual(shown?.messages.map((m) => m.id), [1, 9]);
  assert.equal(shown?.myRoundSubmitted, true);
  const held = liveView(student(), [], { message: { ...own, visibility: "held" }, refreshId: 3, invalidated: false });
  assert.deepEqual(held?.messages.map((m) => m.id), [1]);
  assert.equal(held?.myRoundMessage?.id, 9);
  const replaced = liveView(student(), [], { message: own, refreshId: 3, invalidated: true });
  assert.deepEqual(replaced?.messages.map((m) => m.id), [1]);
  assert.equal(replaced?.myRoundMessage, null);
  const acknowledged = { message: own, refreshId: 3, invalidated: false };
  assert.equal(ownAcknowledgementExpired(acknowledged, 3, student()), false);
  assert.equal(ownAcknowledgementExpired(acknowledged, 4, student()), true);
  assert.equal(ownAcknowledgementExpired(acknowledged, 3, student({ room: room({ round_number: 2 }) })), true);
});

test("only a newer revision with nothing else changed counts as background activity", () => {
  const shown = room();
  assert.equal(revisionOnlyActivity(room({ revision: 6 }), shown), true);
  assert.equal(revisionOnlyActivity({ ...room({ revision: 6 }), host_seen_at: now } as Room, shown), true);
  assert.equal(revisionOnlyActivity(room({ revision: 6, round_open: false }), shown), false);
  assert.equal(revisionOnlyActivity(room({ revision: 6, peer_epoch: 1 }), shown), false);
  assert.equal(revisionOnlyActivity(room({ revision: 5 }), shown), false);
});

test("peer broadcasts explain their revisions in either order, and gaps still need a read", () => {
  const shown = student();
  const revisions = new Set<number>();
  const receive = (id: number, revision: number, change: Partial<Room> = {}) => {
    const scope = room({ revision, ...change });
    const event = readPeerOpinion({ ...scope, message: opinion(id, { round_number: scope.round_number }) }, roomId);
    if (event && sameRealtimeScope(event, shown.room)) revisions.add(event.revision);
    return event;
  };
  // The broadcast arrives before its revision change.
  receive(2, 6);
  assert.equal(revisionOnlyActivity(room({ revision: 6 }), shown.room), true);
  assert.equal(broadcastsCover(revisions, shown.room.revision, 6), true);
  // The revision change arrives first; the broadcast follows within the wait.
  assert.equal(broadcastsCover(revisions, shown.room.revision, 7), false);
  receive(3, 7);
  assert.equal(broadcastsCover(revisions, shown.room.revision, 7), true);
  // Revision 8 came from a teacher message, which is never broadcast.
  receive(5, 9);
  assert.equal(broadcastsCover(revisions, shown.room.revision, 9), false);
  // An opinion of another round never counts.
  receive(6, 10, { round_number: 2 });
  assert.equal(revisions.has(10), false);
});

test("a praise or report form stays open only while its opinion is unchanged", () => {
  const picked = { message: opinion(1, { edited_at: null }), type: "praise" as const };
  assert.equal(keptSelection(picked, student()), picked);
  assert.equal(keptSelection(picked, student({ messages: [opinion(1, { edited_at: now })] })), null);
  assert.equal(keptSelection(picked, student({ messages: [] })), null);
  // A teacher may have picked a live opinion that the snapshot does not hold yet.
  assert.equal(keptSelection(picked, teacher({ messages: [] })), picked);
  assert.equal(keptSelection(null, student()), null);
});
