begin;
select set_config('request.jwt.claims','{"role":"service_role"}',true);
do $$
declare
  teacher uuid := gen_random_uuid(); a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
  rid uuid; req jsonb; saved jsonb; rev bigint;
begin
  insert into auth.users(id) values(teacher),(a),(b);
  insert into public.profiles(id,email,status) values(teacher,'filter@example.invalid','approved');
  insert into public.rooms(owner_id,title,topic,kind,state)
    values(teacher,'가상 수업','시험','discussion','active') returning id into rid;
  insert into public.members(room_id,user_id,nickname,state)
    values(rid,a,'가상 참여자 A','approved'), (rid,b,'가상 참여자 B','approved');
  req := jsonb_build_object('room_id',rid,'content','첫 제안','expected_round',1,'client_id',gen_random_uuid());
  saved := public.story_mutate(a,false,'message',req);
  select revision into rev from public.rooms where id=rid;
  if rev <> 1 or (select control_room_id from public.rooms where id=rid) is not null then
    raise exception 'visible opinion must still advance revision without a second peer notification';
  end if;
  perform public.story_mutate(a,false,'message',req);
  if (select revision from public.rooms where id=rid) <> rev then raise exception 'retry advanced revision'; end if;
  begin
    perform public.story_mutate(b,false,'message',req);
    raise exception 'another member reused the client id';
  exception when raise_exception then
    if sqlerrm <> '이미 사용된 요청이에요.' then raise; end if;
  end;
  if (select count(*) from public.messages where room_id=rid) <> 1 then raise exception 'retry inserted twice'; end if;
  perform public.story_mutate(teacher,false,'message',req || jsonb_build_object('client_id',gen_random_uuid()));
  if (select control_room_id from public.rooms where id=rid) is distinct from rid then raise exception 'host speech lost'; end if;
  perform public.story_mutate(b,false,'message',req || jsonb_build_object('client_id',gen_random_uuid(),'visibility','held'));
  if (select control_room_id from public.rooms where id=rid) is distinct from rid then raise exception 'held activity lost'; end if;
  perform public.story_mutate(a,false,'edit_message',req || jsonb_build_object(
    'message_id',saved->'id','client_id',gen_random_uuid(),'content','고친 제안'));
  if (select control_room_id from public.rooms where id=rid) is distinct from rid then raise exception 'edit lost'; end if;
  perform public.story_mutate(teacher,false,'next_round',jsonb_build_object('room_id',rid,'expected_round',1));
  saved := public.story_mutate(a,false,'message',req || jsonb_build_object('client_id',gen_random_uuid(),'expected_round',2));
  if (select control_room_id from public.rooms where id=rid) is not null then raise exception 'second opinion was duplicated'; end if;
  perform public.story_mutate(teacher,false,'message_visibility',jsonb_build_object(
    'room_id',rid,'message_id',saved->'id','visibility','hidden'));
  if (select control_room_id from public.rooms where id=rid) is distinct from rid then raise exception 'hide lost'; end if;
  perform public.story_mutate(b,false,'message',req || jsonb_build_object('client_id',gen_random_uuid(),'expected_round',2));
  perform public.story_mutate(teacher,false,'room_state',jsonb_build_object('room_id',rid,'state','paused'));
  if (select control_room_id from public.rooms where id=rid) is distinct from rid then raise exception 'pause lost'; end if;
end;
$$;
rollback;
