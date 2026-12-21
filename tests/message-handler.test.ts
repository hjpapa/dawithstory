import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { safety, incomingSafety } from "../supabase/functions/story-api/safety";
import { AVATARS } from "../supabase/functions/story-api/avatars";
import { authFailure } from "../supabase/functions/story-api/auth-failure";

const actor = "10000000-0000-4000-8000-000000000001";
const sessionId = "10000000-0000-4000-8000-000000000002";
const roomId = "10000000-0000-4000-8000-000000000003";
const requestId = "10000000-0000-4000-8000-000000000004";
const jwt = `header.${Buffer.from(JSON.stringify({ session_id: sessionId })).toString("base64url")}.signature`;
const context = () => ({
  room: { id: roomId, title: "Fixture room", state: "active", round_number: 1, round_open: true, is_demo: false, revision: 3, messages_epoch: 0 },
  isHost: false,
  me: { id: "member", state: "approved", muted: false, can_ask_ai: false },
  aiEnabled: true,
  aiKey: "fixture-provider-key",
  hostPresent: true as boolean | undefined,
});
const source = readFile("supabase/functions/story-api/index.ts", "utf8").then((code) =>
  stripTypeScriptTypes(code.replace(/^import .+ from ".+";\r?\n/gm, "")),
);

async function handler(options: {
  context?: ReturnType<typeof context> | null;
  contextError?: string;
  invalidJwt?: boolean;
  claims?: Record<string, unknown>;
  packed?: Record<string, unknown>;
  authError?: { status?: number; name?: string; code?: string };
  authThrows?: boolean;
  flagged?: boolean;
  moderationGate?: Promise<void>;
  mutateError?: string;
  dbCode?: string;
  tables?: Record<string, Record<string, any>[]>;
} = {}) {
  const calls: { name: string; payload?: any }[] = [];
  let serve: (request: Request) => Promise<Response>;
  const db = {
    auth: { getClaims: async () => {
      calls.push({ name: "claims" });
      if (options.authThrows) throw new TypeError("failed");
      if (options.authError) return { data: null, error: options.authError };
      return { data: { claims: options.invalidJwt ? null : {
        sub: actor, session_id: sessionId, iss: "fixture/auth/v1", aud: "authenticated", role: "authenticated",
        ...options.claims,
      } }, error: null };
    }, getUser: async () => {
      calls.push({ name: "auth" });
      if (options.authThrows) throw new TypeError("인증 서버 내부 오류");
      if (options.authError)
        return { data: { user: null }, error: { message: "인증 서버 내부 오류", ...options.authError } };
      return { data: { user: options.invalidJwt ? null : { id: actor, is_anonymous: true } }, error: null };
    } },
    from: (table: string) => {
      if (!options.tables) throw Error("Message preflight must not issue separate table reads");
      const queryState = { columns: "*", filters: [] as ((row: Record<string, any>) => boolean)[], single: false, offset: 0, end: Infinity };
      calls.push({ name: "table:" + table, payload: queryState });
      const query: any = {
        select: (columns: string) => { queryState.columns = columns; return query; },
        eq: (column: string, value: unknown) => { queryState.filters.push((row) => row[column] === value); return query; },
        gt: (column: string, value: number) => { queryState.filters.push((row) => row[column] > value); return query; },
        in: (column: string, values: unknown[]) => { queryState.filters.push((row) => values.includes(row[column])); return query; },
        order: () => query,
        range: (offset: number, end: number) => { queryState.offset = offset; queryState.end = end + 1; return query; },
        limit: (limit: number) => { queryState.end = limit; return query; },
        maybeSingle: () => { queryState.single = true; return query; },
        single: () => { queryState.single = true; return query; },
        then: (resolve: (result: unknown) => unknown, reject: (error: unknown) => unknown) => {
          const rows = (options.tables![table] || [])
            .filter((row) => queryState.filters.every((filter) => filter(row)))
            .slice(queryState.offset, queryState.end)
            .map((row) => queryState.columns === "*" ? row : Object.fromEntries(queryState.columns.split(",").map((key) => [key, row[key]])));
          return Promise.resolve({ data: queryState.single ? rows[0] ?? null : rows, error: null }).then(resolve, reject);
        },
      };
      return query;
    },
    rpc: async (name: string, payload: unknown) => {
      calls.push({ name, payload });
      if (name === "story_classroom_read" && options.packed) return { data: { ...context(), studentData: options.packed }, error: null };
      if (name === "story_classroom_read")
        return options.contextError
          ? { data: null, error: { message: options.contextError, code: options.dbCode } }
          : { data: Object.hasOwn(options, "context") ? options.context : context(), error: null };
      if (name === "story_mutate")
        return options.mutateError
          ? { data: null, error: { message: options.mutateError, code: options.dbCode } }
          : { data: { id: 1, visibility: (payload as any).p.visibility }, error: null };
      if (name === "story_config") return { data: {}, error: null };
      if (name === "story_session_valid") return { data: true, error: null };
      if (name === "story_rate_limit") return { data: true, error: null };
      throw Error("Unexpected RPC: " + name);
    },
  };
  runInNewContext(await source, {
    createClient: () => db,
    createJobProcessor: () => async () => { calls.push({ name: "worker" }); },
    AVATARS, safety, authFailure,
    incomingSafety: async (key: string | null, content: string, ask: boolean) => {
      calls.push({ name: "moderation" });
      await options.moderationGate;
      return incomingSafety(key, content, ask, async () => Response.json({ results: [{ flagged: options.flagged ?? false }] }));
    },
    Deno: { env: { get: () => "fixture" }, serve: (callback: typeof serve) => { serve = callback; } },
    EdgeRuntime: { waitUntil: () => {} },
    Request, Response, Headers, TextEncoder, crypto, performance, atob,
  });
  const invoke = (payload: Record<string, unknown> = {}, bearer = jwt) => serve(new Request("https://fixture.invalid/story-api", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: "Bearer " + bearer } : {}) },
    body: JSON.stringify({ action: "message", room_id: roomId, client_id: requestId, content: "꽃을 함께 돌보고 싶어요", expected_round: 1, ...payload }),
  }));
  return { calls, invoke };
}

