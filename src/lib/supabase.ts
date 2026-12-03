"use client";
import { createBrowserClient } from "@supabase/ssr";
let instance: ReturnType<typeof createBrowserClient> | undefined;
export function supabase() {
  instance ??= createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
  );
  return instance;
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
  const {
    data: { session },
  } = await supabase().auth.getSession();
  const res = await fetch("/api/story", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Story-Scope": scope,
      ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}),
    },
    body: JSON.stringify({ action, ...payload }),
  }).catch(() => {
    throw new ApiError("연결이 잠시 어려워요. 다시 시도해 주세요.", 0);
  });
  const data = await res.json().catch(() => {
    throw new ApiError("연결이 잠시 어려워요. 다시 시도해 주세요.", res.status);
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
