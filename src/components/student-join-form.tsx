"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { Session } from "@supabase/supabase-js";
import { ArrowRight, Hash } from "lucide-react";
import { apiWithToken, supabase, temporaryStudentClient } from "@/lib/supabase";
import { AvatarPicker } from "./avatar-picker";
import { Notice } from "./ui";

type Profile = { nickname: string; avatar: string };
type Identity = { profile: Profile | null; inRoom: boolean };
type JoinContext = Identity & { code: string; userId: string | null; teacher: boolean };

async function currentSession(): Promise<Session | null> {
  const { data, error } = await supabase().auth.getSession();
  if (error) throw error;
  return data.session;
}

export function StudentJoinForm({ initialCode }: { initialCode: string }) {
  const router = useRouter();
  const [code, setCode] = useState(initialCode);
  const [context, setContext] = useState<JoinContext | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [lookupFailed, setLookupFailed] = useState(false);
  const [choice, setChoice] = useState<"current" | "new" | null>(null);
  const [nickname, setNickname] = useState("");
  const [avatar, setAvatar] = useState("🐰");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const joining = useRef(false);
  const guest = useRef<ReturnType<typeof temporaryStudentClient> | null>(null);
  useEffect(() => () => {
    void guest.current?.auth.dispose();
    guest.current = null;
  }, [code, attempt]);
  async function pendingSession() {
    guest.current ??= temporaryStudentClient();
    const auth = guest.current.auth;
    const existing = await auth.getSession();
    if (existing.error) throw existing.error;
    if (existing.data.session) return existing.data.session;
    const { data, error } = await auth.signInAnonymously();
    if (error || !data.session)
      throw new Error("새 학생 접속을 준비하지 못했어요. 잠시 후 다시 시도해 주세요.");
    return data.session;
  }

  useEffect(() => {
    let cancelled = false;
    setContext(null);
    setChoice(null);
    setLookupFailed(false);
    setError("");
    if (code.length !== 8) return;
    async function identify() {
      const session = await currentSession();
      const identity = session?.user.is_anonymous
        ? await apiWithToken<Identity>("join_identity", { code }, session.access_token)
        : { profile: null, inRoom: false };
      if (!cancelled) setContext({
        ...identity, code, userId: session?.user.id ?? null, teacher: !!session && !session.user.is_anonymous,
      });
    }
    void identify().catch(() => {
      if (!cancelled) {
        setError("이 기기의 참여 정보를 확인하지 못했어요.");
        setLookupFailed(true);
      }
    });
    return () => { cancelled = true; };
  }, [code, attempt]);

  const ready = context?.code === code ? context : null;
  const choosing = !!ready?.profile && choice === null;
  function chooseStudent(next: "current" | "new") {
    // A new choice starts a new application; retries on the form use the same guest.
    if (next === "new") {
      void guest.current?.auth.dispose();
      guest.current = null;
    }
    setChoice(next);
    setError("");
    setNickname(next === "current" ? ready?.profile?.nickname ?? "" : "");
    setAvatar(next === "current" ? ready?.profile?.avatar ?? "🐰" : "🐰");
  }
  async function enter(profile: Profile, fresh: boolean) {
    if (!ready || joining.current) return;
    joining.current = true;
    setBusy(true);
    setError("");
    try {
      // A different tab can change the signed-in user while this form is open.
      const verifiedSession = async () => {
        const session = await currentSession();
        if ((session?.user.id ?? null) !== ready.userId) {
          setAttempt(n => n + 1);
          throw new Error("이 기기의 사용자가 바뀌었어요. 다시 선택해 주세요.");
        }
        return session;
      };
      const original = await verifiedSession();
      const participant = original && !fresh ? original : await pendingSession();
      const member = await apiWithToken<{ room_id: string; nickname: string }>("join", { code, ...profile }, participant.access_token);
      // If a previous response was lost, join returns the already-saved member.
      if (member.nickname !== profile.nickname) {
        throw new Error(`이미 ‘${member.nickname}’ 별명으로 참여 신청했어요. 이 별명으로 다시 확인해 주세요.`);
      }
      await verifiedSession();
      if (participant.user.id !== original?.user.id) {
        const saved = await supabase().auth.setSession(participant);
        if (saved.error || saved.data.session?.user.id !== participant.user.id)
          throw new Error("이 기기에 접속 정보를 저장하지 못했어요. 다시 시도해 주세요.");
      }
      const roomUrl = `/room/${member.room_id}`;
      if (original && fresh) window.location.replace(roomUrl);
      else router.push(roomUrl);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      joining.current = false;
      setBusy(false);
    }
  }

  return (
    <form onSubmit={e => {
      e.preventDefault();
      if (ready && !choosing) void enter({ nickname: nickname.trim(), avatar }, choice === "new");
    }}>
      <label htmlFor="code">초대 코드</label>
      <div className="code-field">
        <Hash size={21} aria-hidden="true" />
        <input id="code" value={code} disabled={busy}
          onChange={e => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
          placeholder="8자리 코드를 입력해요" maxLength={8} minLength={8} required autoComplete="off"
          autoCapitalize="characters" spellCheck={false} />
        <span aria-hidden="true">{code.length}/8</span>
      </div>
      {code.length < 8 && <p className="code-help">진행자에게 받은 코드를 입력하고, 별명과 캐릭터를 골라요.</p>}
      {code.length === 8 && !ready && !lookupFailed && <Notice>참여 정보를 확인하고 있어요…</Notice>}
      {choosing && ready.profile && (
        <fieldset className="student-choice" disabled={busy}>
          <legend>누가 참여하나요?</legend>
          <button type="button" className="button primary join-button" onClick={() => {
            if (ready.inRoom) void enter(ready.profile!, false);
            else chooseStudent("current");
          }}>{ready.profile.avatar} {ready.profile.nickname} · 이어서 참여</button>
          <button type="button" className="button secondary join-button" onClick={() => chooseStudent("new")}>
            새 학생으로 입장
          </button>
        </fieldset>
      )}
      {ready && !choosing && <>
        {ready.teacher && <Notice>진행자 계정으로 접속 중이에요. 학생에게 기기를 건넬 때는 대시보드에서 로그아웃해 주세요.</Notice>}
        {choice === "new" && <Notice>새 학생은 진행자의 승인을 받아야 해요. 신청을 마치면 이 브라우저에서 이전 학생으로 돌아갈 수 없어요.</Notice>}
        <label htmlFor="nickname">나의 별명</label>
        <input id="nickname" value={nickname} onChange={e => setNickname(e.target.value)}
          placeholder="어떤 이름으로 불러드릴까요?" maxLength={16} required autoComplete="off" disabled={busy} />
        <AvatarPicker value={avatar} onChange={setAvatar} disabled={busy} />
        <button className="button primary join-button" disabled={busy || !nickname.trim()}>
          {busy ? "문을 두드리는 중…" : choice === "new" ? "새 학생으로 참여 신청" : "이야기 참여하기"}
          <ArrowRight size={20} />
        </button>
        {ready.profile && <button type="button" className="text-button" disabled={busy}
          onClick={() => { setChoice(null); setError(""); }}>학생 다시 선택</button>}
      </>}
      <Notice error>{error}</Notice>
      {lookupFailed && <button type="button" className="button secondary" onClick={() => setAttempt(n => n + 1)}>다시 확인하기</button>}
    </form>
  );
}
