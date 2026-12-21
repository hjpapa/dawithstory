-- Keep live access checks even when the Edge verifies the signed JWT locally.
-- NULL p_sync means a send. A snapshot never reads a moderation key.
create function private.classroom_read(p_actor uuid, p_session uuid, p_room uuid, p_sync jsonb)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  ctx jsonb; r jsonb; member_id_self uuid; version jsonb;
  cursor_id bigint := 0; incremental boolean := false;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Forbidden' using errcode = '42501';
  end if;
  if not exists (
    select 1 from auth.sessions s join auth.users u on u.id = s.user_id
    where s.id = p_session and s.user_id = p_actor
      and (s.not_after is null or s.not_after > now())
      and u.deleted_at is null and (u.banned_until is null or u.banned_until <= now())
  ) then return null; end if;

  ctx := private.message_context(p_actor, p_session, p_room, p_sync is null);
  r := ctx->'room';
  if ctx is null or p_sync is null or (ctx->>'isHost')::boolean
    or r->>'state' = 'ended' or ctx#>>'{me,state}' is distinct from 'approved' then
    return ctx;
  end if;

  -- Compare the same fields as the Edge. Version and cursor are hints only,
  -- never authority to read a room, a different student's draft or a hidden row.
  version := jsonb_build_array(r->'revision',r->'state',r->'messages_epoch',
    r->'ai_error',ctx->'aiEnabled',false,false,null);
  if p_sync->'host' = 'false'::jsonb and p_sync->'epoch' = r->'messages_epoch'
      and jsonb_typeof(p_sync->'after') = 'number'
      and p_sync->>'after' ~ '^[0-9]{1,16}$' then
    cursor_id := (p_sync->>'after')::bigint;
    incremental := true;
    if p_sync->'version' = version then return ctx; end if;
  end if;

  -- The entire stable function sees one snapshot. A concurrent edit therefore
  -- cannot mix an old messages_epoch with a new page of visible messages.
  member_id_self := (ctx#>>'{me,id}')::uuid;
  return ctx || jsonb_build_object('studentData', jsonb_build_object(
    'incremental', incremental,
    'members', coalesce((select jsonb_agg(to_jsonb(m) - 'user_id' order by m.created_at, m.id)
      from public.members m where m.room_id=p_room and m.state='approved'),'[]'::jsonb),
    'messages', coalesce((select jsonb_agg(to_jsonb(m) - 'user_id' - 'safety_reason' order by m.id)
      from public.messages m where m.room_id=p_room and m.visibility='visible' and m.id>cursor_id),'[]'::jsonb),
    'summary', (select to_jsonb(s) from (
      select content,created_at,is_final,through_message_id from public.summaries
      where room_id=p_room order by created_at desc limit 1
    ) s),
    'praise', coalesce((select jsonb_agg(to_jsonb(p) - 'points' order by p.created_at desc,p.id)
      from public.praise p where p.room_id=p_room and p.status='awarded'),'[]'::jsonb),
    'jobs', coalesce((select jsonb_agg(to_jsonb(j) order by j.kind) from (
      select kind,status,error,created_at from public.ai_jobs
      where room_id=p_room and status in ('queued','running') order by kind limit 20
    ) j),'[]'::jsonb),
    'own', (select to_jsonb(o) from (
      select id,room_id,role,member_id,nickname,avatar,
        case when visibility <> 'hidden' then content end as content,
        stance,visibility,round_number,created_at,edit_client_id,edited_at
      from public.messages where room_id=p_room and role='member'
        and member_id=member_id_self and round_number=(r->>'round_number')::integer
      limit 1
    ) o)
  ));
end;
$$;

create function public.story_classroom_read(p_actor uuid, p_session uuid, p_room uuid, p_sync jsonb)
returns jsonb language sql stable security invoker set search_path='' as $$
  select private.classroom_read(p_actor,p_session,p_room,p_sync);
$$;
revoke all on function private.classroom_read(uuid,uuid,uuid,jsonb),
  public.story_classroom_read(uuid,uuid,uuid,jsonb) from public, anon, authenticated;
grant execute on function private.classroom_read(uuid,uuid,uuid,jsonb),
  public.story_classroom_read(uuid,uuid,uuid,jsonb) to service_role;
