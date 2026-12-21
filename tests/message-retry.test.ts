import { test } from "node:test";
import assert from "node:assert/strict";
import { apiWithToken } from "../src/lib/supabase";

test("an ambiguous opinion save retries once with the identical identity, round and body", async (t) => {
  const payload = { expected_round: 3, client_id: crypto.randomUUID(), content: "첫 의견" };
  let attempts: RequestInit[] = [];
  let status = 503;
  t.mock.method(globalThis, "fetch", async (_: string, request: RequestInit) => {
    attempts.push(request);
    if (attempts.length === 1) {
      if (!status) throw new TypeError("Connection lost after commit");
      return Response.json({ error: "실패" }, { status });
    }
    return Response.json({ id: 9 });
  });
  for (status of [503, 0]) {
    attempts = [];
    const saved = await apiWithToken("message", payload, "fixture");
    assert.deepEqual(saved, { id: 9 });
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    assert.deepEqual(JSON.parse(String(attempts[1].body)), { action: "message", ...payload });
  }
  for (status of [400, 401, 403, 409, 429]) {
    attempts = [];
    await assert.rejects(apiWithToken("message", payload, "fixture"));
    assert.equal(attempts.length, 1);
  }
  status = 503;
  for (const action of ["ask_ai", "next_round", "snapshot", "join"]) {
    attempts = [];
    await assert.rejects(apiWithToken(action, payload, "fixture"));
    assert.equal(attempts.length, 1);
  }
  let failed = 0;
  t.mock.method(globalThis, "fetch", async () => {
    failed++;
    return Response.json({ error: "실패" }, { status: 503 });
  });
  await assert.rejects(apiWithToken("edit_message", payload, "fixture"));
  assert.equal(failed, 2);
});