test("message preflight reduces DB calls and never mutates before safety completes", async () => {
  let release!: () => void;
  const moderationGate = new Promise<void>((resolve) => { release = resolve; });
  const { calls, invoke } = await handler({ moderationGate });
  const pending = invoke({ p_actor: "forged", p_admin: true, visibility: "visible" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map((call) => call.name), ["claims", "story_classroom_read", "moderation"]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].payload)), { p_actor: actor, p_session: sessionId, p_room: roomId, p_sync: null });
  release();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: 1, visibility: "visible" });
  assert.equal(calls.at(-1)?.name, "story_mutate");
  assert.equal(calls.at(-1)?.payload.p_actor, actor);
  assert.equal(calls.at(-1)?.payload.p_admin, false);
  assert.match(response.headers.get("server-timing")!, /context;dur=/);
  assert.doesNotMatch(JSON.stringify(await (await invoke()).json()), /fixture-provider-key/);
});

test("temporary DB failures are retryable without exposing internals or changing business errors", async () => {
  for (const dbCode of ["57014", "55P03", "40P01", "40001", "PGRST003"]) {
    for (const stage of ["mutateError", "contextError"]) {
      const { invoke } = await handler({ dbCode, [stage]: "sensitive SQL" });
      const response = await invoke();
      assert.equal(response.status, 503);
      assert.doesNotMatch(await response.text(), /sensitive/);
    }
  }
  const rejected = await handler({ dbCode: "P0001", mutateError: "발언 권한이 없어요." });
  assert.equal((await rejected.invoke()).status, 400);
});

test("invalid JWT and revoked session stop before moderation and mutation", async () => {
  const missing = await handler();
  assert.equal((await missing.invoke({}, "")).status, 401);
  assert.equal(missing.calls.length, 0);
  const invalid = await handler({ invalidJwt: true });
  assert.equal((await invalid.invoke()).status, 401);
  assert.deepEqual(invalid.calls.map((call) => call.name), ["claims"]);
  const revoked = await handler({ context: null });
  assert.equal((await revoked.invoke()).status, 401);
  assert.deepEqual(revoked.calls.map((call) => call.name), ["claims", "story_classroom_read"]);
});

