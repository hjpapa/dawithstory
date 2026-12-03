begin;
select set_config('request.jwt.claims','{"role":"service_role"}',true);

do $$
declare
  host uuid := gen_random_uuid(); writer uuid := gen_random_uuid();
  reader uuid := gen_random_uuid(); late uuid := gen_random_uuid();
  rid uuid; reader_id uuid; late_id uuid; writer_id uuid;
  request jsonb; saved jsonb; sent jsonb; sent_count integer; peer_topic text;
begin
  insert into auth.users(id) values(host),(writer),(reader),(late);
  insert into public.profiles(id,email,status) values(host,'peer-host@example.invalid','approved');
  insert into public.rooms(owner_id,title,topic,kind,state)
    values(host,'가상 학생 알림','가상 주제','discussion','active') returning id into rid;
  insert into public.members(room_id,user_id,nickname,state) values(rid,writer,'가상 작성자','approved') returning id into writer_id;
  insert into public.members(room_id,user_id,nickname,state) values(rid,reader,'가상 독자','approved') returning id into reader_id;
  insert into public.members(room_id,user_id,nickname,state) values(rid,late,'가상 후발','approved') returning id into late_id;
  peer_topic := 'story-room:'||rid::text||':peers:0';

  request := jsonb_build_object('room_id',rid,'content','함께 읽을 의견','stance','for','expected_round',1,'client_id',gen_random_uuid());
  saved := public.story_mutate(writer,false,'message',request);
  -- The opinion goes out at commit, once story_mutate has counted it in the revision.
  if exists(select 1 from realtime.messages where event='opinion') then raise exception 'peer opinion sent before commit'; end if;
  set constraints broadcast_peer_opinion immediate;
  select payload into sent from realtime.messages where topic=peer_topic and event='opinion' and private;
  if sent is null then raise exception 'visible opinion did not reach classmates'; end if;
  if (sent->>'revision')::bigint <> (select revision from public.rooms where id=rid) then
    raise exception 'peer opinion has an intermediate revision';
  end if;
  if sent - 'revision' - 'message' <> jsonb_build_object('id',rid,'state','active','messages_epoch',0,
      'round_number',1,'round_open',true,'speaker_ids',null) then
    raise exception 'peer opinion scope is wrong: %', sent;
  end if;
  -- Exactly the fields story_peer_opinions returns, so no user id or safety reason.
  if sent->'message' <> (select to_jsonb(o) from (
      select id,room_id,role,member_id,nickname,avatar,content,stance,visibility,round_number,created_at,edited_at
      from public.messages where id=(saved->>'id')::bigint) o) then
    raise exception 'peer opinion fields differ from story_peer_opinions: %', sent->'message';
  end if;

  perform public.story_mutate(writer,false,'message',request);
  insert into public.messages(room_id,role,member_id,nickname,content,visibility,round_number)
    values(rid,'member',writer_id,'가상 작성자','검사를 통과하지 못한 내용','held',2),
          (rid,'host',null,'교사','교사 발언','visible',1);
  if (select count(*) from realtime.messages where event='opinion') <> 1 then
    raise exception 'a retry, held opinion or teacher message reached classmates';
  end if;

  -- Muting keeps the member approved, so the channel stays.
  perform public.story_mutate(host,false,'member',jsonb_build_object('room_id',rid,'member_id',late_id,'muted',true));
  perform public.story_mutate(host,false,'member',jsonb_build_object('room_id',rid,'member_id',late_id,'muted',false));
  if (select peer_epoch from public.rooms where id=rid) <> 0 then raise exception 'muting moved the peer channel'; end if;

  -- A kicked member may still hold the old channel, so later opinions use a new topic.
  perform public.story_mutate(host,false,'member',jsonb_build_object('room_id',rid,'member_id',reader_id,'state','kicked'));
  if (select peer_epoch from public.rooms where id=rid) <> 1 then raise exception 'losing approval did not move the peer channel'; end if;
  perform public.story_mutate(late,false,'message',jsonb_build_object('room_id',rid,'content','강퇴 뒤 의견','expected_round',1,'client_id',gen_random_uuid()));
  if not exists(select 1 from realtime.messages where topic='story-room:'||rid::text||':peers:1' and event='opinion') then
    raise exception 'opinion after the kick did not use the new channel';
  end if;
  if (select count(*) from realtime.messages where topic=peer_topic) <> 1 then raise exception 'old peer channel received a later opinion'; end if;

  -- An aborted save sends nothing.
  set constraints broadcast_peer_opinion deferred;
  select count(*) into sent_count from realtime.messages;
  begin
    insert into public.messages(room_id,role,member_id,nickname,content,visibility,round_number)
      values(rid,'member',writer_id,'취소','취소한 의견','visible',3);
    raise exception 'rollback_probe';
  exception when others then if sqlerrm <> 'rollback_probe' then raise; end if;
  end;
  set constraints broadcast_peer_opinion immediate;
  if (select count(*) from realtime.messages) <> sent_count then raise exception 'aborted opinion reached classmates'; end if;

  delete from public.members where id=late_id;
  if (select peer_epoch from public.rooms where id=rid) <> 2 then raise exception 'removing an approved member did not move the peer channel'; end if;
  perform public.story_mutate(host,false,'delete_room',jsonb_build_object('room_id',rid));
  if exists(select 1 from public.rooms where id=rid) then raise exception 'room with approved members was not deleted'; end if;
end;
$$;
rollback;
