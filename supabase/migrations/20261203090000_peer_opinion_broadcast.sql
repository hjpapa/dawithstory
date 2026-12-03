-- A visible opinion used to reach classmates only as a rooms.revision change.
-- Every student then read the new opinions through story_peer_opinions and
-- soon after asked for a whole snapshot, so 30 opinions in a burst caused about
-- 30×30 reads. Send each visible opinion once, with the fields
-- story_peer_opinions returns, on a private channel that only approved members
-- of the room can join. The incremental read stays as the fallback for any
-- revision that no broadcast explains.
--
-- Realtime checks the channel policy when a client joins and keeps the result
-- while the channel stays open. The topic therefore carries rooms.peer_epoch,
-- which moves on when a member loses approval: new opinions go to the new
-- topic, and only members approved at that time can join it.
alter table public.rooms add column peer_epoch integer not null default 0;

create function private.can_join_peer_channel(p_topic text)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  parts text[] := regexp_match(p_topic,
    '^story-room:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):peers:([0-9]{1,9})$');
begin
  -- Cast only a topic that matched, so a malformed topic is refused, not an error.
  if parts is null or not private.has_session() then return false; end if;
  return exists (
    select 1 from public.rooms r
    join public.members m on m.room_id = r.id
    where r.id = parts[1]::uuid and r.peer_epoch = parts[2]::integer
      and m.user_id = auth.uid() and m.state = 'approved'
  );
end;
$$;
revoke all on function private.can_join_peer_channel(text) from public, anon;
grant execute on function private.can_join_peer_channel(text) to authenticated;

create policy peer_opinions on realtime.messages
for select to authenticated using (
  extension = 'broadcast'
  and topic = (select realtime.topic())
  and (select private.can_join_peer_channel((select realtime.topic())))
);
-- No INSERT policy: browsers cannot publish opinions on this channel.

create function private.rotate_peer_channel()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- The revision change makes current members fetch the room and move to the
  -- new topic, even when no story_mutate call follows.
  update public.rooms set peer_epoch = peer_epoch + 1, revision = revision + 1
  where id = case when tg_op = 'DELETE' then old.room_id else new.room_id end;
  return null;
end;
$$;
revoke all on function private.rotate_peer_channel() from public, anon, authenticated;

create trigger rotate_peer_channel_on_state
after update of state on public.members
for each row when (old.state = 'approved' and new.state <> 'approved')
execute function private.rotate_peer_channel();

create trigger rotate_peer_channel_on_delete
after delete on public.members
for each row when (old.state = 'approved')
execute function private.rotate_peer_channel();

create function private.broadcast_peer_opinion()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  m public.messages;
  r public.rooms;
begin
  -- This runs at commit, after story_mutate has counted the save in
  -- rooms.revision, so students can tell which revision the opinion explains.
  select * into m from public.messages where id = new.id;
  if not found or m.role <> 'member' or m.visibility <> 'visible' then return null; end if;
  select * into r from public.rooms where id = m.room_id;
  if not found then return null; end if;
  perform realtime.send(
    jsonb_build_object(
      'id', r.id, 'revision', r.revision, 'state', r.state,
      'messages_epoch', r.messages_epoch, 'round_number', r.round_number,
      'round_open', r.round_open, 'speaker_ids', r.speaker_ids,
      'message', jsonb_build_object(
        'id', m.id, 'room_id', m.room_id, 'role', m.role, 'member_id', m.member_id,
        'nickname', m.nickname, 'avatar', m.avatar, 'content', m.content,
        'stance', m.stance, 'visibility', m.visibility,
        'round_number', m.round_number, 'created_at', m.created_at, 'edited_at', m.edited_at
      )
    ),
    'opinion',
    'story-room:' || r.id::text || ':peers:' || r.peer_epoch::text,
    true
  );
  return null;
exception when others then
  -- Delivery is best effort. Students still find the opinion through the
  -- revision change and an incremental read.
  return null;
end;
$$;
revoke all on function private.broadcast_peer_opinion() from public, anon, authenticated;

create constraint trigger broadcast_peer_opinion
after insert on public.messages
deferrable initially deferred
for each row when (new.role = 'member' and new.visibility = 'visible')
execute function private.broadcast_peer_opinion();