test("verified classroom tokens must belong to this issuer, audience, role and session", async () => {
  for (const claims of [{ iss: "another/auth/v1" }, { aud: "anon" }, { role: "service_role" },
    { session_id: undefined }, { sub: "wrong" }]) {
    const { invoke, calls } = await handler({ claims });
    assert.equal((await invoke()).status, 401);
    assert.deepEqual(calls.map((c) => c.name), ["claims"]);
  }
});

test("a student refresh uses a single read and preserves current-round and privacy rules", async () => {
  const packed = {
    incremental: true,
    members: [{ id: "member", state: "approved" }],
    messages: [{ id: 4, content: "visible" }],
    summary: null, praise: [{ member_id: "member", status: "awarded" }], jobs: [],
    own: { id: 5, visibility: "hidden", content: "redacted" },
  };
  const { invoke, calls } = await handler({ packed });
  const res = await invoke({ action: "snapshot", sync: { host: false, epoch: 0, after: 3, version: "invalid" } });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(calls.map((c) => c.name), ["claims", "story_classroom_read"]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].payload.p_sync)), { after: 3, epoch: 0, host: false });
  assert.equal(out.myRoundSubmitted, true);
  assert.equal(out.myRoundMessage, null);
  assert.equal(out.myPoints, 1);
  assert.equal(out.messagesReset, false);
  assert.equal(out.messages[0].content, "visible");
  assert.doesNotMatch(JSON.stringify(out), /fixture-provider-key|redacted|studentData/);
});

test("temporary Auth failures stop reads and writes without reporting an expired login", async () => {
  for (const options of [
    { authError: { status: 503 } },
    { authError: { status: 0, name: "AuthRetryableFetchError" } },
    { authError: { status: 408 } },
    { authError: { code: "request_timeout" } },
    { authError: { status: 429 } },
    { authThrows: true },
  ]) {
    for (const action of ["snapshot", "message", "heartbeat"]) {
      const { calls, invoke } = await handler(options);
      const response = await invoke({ action });
      assert.equal(response.status, options.authError?.status === 429 ? 429 : 503);
      const { error } = await response.json();
      assert.match(error, /다시 시도/);
      assert.doesNotMatch(error, /만료|내부 오류/);
      assert.deepEqual(calls.map(c => c.name), action === "heartbeat" ? ["story_config", "auth"] : ["claims"]);
    }
  }
});

test("rejected credentials and removed sessions still close the room", async () => {
  for (const authError of [
    { status: 401 }, { status: 403 }, { status: 400, code: "bad_jwt" },
    { status: 400, name: "AuthSessionMissingError" }, { code: "session_expired" },
  ]) {
    for (const action of ["snapshot", "heartbeat"]) {
      const { calls, invoke } = await handler({ authError });
      assert.equal((await invoke({ action })).status, 401);
      assert.equal(calls.at(-1)?.name, action === "heartbeat" ? "auth" : "claims");
    }
  }
});

test("preflight preserves room, member, AI permission, and edit-round gates", async () => {
  const cases = [
    { change: (c: ReturnType<typeof context>) => { c.room.state = "paused"; }, payload: {} },
    { change: (c: ReturnType<typeof context>) => { c.hostPresent = false; }, payload: {} },
    { change: (c: ReturnType<typeof context>) => { c.me.muted = true; }, payload: {} },
    { change: (c: ReturnType<typeof context>) => { c.me.state = "waiting"; }, payload: {} },
    { change: () => {}, payload: { action: "ask_ai" } },
    { change: () => {}, payload: { action: "edit_message", message_id: 1, expected_round: 2 } },
  ];
  for (const scenario of cases) {
    const c = context();
    scenario.change(c);
    const { calls, invoke } = await handler({ context: c });
    assert.equal((await invoke(scenario.payload)).status, 400);
    assert.deepEqual(calls.map((call) => call.name), ["claims", "story_classroom_read"]);
  }
});

