// Shared by the Edge user check and the browser's session refresh. A 401
// discards the room, so reserve it for a rejected credential or session.
const rejectedCredentials = new Set([
  "bad_jwt", "invalid_jwt", "no_authorization", "invalid_credentials",
  "session_not_found", "session_expired", "refresh_token_not_found",
  "refresh_token_already_used", "user_not_found", "user_banned",
]);

export function authFailure(error: unknown) {
  const { name, status, code } = (error ?? {}) as {
    name?: string; status?: number; code?: string;
  };
  if (status === 429 || code === "over_request_rate_limit")
    return { status: 429, message: "접속 요청이 많아요. 잠시 후 다시 시도해 주세요." };
  if (status === 401 || status === 403 || name === "AuthSessionMissingError" ||
      name === "AuthInvalidJwtError" || (code && rejectedCredentials.has(code)))
    return { status: 401, message: "로그인이 만료됐어요. 다시 접속해 주세요." };
  return { status: 503, message: "지금은 로그인 상태를 확인하기 어려워요. 잠시 후 다시 시도해 주세요." };
}
