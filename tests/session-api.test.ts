import assert from "node:assert/strict";
import test from "node:test";
import { adminApi, api, ApiError, lostAccess, supabase } from "../src/lib/supabase";
import { createSessionFetch } from "../src/lib/session-fetch";

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fixture.invalid";
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "fixture";

test("refresh throttling respects Retry-After without changing login, data or rejected-token responses", async (t) => {
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const url = "https://fixture.invalid/auth/v1/token?grant_type=refresh_token";
  const requests = t.mock.method(globalThis, "fetch", async () =>
    new Response(null, { status: 429, headers: { "Retry-After": "90" } }));
  const send = createSessionFetch();
  assert.equal((await send(url)).status, 503);
  t.mock.timers.tick(89_000);
  assert.equal((await send(url)).status, 503);
  assert.equal(requests.mock.callCount(), 1);
  assert.equal((await send(url.replace("refresh_token", "password"))).status, 429);
  assert.equal((await send("https://fixture.invalid/rest/v1/rooms")).status, 429);
  t.mock.timers.tick(1_000);
  requests.mock.mockImplementation(async () => new Response(null, { status: 400 }));
  assert.equal((await send(url)).status, 400);
  assert.equal(requests.mock.callCount(), 4);
});

test("temporary refresh errors are retryable while credential rejections pass through", async (t) => {
  const send = createSessionFetch();
  const url = "https://fixture.invalid/auth/v1/token?grant_type=refresh_token";
  let status = 408;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  for (status of [408, 500, 503, 504, 524])
    assert.equal((await send(url)).status, 503);
  for (status of [200, 400, 401, 403])
    assert.equal((await send(url)).status, status);
  status = 429;
  assert.equal((await send(url + "_other")).status, 429);
  assert.equal((await send("https://fixture.invalid/rest/v1/rooms?link=" + url)).status, 429);
});

test("a failed session refresh never sends a tokenless room request and the next read can recover", async (t) => {
  const requests = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const token = new Headers(init.headers).get("authorization");
    return token === "Bearer refreshed" ? Response.json({ unchanged: true }) : Response.json({}, { status: 401 });
  });
  const session = t.mock.method(supabase().auth, "getSession", async () => ({
    data: { session: null }, error: { name: "AuthRetryableFetchError", status: 503 },
  }));
  await assert.rejects(api("snapshot"), (e) => e instanceof ApiError && e.status === 503 && !lostAccess(e));
  assert.equal(requests.mock.callCount(), 0);
  session.mock.mockImplementation(async () => ({ data: { session: { access_token: "refreshed" } }, error: null }));
  assert.deepEqual(await api("snapshot"), { unchanged: true });
  assert.equal(requests.mock.callCount(), 1);
});

test("revoked refresh tokens end user access and do not interfere with the admin cookie", async (t) => {
  t.mock.method(supabase().auth, "getSession", async () => ({
    data: { session: null }, error: { status: 400, code: "refresh_token_not_found" },
  }));
  const requests = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-story-scope"), "admin");
    assert.equal(headers.has("authorization"), false);
    return Response.json({ ok: true });
  });
  await assert.rejects(api("snapshot"), lostAccess);
  assert.equal(requests.mock.callCount(), 0);
  assert.deepEqual(await adminApi("snapshot"), { ok: true });
});