test("a context without host presence leaves the heartbeat check to story_mutate", async () => {
  // A database before the presence migration returns no hostPresent field.
  const c = context();
  c.hostPresent = undefined;
  const { calls, invoke } = await handler({ context: c });
  assert.equal((await invoke()).status, 200);
  assert.equal(calls.at(-1)?.name, "story_mutate");
});

test("lost room access answers 403 or 404 so the room view can close", async () => {
  for (const [message, status] of [["이 대화방에 접근할 수 없어요.", 403], ["대화방을 찾을 수 없어요.", 404]] as const) {
    const { invoke } = await handler({ contextError: message });
    const response = await invoke({ action: "snapshot" });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error: message });
  }
  // A failure that may pass keeps 400, so the room view keeps its last snapshot.
  const timeout = await handler({ contextError: "canceling statement due to statement timeout" });
  assert.equal((await timeout.invoke({ action: "snapshot" })).status, 400);
  const kicked = await handler({ mutateError: "이 대화방에 접근할 수 없어요." });
  assert.equal((await kicked.invoke()).status, 403);
});

test("local and provider-flagged speech remain held, and final DB checks can reject a send", async () => {
  const local = await handler();
  const pii = await local.invoke({ content: "가상 연락처 010-0000-0000" });
  assert.equal((await pii.json()).visibility, "held");
  assert.ok(!local.calls.some((call) => call.name === "moderation"));
  const external = await handler({ flagged: true });
  assert.equal((await (await external.invoke()).json()).visibility, "held");
  assert.equal(external.calls.at(-1)?.payload.p.visibility, "held");
  const raced = await handler({ mutateError: "현재 장이 변경됐어요." });
  assert.equal((await raced.invoke()).status, 400);
  assert.deepEqual(raced.calls.map((call) => call.name), ["claims", "story_classroom_read", "moderation", "story_mutate"]);
});

test("non-message actions retain the existing config and session validation", async () => {
  const { calls, invoke } = await handler();
  const response = await invoke({ action: "me" });
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map((call) => call.name), ["story_config", "auth", "story_session_valid"]);
});

test("students can join with original, snack and hobby characters but only from the catalog", async () => {
  const { calls, invoke } = await handler();
  const join = (avatar: string) => invoke({ action: "join", code: "CLASS123", nickname: "별이", avatar });
  for (const avatar of ["🐰", "🍓", "🎨"]) {
    assert.equal((await join(avatar)).status, 200);
    assert.equal(calls.at(-1)?.name, "story_mutate");
    assert.equal(calls.at(-1)?.payload.p.avatar, avatar);
  }
  assert.equal((await join("unknown")).status, 400);
  assert.equal(calls.filter((c) => c.name === "story_mutate").length, 3);
});

test("shared tablet identifies only the signed-in student's nickname and avatar, with this room first", async () => {
  const code = "CLASS123";
  const self = { user_id: actor, nickname: "별이", avatar: "🐰", state: "waiting", "rooms.code": code };
  const other = { ...self, user_id: "other", nickname: "다른 학생" };
  const inspect = async (members: typeof self[], invitation = code) => {
    const { invoke, calls } = await handler({ tables: { members } });
    const result = await invoke({ action: "join_identity", code: invitation, user_id: "other" });
    assert.equal(result.status, 200);
    assert.ok(calls.some(c => c.name === "story_session_valid"));
    assert.ok(!calls.some(c => c.name === "story_mutate"));
    return result.json();
  };
  const recent = { ...self, nickname: "구름", "rooms.code": "OTHER123" };
  assert.deepEqual(await inspect([other, recent, self]), { profile: { nickname: "별이", avatar: "🐰" }, inRoom: true });
  assert.deepEqual(await inspect([other, recent]), { profile: { nickname: "구름", avatar: "🐰" }, inRoom: false });
  assert.deepEqual(await inspect([other]), { profile: null, inRoom: false });
});

