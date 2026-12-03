begin;
select set_config('request.jwt.claims','{"role":"service_role"}',true);
do $$
declare host uuid:=gen_random_uuid(); rid uuid; obj jsonb; row_version tid;
begin
 insert into auth.users(id,email,is_anonymous) values(host,'presence-host@example.invalid',false);
 insert into public.profiles(id,email,status) values(host,'presence-host@example.invalid','approved');
 rid:=(public.story_mutate(host,false,'create_room','{"title":"가상 접속","topic":"테스트","kind":"discussion"}')->>'id')::uuid;
 if not exists(select 1 from private.room_presence where room_id=rid and host_seen_at=now()) then raise exception 'FAIL new room presence'; end if;
 perform public.story_mutate(host,false,'room_state',jsonb_build_object('room_id',rid,'state','active'));

 -- Realtime publishes every UPDATE of public.rooms, and every UPDATE writes a
 -- new row version. A heartbeat must leave the room row untouched.
 update private.room_presence set host_seen_at=now()-interval '50 seconds' where room_id=rid;
 row_version:=(select ctid from public.rooms where id=rid);
 obj:=public.story_mutate(host,false,'heartbeat',jsonb_build_object('room_id',rid));
 if obj->>'state'<>'active' then raise exception 'FAIL heartbeat state'; end if;
 if (select ctid from public.rooms where id=rid)<>row_version then raise exception 'FAIL heartbeat wrote rooms'; end if;
 if (select host_seen_at from private.room_presence where room_id=rid)<>now() then raise exception 'FAIL heartbeat presence'; end if;
 perform public.story_tick();
 if (select state from public.rooms where id=rid)<>'active' then raise exception 'FAIL tick paused a present host'; end if;

 -- A hidden tab can wake only once a minute, so a heartbeat that old keeps the room open.
 update private.room_presence set host_seen_at=now()-interval '75 seconds' where room_id=rid;
 perform public.story_tick();
 if (select state from public.rooms where id=rid)<>'active' then raise exception 'FAIL tick paused a host whose heartbeat slowed to once a minute'; end if;

 -- A heartbeat after 90 seconds still pauses the room first.
 update private.room_presence set host_seen_at=now()-interval '91 seconds' where room_id=rid;
 obj:=public.story_mutate(host,false,'heartbeat',jsonb_build_object('room_id',rid));
 if obj->>'state'<>'paused' or (select state from public.rooms where id=rid)<>'paused' then raise exception 'FAIL late heartbeat kept room active'; end if;
 if (select host_seen_at from private.room_presence where room_id=rid)<>now() then raise exception 'FAIL late heartbeat presence'; end if;

 -- Reopening marks the host present even when the last heartbeat is old.
 update private.room_presence set host_seen_at=now()-interval '91 seconds' where room_id=rid;
 perform public.story_mutate(host,false,'room_state',jsonb_build_object('room_id',rid,'state','active'));
 if (select state from public.rooms where id=rid)<>'active' or not private.host_present(rid) then raise exception 'FAIL reopen presence'; end if;

 if has_table_privilege('anon','private.room_presence','select')
   or has_table_privilege('authenticated','private.room_presence','select')
   or has_table_privilege('service_role','private.room_presence','select') then raise exception 'FAIL presence readable'; end if;
 if has_function_privilege('authenticated','private.host_present(uuid)','execute') then raise exception 'FAIL presence helper exposed'; end if;
 if exists(select 1 from information_schema.columns where table_schema='public' and table_name='rooms' and column_name='host_seen_at') then raise exception 'FAIL old heartbeat column'; end if;

 perform public.story_mutate(host,false,'delete_room',jsonb_build_object('room_id',rid));
 if exists(select 1 from private.room_presence where room_id=rid) then raise exception 'FAIL presence cascade'; end if;
end $$;
rollback;
