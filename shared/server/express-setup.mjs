import { htmlEntries } from "./social-image.mjs";
import { parseSiteConfig } from "../common/site-config.js";
import fs from "fs";
import crypto from "crypto";

import {
  HUMAN_ROLES,
  authorizePrincipal,
  isHumanRole,
} from "../common/access-control.js";
import { createRemoteUserValidator, createRemoteDeviceValidator } from "./auth-client.mjs";
export { createRemoteUserValidator, createRemoteDeviceValidator };
export const VALID_ROLES = HUMAN_ROLES;

export { isEnvEnabled } from "../common/env-flags.js";

export function isSecureConnection(req) {
  return (req.headers["x-forwarded-proto"] || req.protocol) === "https";
}

export function formatCookieOpts(maxAge, isSecure) {
  return `Path=/; SameSite=Lax; Max-Age=${maxAge}${isSecure ? "; Secure" : ""}`;
}

export function ensureDataDir() {
  if (!fs.existsSync("./data")) {
    fs.mkdirSync("./data", { recursive: true });
  }
}

export function createJWT(payload, secret, expiresInSec = 7 * 24 * 3600) {
  const header = { alg: "HS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  // payload가 마지막이므로 명시된 iat/exp가 기본값을 이긴다(테스트의 발급 시각 백데이트용).
  // 디코드한 토큰을 통째로 spread해 넘기면 낡은 iat/exp가 그대로 실려 가므로 금지 —
  // 호출자는 항상 필요한 클레임만 명시적으로 구성한다.
  const body = { iat: now, exp: now + expiresInSec, ...payload };
  const headerB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
  const bodyB64 = Buffer.from(JSON.stringify(body)).toString("base64url");
  const data = `${headerB64}.${bodyB64}`;
  const signature = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  return `${data}.${signature}`;
}

export function verifyJWT(token, secret) {
  const [headerB64, payloadB64, signatureB64] = token.split(".");
  if (!headerB64 || !payloadB64 || !signatureB64) throw new Error("Invalid token");
  const header = JSON.parse(Buffer.from(headerB64, "base64url").toString());
  if (header.alg !== "HS256") throw new Error("Invalid algorithm");
  const data = `${headerB64}.${payloadB64}`;
  const expected = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  const expectedBuf = Buffer.from(expected);
  const actualBuf = Buffer.from(signatureB64);
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error("Invalid signature");
  }
  const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString());
  if (!payload.exp || Date.now() / 1000 > payload.exp) throw new Error("Expired");
  return payload;
}

// 시크릿 문자열 비교기 팩토리. SHA-256 해시 후 timingSafeEqual로 비교해 길이·내용
// 모두 타이밍 부채널 없이 검사한다. 시크릿 미설정 또는 문자열 아닌 입력은 항상 false.
export function createSecretChecker(secret) {
  const cachedHash = secret ? crypto.createHash("sha256").update(secret).digest() : null;
  return (value) => {
    if (!cachedHash || typeof value !== "string" || !value) return false;
    const valueHash = crypto.createHash("sha256").update(value).digest();
    // timingSafeEqual throws on length mismatch; with SHA-256 this is always
    // 32 bytes, but the explicit guard keeps the contract unambiguous.
    return valueHash.length === cachedHash.length && crypto.timingSafeEqual(cachedHash, valueHash);
  };
}

// 동시에 들어온 같은 사용자의 검증은 한 번만 수행하고 유효한 응답만 TTL 동안 캐시한다.
// 검증 실패는 요청을 거부하고 권한이 필요한 SSE 연결을 종료하도록 호출자에게 전파한다.
export function createCachedValidator(inner, ttlMs = 5000, maxEntries = 10000, keyFn = (value) => value) {
  const cache = new Map();
  const inflight = new Map();
  async function validate(value, context) {
    const key = keyFn(value);
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.result;
    if (inflight.has(key)) return inflight.get(key);
    // Wrap synchronous failures before installing the shared promise. An
    // invalidated or superseded request must not change its successor's cache.
    const request = (async () => inner(value, context))();
    inflight.set(key, request);
    try {
      const result = await request;
      if (result?.valid && inflight.get(key) === request) {
        if (cache.size >= maxEntries) {
          const now = Date.now();
          for (const [k, v] of cache) if (v.expires <= now) cache.delete(k);
          if (cache.size >= maxEntries) cache.delete(cache.keys().next().value);
        }
        cache.set(key, { result: { ...result }, expires: Date.now() + ttlMs });
      }
      return result;
    } finally {
      if (inflight.get(key) === request) inflight.delete(key);
    }
  }
  validate.invalidate = value => {
    if (value == null) {
      cache.clear();
      inflight.clear();
    } else {
      const key = keyFn(value);
      cache.delete(key);
      inflight.delete(key);
    }
  };
  return validate;
}

