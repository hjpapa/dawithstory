-- Approved students receive visible opinions on the private peer channel.
-- Give them a Postgres Changes filter for everything else. Keep id and the
-- revision sequence intact for teachers, disconnected peers and older clients.
-- No backfill: the filter matches the NEW row of each subsequent update.
alter table public.rooms add column control_room_id uuid;

-- story_mutate serializes a room, inserts one message, then advances revision.
-- Tag only the next revision bump in this transaction. Never label a retry
-- (no INSERT), edit, held opinion, host message or AI reply as a peer delivery.
create function private.tag_peer_insert() returns trigger
language plpgsql set search_path = '' as $$
begin
  perform set_config('story.peer_insert', new.room_id::text, true);
  return null;
end;
$$;
revoke all on function private.tag_peer_insert() from public, anon, authenticated;
create trigger tag_peer_insert after insert on public.messages
for each row when (new.role = 'member' and new.visibility = 'visible' and new.member_id is not null)
execute function private.tag_peer_insert();

create function private.route_room_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.control_room_id := new.id;
  if current_setting('story.peer_insert', true) = new.id::text then
    perform set_config('story.peer_insert', '', true);
    if new.revision = old.revision + 1
       and (to_jsonb(new) - 'revision' - 'control_room_id') =
           (to_jsonb(old) - 'revision' - 'control_room_id') then
      new.control_room_id := null;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.route_room_change() from public, anon, authenticated;
create trigger route_room_change before update on public.rooms
for each row execute function private.route_room_change();
