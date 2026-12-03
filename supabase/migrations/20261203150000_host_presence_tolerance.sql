-- Chrome wakes the timers of a page hidden for more than five minutes at most
-- once a minute. A teacher who shows slides in another window hides the room,
-- so heartbeats can arrive a full minute apart and the 60 second limit paused
-- the room in the middle of a class. Allow 90 seconds, which covers that
-- interval and the time a heartbeat takes to arrive.
create or replace function private.host_present(p_room uuid) returns boolean
language sql stable set search_path='' as $$
 select exists(
  select 1 from private.room_presence
  where room_id=p_room and host_seen_at>=now()-interval '90 seconds'
 );
$$;
