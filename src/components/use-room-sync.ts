import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { AuthChangeEvent, Session, RealtimeChannel, RealtimePostgresChangesPayload } from "@supabase/supabase-js";
import { api as userApi, adminApi, lostAccess, supabase } from "@/lib/supabase";
import type { Message, Room, Snapshot } from "@/lib/domain";
import { broadcastsCover, peerChannelTopic, peerVersionCovered, readPeerOpinion, roomChangeColumn, type PeerOpinionEvent } from "@/lib/peer-broadcast";
import { confirmedOwnOpinion, roomPollDelay } from "@/lib/room-poll";
import { everyInBackground } from "@/lib/background-timer";
import {
  canPreviewPeerOpinions, keptSelection, liveOpinionsAfterSnapshot, liveView, ownAcknowledgementExpired,
  revisionOnlyActivity, sameOpinionRound, sameRealtimeScope, sameRoomVersion, snapshotMessages, staleSnapshot,
  type OwnAcknowledgement, type ParticipantOpinionRead, type Selection, type SnapshotResult,
} from "@/lib/room-sync";

// Keeps one room's snapshot current from the authenticated snapshot read,
// Postgres Changes, the teacher and student broadcast channels, the teacher's
// version probe and the teacher's heartbeat. The room view owns the error and
// the selection it shows, and this hook updates them.
export function useRoomSync({ roomId, initial, demo, adminView, setError, setSelected, saving }: {
  roomId: string;
  initial?: Snapshot;
  demo: boolean;
  adminView: boolean;
  saving: boolean;
  setError: Dispatch<SetStateAction<string>>;
  setSelected: Dispatch<SetStateAction<Selection>>;
}) {
  const api = adminView ? adminApi : userApi;
  useEffect(() => {
    if (demo || adminView) return;
    // Another tab can hand this tablet to a different student. Discard the
    // previous viewer's drafts, realtime subscriptions and incremental cursor.
    let viewer: string | null | undefined;
    const { data } = supabase().auth.onAuthStateChange((_event: AuthChangeEvent, session: Session | null) => {
      const next = session?.user.id ?? null;
      if (viewer !== undefined && viewer !== next) window.location.reload();
      viewer = next;
    });
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", restored);
    return () => {
      data.subscription.unsubscribe();
      window.removeEventListener("pageshow", restored);
    };
  }, [demo, adminView]);
  const [snapshot, setData] = useState<Snapshot | null>(initial || null);
  const [liveOpinions, setLiveOpinions] = useState<Message[]>([]);
  const [ownAcknowledgement, setOwnAcknowledgement] = useState<OwnAcknowledgement | null>(null);
  const ownAcknowledgementRef = useRef<OwnAcknowledgement | null>(null);
  const ownScopeGeneration = useRef(0);
  const refreshId = useRef(0);
  const saveOwnAcknowledgement = useCallback((value: OwnAcknowledgement | null) => {
    ownAcknowledgementRef.current = value;
    setOwnAcknowledgement(value);
  }, []);
  const invalidateOwnAcknowledgement = useCallback(() => {
    ownScopeGeneration.current += 1;
    const current = ownAcknowledgementRef.current;
    if (current && !current.invalidated)
      saveOwnAcknowledgement({ ...current, invalidated: true });
  }, [saveOwnAcknowledgement]);
  const snapshotRef = useRef<Snapshot | null>(null);
  const realtimeRoom = useRef<Room | null>(null);
  const invalidatedOpinions = useRef(new Set<number>());
  const data = useMemo(
    () => liveView(snapshot, liveOpinions, ownAcknowledgement),
    [snapshot, liveOpinions, ownAcknowledgement],
  );
  const confirmedRoom = useRef<Pick<Room, "id" | "revision"> | null>(null);
  const refreshInFlight = useRef<Promise<void> | null>(null);
  const refreshAgain = useRef(false);
  const cancelScheduledRefresh = useRef<(() => void) | null>(null);
  const scheduleOwnRefresh = useRef<(() => void) | null>(null);
  const refreshFailures = useRef(0);
  // Pending sends must not restart subscriptions or reset the polling clock.
  const savingOpinion = useRef(false);
  useEffect(() => { savingOpinion.current = saving; }, [saving]);
  const lastSnapshotAt = useRef(0);
  const retryRefresh = useRef<((failures: number) => void) | null>(null);
  // Revisions whose opinions arrived on the peer channel while it was open.
  type PeerStream = { ready: boolean; revisions: Set<number>; own?: PeerOpinionEvent };
  const peerBroadcasts = useRef<PeerStream | null>(null);
  const roomSubscribed = useRef(false);
  const [readyPeerTopic, setReadyPeerTopic] = useState<string | null>(null);
  const observePeerRevision = useRef<((revision: number) => void) | null>(null);
  const previewAfterOwnSave = useRef<(() => void) | null>(null);
  const [waiting, setWaiting] = useState(false);
  const refresh = useCallback(async () => {
    if (demo) return;
    cancelScheduledRefresh.current?.();
    if (refreshInFlight.current) {
      refreshAgain.current = true;
      return refreshInFlight.current;
    }
    const run = async () => {
      do {
        refreshAgain.current = false;
        const requestId = ++refreshId.current;
        try {
          const previous = snapshotRef.current;
          const result = await api<SnapshotResult>("snapshot", {
            room_id: roomId,
            ...(previous?.room.id === roomId && previous.messages ? {
              sync: {
                after: previous.messages.at(-1)?.id || 0,
                epoch: previous.room.messages_epoch,
                host: previous.isHost,
                version: previous.version,
              },
            } : {}),
          });
          refreshFailures.current = 0;
          if (result.unchanged) {
            lastSnapshotAt.current = Date.now();
            if (ownAcknowledgementRef.current && requestId > ownAcknowledgementRef.current.refreshId)
              saveOwnAcknowledgement(null);
            setError("");
            continue;
          }
          if (staleSnapshot(result, confirmedRoom.current, realtimeRoom.current)) continue;
          lastSnapshotAt.current = Date.now();
          result.messages = snapshotMessages(previous, result, roomId);
          snapshotRef.current = result;
          const acknowledged = ownAcknowledgementRef.current;
          if (acknowledged && ownAcknowledgementExpired(acknowledged, requestId, result))
            saveOwnAcknowledgement(null);
          setLiveOpinions((current) => liveOpinionsAfterSnapshot(current, previous, result));
          setSelected((current) => keptSelection(current, result));
          setWaiting(!!result.waiting);
          setData(result);
          setError("");
        } catch (e) {
          const lost = lostAccess(e);
          // Keep the room on screen through a failure that may pass, such as a
          // network drop, a timeout or a concurrent reset, and retry soon. Clear it
          // when the server says this account can no longer open the room.
          if (!lost && snapshotRef.current?.room.id === roomId) {
            setError("최신 내용을 불러오지 못했어요. 곧 다시 불러올게요.");
          } else {
            setError((e as Error).message);
            setData(null);
            setLiveOpinions([]);
            snapshotRef.current = null;
            saveOwnAcknowledgement(null);
          }
          refreshFailures.current = lost ? 0 : refreshFailures.current + 1;
          if (!lost && !refreshAgain.current) retryRefresh.current?.(refreshFailures.current);
        }
      } while (refreshAgain.current);
    };
    refreshInFlight.current = run();
    try {
      await refreshInFlight.current;
    } finally {
      refreshInFlight.current = null;
    }
  }, [roomId, demo, api, saveOwnAcknowledgement, setError, setSelected]);
  const realtimeRole = snapshot?.room.id === roomId
    ? snapshot.isHost ? "host" : "member"
    : null;
  const peerTopic = !demo && !adminView && snapshot?.room.id === roomId && canPreviewPeerOpinions(snapshot)
    ? peerChannelTopic(snapshot.room) : null;
  const roomColumn = roomChangeColumn(snapshot?.room, peerTopic, readyPeerTopic);
  const probeRoomChanges = !demo && data?.canHeartbeat === true && data.room.state === "active" &&
    data.members.some((member) => member.state === "approved");
  const hostProbeActive = useRef(false);
  useEffect(() => {
    if (snapshotRef.current?.room.id !== roomId) void refresh();
    if (demo) return;
    const client = supabase();
    const participant = realtimeRole === "member";
    // Spread each classroom burst across clients while bounding the wait.
    const quietWindow = participant ? 150 + Math.random() * 150 : 500;
    const maxBackgroundWait = participant ? 450 + Math.random() * 150 : 1200;
    const reconcileQuietWindow = 2300 + Math.random() * 700;
    const maxReconcileWait = 3500 + Math.random() * 500;
    let disposed = false;
    let subscribed = false;
    let lastMatch = 0;
    let channel: RealtimeChannel | undefined;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let backgroundDeadline: number | undefined;
    let ownDeadline: number | undefined;
    let urgentQueued = false;
    const canPoll = () => !document.hidden && navigator.onLine;
    // Keep the missed-event check even on a healthy channel. A single
    // RLS-protected row replaces a session check and several snapshot queries.
    // Periodically revalidate settings that don't change the room revision.
    const poll = async () => {
      const base = snapshotRef.current;
      const peers = peerBroadcasts.current;
      if (refreshInFlight.current) return;
      if (subscribed && roomColumn === "control_room_id" && peers?.ready &&
          canPreviewPeerOpinions(base) && base.room.id === roomId &&
          !refreshFailures.current && Date.now() - lastSnapshotAt.current < 60000) {
        // A class waiting on one slow write can otherwise send 30 version
        // probes, then 30 full reads when the probes time out. Defer only
        // this optional poll. Controls, reconnects and stale reads still run.
        if (savingOpinion.current) return;
        const deadline = AbortSignal.timeout(4000);
        const deferTimeout = () => deadline.aborted && savingOpinion.current &&
          subscribed && peers === peerBroadcasts.current && peers.ready &&
          !refreshFailures.current && Date.now() - lastSnapshotAt.current < 60000;
        try {
          const { data: version, error } = await client.from("rooms")
            .select("revision,state,messages_epoch,peer_epoch,ai_error").eq("id", roomId)
            .abortSignal(deadline).maybeSingle();
          if (disposed || snapshotRef.current !== base) return;
          if (error && !error.code && deferTimeout()) return;
          if (!error && peers === peerBroadcasts.current && peers.ready &&
              peerVersionCovered(base.room, version, peers.revisions)) {
            lastMatch = Date.now();
            return;
          }
        } catch {
          if (deferTimeout()) return;
          // A failed version lookup needs the normal authenticated recovery path.
        }
      }
      if (!disposed && canPoll() && !refreshInFlight.current) await refresh();
    };
    const schedulePoll = () => {
      clearTimeout(pollTimer);
      // Keep normal polling light and recover sooner while Realtime reconnects.
      const mode = realtimeRole && !adminView && !subscribed ? "reconnecting"
        : subscribed && roomColumn === "control_room_id" ? "peer"
        : subscribed && realtimeRole === "host" && hostProbeActive.current ? "host" : "regular";
      const delay = roomPollDelay(mode, Date.now() - lastSnapshotAt.current,
        lastMatch > lastSnapshotAt.current && !refreshFailures.current);
      const tick = () => {
        if (disposed) return;
        // A recent push-triggered snapshot already checked for missed changes.
        const remaining = lastSnapshotAt.current + delay - Date.now();
        if (subscribed && roomColumn === "control_room_id" && remaining > 0 && remaining <= delay) {
          pollTimer = setTimeout(tick, remaining);
          return;
        }
        if (!canPoll()) return schedulePoll();
        void poll().finally(() => { if (!disposed) schedulePoll(); });
      };
      pollTimer = setTimeout(tick, delay);
    };
    const catchUp = () => {
      if (!canPoll()) return;
      void refresh();
      schedulePoll();
    };
    schedulePoll();
    window.addEventListener("online", catchUp);
    document.addEventListener("visibilitychange", catchUp);
    const cancelScheduled = () => {
      clearTimeout(timeout);
      timeout = undefined;
      backgroundDeadline = undefined;
      ownDeadline = undefined;
      urgentQueued = false;
    };
    cancelScheduledRefresh.current = cancelScheduled;
    const flush = () => {
      cancelScheduled();
      if (!disposed) void refresh();
    };
    const scheduleRefresh = (
      priority: "background" | "urgent" | "own" | "reconcile" | "round" = "urgent",
      reconcileRevision?: number,
    ) => {
      if (disposed || urgentQueued) return;
      const now = Date.now();
      if (priority === "urgent") {
        cancelScheduled();
        urgentQueued = true;
        timeout = setTimeout(flush, 100);
        return;
      }
      if (priority === "round") {
        // A teacher opening the next round wakes every tablet at once.
        // Stagger that read only. Access and visibility changes can preempt it.
        cancelScheduled();
        timeout = setTimeout(flush, 100 + Math.random() * 650);
        return;
      }
      if (priority === "own") {
        // The sender already sees the saved opinion. Reconcile it later if
        // there is no earlier update queued, and let room activity pull it forward.
        if (timeout !== undefined) return;
        // The send has committed and its response is already on screen.
        // Spread optional confirmations across the class instead of running
        // 30 snapshots while the last few sends are still trying to commit.
        const live = subscribed && roomColumn === "control_room_id" && peerBroadcasts.current?.ready;
        ownDeadline = now + (live ? 3500 + Math.random() * 5500
          : participant && subscribed ? reconcileQuietWindow : 800 + Math.random() * 400);
        timeout = setTimeout(() => {
          const peers = peerBroadcasts.current;
          if (live && subscribed && peers?.ready && !refreshFailures.current &&
              Date.now() - lastSnapshotAt.current < 60000 &&
              confirmedOwnOpinion(snapshotRef.current, ownAcknowledgementRef.current,
                peers.own, peers.revisions, Math.max(wantedRevision, realtimeRoom.current?.revision ?? -1))) {
            cancelScheduled();
            return;
          }
          flush();
        }, ownDeadline - now);
        return;
      }
      const reconcile = priority === "reconcile";
      backgroundDeadline = Math.min(backgroundDeadline ?? Infinity,
        now + (reconcile ? maxReconcileWait : maxBackgroundWait));
      clearTimeout(timeout);
      const due = Math.min(now + (reconcile ? reconcileQuietWindow : quietWindow),
        backgroundDeadline, ownDeadline ?? Infinity);
      timeout = setTimeout(() => {
        if (reconcileRevision === undefined || ownDeadline !== undefined) {
          flush();
          return;
        }
        cancelScheduled();
        const reconcileLatest = async () => {
          await refreshInFlight.current;
          const current = snapshotRef.current?.room;
          if (!disposed && current?.id === roomId && current.revision < reconcileRevision)
            void refresh();
        };
        void reconcileLatest();
      }, Math.max(0, due - now));
    };
    scheduleOwnRefresh.current = () => scheduleRefresh("own");
    // Retry a failed refresh before the next poll, backing off while failures
    // continue. The random spread keeps a class from retrying at the same moment.
    retryRefresh.current = (failures) => {
      if (disposed || timeout !== undefined) return;
      timeout = setTimeout(() => canPoll() ? flush() : cancelScheduled(),
        Math.min(1000 * 2 ** failures, 16000) * (0.5 + Math.random()));
    };

    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    let previewRead: AbortController | undefined;
    let wantedRevision = -1;
    let readRevision = -1;
    let ownSaveQueued = false;
    let accessInvalidated = false;
    let lastPreviewStart = 0;
    let previousPreviewStart = 0;
    let previewRetryAfter = 0;
    const clearParticipantPreview = () => {
      if (!participant) return;
      clearTimeout(previewTimer);
      previewTimer = undefined;
      wantedRevision = -1;
      readRevision = -1;
      ownSaveQueued = false;
      previewRead?.abort();
      previewRead = undefined;
      setLiveOpinions((opinions) => opinions.length ? [] : opinions);
      const confirmedMessages = snapshotRef.current?.messages;
      setSelected((selection) => selection && !confirmedMessages?.some((message) => message.id === selection.message.id)
        ? null : selection);
    };
    const scheduleParticipantPreview = () => {
      const pending = ownSaveQueued || (subscribed && wantedRevision > readRevision);
      if (disposed || !pending || !canPoll() || accessInvalidated ||
          previewTimer !== undefined || previewRead) return;
      // A classroom burst can emit one revision per sender. Allow two
      // incremental reads per four seconds and coalesce the rest. With the peer
      // channel open, first give its broadcast time to arrive.
      const earliest = Math.max(lastPreviewStart + 550, previousPreviewStart + 4000, previewRetryAfter,
        peerBroadcasts.current?.ready ? Date.now() + 600 : 0);
      previewTimer = setTimeout(() => {
        previewTimer = undefined;
        void readParticipantPreview();
      }, Math.max(0, earliest - Date.now()) + 40 + Math.random() * 100);
    };
    const readParticipantPreview = async () => {
      const afterOwnSave = ownSaveQueued;
      ownSaveQueued = false;
      const base = snapshotRef.current;
      const observed = realtimeRoom.current;
      if (!canPreviewPeerOpinions(base) || base.room.id !== roomId ||
          (observed && !sameRealtimeScope(base.room, observed))) {
        scheduleRefresh();
        return;
      }
      const targetRevision = wantedRevision;
      const broadcasts = peerBroadcasts.current;
      // The peer channel already delivered every opinion behind these revisions.
      if (broadcasts?.ready && broadcastsCover(broadcasts.revisions, base.room.revision,
          Math.max(targetRevision, observed?.revision ?? -1))) {
        readRevision = Math.max(readRevision, targetRevision);
        return;
      }
      if (!afterOwnSave && targetRevision <= base.room.revision) {
        readRevision = base.room.revision;
        return;
      }
      readRevision = Math.max(readRevision, targetRevision);
      const cursor = base.messages.at(-1)?.id ?? 0;
      previousPreviewStart = lastPreviewStart;
      lastPreviewStart = Date.now();
      const controller = new AbortController();
      previewRead = controller;
      const deadline = setTimeout(() => controller.abort(), 3200);
      try {
        // The RPC checks the caller's current session and room membership once
        // and reads only visible peer opinions in the same database snapshot.
        const { data: response, error } = await client.rpc("story_peer_opinions", {
          p_room: roomId, p_after: cursor,
        }).abortSignal(controller.signal);
        if (disposed || previewRead !== controller) return;
        const current = snapshotRef.current;
        if (error || controller.signal.aborted) {
          previewRetryAfter = Date.now() + 4000;
          if (error?.code === "42501") {
            clearParticipantPreview();
            scheduleRefresh();
          } else {
            scheduleRefresh("background");
          }
          return;
        }
        const result = response as ParticipantOpinionRead | null;
        const latest = realtimeRoom.current;
        if (!result || !canPreviewPeerOpinions(current) || current.me.id !== base.me.id ||
            !sameRealtimeScope(result, base.room) || !sameRealtimeScope(result, current.room) ||
            (latest && !sameRealtimeScope(result, latest))) {
          clearParticipantPreview();
          scheduleRefresh();
          return;
        }
        if (result.revision < current.room.revision) {
          readRevision = Math.max(readRevision, current.room.revision);
          return;
        }
        if (!Number.isSafeInteger(result.revision) || result.revision < targetRevision || !Array.isArray(result.messages)) {
          scheduleRefresh("background");
          return;
        }
        readRevision = Math.max(readRevision, result.revision);
        const known = new Set(current.messages.map((message) => message.id));
        const additions = result.messages.filter((message) =>
          message.room_id === roomId && message.round_number === result.round_number &&
          message.role === "member" && message.visibility === "visible" && !!message.member_id &&
          message.member_id !== current.me.id && Number.isSafeInteger(message.id) &&
          message.id > cursor && !known.has(message.id),
        );
        if (additions.length) setLiveOpinions((opinions) => {
          const merged = new Map(opinions.map((message) => [message.id, message]));
          for (const message of additions) merged.set(message.id, message);
          return [...merged.values()];
        });
        if (result.revision > current.room.revision) scheduleRefresh("reconcile", result.revision);
      } catch {
        if (!disposed && previewRead === controller) {
          previewRetryAfter = Date.now() + 4000;
          scheduleRefresh("background");
        }
      } finally {
        clearTimeout(deadline);
        if (previewRead === controller) {
          previewRead = undefined;
          scheduleParticipantPreview();
        }
      }
    };
    if (participant) previewAfterOwnSave.current = () => {
      // The save already committed. Check for peers without waiting for the WAL
      // notification, then let later revisions cover peers that save afterward.
      ownSaveQueued = true;
      scheduleParticipantPreview();
    };
    // The private event now supplies the revision too. Recover gaps with the
    // existing bounded incremental read, without querying for intact bursts.
    if (roomColumn === "control_room_id") observePeerRevision.current = (revision) => {
      wantedRevision = Math.max(wantedRevision, revision);
      scheduleParticipantPreview();
    };

    const subscribe = async () => {
      if (!realtimeRole) return;
      const { data: { session } } = await client.auth.getSession();
      if (!session || disposed) return;
      await client.realtime.setAuth(session.access_token);
      if (disposed) return;
      const roomChannel = client.channel(`room:${roomId}:${roomColumn}`, {
        config: { postgres_changes_options: { wait: true } },
      });
      channel = roomChannel;
      roomChannel
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "rooms", filter: `${roomColumn}=eq.${roomId}` },
          ({ eventType, new: changedRoom }: RealtimePostgresChangesPayload<Room>) => {
            const current = snapshotRef.current?.room;
            if (
              eventType === "UPDATE" && changedRoom.id === roomId &&
              changedRoom.revision >= (realtimeRoom.current?.revision ?? -1) &&
              changedRoom.revision >= (current?.revision ?? -1)
            ) {
              realtimeRoom.current = changedRoom;
              if (current && !sameRealtimeScope(changedRoom, current)) {
                invalidateOwnAcknowledgement();
                if (participant) clearParticipantPreview();
                else setLiveOpinions((opinions) => opinions.length ? [] : opinions);
              }
            }
            // Skip writes that leave the room version unchanged, such as an earlier
            // UPDATE in the same transaction or a heartbeat from before the presence table.
            if (eventType === "UPDATE" && current?.id === roomId && sameRoomVersion(changedRoom, current))
              return;
            const background = eventType === "UPDATE" && current && revisionOnlyActivity(changedRoom, current);
            // A control event (e.g. teacher speech) will never be in the peer
            // feed. Read the snapshot without waiting for a peer broadcast.
            if (background && roomColumn === "id" && participant && canPreviewPeerOpinions(snapshotRef.current) &&
                subscribed && canPoll() && !accessInvalidated) {
              wantedRevision = Math.max(wantedRevision, changedRoom.revision);
              scheduleParticipantPreview();
            } else {
              if (!background) clearParticipantPreview();
              const nextRound = participant && roomColumn === "control_room_id" &&
                eventType === "UPDATE" && current?.state === "active" &&
                changedRoom.state === "active" && changedRoom.round_number === current.round_number + 1 &&
                changedRoom.messages_epoch === current.messages_epoch && changedRoom.peer_epoch === current.peer_epoch;
              scheduleRefresh(background ? "background" : nextRound ? "round" : "urgent");
            }
          },
        )
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "members", filter: `room_id=eq.${roomId}` },
          ({ new: member, old: previous }: RealtimePostgresChangesPayload<Snapshot["members"][number]>) => {
            if (("id" in member && member.id === snapshotRef.current?.me?.id) ||
                ("id" in previous && previous.id === snapshotRef.current?.me?.id)) {
              invalidateOwnAcknowledgement();
              clearParticipantPreview();
              accessInvalidated = !("state" in member && member.state === "approved");
            }
            scheduleRefresh("urgent");
          },
        );
      // Every saved opinion also changes the room revision. Participants need
      // that one signal; only teachers use message rows for immediate previews.
      if (realtimeRole === "host") roomChannel.on(
          "postgres_changes",
          { event: "*", schema: "public", table: "messages", filter: `room_id=eq.${roomId}` },
          (change: RealtimePostgresChangesPayload<Message>) => {
            const current = snapshotRef.current;
            if (current?.isHost && current.canHeartbeat && current.room.state === "active") {
              if (change.eventType === "INSERT") {
                const opinion = change.new;
                const observed = realtimeRoom.current;
                if (
                  opinion.room_id === roomId && opinion.role === "member" &&
                  opinion.visibility === "visible" && opinion.member_id &&
                  Number.isSafeInteger(opinion.id) &&
                  !invalidatedOpinions.current.has(opinion.id) &&
                  opinion.round_number === current.room.round_number &&
                  !current.messages.some((message) => message.id === opinion.id) &&
                  (!observed || observed.revision < current.room.revision ||
                    sameOpinionRound(current.room, observed))
                ) {
                  const liveOpinion: Message = {
                    id: opinion.id, room_id: opinion.room_id, role: opinion.role,
                    member_id: opinion.member_id, nickname: opinion.nickname, avatar: opinion.avatar,
                    content: opinion.content, stance: opinion.stance, visibility: opinion.visibility,
                    round_number: opinion.round_number, created_at: opinion.created_at,
                  };
                  setLiveOpinions((opinions) =>
                    opinions.some((message) => message.id === liveOpinion.id)
                      ? opinions
                      : [...opinions, liveOpinion],
                  );
                }
              } else {
                const id = change.eventType === "UPDATE" ? change.new.id : change.old.id;
                if (id != null) invalidatedOpinions.current.add(id);
                setLiveOpinions((opinions) => opinions.some((message) => message.id === id)
                  ? opinions.filter((message) => message.id !== id)
                  : opinions);
              }
            }
            scheduleRefresh(change.eventType === "INSERT" && change.new.role === "member" &&
              change.new.visibility === "visible" && change.new.round_number === current?.room.round_number
              ? "background" : "urgent");
          },
        );
      roomChannel.subscribe((status: string) => {
        if (disposed) return;
        if (participant) clearParticipantPreview();
        else setLiveOpinions((opinions) => opinions.length ? [] : opinions);
        const ready = status === "SUBSCRIBED";
        if (ready !== subscribed) {
          subscribed = ready;
          roomSubscribed.current = ready;
          lastMatch = 0;
          schedulePoll();
        }
        if (ready) scheduleRefresh();
      });
    };
    void subscribe().catch(() => {});
    return () => {
      disposed = true;
      roomSubscribed.current = false;
      clearTimeout(previewTimer);
      previewRead?.abort();
      clearTimeout(pollTimer);
      window.removeEventListener("online", catchUp);
      document.removeEventListener("visibilitychange", catchUp);
      cancelScheduled();
      if (cancelScheduledRefresh.current === cancelScheduled) cancelScheduledRefresh.current = null;
      scheduleOwnRefresh.current = null;
      retryRefresh.current = null;
      previewAfterOwnSave.current = null;
      observePeerRevision.current = null;
      if (channel) void client.removeChannel(channel);
    };
  }, [refresh, roomId, demo, adminView, realtimeRole, roomColumn, invalidateOwnAcknowledgement]);
  // Students take classmates' visible opinions from a private channel instead
  // of each reading them after every revision change.
  useEffect(() => {
    if (!peerTopic) return;
    const client = supabase();
    let disposed = false;
    let channel: RealtimeChannel | undefined;
    const broadcasts: PeerStream = { ready: false, revisions: new Set<number>() };
    peerBroadcasts.current = broadcasts;
    const subscribe = async () => {
      const { data: { session } } = await client.auth.getSession();
      if (!session || disposed) return;
      await client.realtime.setAuth(session.access_token);
      if (disposed) return;
      channel = client.channel(peerTopic, { config: { private: true } })
        .on("broadcast", { event: "opinion" }, ({ payload }: { payload: unknown }) => {
          const current = snapshotRef.current;
          const event = readPeerOpinion(payload, roomId);
          const observed = realtimeRoom.current;
          if (disposed || !event || !canPreviewPeerOpinions(current) ||
              !sameRealtimeScope(event, current.room) || (observed && !sameRealtimeScope(event, observed)))
            return;
          for (const revision of broadcasts.revisions)
            if (revision <= current.room.revision) broadcasts.revisions.delete(revision);
          if (event.revision > current.room.revision) {
            broadcasts.revisions.add(event.revision);
            observePeerRevision.current?.(event.revision);
          }
          const { message } = event;
          if (message.member_id === current.me.id) {
            broadcasts.own = event;
            return;
          }
          if (current.messages.some((known) => known.id === message.id)) return;
          setLiveOpinions((opinions) => opinions.some((known) => known.id === message.id)
            ? opinions : [...opinions, message]);
        })
        .subscribe((status: string) => {
          if (disposed) return;
          broadcasts.ready = status === "SUBSCRIBED";
          setReadyPeerTopic(broadcasts.ready ? peerTopic : null);
          // Opinions sent while the channel was down never arrive, so their
          // revisions still need a read.
          if (!broadcasts.ready) {
            broadcasts.revisions.clear();
            broadcasts.own = undefined;
          }
        });
    };
    void subscribe().catch(() => {});
    return () => {
      disposed = true;
      setReadyPeerTopic(null);
      if (peerBroadcasts.current === broadcasts) peerBroadcasts.current = null;
      if (channel) void client.removeChannel(channel);
    };
  }, [peerTopic, roomId]);
  const streamOpinions = !demo && !adminView && snapshot?.isHost === true &&
    snapshot.canHeartbeat === true && snapshot.room.state === "active";
  useEffect(() => {
    if (!streamOpinions) return;
    const client = supabase();
    let disposed = false;
    let generation = 0;
    let viewerId = "";
    let channel: RealtimeChannel | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    const pending = new Set<number>();
    const scheduleRead = () => {
      if (disposed || reading || timer !== undefined || !pending.size) return;
      timer = setTimeout(() => { timer = undefined; void readOpinions(); }, 25);
    };
    // Broadcast carries identifiers only. The RPC rechecks the current session
    // and owning teacher once, then returns visible opinions in one snapshot.
    const readOpinions = async () => {
      const ids = [...pending].slice(0, 100);
      for (const id of ids) pending.delete(id);
      const version = generation;
      reading = true;
      try {
        const { data: result, error } = await client.rpc("story_teacher_opinions", {
          p_room: roomId, p_ids: ids,
        });
        if (disposed || version !== generation) return;
        const current = snapshotRef.current;
        if (error || !result || result.room?.owner_id !== viewerId ||
            result.room?.id !== roomId || !current?.isHost || !current.canHeartbeat) {
          setLiveOpinions([]);
          void refresh();
          return;
        }
        const { messages, room } = result as { room: Room; messages: Message[] };
        if (room.revision >= (realtimeRoom.current?.revision ?? -1))
          realtimeRoom.current = room as Room;
        if (!sameOpinionRound(current.room, room as Room) || room.state !== "active") {
          setLiveOpinions([]);
          void refresh();
          return;
        }
        const observed = realtimeRoom.current;
        if (observed && !sameOpinionRound(room as Room, observed)) return;
        const additions = (messages as Message[]).filter((message) =>
          message.round_number === room.round_number && message.member_id &&
          !invalidatedOpinions.current.has(message.id) &&
          !current.messages.some((known) => known.id === message.id),
        );
        setLiveOpinions((opinions) => {
          const merged = new Map(opinions.map((message) => [message.id, message]));
          for (const message of additions) merged.set(message.id, message);
          return [...merged.values()];
        });
      } catch {
        // Regular authenticated snapshots and Postgres Changes remain available.
        if (!disposed) void refresh();
      } finally {
        reading = false;
        scheduleRead();
      }
    };
    const subscribe = async () => {
      const { data: { session } } = await client.auth.getSession();
      if (!session || disposed) return;
      viewerId = session.user.id;
      await client.realtime.setAuth(session.access_token);
      if (disposed) return;
      channel = client.channel(`story-room:${roomId}:opinions`, { config: { private: true } })
        .on("broadcast", { event: "opinion_changed" }, ({ payload }: { payload: {
          room_id?: string; message_id: number; operation?: string; round_number?: number;
        } }) => {
          if (disposed || payload?.room_id !== roomId || !Number.isSafeInteger(payload.message_id)) return;
          if (payload.operation !== "INSERT") {
            generation += 1;
            invalidatedOpinions.current.add(payload.message_id);
            pending.delete(payload.message_id);
            setLiveOpinions((opinions) => opinions.filter((message) => message.id !== payload.message_id));
            void refresh();
            return;
          }
          const current = snapshotRef.current;
          if (current?.room.round_number !== payload.round_number ||
              invalidatedOpinions.current.has(payload.message_id)) return;
          pending.add(payload.message_id);
          scheduleRead();
        })
        .on("broadcast", { event: "room_changed" }, ({ payload }: { payload: {
          room_id?: string; messages_epoch: number; round_number: number;
          state: Room["state"]; round_open: boolean; revision: number;
        } }) => {
          const current = snapshotRef.current?.room;
          if (payload?.room_id !== roomId || !current ||
              !Number.isSafeInteger(payload.revision) ||
              payload.revision < current.revision ||
              payload.revision < (realtimeRoom.current?.revision ?? -1)) return;
          realtimeRoom.current = { ...current, ...payload, id: roomId };
          generation += 1;
          pending.clear();
          setLiveOpinions([]);
          void refresh();
        })
        .subscribe((status: string) => {
          if (disposed || status === "SUBSCRIBED") return;
          generation += 1;
          pending.clear();
          setLiveOpinions([]);
        });
    };
    void subscribe().catch(() => {});
    return () => {
      disposed = true;
      clearTimeout(timer);
      if (channel) void client.removeChannel(channel);
    };
  }, [streamOpinions, refresh, roomId]);
  useEffect(() => {
    if (!probeRoomChanges) return;
    hostProbeActive.current = true;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    // If Realtime is slow, one lightweight RLS-protected lookup per teacher
    // detects new activity without requesting a full snapshot on every tick.
    const probe = async () => {
      let matched = false;
      try {
        // While refreshes fail, the retry schedule decides when to try again.
        if (document.hidden || refreshInFlight.current || refreshFailures.current) return;
        const { data: version, error } = await supabase()
          .from("rooms")
          .select("revision,state,messages_epoch,ai_error")
          .eq("id", roomId)
          .abortSignal(AbortSignal.timeout(4000))
          .maybeSingle();
        const current = snapshotRef.current?.room;
        matched = !!version && !error && !!current && sameRoomVersion(version, current);
        if (!disposed && !error && current?.id === roomId && !matched) void refresh();
      } catch {
        // The regular snapshot remains available when the version lookup fails.
      } finally {
        if (!disposed) timer = setTimeout(probe, matched && roomSubscribed.current ? 8000 : 2000);
      }
    };
    timer = setTimeout(probe, 2000);
    return () => {
      hostProbeActive.current = false;
      disposed = true;
      clearTimeout(timer);
    };
  }, [probeRoomChanges, refresh, roomId]);
  useEffect(() => {
    if (!data?.isHost || data.canHeartbeat === false || demo) return;
    // A hidden tab may wake only once a minute, so a failed heartbeat would
    // leave a long gap. Send it again right away, once.
    const send = () => api("heartbeat", { room_id: roomId });
    const beat = () => send().catch(send).catch(() => {});
    beat();
    return everyInBackground(15000, beat);
  }, [data?.isHost, data?.canHeartbeat, roomId, demo, api]);
  // A teacher's change returns the saved room. Show it at once and keep older
  // snapshots from undoing it.
  const applySavedRoom = async (savedRoom?: Room) => {
    if (savedRoom?.id === roomId && savedRoom.state !== "ended") {
      const confirmed = confirmedRoom.current;
      if (confirmed?.id !== roomId || savedRoom.revision > confirmed.revision)
        confirmedRoom.current = savedRoom;
      setData((current) =>
        current?.room.id === roomId && savedRoom.revision > current.room.revision
          ? { ...current, room: savedRoom }
          : current,
      );
      void refresh();
    } else {
      await refresh();
    }
  };
  // Read when a student starts sending. A round change before the save returns
  // moves the scope on, and the saved opinion then waits for a snapshot.
  const ownSendScope = () => ownScopeGeneration.current;
  // Shows a student's own saved opinion at once, then reconciles it.
  const acknowledgeOwnSave = (result: Message, room: Room, sendingScope: number) => {
    const observed = realtimeRoom.current;
    const invalidated = sendingScope !== ownScopeGeneration.current ||
      (!!observed && !sameRealtimeScope(observed, room));
    saveOwnAcknowledgement({ message: result, refreshId: refreshId.current, invalidated });
    if (!invalidated && result.visibility === "visible") previewAfterOwnSave.current?.();
    if (invalidated || !scheduleOwnRefresh.current) void refresh();
    else scheduleOwnRefresh.current();
  };
  return { snapshot, data, setData, waiting, refresh, applySavedRoom, ownSendScope, acknowledgeOwnSave };
}
