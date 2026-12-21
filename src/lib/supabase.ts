"use client";
import { createBrowserClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { authFailure } from "../../supabase/functions/story-api/auth-failure";
import { createSessionFetch } from "./session-fetch";
let instance: ReturnType<typeof createBrowserClient> | undefined;
export function supabase() {
  instance ??= createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    { global: { fetch: createSessionFetch() } },
  );
  return instance;
}
// Stage a new student's join in memory. A rejected name or unavailable room
// must not replace the anonymous session currently saved on a shared tablet.
export function temporaryStudentClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    { auth: { storageKey: "story-pending-student", persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } },
  );
}
// status is 0 when the request never reached the server.
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}
// 401 means the session ended, and 403 or 404 means this account can no longer
// open the room. Other failures, such as a network drop or a timeout, may pass.
export function lostAccess(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}
export async function api<T = Record<string, unknown>>(
  action: string,
  payload: Record<string, unknown> = {},
  scope: "user" | "admin" = "user",
): Promise<T> {
  // Admin requests use a separate HTTP-only cookie at the proxy.
  if (scope === "admin") return apiWithToken<T>(action, payload, undefined, scope);
  const { data, error } = await supabase().auth.getSession()
    .catch((error: unknown) => ({ data: { session: null }, error }));
  if (error) {
    const failure = authFailure(error);
    throw new ApiError(failure.message, failure.status);
  }
  if (!data.session?.access_token) throw new ApiError("로그인이 필요해요.", 401);
  return apiWithToken<T>(action, payload, data.session.access_token, scope);
}
export async function apiWithToken<T>(
  action: string, payload: Record<string, unknown>, token?: string, scope: "user" | "admin" = "user",
): Promise<T> {
  // Replay the exact bytes and identity once, even if the first response was
  // lost after commit. The room RPC deduplicates by client_id and checks the
  // original round. Never replay AI, admin or classroom control operations.
  const request = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Story-Scope": scope,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ ...payload, action }),
  };
  try {
    return await sendRequest<T>(request);
  } catch (error) {
    if (scope !== "user" || !token || (action !== "message" && action !== "edit_message") ||
        !Number.isSafeInteger(payload.expected_round) || !payload.client_id ||
        !(error instanceof ApiError) || ![0, 408, 502, 503, 504].includes(error.status)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 700 + Math.random() * 1100));
    return sendRequest<T>(request);
  }
}
async function sendRequest<T>(request: RequestInit): Promise<T> {
  const res = await fetch("/api/story", request).catch(() => {
    throw new ApiError("연결이 잠시 어려워요. 다시 시도해 주세요.", 0);
  });
  const data = await res.json().catch(() => {
    throw new ApiError("연결이 잠시 어려워요. 다시 시도해 주세요.", res.ok ? 0 : res.status);
  });
  if (!res.ok) throw new ApiError(data.error || "잠시 후 다시 시도해 주세요.", res.status);
  return data as T;
}
export function adminApi<T = Record<string, unknown>>(
  action: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  return api<T>(action, payload, "admin");
}
