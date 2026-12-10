import fs from "node:fs";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
const env = Object.fromEntries(
  fs
    .readFileSync(".env.local", "utf8")
    .split(/\r?\n/)
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [
      l.slice(0, l.indexOf("=")),
      l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, ""),
    ]),
);
const root = env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
const mode = process.argv[2] || "setup";
const path = ".test-artifacts/api-fixtures.json";
fs.mkdirSync(".test-artifacts", { recursive: true });
async function call(action, p = {}, token, admin = false) {
  const res = await fetch(root + "/functions/v1/story-api", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: key,
      ...(admin
        ? { "x-story-admin": env.STORY_SERVER_SECRET }
        : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ action, ...p }),
  });
  const data = await res.json();
  return { ok: res.ok, data, status: res.status };
}
if (mode === "setup") {
  if (fs.existsSync(path)) throw new Error("Clean up existing API fixtures before setup.");
  const sessions = [];
  for (let i = 0; i < 3; i++) {
    const client = createClient(root, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    let signed;
    if (i === 0) {
      const origin = process.argv[3] || "https://dawithstory.vercel.app";
      const email = `flow-check-${crypto.randomUUID()}@example.invalid`;
      const password = crypto.randomUUID() + "aA!";
      const registration = await fetch(origin + "/api/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ email, password }),
      });
      assert.equal(registration.status, 200, "mail-free registration");
      signed = await client.auth.signInWithPassword({ email, password });
    } else {
      signed = await client.auth.signInAnonymously();
    }
    const { data, error } = signed;
    if (error) throw error;
    sessions.push({
      id: data.user.id,
      token: data.session.access_token,
      refresh: data.session.refresh_token,
    });
    // Persist each created identity so interrupted setup remains cleanable.
    fs.writeFileSync(path, JSON.stringify({ sessions }, null, 2));
    if (i === 0) {
      const pending = await call("create_room", { title: "승인 전 검증", topic: "가상", kind: "discussion" }, data.session.access_token);
      assert.equal(pending.ok, false);
      const approval = await call("admin_profile", { user_id: data.user.id, status: "approved" }, null, true);
      assert.equal(approval.ok, true, "operator approval");
    }
  }
  fs.writeFileSync(path, JSON.stringify({ sessions }, null, 2));
  console.log(JSON.stringify({ fixtureUserIds: sessions.map((s) => s.id) }));
} else {
  const state = JSON.parse(fs.readFileSync(path, "utf8"));
  const [host, other, guest] = state.sessions;
  async function good(action, p = {}, token = host.token, admin = false) {
    const result = await call(action, p, token, admin);
    assert.ok(result.ok, action + ": " + JSON.stringify(result.data));
    return result.data;
  }
  async function denied(action, p = {}, token = guest.token) {
    const result = await call(action, p, token);
    assert.equal(result.ok, false, action + " must deny");
  }
  if (mode === "flow") {
    await denied(
      "create_room",
      { title: "승인 전", topic: "가상", kind: "discussion" },
      other.token,
    );
    const room = await good("create_room", {
      title: "검증용 가상 이야기",
      topic: "가상의 꽃밭 만들기와 공원 청소 이야기입니다.",
      kind: "discussion",
    });
    state.room = room;
    fs.writeFileSync(path, JSON.stringify(state, null, 2));
    await good("room_state", { room_id: room.id, state: "active" });
    const heartbeat = setInterval(() => {
      good("heartbeat", { room_id: room.id }).catch((error) => {
        console.error("Host heartbeat failed:", error.message);
        process.exitCode = 1;
      });
    }, 15000);
    heartbeat.unref();
    const member = await good(
      "join",
      { code: room.code, nickname: "검증거북이", avatar: "🐢" },
      guest.token,
    );
    state.member = member;
    assert.equal(
      (await good("snapshot", { room_id: room.id }, guest.token)).waiting,
      true,
    );
    await denied("message", {
      room_id: room.id,
      content: "승인 전 발언",
      client_id: crypto.randomUUID(),
    });
    await good("member", {
      room_id: room.id,
      member_id: member.id,
      state: "approved",
    });
    const client_id = crypto.randomUUID();
    const message = await good(
      "message",
      {
        room_id: room.id,
        content: "공원에 꽃을 심으면 모두가 기분 좋게 산책할 수 있어요.",
        client_id,
      },
      guest.token,
    );
    state.message = message;
    await good(
      "message",
      { room_id: room.id, content: "중복 요청", client_id },
      guest.token,
    );
    let snap = await good("snapshot", { room_id: room.id });
    assert.equal(snap.messages.filter((m) => m.id === message.id).length, 1);
    await denied("snapshot", { room_id: room.id }, other.token);
    const foreign = createClient(root, key, {
      global: { headers: { Authorization: `Bearer ${other.token}` } },
      auth: { persistSession: false },
    });
    const rows = await foreign
      .from("messages")
      .select("*")
      .eq("room_id", room.id);
    assert.equal(rows.error, null);
    assert.equal(rows.data.length, 0);
    await denied("ask_ai", {
      room_id: room.id,
      content: "요약해줘",
      client_id: crypto.randomUUID(),
    });
    await good("member", {
      room_id: room.id,
      member_id: member.id,
      can_ask_ai: true,
    });
    await good("praise", {
      room_id: room.id,
      message_id: message.id,
      category: "reason",
      reason: "근거를 이야기했어요.",
    });
    await good("praise", {
      room_id: room.id,
      message_id: message.id,
      category: "reason",
      reason: "근거를 이야기했어요.",
    });
    snap = await good("snapshot", { room_id: room.id }, guest.token);
    assert.equal(snap.myPoints, 1);
    assert.equal(snap.myRoundSubmitted, true);
    await denied("next_round", { room_id: room.id, expected_round: 1 });
    await good("next_round", {
      room_id: room.id,
      expected_round: 1,
      prompt: "다음 가상 질문",
    });
    snap = await good("snapshot", { room_id: room.id }, guest.token);
    assert.equal(snap.myRoundSubmitted, false);
    assert.equal(snap.room.round_number, 2);
    await denied("message", {
      room_id: room.id,
      content: "오래된 차례",
      expected_round: 1,
      client_id: crypto.randomUUID(),
    });
    await good("round_control", {
      room_id: room.id,
      expected_round: 2,
      open: false,
    });
    await denied("message", {
      room_id: room.id,
      content: "잠긴 차례",
      expected_round: 2,
      client_id: crypto.randomUUID(),
    });
    await good("round_control", {
      room_id: room.id,
      expected_round: 2,
      open: true,
    });
    const held = await good(
      "message",
      {
        room_id: room.id,
        content: "연락처 테스트 010-1234-5678",
        client_id: crypto.randomUUID(),
      },
      guest.token,
    );
    assert.equal(held.visibility, "held");
    snap = await good("snapshot", { room_id: room.id }, guest.token);
    assert.equal(snap.myRoundSubmitted, true);
    assert.equal(snap.myRoundMessage?.id, held.id, "author can access held opinion for editing");
    assert.equal(snap.myRoundMessage.visibility, "held");
    await denied("message", {
      room_id: room.id,
      content: "같은 차례 재발언",
      expected_round: 2,
      client_id: crypto.randomUUID(),
    });
    assert.equal(
      snap.messages.some((m) => m.id === held.id),
      false,
    );
    const edit = {
      room_id: room.id,
      message_id: held.id,
      expected_round: 2,
      expected_edit_id: null,
      client_id: crypto.randomUUID(),
      content: "꽃밭에 심을 꽃의 종류를 함께 정하면 좋겠어요.",
    };
    const edited = await good("edit_message", edit, guest.token);
    assert.equal(edited.id, held.id);
    assert.equal(edited.visibility, "visible");
    const updated = await good("snapshot", {
      room_id: room.id,
      sync: {
        after: snap.messages.at(-1)?.id || 0,
        epoch: snap.room.messages_epoch,
        host: false,
        version: snap.version,
      },
    }, guest.token);
    assert.equal(updated.messagesReset, true);
    assert.deepEqual(updated.messages.filter((m) => m.id === held.id).map((m) => m.content), [edit.content]);
    await good("next_round", { room_id: room.id, expected_round: 2 });
    await denied("edit_message", {
      ...edit,
      expected_edit_id: edited.edit_client_id,
      client_id: crypto.randomUUID(),
    });
    const concurrent = await Promise.all(
      Array.from({ length: 3 }, () =>
        call(
          "message",
          {
            room_id: room.id,
            expected_round: 3,
            content: "동시 전송 가상 발언",
            client_id: crypto.randomUUID(),
          },
          guest.token,
        ),
      ),
    );
    assert.equal(concurrent.filter((r) => r.ok).length, 1);
    snap = await good("snapshot", { room_id: room.id }, guest.token);
    assert.equal(
      snap.messages.filter((m) => m.member_id === member.id).length,
      3,
    );
    await good("room_state", { room_id: room.id, state: "paused" });
    await denied("message", {
      room_id: room.id,
      content: "중지 중",
      client_id: crypto.randomUUID(),
    });
    await good("room_state", { room_id: room.id, state: "active" });
    fs.writeFileSync(path, JSON.stringify(state, null, 2));
    const listener = await good("join", { code:room.code, nickname:"검증청중", avatar:"🐼" }, other.token);
    await good("member", {room_id:room.id,member_id:listener.id,state:"approved"});
    await denied("presentation_start", {room_id:room.id,expected_round:3,member_ids:[member.id]});
    await good("presentation_start", {room_id:room.id,expected_round:3,member_ids:[member.id]});
    snap = await good("snapshot", {room_id:room.id}, guest.token);
    assert.deepEqual(snap.room.speaker_ids,[member.id]);
    await good("message", {room_id:room.id,expected_round:4,client_id:crypto.randomUUID(),content:"선택 발표입니다."},guest.token);
    await denied("message", {room_id:room.id,expected_round:4,client_id:crypto.randomUUID(),content:"청중의 발표 시도"},other.token);
    await good("message", {room_id:room.id,expected_round:4,client_id:crypto.randomUUID(),content:"교사 진행 발언입니다."});
    await good("next_round", {room_id:room.id,expected_round:4});
    snap = await good("snapshot", {room_id:room.id},other.token);
    assert.equal(snap.room.speaker_ids,null);
    await good("message", {room_id:room.id,expected_round:5,client_id:crypto.randomUUID(),content:"다시 모두 함께 이야기합니다."},other.token);
    console.log(
      JSON.stringify({
        passed: [
          "pending-approval",
          "waiting-room",
          "approval",
          "message-idempotency",
          "foreign-room-denied",
          "RLS",
          "AI-permission",
          "praise-idempotency",
          "PII-held",
          "pause-resume",
          "new-avatar",
          "round-permission-and-stale-round",
          "round-lock-and-held-quota",
          "held-opinion-edit-and-history-refresh",
          "concurrent-single-speech",
          "history-preserved",
          "selected-presentation-api",
          "listener-blocked-and-everyone-restored",
        ],
        roomId: room.id,
        code: room.code,
      }),
    );
    clearInterval(heartbeat);
  } else if (mode === "reconnect") {
    await good("room_state", { room_id: state.room.id, state: "active" });
    const client = createClient(root, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const restored = await client.auth.refreshSession({ refresh_token: guest.refresh });
    assert.equal(restored.error, null);
    guest.token = restored.data.session.access_token;
    guest.refresh = restored.data.session.refresh_token;
    fs.writeFileSync(path, JSON.stringify(state, null, 2));
    const snap = await good("snapshot", { room_id: state.room.id }, guest.token);
    assert.equal(snap.members.find((m) => m.id === state.member.id)?.state, "approved");
    assert.equal(snap.myPoints, 1);
    const content = "재접속 실시간 전달 검증 " + crypto.randomUUID();
    let timer;
    let received;
    const delivery = new Promise((resolve) => { received = resolve; });
    const channel = client.channel("verification:" + crypto.randomUUID()).on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "messages", filter: `room_id=eq.${state.room.id}` },
      (event) => { if (event.new.content === content) received(true); },
    );
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Realtime subscription timeout")), 15000);
        channel.subscribe((status) => {
          if (status === "SUBSCRIBED") { clearTimeout(timer); resolve(); }
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") reject(new Error(status));
        });
      });
      await good("message", { room_id: state.room.id, content, client_id: crypto.randomUUID() });
      const delivered = await Promise.race([
        delivery,
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), 15000); }),
      ]);
      assert.equal(delivered, true, "teacher speech must reach student over Realtime");
      const praise = snap.praise.find((p) => p.status === "awarded" && p.member_id === state.member.id);
      assert.ok(praise);
      await good("praise_status", { room_id: state.room.id, praise_id: praise.id, status: "revoked" });
      assert.equal((await good("snapshot", { room_id: state.room.id }, guest.token)).myPoints, 0);
      console.log("PASS refreshed student keeps approval and points; live teacher message received; revoked point removed");
    } finally {
      clearTimeout(timer);
      await client.removeAllChannels();
    }
  } else if (mode === "ai") {
    const roomPayload = { room_id: state.room.id };
    await good("room_state", { ...roomPayload, state: "active" });
    const before = await good("snapshot", roomPayload);
    const oldReplies = new Set(
      before.messages.filter((m) => m.role === "ai").map((m) => m.id),
    );
    const timer = setInterval(
      () => good("heartbeat", roomPayload).catch(() => {}),
      15000,
    );
    async function waitForResult(predicate, label) {
      let snapshot;
      for (let i = 0; i < 24; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        snapshot = await good("snapshot", roomPayload);
        if (predicate(snapshot)) return snapshot;
      }
      throw new Error(label + " timeout: " + snapshot?.room.ai_error);
    }
    try {
      await good("ask_ai", {
        ...roomPayload,
        content: "꽃밭을 만들 때 가장 먼저 준비할 것은 무엇인가요?",
        client_id: crypto.randomUUID(),
      });
      const afterReply = await waitForResult(
        (snapshot) => snapshot.messages.some((m) => m.role === "ai" && !oldReplies.has(m.id)),
        "AI reply",
      );
      assert.deepEqual(afterReply.summary, before.summary, "asking AI should leave the teacher's summary unchanged");
      const replies = afterReply.messages.filter((m) => m.role === "ai");
      await denied("request_summary", { ...roomPayload, client_id: crypto.randomUUID() });
      await good("request_summary", { ...roomPayload, client_id: crypto.randomUUID() });
      const afterSummary = await waitForResult(
        (snapshot) => snapshot.summary && snapshot.summary.created_at !== before.summary?.created_at,
        "Manual AI summary",
      );
      assert.ok(afterSummary.summary.content.overview);
      assert.deepEqual(afterSummary.messages.filter((m) => m.role === "ai"), replies);
      console.log("PASS AI question reply and separate teacher-only summary");
    } finally {
      clearInterval(timer);
    }
  } else if (mode === "capacity") {
    const { rooms } = await good("rooms");
    const room = rooms.find((r) => r.title === "동시 승인 가상 검증 20261003");
    assert.ok(room);
    await good("room_state", { room_id: room.id, state: "active" });
    const before = await good("snapshot", { room_id: room.id });
    assert.equal(before.members.length, 31);
    const results = await Promise.all(
      before.members.map((member) =>
        call(
          "member",
          { room_id: room.id, member_id: member.id, state: "approved" },
          host.token,
        ),
      ),
    );
    assert.equal(results.filter((r) => r.ok).length, 30);
    assert.equal(results.filter((r) => !r.ok).length, 1);
    const after = await good("snapshot", { room_id: room.id });
    assert.equal(
      after.members.filter((m) => m.state === "approved").length,
      30,
    );
    await good("delete_room", { room_id: room.id });
    console.log(
      "PASS: 31 simultaneous approval requests admit exactly 30; test room removed.",
    );
  } else if (mode === "browser") {
    await good("room_state", { room_id: state.room.id, state: "active" });
    console.log(
      "Synthetic host connected for 3 minutes; browser participant approval enabled.",
    );
    for (let i = 0; i < 18; i++) {
      await good("heartbeat", { room_id: state.room.id });
      const snap = await good("snapshot", { room_id: state.room.id });
      for (const member of snap.members.filter(
        (m) => m.state === "waiting" && m.nickname === "화면검증토끼",
      ))
        await good("member", {
          room_id: state.room.id,
          member_id: member.id,
          state: "approved",
        });
      await new Promise((r) => setTimeout(r, 10000));
    }
  } else if (mode === "peers") {
    // Run after flow, which leaves the guest and the listener (other) approved.
    // A visible opinion must reach approved students with its content on the
    // private peer channel. The teacher cannot join it, and once a student is
    // kicked the topic moves on, so the channel they still hold goes quiet.
    const roomPayload = { room_id: state.room.id };
    await good("room_state", { ...roomPayload, state: "active" });
    const before = await good("snapshot", roomPayload, guest.token);
    assert.ok(Number.isSafeInteger(before.room.peer_epoch), "apply the peer broadcast migration first");
    const topic = (epoch) => `story-room:${state.room.id}:peers:${epoch}`;
    const clients = [];
    async function listen(session, channelTopic) {
      const client = createClient(root, key, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      clients.push(client);
      await client.realtime.setAuth(session.token);
      const received = [];
      const channel = client
        .channel(channelTopic, { config: { private: true } })
        .on("broadcast", { event: "opinion" }, ({ payload }) => received.push(payload));
      const status = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve("TIMED_OUT"), 15000);
        channel.subscribe((value) => {
          if (!["SUBSCRIBED", "CHANNEL_ERROR", "TIMED_OUT"].includes(value)) return;
          clearTimeout(timer);
          resolve(value);
        });
      });
      return { received, status };
    }
    try {
      const listenerId = (await good("snapshot", roomPayload, other.token)).me.id;
      const student = await listen(guest, topic(before.room.peer_epoch));
      const kicked = await listen(other, topic(before.room.peer_epoch));
      const teacher = await listen(host, topic(before.room.peer_epoch));
      assert.equal(student.status, "SUBSCRIBED", "approved student joins the peer channel");
      assert.equal(kicked.status, "SUBSCRIBED", "approved listener joins before the kick");
      assert.notEqual(teacher.status, "SUBSCRIBED", "the teacher cannot join the student channel");
      await good("member", { ...roomPayload, member_id: listenerId, state: "kicked" });
      const after = await good("snapshot", roomPayload, guest.token);
      assert.equal(after.room.peer_epoch, before.room.peer_epoch + 1, "a kick moves the peer channel on");
      const moved = await listen(guest, topic(after.room.peer_epoch));
      const refused = await listen(other, topic(after.room.peer_epoch));
      assert.equal(moved.status, "SUBSCRIBED", "the remaining student joins the new topic");
      assert.notEqual(refused.status, "SUBSCRIBED", "a kicked student cannot join the new topic");
      await good("next_round", { ...roomPayload, expected_round: after.room.round_number });
      const content = "학생 채널 전달 검증 " + crypto.randomUUID();
      const saved = await good(
        "message",
        { ...roomPayload, content, expected_round: after.room.round_number + 1, client_id: crypto.randomUUID() },
        guest.token,
      );
      let delivered;
      for (let i = 0; i < 30 && !delivered; i++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        delivered = moved.received.find((payload) => payload.message?.id === saved.id);
      }
      assert.equal(delivered?.message.content, content, "visible opinion arrives with its content");
      assert.equal(delivered.message.user_id, undefined, "peer channel carries no account identifier");
      await new Promise((resolve) => setTimeout(resolve, 2000));
      assert.equal(kicked.received.length, 0, "the kicked student's open channel receives nothing more");
      assert.equal(student.received.length, 0, "the old topic receives nothing more");
      console.log("PASS peer channel delivers opinions to approved students; teacher refused; kicked student's channel goes quiet");
    } finally {
      for (const client of clients) await client.removeAllChannels();
    }
  } else if (mode === "cleanup") {
    if (state.room) await good("delete_room", { room_id: state.room.id });
    console.log("Removed test room and dependent records.");
  }
}