export function createApp(deps, authRoleFn) {
  const { express } = deps;
  ensureDataDir();

  // 보안 차단은 공격자가 요청 속도로 반복할 수 있으므로 원인별로 60초에 한 번만
  // 기록한다. 키는 고정되어 있어 공격자가 경로나 IP를 바꿔도 상태가 무한히
  // 늘지 않는다. 다음 기록에는 그동안 억눌린 횟수를 포함한다.
  const SECURITY_WARN_INTERVAL_MS = 60 * 1000;
  const securityWarnState = new Map();
  const securityNow = deps.securityWarnNow || Date.now;
  function warnSecurity(req, key, action, detail, target, fallbackMessage) {
    const now = securityNow();
    const state = securityWarnState.get(key);
    if (state && now - state.at < SECURITY_WARN_INTERVAL_MS) {
      state.suppressed += 1;
      return;
    }
    const auditDetail = state?.suppressed ? { ...detail, suppressed: state.suppressed } : detail;
    securityWarnState.set(key, { at: now, suppressed: 0 });
    if (deps.logger?.warn) deps.logger.warn(req, action, auditDetail, target);
    else console.warn(`${fallbackMessage}${state?.suppressed ? ` (suppressed ${state.suppressed})` : ""}`);
  }

  if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
    console.error("FATAL: JWT_SECRET must be set in production. Exiting.");
    process.exit(1);
  }

  // 내부 인증 정보가 없으면 서비스 간 요청을 보내지 않는다. 운영 환경에서는 부팅도 중단한다.
  if (!process.env.INTERNAL_SECRET) {
    if (process.env.NODE_ENV === "production") {
      console.error("FATAL: INTERNAL_SECRET must be set in production. Exiting.");
      process.exit(1);
    }
    console.warn("WARN: INTERNAL_SECRET is not set — inter-service calls and user revalidation will be rejected.");
  }

  // 배포의 사이트 설정. 설정하지 않은 값은 기본값을 쓰고, 잘못된 값이면 서비스를 띄우지 않는다.
  const site = deps.site || parseSiteConfig(process.env);

  const app = express();
  app.disable("x-powered-by");
  app.locals.site = site;

  // 정적 루트. 프로덕션은 항상 기본값 — override는 테스트 픽스처 격리용(dbPath와 동일 패턴).
  const staticRoot = deps.staticRoot || "./web/dist";

  // 0. 콘텐츠 해시 자산 공개 서빙. Vite가 낸 /assets/*는 파일명이 콘텐츠에 종속된
  // 불변 번들이라 인증·재검증보다 먼저 서빙해도 정보 노출이 없다 — 로그인한 브라우저의
  // 매 자산 요청이 auth 왕복(아래 3c)을 태우던 비용을 없앤다. index.html 등 나머지 정적
  // 파일은 기존대로 게이트 뒤(아래 5)에서 서빙한다. 미존재 자산은 fallthrough로 기존
  // 401/redirect 경로를 그대로 탄다.
  app.use("/assets", express.static(`${staticRoot}/assets`, {
    index: false,
    fallthrough: true,
    setHeaders: (res) => res.setHeader("Cache-Control", "public, max-age=31536000, immutable"),
  }));

  // 큰 본문은 선언된 경로에서만 받는다. 그 외 경로는 기존 100kb 한도를 유지해
  // 답변/메모 같은 빈번한 쓰기 경로의 파싱 부담을 늘리지 않는다.
  const defaultLimit = "100kb";
  const largeLimit = deps.jsonLimit;
  const largePaths = new Set(deps.jsonLimitPaths || []);
  const defaultJson = express.json({ limit: defaultLimit });
  if (largeLimit && largePaths.size) {
    const largeJson = express.json({ limit: largeLimit });
    app.use((req, res, next) => (largePaths.has(req.path) ? largeJson : defaultJson)(req, res, next));
  } else {
    app.use(largeLimit ? express.json({ limit: largeLimit }) : defaultJson);
  }
  app.use(express.urlencoded({ extended: true, limit: defaultLimit }));

  // 1. Cookie parsing (no external dependency)
  app.use((req, res, next) => {
    req.cookies = {};
    const ch = req.headers.cookie;
    if (ch) {
      ch.split(";").forEach((c) => {
        const [n, ...r] = c.split("=");
        if (n) {
          try { req.cookies[n.trim()] = decodeURIComponent(r.join("=").trim()); }
          catch { /* malformed percent-encoding */ }
        }
      });
    }
    next();
  });

  // 2. CSRF 심층방어: 모던 브라우저가 보내는 Sec-Fetch-Site 헤더가 cross-site인 쓰기
  // 요청을 차단한다. 1차 방어는 fsk_session 쿠키의 SameSite=Lax이고 이 검사는 두 번째
  // 계층. 헤더가 없는 요청(내부 서비스 호출, 구형 클라이언트)과
  // same-origin/same-site/none은 통과한다.
  const CSRF_SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
  app.use((req, res, next) => {
    if (CSRF_SAFE_METHODS.has(req.method)) return next();
    if (req.headers["sec-fetch-site"] === "cross-site") {
      const path = req.originalUrl || req.url;
      warnSecurity(req, "csrf_cross_site", "auth.csrf_rejected", {
        reason: "cross_site_write",
        method: req.method,
        path,
      }, path, `[csrf] blocked cross-site ${req.method} ${path} from ${req.headers["x-real-ip"] || req.ip}`);
      return res.status(403).send("cross-site 요청은 허용되지 않습니다.");
    }
    next();
  });

  // 3. Human/device principal extraction and authoritative revalidation.
  // 기본 검증기는 Auth를 호출한다. Auth 자체는 로컬 DB 검증기를 주입하고 테스트는
  // 모의 검증기를 주입한다. 실행 환경에 따라 재검증을 건너뛰는 분기는 두지 않는다.
  let validateUser = deps.validateUser || createRemoteUserValidator();
  let validateDevice = deps.validateDevice || createRemoteDeviceValidator();

  // 권한 변경 전파 지연을 5초로 제한한다. Auth의 로컬 검증기는 변경을 즉시 반영한다.
  const cacheTtl = deps.validateUserCacheTtl ?? 5000;
  if (cacheTtl > 0) validateUser = createCachedValidator(validateUser, cacheTtl);
  // Device revocation/re-pairing is an emergency control and must take effect
  // on the next request. Kiosk traffic is sparse enough that caching valid
  // device tokens is not worth a revocation window.
  const deviceCacheTtl = deps.validateDeviceCacheTtl ?? 0;
  if (deviceCacheTtl > 0) {
    validateDevice = createCachedValidator(
      validateDevice,
      deviceCacheTtl,
      10000,
      (token) => crypto.createHash("sha256").update(String(token)).digest("base64url"),
    );
  }

  // Pre-compute INTERNAL_SECRET hash (immutable for process lifetime)
  const internalSecret = process.env.INTERNAL_SECRET;
  const isInternalSecret = createSecretChecker(internalSecret);

  app.use(async (req, res, next) => {
    // Internal service-to-service auth
    const header = req.headers["x-internal-service"];
    if (internalSecret && header) {
      if (isInternalSecret(header)) {
        req.user = { kind: "internal", email: "internal", name: "Service", role: "admin", permissions: [] };
        return next();
      }
      // Caddy가 외부의 이 헤더를 벗기므로, 불일치는 시크릿 로테이션 실수(장애급 설정
      // 오류)거나 내부망 탐색이다. 헤더 값 자체는 시크릿 후보이므로 기록하지 않는다.
      const path = req.originalUrl || req.url;
      warnSecurity(req, "internal_secret_mismatch", "auth.internal_secret_rejected", {
        reason: "secret_mismatch",
        method: req.method,
        path,
      }, path, `[auth] internal-secret mismatch on ${req.method} ${path} from ${req.headers["x-real-ip"] || req.ip}`);
      return res.status(403).send("Forbidden");
    }
    const humanToken = req.cookies.fsk_session;
    const deviceToken = req.cookies.fsk_device;
    if (humanToken && deviceToken) {
      req.authAmbiguous = true;
      return next();
    }

    const secure = isSecureConnection(req);
    const appendCookies = (...cookies) => {
      const current = res.getHeader("Set-Cookie");
      res.setHeader("Set-Cookie", [...(Array.isArray(current) ? current : current ? [current] : []), ...cookies]);
    };

    if (humanToken && process.env.JWT_SECRET) {
      let tokenUser = null;
      try { tokenUser = verifyJWT(humanToken, process.env.JWT_SECRET); }
      catch { /* invalid token */ }

      if (tokenUser?.email) {
        let result;
        try {
          result = await validateUser(tokenUser.email, tokenUser);
        } catch (e) {
          result = { valid: false, transient: true, error: e.message || String(e) };
        }
        if (result?.transient) warnSecurity(req, "user", "auth.validate_user", {
          error: result.error || "Auth unavailable",
        }, tokenUser.email, `[auth] fail-close for ${tokenUser.email}: ${result.error || "Auth unavailable"}`);
        const role = result?.role ?? tokenUser.role;
        if (result?.valid && isHumanRole(role)) {
          const permissions = Array.isArray(result.permissions)
            ? result.permissions
            : Array.isArray(tokenUser.permissions) ? tokenUser.permissions : [];
          const accessRevision = Number(result.accessRevision ?? tokenUser.accessRevision) || 0;
          // The Google profile picture rides in the JWT only; Auth validated it at login.
          const picture = typeof tokenUser.picture === "string" ? tokenUser.picture : "";
          req.user = {
            kind: "human",
            id: result.id,
            email: tokenUser.email,
            name: tokenUser.name,
            realname: typeof result.realname === "string" ? result.realname : "",
            picture,
            role,
            permissions,
            accessRevision,
          };
          const age = Math.floor(Date.now() / 1000) - (tokenUser.iat || 0);
          if (age > 24 * 3600 || role !== tokenUser.role || accessRevision !== Number(tokenUser.accessRevision || 0)) {
            const jwt = createJWT({ email: req.user.email, name: req.user.name, picture, role, accessRevision }, process.env.JWT_SECRET);
            const cookieOpts = formatCookieOpts(7 * 24 * 3600, secure);
            const readable = encodeURIComponent(JSON.stringify({ name: req.user.name, picture, role, permissions, accessRevision }));
            appendCookies(`fsk_session=${jwt}; HttpOnly; ${cookieOpts}`, `fsk_user=${readable}; ${cookieOpts}`);
          }
        } else if (!result?.transient) {
          const cookieOpts = formatCookieOpts(0, secure);
          appendCookies(`fsk_session=; HttpOnly; ${cookieOpts}`, `fsk_user=; ${cookieOpts}`);
        }
      }
    } else if (deviceToken) {
      let result;
      try {
        result = await validateDevice(deviceToken);
      } catch (e) {
        result = { valid: false, transient: true, error: e.message || String(e) };
      }
      if (result?.transient) warnSecurity(req, "device", "auth.validate_device", {
        error: result.error || "Auth unavailable",
      }, null, "Auth validation failed");
      if (result?.valid && result.id && result.scope) {
        req.user = {
          kind: "device",
          id: result.id,
          email: `device:${result.id}`,
          name: result.name || `Device ${result.id}`,
          role: "device",
          scope: result.scope,
        };
        const maxAge = 400 * 24 * 3600;
        const opts = `Path=/; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
        appendCookies(`fsk_device=${encodeURIComponent(deviceToken)}; HttpOnly; ${opts}`);
      } else if (!result?.transient) {
        const opts = `Path=/; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
        appendCookies(`fsk_device=; HttpOnly; ${opts}`);
      }
    }

    next();
  });

  // 4. Auth middleware (when authRoleFn is provided)
  if (authRoleFn) {
    app.use((req, res, next) => {
      // Express 라우팅은 대소문자 무시 + 후행 슬래시 병합이라 `/API/users`·`/api/x/`가
      // 소문자·no-slash 핸들러에 매칭된다. 반면 authRoleFn 게이트는 req.path를 그대로
      // 비교하므로, 정규화하지 않으면 경로 변형으로 게이트를 우회할 수 있다(예: `/API/users`가
      // startsWith("/api/") 실패 → public으로 통과 후 핸들러 매칭). 라우터와 동일하게
      // 정규화한 경로를 게이트에 넘겨 우회를 차단한다. req.url/req.path 원본은 건드리지
      // 않으므로 라우팅·핸들러(대소문자 유지 파라미터 등)에는 영향이 없다.
      const gatePath = (req.path || "/").toLowerCase().replace(/\/+$/, "") || "/";
      const gateReq = gatePath === req.path ? req : new Proxy(req, {
        get(target, prop) {
          if (prop === "path") return gatePath;
          const v = Reflect.get(target, prop);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      let requirement = authRoleFn(gateReq);
      if (!requirement) return next(); // public
      // Small compatibility surface for service factories while their callers
      // migrate from role strings. Operational authorization is never numeric.
      if (typeof requirement === "string") {
        requirement = requirement === "admin"
          ? { humanRoles: ["admin"] }
          : requirement === "official"
            ? { humanRoles: ["official", "admin"] }
            : requirement === "student"
              ? { humanRoles: ["student"] }
              : { deny: true };
      }
      // Nested module apps see `/years/...` here even when Express mounted
      // them below `/competition/api/v1/...`. Include baseUrl so versioned API
      // routes keep API-style 401/403 responses instead of UI redirects.
      const basePath = String(req.baseUrl || "").toLowerCase().replace(/\/+$/, "");
      const isApi = gatePath.startsWith("/api/") || basePath.startsWith("/competition/api/");
      if (!req.user || req.authAmbiguous) {
        if (!isApi) return res.redirect(requirement.unauthenticatedRedirect || "/");
        return res.status(401).json({
          code: req.authAmbiguous ? "AMBIGUOUS_PRINCIPAL" : "AUTH_REQUIRED",
          message: "인증이 필요합니다.",
        });
      }
      if (!authorizePrincipal(req.user, requirement)) {
        if (!isApi) return res.redirect("/");
        return res.status(403).json({ code: "ACCESS_DENIED", message: "권한이 없습니다." });
      }
      next();
    });
  }

  // 5. Static files (after auth middleware)
  // Vite가 낸 해시 자산(/assets/*)은 파일명이 콘텐츠에 종속되므로 1년 immutable 캐시로
  // 매 페이지 로드의 재검증(304) 왕복을 없앤다. 그 외(index.html 등)는 no-cache라 재배포가
  // 즉시 반영된다.
  app.use(htmlEntries(staticRoot, site));
  app.use(express.static(staticRoot, {
    setHeaders: (res, filePath) => {
      if (/[\\/]assets[\\/]/.test(filePath)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  }));

  // 확정된 검증기를 노출한다. course의 SSE 주기 재검증처럼 미들웨어 밖에서 같은 판단을
  // 해야 하는 곳이 자체 HTTP 클라이언트를 다시 구현하면, 404-vs-non-ok 해석이 두 곳에
  // 생기고 그중 한쪽만 테스트로 덮인다.
  app.validateUser = validateUser;
  app.validateDevice = validateDevice;

  return app;
}

export function setupProcessHandlers(close) {
  process.on("exit", close);
  process.on("SIGHUP", () => process.exit(128 + 1));
  process.on("SIGINT", () => process.exit(128 + 2));
  process.on("SIGTERM", () => process.exit(128 + 15));
}

// 내부 서비스 호출만 허용하는 가드. createApp 미들웨어가 X-Internal-Service
// 헤더 검증에 성공하면 req.user = { kind: "internal", ... }로 설정한다.
// 허용 시 true, 아니면 403 응답 후 false를 반환한다.
export function requireInternalRequest(req, res) {
  if (req.user?.kind === "internal") return true;
  res.status(403).send("내부 서비스 호출만 허용됩니다.");
  return false;
}

export function createDbRun() {
  return function dbRun(fn) {
    try {
      return { success: true, result: fn() };
    } catch (e) {
      const code = e?.code;
      const internalError = e?.message || String(e);
      const failure = (kind, status, error) => ({ success: false, kind, code, status, error, internalError });
      if (code === "SQLITE_CONSTRAINT_PRIMARYKEY" || code === "SQLITE_CONSTRAINT_UNIQUE") {
        return failure("duplicate", 400, code === "SQLITE_CONSTRAINT_PRIMARYKEY"
          ? "이미 존재하는 항목입니다." : "UNIQUE 제약 조건 위반입니다.");
      }
      if (e?.status && e.message && !String(code).startsWith("SQLITE_")) {
        return failure("application", e.status, e.message);
      }
      // Only the route knows the action, target and public response. The logger
      // handles storage failures itself, so a DB error must not be logged twice.
      const kind = code === "SQLITE_CONSTRAINT_FOREIGNKEY" ? "foreign_key"
        : code === "SQLITE_CONSTRAINT_CHECK" ? "check"
          : /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code) ? "transient" : "database";
      return failure(kind, 500, "서버 오류가 발생했습니다.");
    }
  };
}
