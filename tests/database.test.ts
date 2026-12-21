import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { createJobProcessor } from "../supabase/functions/story-api/worker";
import { ProviderError } from "../supabase/functions/story-api/provider";
import { pgApi } from "./helpers/pg-api";
import { testClassroomRead, testMessageContext, testPeerOpinionDelta, testTeacherOpinionBatch } from "./helpers/opinion-context";

test("PostgreSQL migrations and access/queue regressions", async (t) => {
  const db = await PGlite.create({ extensions: { pgcrypto } });
  try {
    // Supabase infrastructure only; application SQL below is loaded unchanged.
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create schema extensions;
      create table auth.users(id uuid primary key, email text, is_anonymous boolean, created_at timestamptz default now(),
        banned_until timestamptz, deleted_at timestamptz);
      create table auth.sessions(id uuid primary key, user_id uuid references auth.users(id) on delete cascade, not_after timestamptz);
      create table auth.refresh_tokens(user_id text);
      create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb $$;
      create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt()->>'sub')::uuid $$;
      grant usage on schema auth, public to authenticated, anon, service_role;
      create schema realtime;
      create table realtime.messages(topic text not null, extension text not null, payload jsonb, event text, private boolean);
      alter table realtime.messages enable row level security;
      grant usage on schema realtime to authenticated, anon, service_role;
      grant select, insert on realtime.messages to authenticated;
      create function realtime.topic() returns text language sql stable as $$ select current_setting('realtime.topic', true) $$;
      create function realtime.send(payload jsonb, event text, topic text, private boolean)
      returns void language sql as $$ insert into realtime.messages values(topic, 'broadcast', payload, event, private) $$;
    `);
    const schema = (await readFile("supabase/schema.sql", "utf8"))
      .replace(/^create extension if not exists pg_(cron|net).*;$/gm, "")
      .replace(/^select cron\.schedule.*;$/gm, "")
      .replace(/^alter publication .*;$/gm, "");
    await db.exec(schema);
    for (const file of [
      "usage.sql",
      "account-management.sql",
      "praise-validation.sql",
      "reliability.sql",
    ])
      await db.exec(await readFile(`supabase/${file}`, "utf8"));
    for (const file of (await readdir("supabase/migrations"))
      .filter((f) => f.endsWith(".sql"))
      .sort())
      await db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
    await db.exec(
      "insert into private.settings values ('ai_live_enabled','false') on conflict do nothing",
    );

    await t.test("existing database scenarios", async () => {
      for (const file of [
        "database.sql",
        "plaza.sql",
        "presentation.sql",
        "praise.sql",
        "reliability.sql",
        "review.sql",
        "edit-opinions.sql",
        "opinion-broadcast.sql",
        "presence.sql",
        "peer-broadcast.sql",
        "peer-room-filter.sql",
      ]) {
        const sql = (await readFile(`tests/${file}`, "utf8")).replace(
          /^begin;|^rollback;/gm,
          "",
        );
        await db.exec("begin");
        try {
          await db.exec(sql);
        } finally {
          await db.exec("rollback");
        }
      }
    });

    await t.test("teacher opinion batches preserve ownership, session and current visible scope", () => testTeacherOpinionBatch(db));
    await t.test("peer opinion deltas authorize each viewer and return only current public opinions", () => testPeerOpinionDelta(db));
    await t.test("message context is service-only, fresh and matches room access", () => testMessageContext(db));
    await t.test("classroom reads recheck account, session, membership and moderation", () => testClassroomRead(db));

    await t.test("opinion hints allow only the owning teacher and never client sends", async () => {
      await db.exec("begin");
      try {
        const host = crypto.randomUUID(), otherHost = crypto.randomUUID(), student = crypto.randomUUID();
        const hostSession = crypto.randomUUID(), otherSession = crypto.randomUUID(), studentSession = crypto.randomUUID();
        const room = crypto.randomUUID(), otherRoom = crypto.randomUUID();
        await db.query("insert into auth.users(id) values($1),($2),($3)", [host, otherHost, student]);
        await db.query("insert into auth.sessions(id,user_id) values($1,$2),($3,$4),($5,$6)", [hostSession,host,otherSession,otherHost,studentSession,student]);
        await db.query("insert into public.profiles(id,email,status) values($1,'hint-owner@example.invalid','approved'),($2,'hint-other@example.invalid','approved')", [host,otherHost]);
        await db.query("insert into public.rooms(id,owner_id,title,topic,kind,state) values($1,$2,'test','test','discussion','active'),($3,$4,'other','other','discussion','active')", [room,host,otherRoom,otherHost]);
        await db.query("insert into public.members(room_id,user_id,nickname,state) values($1,$2,'student','approved')", [room,student]);
        const topic = `story-room:${room}:opinions`, otherTopic = `story-room:${otherRoom}:opinions`;
        await db.query("insert into realtime.messages(topic,extension,payload,event,private) values($1,'broadcast','{}','opinion_changed',true),($2,'broadcast','{}','opinion_changed',true),($1,'presence','{}','presence',true)", [topic,otherTopic]);
        const claims = (user: string, session: string) => db.query("select set_config('request.jwt.claims',$1,true)", [JSON.stringify({sub:user,session_id:session,role:"authenticated"})]);
        await db.query("select set_config('realtime.topic',$1,true)", [topic]);
        await claims(host,hostSession);
        await db.exec("set local role authenticated");
        assert.equal((await db.query("select * from realtime.messages")).rows.length, 1);
        await db.exec("savepoint forged_hint");
        await assert.rejects(db.query("insert into realtime.messages(topic,extension,payload,event,private) values($1,'broadcast','{}','opinion_changed',true)", [topic]), /row-level security/);
        await db.exec("rollback to savepoint forged_hint");
        for (const [user, session] of [[otherHost,otherSession], [student,studentSession], [host,otherSession]]) {
          await claims(user,session);
          assert.equal((await db.query("select * from realtime.messages")).rows.length, 0);
        }
        await claims(host,hostSession);
        await db.query("select set_config('realtime.topic',$1,true)", [otherTopic]);
        assert.equal((await db.query("select * from realtime.messages")).rows.length, 0);
        await db.query("select set_config('realtime.topic',$1,true)", [topic]);
        await db.exec("reset role");
        await db.query("update public.profiles set status='suspended' where id=$1", [host]);
        await db.exec("set local role authenticated");
        assert.equal((await db.query("select * from realtime.messages")).rows.length, 0);
        await db.exec("reset role");
        await db.query("update public.profiles set status='approved' where id=$1", [host]);
        await db.query("delete from auth.sessions where id=$1", [hostSession]);
        await db.exec("set local role authenticated");
        assert.equal((await db.query("select * from realtime.messages")).rows.length, 0);
      } finally {
        await db.exec("reset role; rollback");
      }
    });

    await t.test("peer opinion channels admit only members approved now, never client sends", async () => {
      await db.exec("begin");
      try {
        const host = crypto.randomUUID(), student = crypto.randomUUID(), classmate = crypto.randomUUID();
        const waiting = crypto.randomUUID(), outsider = crypto.randomUUID();
        const sessions = Object.fromEntries([host, student, classmate, waiting, outsider].map((user) => [user, crypto.randomUUID()]));
        const room = crypto.randomUUID();
        for (const user of Object.keys(sessions)) {
          await db.query("insert into auth.users(id) values($1)", [user]);
          await db.query("insert into auth.sessions(id,user_id) values($1,$2)", [sessions[user], user]);
        }
        await db.query("insert into public.profiles(id,email,status) values($1,'peer-owner@example.invalid','approved')", [host]);
        await db.query("insert into public.rooms(id,owner_id,title,topic,kind,state) values($1,$2,'test','test','discussion','active')", [room, host]);
        const studentMember = (await db.query<{ id: string }>(
          "insert into public.members(room_id,user_id,nickname,state) values($1,$2,'student','approved') returning id", [room, student])).rows[0].id;
        await db.query("insert into public.members(room_id,user_id,nickname,state) values($1,$2,'classmate','approved'),($1,$3,'waiting','waiting')", [room, classmate, waiting]);
        const topic = (epoch: number) => `story-room:${room}:peers:${epoch}`;
        await db.query("insert into realtime.messages(topic,extension,payload,event,private) values($1,'broadcast','{}','opinion',true),($2,'broadcast','{}','opinion',true),($1,'presence','{}','presence',true)", [topic(0), topic(1)]);
        const as = (user: string, session = sessions[user]) => db.query("select set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, session_id: session, role: "authenticated" })]);
        const received = async (channel: string) => {
          await db.query("select set_config('realtime.topic',$1,true)", [channel]);
          return (await db.query("select * from realtime.messages")).rows.length;
        };
        await as(student);
        await db.exec("set local role authenticated");
        assert.equal(await received(topic(0)), 1);
        assert.equal(await received(topic(1)), 0);
        await db.exec("savepoint forged_peer_opinion");
        await assert.rejects(db.query("insert into realtime.messages(topic,extension,payload,event,private) values($1,'broadcast','{}','opinion',true)", [topic(0)]), /row-level security/);
        await db.exec("rollback to savepoint forged_peer_opinion");
        for (const malformed of [`story-room:${room}:peers:x`, "story-room:not-a-room:peers:0", `story-room:${room.toUpperCase()}:peers:0`, `story-room:${room}:opinions`])
          assert.equal(await received(malformed), 0);
        for (const [user, session] of [[host, sessions[host]], [waiting, sessions[waiting]], [outsider, sessions[outsider]], [student, sessions[outsider]]]) {
          await as(user, session);
          assert.equal(await received(topic(0)), 0);
        }
        // Losing approval moves the channel on. The old topic admits nobody, and
        // the new one admits only members who are still approved.
        await db.exec("reset role");
        await db.query("update public.members set state='kicked' where id=$1", [studentMember]);
        await db.exec("set local role authenticated");
        await as(classmate);
        assert.equal(await received(topic(0)), 0);
        assert.equal(await received(topic(1)), 1);
        await as(student);
        assert.equal(await received(topic(1)), 0);
        await db.exec("reset role");
        await db.query("delete from auth.sessions where id=$1", [sessions[classmate]]);
        await db.exec("set local role authenticated");
        await as(classmate);
        assert.equal(await received(topic(1)), 0);
      } finally {
        await db.exec("reset role; rollback");
      }
    });

    await t.test(
      "direct SELECT limits peer opinions and rejects kicked members and revoked sessions",
      async () => {
        const host = crypto.randomUUID(),
          guest = crypto.randomUUID(),
          session = crypto.randomUUID();
        const hostSession = crypto.randomUUID(),
          room = crypto.randomUUID();
        await db.exec("begin");
        try {
          await db.query("insert into auth.users(id) values ($1),($2)", [
            host,
            guest,
          ]);
          await db.query(
            "insert into auth.sessions(id,user_id) values ($1,$2),($3,$4)",
            [session, guest, hostSession, host],
          );
          await db.query(
            "insert into public.profiles(id,email,status) values ($1,'host@example.invalid','approved')",
            [host],
          );
          await db.query(
            "insert into public.rooms(id,owner_id,title,topic,kind,state) values ($1,$2,'test','test','discussion','active')",
            [room, host],
          );
          await db.query(
            "insert into public.members(room_id,user_id,nickname,state) values ($1,$2,'self','approved')",
            [room, guest],
          );
          for (const state of ["waiting", "rejected", "kicked", "approved"]) {
            const other = crypto.randomUUID();
            await db.query("insert into auth.users(id) values ($1)", [other]);
            await db.query(
              "insert into public.members(room_id,user_id,nickname,state) values ($1,$2,$3,$3)",
              [room, other, state],
            );
          }
          await db.query(`
            insert into public.messages(room_id,user_id,member_id,role,nickname,avatar,content,client_id,visibility,round_number)
            select m.room_id,m.user_id,m.id,'member',m.nickname,m.avatar,v.visibility,gen_random_uuid(),v.visibility,v.round_number
            from public.members m cross join (values ('visible',1),('held',2),('hidden',3)) as v(visibility,round_number)
            where m.room_id=$1 and m.nickname='approved'
          `, [room]);
          const claims = async (user: string, sid: string) =>
            db.query("select set_config('request.jwt.claims',$1,true)", [
              JSON.stringify({
                role: "authenticated",
                sub: user,
                session_id: sid,
              }),
            ]);
          await claims(guest, session);
          await db.exec("set local role authenticated");
          const own = await db.query<{ nickname: string }>(
            "select * from public.members",
          );
          assert.deepEqual(
            own.rows.map((r) => r.nickname),
            ["self"],
          );
          const peerOpinions = await db.query<{ content: string }>(
            "select content from public.messages where room_id=$1 and role='member'", [room],
          );
          assert.deepEqual(peerOpinions.rows.map((message) => message.content), ["visible"]);
          await claims(host, hostSession);
          assert.equal(
            (await db.query("select * from public.members")).rows.length,
            5,
          );
          await db.exec("reset role; update public.rooms set state='ended'");
          await claims(guest, session);
          await db.exec("set local role authenticated");
          assert.equal(
            (await db.query("select * from public.rooms")).rows.length,
            1,
          );
          await db.exec("reset role; update public.rooms set state='active'");
          await db.query("update public.members set state='kicked' where user_id=$1", [guest]);
          await db.exec("set local role authenticated");
          assert.equal((await db.query("select id from public.rooms")).rows.length, 0);
          assert.equal((await db.query("select id from public.messages")).rows.length, 0);
          await db.exec("reset role");
          await db.query("update public.members set state='approved' where user_id=$1", [guest]);
          await db.query("delete from auth.sessions where id=$1", [session]);
          await db.exec("set local role authenticated");
          assert.equal(
            (await db.query("select * from public.rooms")).rows.length,
            0,
          );
          assert.equal(
            (await db.query("select * from public.members")).rows.length,
            0,
          );
          assert.equal((await db.query("select id from public.messages")).rows.length, 0);
          await claims(guest, hostSession);
          assert.equal(
            (await db.query("select * from public.rooms")).rows.length,
            0,
          );
        } finally {
          await db.exec("reset role; rollback");
        }
      },
    );
    await t.test(
      "one teacher request summarizes all 165 speeches and filters invalid citations",
      async () => {
        await db.exec("begin");
        try {
          await db.exec(
            `select set_config('request.jwt.claims','{"role":"service_role"}',true)`,
          );
          const host = crypto.randomUUID(),
            room = crypto.randomUUID();
          await db.query("insert into auth.users(id) values($1)", [host]);
          await db.query(
            "insert into public.profiles(id,email,status) values($1,'backlog@example.invalid','approved')",
            [host],
          );
          await db.query(
            "insert into public.rooms(id,owner_id,title,topic,kind,state,is_demo) values($1,$2,'test','test','discussion','active',true)",
            [room, host],
          );
          const inserted = await db.query<{ id: number }>(
            "insert into public.messages(room_id,role,nickname,content) select $1,'host','진행자','가상 발언 '||i from generate_series(1,165) i returning id",
            [room],
          );
          const ids = inserted.rows.map((r) => r.id);
          const batches: number[][] = [];
          const api = pgApi(db);
          const processor = createJobProcessor({
            db: api,
            readMessages: async (roomId) =>
              api.from("messages").select("*").eq("room_id", roomId).order("id", { ascending: true }),
            requestResponse: async (_key, payload) => {
              const input = JSON.parse(payload.input as string);
              batches.push(input.messages.map((m: any) => m.id));
              return {
                id: `response-${batches.length}`,
                usage: { input_tokens: 200, output_tokens: 100 },
                output: [
                  {
                    content: [
                      {
                        type: "output_text",
                        text: JSON.stringify({
                          overview: "가상 요약",
                          reply: "",
                          opinions: [
                            { text: "첫 발언", message_ids: [ids[0], -123] },
                          ],
                          agreements: [],
                          differences: [],
                          questions: [],
                          praise: [],
                        }),
                      },
                    ],
                  },
                ],
              };
            },
            moderate: async () => null,
          });
          await processor();
          assert.equal(batches.length, 0);
          const request = await api.rpc("story_mutate", {
            p_actor: host,
            p_admin: false,
            p_action: "request_summary",
            p: { room_id: room, client_id: crypto.randomUUID() },
          });
          assert.equal(request.error, null);
          await processor();
          assert.deepEqual(batches, [ids]);
          assert.equal(
            (
              await db.query<{ summary_cursor: number }>(
                "select summary_cursor from public.rooms where id=$1",
                [room],
              )
            ).rows[0].summary_cursor,
            ids.at(-1),
          );
          const summaries = await db.query<{ content: any }>(
            "select content from public.summaries where room_id=$1 order by through_message_id",
            [room],
          );
          assert.equal(summaries.rows.length, 1);
          assert.deepEqual(summaries.rows[0].content.opinions[0].message_ids, [ids[0]]);
          const usage = await api.rpc("story_usage");
          assert.equal(usage.data.input_tokens, 200); // finish must not double count
          assert.equal(usage.data.output_tokens, 100);
          assert.equal(
            (
              await db.query(
                "select * from public.ai_jobs where status in ('queued','running')",
              )
            ).rows.length,
            0,
          );
        } finally {
          await db.exec("rollback");
        }
      },
    );

    await t.test(
      "paid attempts survive moderation failure, retry and cancellation without duplicates",
      async () => {
        await db.exec("begin");
        try {
          await db.exec(
            `select set_config('request.jwt.claims','{"role":"service_role"}',true)`,
          );
          const host = crypto.randomUUID(),
            room = crypto.randomUUID(),
            job = crypto.randomUUID();
          await db.query("insert into auth.users(id) values($1)", [host]);
          await db.query(
            "insert into public.profiles(id,email,status) values($1,'usage@example.invalid','approved')",
            [host],
          );
          await db.query(
            "insert into public.rooms(id,owner_id,title,topic,kind,state,is_demo,ai_mode) values($1,$2,'test','test','discussion','active',true,'off')",
            [room, host],
          );
          await db.query(
            "insert into public.ai_jobs(id,room_id,kind,requested_by) values($1,$2,'request',$3)",
            [job, room, host],
          );
          const api = pgApi(db);
          let calls = 0,
            failModeration = true,
            cancel = false;
          const processor = createJobProcessor({
            db: api,
            readMessages: async () => {
              throw Error("unexpected final job");
            },
            requestResponse: async () => {
              calls++;
              if (cancel)
                await db.query(
                  "update public.ai_jobs set status='cancelled' where id=$1",
                  [job],
                );
              return {
                id: `response-${calls}`,
                usage: { input_tokens: 200, output_tokens: 100 },
                output: [
                  {
                    content: [
                      {
                        type: "output_text",
                        text: JSON.stringify({
                          overview: "가상",
                          reply: "가상",
                          opinions: [],
                          agreements: [],
                          differences: [],
                          questions: [],
                          praise: [],
                        }),
                      },
                    ],
                  },
                ],
              };
            },
            moderate: async () => {
              if (failModeration)
                throw new ProviderError("AI 안전 확인 지연", true);
              return null;
            },
          });
          await processor();
          assert.equal(calls, 1);
          assert.equal((await api.rpc("story_usage")).data.input_tokens, 200);
          await db.query(
            "update public.ai_jobs set available_at=now() where id=$1",
            [job],
          );
          failModeration = false;
          await processor();
          assert.equal(calls, 2);
          assert.equal((await api.rpc("story_usage")).data.input_tokens, 400);
          await api.rpc("story_record_usage", {
            p_id: job,
            p_attempt: 2,
            p_input: 200,
            p_output: 100,
          });
          assert.equal((await api.rpc("story_usage")).data.input_tokens, 400);
          // Lease retry/cancellation after a paid response still records the third attempt.
          await db.query(
            "update public.ai_jobs set status='queued',available_at=now() where id=$1",
            [job],
          );
          cancel = true;
          await processor();
          assert.equal((await api.rpc("story_usage")).data.input_tokens, 600);
          assert.equal(
            (
              await db.query(
                "select * from public.summaries where room_id=$1",
                [room],
              )
            ).rows.length,
            0,
          );
          assert.equal(
            (
              await db.query(
                "select * from private.ai_usage_attempts where job_id=$1",
                [job],
              )
            ).rows.length,
            3,
          );
        } finally {
          await db.exec("rollback");
        }
      },
    );
  } finally {
    await db.close();
  }
});
