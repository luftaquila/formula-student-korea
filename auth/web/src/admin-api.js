import { createApiClient } from "../../../shared/browser/api-base.js";

const { request } = createApiClient("/auth");
const messages = {
  ACCESS_STALE_WRITE: "다른 관리자가 먼저 권한을 변경했습니다. 다시 확인하세요.",
  OFFICIAL_ACCESS_ONLY: "Official 계정에만 서비스 권한을 부여할 수 있습니다.",
  INVALID_ACCESS_KEY: "유효하지 않은 서비스 권한입니다.",
  USER_NOT_FOUND: "사용자를 찾을 수 없습니다.",
};

// Preserve the error data for revision conflicts. The shared client handles login.
export async function adminRequest(path, method = "GET", body) {
  try {
    const response = await request("/api" + path, { method, body: JSON.stringify(body) });
    const text = await response.text();
    if (!text && method !== "GET") return null;
    try { return JSON.parse(text); }
    catch { throw new Error("서버 응답을 읽을 수 없습니다."); }
  } catch (error) {
    if (Object.hasOwn(messages, error.data?.code)) error.message = messages[error.data.code];
    throw error;
  }
}
