"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import {
  ArrowRight,
  Heart,
  MessagesSquare,
  ShieldCheck,
  Sparkles,
  Star,
} from "lucide-react";
import { StudentJoinForm } from "@/components/student-join-form";
import { Header, Mascot } from "@/components/ui";
export default function Home() {
  const [inviteCode, setInviteCode] = useState("");
  useEffect(() => {
    const invitation = new URLSearchParams(window.location.search).get("code")?.trim().toUpperCase();
    if (invitation && /^[A-Z0-9]{8}$/.test(invitation)) setInviteCode(invitation);
  }, []);
  return (
    <>
      <Header />
      <main className={`home ${inviteCode ? "invited-home" : ""}`}>
        <section className="welcome-hero">
          <div className="hero-copy">
            <h1>
              우리의 이야기가
              <br />
              <span>
                반짝이는 시간<span className="title-star" aria-hidden="true">✦</span>
              </span>
            </h1>
            <p className="hero-description">
              AI 친구 이야기별과 함께 생각을 나눠요!
            </p>
            <div className="hero-art">
              <div className="art-orbit" />
              <div className="floating-note note-one">
                <span>🐰</span>내 생각은 말이야…
              </div>
              <Mascot size={315} />
              <div className="floating-note note-two">
                <span>🐳</span>와, 새로운 생각이네!
              </div>
              <span className="decor-star star-one" aria-hidden="true">✧</span>
              <span className="decor-star star-two" aria-hidden="true">✦</span>
            </div>
          </div>
          <div className="join-card" id="join">
            <h2>
              <span className="label-icon" aria-hidden="true">
                <MessagesSquare size={24} />
              </span>
              대화방 참여하기
            </h2>
            <StudentJoinForm key={inviteCode} initialCode={inviteCode} />
            <div className="join-hint">
              <ShieldCheck size={16} />
              진행자가 확인하면 대화방에 들어갈 수 있어요.
            </div>
            <div className="card-divider" />
            <div className="host-prompt">
              <span>직접 대화방을 열고 싶다면</span>
              <Link href="/login">
                진행자로 시작하기 <ArrowRight size={15} />
              </Link>
            </div>
          </div>
        </section>
        <section className="ways-section">
          <div className="section-caption">
            <h2><Sparkles size={22} aria-hidden="true" /> 어떤 이야기든 좋아요</h2>
          </div>
          <div className="ways-grid">
            <article className="way-card blue">
              <span className="way-emoji">💬</span>
              <div>
                <h3>생각을 모으는 토의</h3>
                <p>
                  여러 생각을 모아 우리만의 해결 방법을 찾아봐요.
                </p>
              </div>
            </article>
            <article className="way-card pink">
              <span className="way-emoji">💡</span>
              <div>
                <h3>시야를 넓히는 토론</h3>
                <p>
                  찬성과 반대의 근거를 듣고 생각의 폭을 넓혀봐요.
                </p>
              </div>
            </article>
            <article className="way-card mint">
              <span className="way-emoji">🌷</span>
              <div>
                <h3>마음을 나누는 일상</h3>
                <p>
                  오늘 있었던 작은 일과 그때 느낀 마음을 나눠봐요.
                </p>
              </div>
            </article>
          </div>
        </section>
        <section className="together-strip">
          <span className="round-star">
            <Star fill="currentColor" size={26} />
          </span>
          <div>
            <h3>좋은 이야기는, 따뜻한 칭찬으로!</h3>
            <p>좋은 질문, 귀 기울임, 배려하는 말에 칭찬 별을 모아봐요.</p>
          </div>
          <Heart size={30} className="strip-heart" />
        </section>
      </main>
      <footer className="footer">
        <span>
          다함께 이야기 <span className="footer-dot">·</span> 모든 생각이 소중한
          곳
        </span>
        <div>
          <Link href="/privacy">개인정보 안내</Link>
          <Link href="/admin">운영자</Link>
        </div>
      </footer>
    </>
  );
}
