import { DEVICE_SCOPES, isHumanRole } from "../common/access-control.js";
import { fetchInternal, serviceUrl } from "./services.mjs";

async function authJson(path, { token, timeout = 3000, fetchFn = fetch } = {}) {
  const response = await fetchInternal(`${serviceUrl("auth")}/api${path}`, {
    method: token ? "POST" : "GET",
    headers: token ? { "X-Device-Token": token } : {},
    signal: AbortSignal.timeout(timeout),
  }, fetchFn);
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`Auth returned ${response.status}`), { status: response.status });
  }
  return response.json();
}

const isUserId = (value) => Number.isSafeInteger(value) && value > 0;

export function createRemoteUserValidator() {
  return async (email) => {
    try {
      const data = await authJson(`/users/access/${encodeURIComponent(email)}`);
      if (!isUserId(data?.id) || !isHumanRole(data.role) ||
          !Array.isArray(data.permissions) || !data.permissions.every((p) => typeof p === "string") ||
          !Number.isSafeInteger(data.accessRevision) || data.accessRevision < 0 ||
          typeof data.realname !== "string") throw new Error("Invalid Auth access response");
      const { id, role, permissions, accessRevision, realname } = data;
      return { valid: true, id, role, permissions, accessRevision, realname };
    } catch (error) {
      // Clear cookies only on an authoritative negative. Other failures deny
      // this request without caching the failure or invalidating the session.
      if (error.status === 404) return { valid: false, role: null };
      return { valid: false, role: null, transient: true, error: error.message };
    }
  };
}

export function createRemoteDeviceValidator() {
  return async (token) => {
    if (!token) return { valid: false };
    try {
      const data = await authJson("/devices/validate", { token });
      if (typeof data?.id !== "string" || !data.id.trim() ||
          !DEVICE_SCOPES.includes(data.scope) || typeof data.name !== "string") {
        throw new Error("Invalid Auth device response");
      }
      return { valid: true, id: data.id, name: data.name, scope: data.scope };
    } catch (error) {
      if (error.status === 404 || error.status === 401) return { valid: false };
      return { valid: false, transient: true, error: error.message };
    }
  };
}

export async function fetchInternalUsers(fetchFn) {
  const users = await authJson("/internal/users", { fetchFn, timeout: 5000 });
  if (!Array.isArray(users) || !users.every((user) =>
    isUserId(user?.id) && typeof user.email === "string" && user.email.trim() &&
    isHumanRole(user.role) && [0, 1].includes(user.active) &&
    ["name", "realname", "phone"].every((key) => user[key] == null || typeof user[key] === "string")
  )) throw new Error("Invalid Auth user directory");
  return users;
}
