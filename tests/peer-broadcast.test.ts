import { test } from "node:test";
import assert from "node:assert/strict";
import { broadcastsCover, peerChannelTopic, peerVersionCovered, readPeerOpinion } from "../src/lib/peer-broadcast";

test("student poll skips only verified consecutive peer sends and unchanged active rooms", () => {
  const base = { revision: 7, state: "active" as const, messages_epoch: 2, peer_epoch: 4, ai_error: null };
  const delivered = new Set([8, 9]);
  const latest = { ...base, revision: 9 };
  assert.ok(peerVersionCovered(base, base, new Set()));
  assert.ok(peerVersionCovered(base, latest, delivered));
  assert.ok(!peerVersionCovered(base, latest, new Set([9])));
  for (const probe of [null, { ...latest, revision: 10 }, { ...latest, revision: 6 },
    { ...latest, messages_epoch: 3 }, { ...latest, peer_epoch: 5 },
    { ...latest, ai_error: "failed" }, { ...latest, state: "paused" as const }])
    assert.ok(!peerVersionCovered(base, probe, delivered));
});

const roomId = "10000000-0000-4000-8000-000000000001";
const payload = () => ({
  id: roomId, revision: 7, state: "active", messages_epoch: 2, round_number: 3, round_open: true, speaker_ids: null,
  message: {
    id: 41, room_id: roomId, role: "member", member_id: "member-1", nickname: "구름토끼", avatar: "🐰",
    content: "가상 의견", stance: "agree", visibility: "visible", round_number: 3,
    created_at: "2026-12-03T00:00:00+00:00", edited_at: null,
  },
});
type Payload = ReturnType<typeof payload> & Record<string, any>;

test("the peer channel follows peer_epoch and is absent on an older database", () => {
  assert.equal(peerChannelTopic({ id: roomId, peer_epoch: 2 }), `story-room:${roomId}:peers:2`);
  assert.equal(peerChannelTopic({ id: roomId }), null);
});

test("peer opinions keep only the public fields of a visible opinion in this room", () => {
  const extra = payload();
  Object.assign(extra.message, { user_id: "private", client_id: "private", safety_reason: "private" });
  assert.deepEqual(readPeerOpinion(extra, roomId), payload());
  const changes: ((p: Payload) => void)[] = [
    (p) => { p.id = "other-room"; },
    (p) => { p.revision = 1.5; },
    (p) => { p.round_open = "yes"; },
    (p) => { p.message.room_id = "other-room"; },
    (p) => { p.message.role = "host"; },
    (p) => { p.message.visibility = "held"; },
    (p) => { p.message.round_number = 2; },
    (p) => { p.message.member_id = null as unknown as string; },
    (p) => { p.message.content = 1 as unknown as string; },
    (p) => { delete (p as Partial<Payload>).message; },
  ];
  for (const change of changes) {
    const changed = payload() as Payload;
    change(changed);
    assert.equal(readPeerOpinion(changed, roomId), null);
  }
  assert.equal(readPeerOpinion(null, roomId), null);
});

test("broadcasts cover a revision range only when no revision is missing", () => {
  const revisions = new Set([5, 6, 7]);
  assert.equal(broadcastsCover(revisions, 4, 7), true);
  assert.equal(broadcastsCover(revisions, 3, 7), false);
  assert.equal(broadcastsCover(revisions, 4, 8), false);
  assert.equal(broadcastsCover(revisions, 7, 7), true);
  assert.equal(broadcastsCover(new Set(), 7, 8), false);
});