test("pending and unchanged snapshots use current access without loading content or an AI key", async () => {
  const pendingContext = context();
  pendingContext.me.state = "waiting";
  Object.assign(pendingContext.room, { kind: "debate", topic: "Private topic", code: "CLASS123" });
  const pending = await handler({ context: pendingContext });
  const pendingResponse = await pending.invoke({ action: "snapshot" });
  assert.equal(pendingResponse.status, 200);
  assert.deepEqual(await pendingResponse.json(), {
    room: { id: roomId, title: "Fixture room", state: "active", kind: "debate" },
    me: pendingContext.me,
    waiting: true,
  });
  assert.deepEqual(pending.calls.map((call) => call.name), ["claims", "story_classroom_read"]);
  assert.equal(pending.calls[1].payload.p_sync != null, true);

  const c = context();
  const version = JSON.stringify([c.room.revision, c.room.state, c.room.messages_epoch, null, true, false, false, null]);
  const unchanged = await handler({ context: c });
  const unchangedResponse = await unchanged.invoke({ action: "snapshot", sync: { after: 0, epoch: 0, host: false, version } });
  assert.equal(unchangedResponse.status, 200);
  assert.deepEqual(await unchangedResponse.json(), { unchanged: true, version });
  assert.deepEqual(unchanged.calls.map((call) => call.name), ["claims", "story_classroom_read"]);

  const revoked = await handler({ context: null });
  assert.equal((await revoked.invoke({ action: "snapshot" })).status, 401);
  assert.deepEqual(revoked.calls.map((call) => call.name), ["claims", "story_classroom_read"]);
});

test("member snapshots retain roster, held-message, and provider-key privacy", async () => {
  const c = context();
  const tables = {
    rooms: [c.room],
    members: [
      { id: "member", room_id: roomId, user_id: actor, state: "approved", nickname: "Me" },
      { id: "other", room_id: roomId, user_id: "private-other-user", state: "approved", nickname: "Peer" },
      { id: "pending", room_id: roomId, user_id: "private-pending-user", state: "waiting", nickname: "Private waiting name" },
    ],
    messages: [
      { id: 1, room_id: roomId, role: "member", member_id: "member", user_id: actor, content: "Visible opinion", visibility: "visible", safety_reason: "private-moderation-note", round_number: 1 },
      { id: 2, room_id: roomId, role: "member", member_id: "other", user_id: "private-other-user", content: "Private held opinion", visibility: "held", round_number: 1 },
    ],
    praise: [
      { id: "awarded", room_id: roomId, member_id: "other", status: "awarded", points: 20 },
      { id: "pending", room_id: roomId, member_id: "other", status: "pending", content: "Private pending praise" },
    ],
  };
  const active = await handler({ context: c, tables });
  const activeResponse = await active.invoke({ action: "snapshot" });
  assert.equal(activeResponse.status, 200);
  const result = await activeResponse.json();
  assert.deepEqual(result.members.map((member: any) => member.nickname), ["Me", "Peer"]);
  assert.deepEqual(result.messages.map((message: any) => message.content), ["Visible opinion"]);
  assert.equal(result.messages[0].user_id, undefined);
  assert.equal(result.messages[0].safety_reason, undefined);
  assert.equal(result.praise.length, 1);
  assert.equal(result.praise[0].points, undefined);
  assert.doesNotMatch(JSON.stringify(result), /fixture-provider-key|private-other-user|Private waiting name|Private held opinion|Private pending praise/);
  assert.equal(active.calls[1].payload.p_sync != null, true);
  assert.equal(active.calls.filter((call) => call.name === "table:rooms").length, 1);
  assert.ok(!active.calls.some((call) => ["story_config", "story_ai_key", "story_session_valid", "table:profiles", "table:reports"].includes(call.name)));

  c.room.state = "ended";
  const ended = await handler({ context: c, tables });
  const endedResponse = await ended.invoke({ action: "snapshot" });
  assert.equal(endedResponse.status, 200);
  const review = await endedResponse.json();
  assert.equal(review.reviewOnly, true);
  assert.equal(review.canHeartbeat, false);
  assert.deepEqual(review.reports, []);
  assert.deepEqual(review.jobs, []);
  assert.deepEqual(review.praise, []);
  assert.doesNotMatch(JSON.stringify(review), /fixture-provider-key|private-other-user|private-moderation-note|Private waiting name|Private held opinion/);
  assert.equal(ended.calls[1].payload.p_sync != null, true);
});
