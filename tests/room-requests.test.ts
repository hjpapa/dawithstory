import assert from "node:assert/strict";
import { test } from "node:test";
import { enterRoomRequest } from "../src/lib/room-requests";

test("room lanes bound parallel calls without blocking controls, writes or other rooms", async () => {
  const room = crypto.randomUUID(), signal = new AbortController().signal;
  const reads = await Promise.all(Array.from({ length: 4 }, () => enterRoomRequest(room, "snapshot", signal)));
  const canceled = new AbortController();
  const aborted = enterRoomRequest(room, "snapshot", canceled.signal);
  const order: number[] = [];
  const wait = (n: number) => enterRoomRequest(room, "snapshot", signal).then((release) => {
    order.push(n);
    return release;
  });
  const first = wait(1), second = wait(2);
  for (const [id, action] of [[room, "message"], [room, "heartbeat"], [crypto.randomUUID(), "snapshot"]]) {
    const release = await enterRoomRequest(id, action, signal);
    assert.ok(release);
    release();
  }
  canceled.abort();
  assert.equal(await aborted, null);
  assert.deepEqual(order, []);
  reads[0]!();
  reads[0]!();
  const release = await first;
  assert.deepEqual(order, [1]);
  release!();
  (await second)!();
  assert.deepEqual(order, [1, 2]);
  for (const done of reads) done!();
});

test("30 simultaneous messages retain independent results and release all slots", async () => {
  const room = crypto.randomUUID(), signal = new AbortController().signal;
  let active = 0, peak = 0;
  const ids = Array.from({ length: 30 }, (_, i) => i);
  const results = await Promise.all(ids.map(async (id) => {
    const release = await enterRoomRequest(room, "message", signal);
    assert.ok(release);
    peak = Math.max(peak, ++active);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return id;
    } finally {
      active--;
      release();
    }
  }));
  assert.deepEqual(results, ids);
  assert.equal(peak, 8);
  assert.equal(active, 0);
});
