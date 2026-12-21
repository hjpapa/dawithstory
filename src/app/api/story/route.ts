import { NextRequest, NextResponse } from "next/server";
import { setTimeout as delay } from "node:timers/promises";
import { isAdmin } from "@/lib/admin";
import { enterRoomRequest } from "@/lib/room-requests";
import { openingDelay } from "@/lib/opinion-start";
export const maxDuration = 60;
export async function POST(req: NextRequest) {
  const started = performance.now();
  const origin = req.headers.get("origin");
  if (
    origin &&
    origin !== req.nextUrl.origin &&
    new URL(origin).host !== req.headers.get("host")
  )
    return NextResponse.json(
      { error: "허용되지 않은 요청이에요." },
      { status: 403 },
    );
  let release: (() => void) | null = null;
  try {
    const raw = await req.text();
    if (raw.length > 16000)
      return NextResponse.json(
        { error: "내용이 너무 길어요." },
        { status: 413 },
      );
    const body = JSON.parse(raw);
    if (["configure", "worker", "auth_limit", "register"].includes(body.action))
      return NextResponse.json(
        { error: "허용되지 않은 요청이에요." },
        { status: 403 },
      );
    const admin = req.headers.get("x-story-scope") === "admin";
    if (admin && !(await isAdmin()))
      return NextResponse.json(
        { error: "운영자 로그인이 필요해요." },
        { status: 401 },
      );
    const queued = performance.now();
    const pace = openingDelay(body.action, body.opening_slot);
    delete body.opening_slot;
    if (pace) await delay(pace, undefined, { signal: req.signal });
    release = await enterRoomRequest(body.room_id, body.action, req.signal);
    const upstreamStarted = performance.now();
    const queueTiming = `room_wait;dur=${(upstreamStarted - queued).toFixed(1)}`;
    if (!release)
      return NextResponse.json(
        { error: "요청이 몰리고 있어요. 잠시 후 다시 시도해 주세요." },
        { status: 503, headers: { "Server-Timing": queueTiming, "Cache-Control": "no-store" } },
      );
    const upstream = await fetch(
      `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/story-api`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
          // Keep sequential authorization and safety reads beside the Tokyo DB.
          "x-region": "ap-northeast-1",
          ...(admin
            ? { "x-story-admin": process.env.STORY_SERVER_SECRET! }
            : { Authorization: req.headers.get("authorization") || "" }),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(50000),
        cache: "no-store",
      },
    );
    const responseBody = await upstream.text();
    const timing = [
      upstream.headers.get("server-timing"),
      queueTiming,
      `proxy_upstream;dur=${(performance.now() - upstreamStarted).toFixed(1)}`,
      `proxy_total;dur=${(performance.now() - started).toFixed(1)}`,
    ].filter(Boolean).join(", ");
    return new NextResponse(responseBody, {
      status: upstream.status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Server-Timing": timing,
        ...(upstream.headers.get("x-sb-edge-region")
          ? { "X-Story-Edge-Region": upstream.headers.get("x-sb-edge-region")! }
          : {}),
      },
    });
  } catch {
    return NextResponse.json(
      { error: "연결이 잠시 어려워요. 다시 시도해 주세요." },
      { status: 503 },
    );
  } finally {
    release?.();
  }
}
