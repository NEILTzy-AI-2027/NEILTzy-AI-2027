import { enforceRateLimit } from "../middleware/rate-limit.js";
const SESSION_DAYS = 7;
const APP_ORIGIN = "https://neiltzy-ai-2027.hafiiedwahyu.workers.dev";

function cookieValue(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  const item = cookie.split(";").map(part => part.trim()).find(part => part.startsWith(name + "="));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : "";
}
function oauthRedirect(origin, key, value) {
  const url = new URL("/", origin);
  url.hash = new URLSearchParams({ [key]: value }).toString();

  // Response.redirect() menghasilkan headers yang immutable di Workers.
  // Gunakan Response biasa agar callback dapat menambahkan Set-Cookie
  // dan Cache-Control sebelum respons dikirim.
  return new Response(null, {
    status: 302,
    headers: {
      Location: url.toString(),
      "Cache-Control": "no-store"
    }
  });
}

async function handleGithubOAuth(request, env) {
  const url = new URL(request.url);
  const callbackUrl = env.GITHUB_REDIRECT_URI || `${url.origin}/api/auth/github/callback`;
  const missingGithubConfig = [
    !env.GITHUB_CLIENT_ID ? "GITHUB_CLIENT_ID" : null,
    !env.GITHUB_CLIENT_SECRET ? "GITHUB_CLIENT_SECRET" : null
  ].filter(Boolean);
  if (missingGithubConfig.length) {
    return new Response(JSON.stringify({
      success: false,
      error: `Konfigurasi OAuth belum terbaca oleh Worker Production: ${missingGithubConfig.join(", ")}.`,
      missing: missingGithubConfig
    }), {
      status: 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      }
    });
  }
  if (url.pathname === "/api/auth/github" && request.method === "GET") {
    const state = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const authorize = new URL("https://github.com/login/oauth/authorize");
    authorize.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
    authorize.searchParams.set("redirect_uri", callbackUrl);
    authorize.searchParams.set("scope", "read:user user:email");
    authorize.searchParams.set("state", state);
    return new Response(null, { status: 302, headers: {
      Location: authorize.toString(),
      "Set-Cookie": `nt_github_state=${state}; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/github; Max-Age=600`,
      "Cache-Control": "no-store"
    }});
  }
  if (url.pathname === "/api/auth/github/callback" && request.method === "GET") {
    const state = url.searchParams.get("state") || "";
    const savedState = cookieValue(request, "nt_github_state");
    const clearCookie = "nt_github_state=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/github; Max-Age=0";
    const finishError = (message) => {
      const response = oauthRedirect(url.origin, "github_error", message);
      response.headers.append("Set-Cookie", clearCookie);
      response.headers.set("Cache-Control", "no-store");
      return response;
    };
    if (!state || !savedState || !safeEqual(state, savedState)) return finishError("Verifikasi GitHub tidak valid. Coba masuk lagi.");
    const code = url.searchParams.get("code");
    if (!code) return finishError("GitHub membatalkan proses masuk.");
    try {
      const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, redirect_uri: callbackUrl })
      });
      const tokenData = await tokenResponse.json();
      if (!tokenResponse.ok || !tokenData.access_token) return finishError("GitHub tidak memberikan akses. Periksa konfigurasi OAuth.");
      const headers = { Authorization: `Bearer ${tokenData.access_token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
      const profileResponse = await fetch("https://api.github.com/user", { headers });
      if (!profileResponse.ok) return finishError("Profil GitHub tidak dapat dibaca.");
      const profile = await profileResponse.json();
      const emailResponse = await fetch("https://api.github.com/user/emails", { headers });
      if (!emailResponse.ok) return finishError("Email GitHub tidak dapat diverifikasi.");
      const emails = await emailResponse.json();
      const verifiedEmail = Array.isArray(emails) ? (emails.find(item => item.primary && item.verified)?.email || emails.find(item => item.verified)?.email) : null;
      const email = normalizeEmail(verifiedEmail);
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return finishError("Akun GitHub harus memiliki email terverifikasi.");
      if (!env.DB) return finishError("Database autentikasi belum tersedia.");
      let user = await env.DB.prepare("SELECT id, name, email FROM users WHERE email = ?").bind(email).first();
      if (!user) {
        const id = crypto.randomUUID();
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const randomPassword = toHex(crypto.getRandomValues(new Uint8Array(32)));
        const passwordHash = await hashPassword(randomPassword, salt);
        const name = String(profile.name || profile.login || "GitHub User").trim().slice(0, 80);
        await env.DB.prepare("INSERT INTO users (id, name, email, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(id, name, email, passwordHash, toHex(salt), new Date().toISOString()).run();
        user = { id, name, email };
      }
      const session = await createSession(env, user);
      const response = oauthRedirect(url.origin, "github_token", session.token);
      response.headers.append("Set-Cookie", clearCookie);
      response.headers.set("Cache-Control", "no-store");
      return response;
    } catch (error) {
      console.error("GitHub OAuth error:", error);
      return finishError("Login GitHub gagal. Silakan coba lagi.");
    }
  }
  return json({ success: false, error: "Endpoint GitHub OAuth tidak ditemukan." }, 404);
}

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
function sessionCookie(token, maxAge = SESSION_DAYS * 86400) {
  return `nt_session=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}
function sessionResponse(data, status = 200) {
  const response = json(data, status);
  if (data && data.token) response.headers.append("Set-Cookie", sessionCookie(data.token));
  return response;
}
function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}
function toHex(bytes) {
  return Array.from(bytes).map(byte => byte.toString(16).padStart(2, "0")).join("");
}
async function hashPassword(password, salt) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 310000, hash: "SHA-256" }, key, 256);
  return toHex(new Uint8Array(bits));
}
async function hashToken(token) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return toHex(new Uint8Array(digest));
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
async function createSession(env, user) {
  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await hashToken(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.prepare(`
    INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).bind(crypto.randomUUID(), user.id, tokenHash, expiresAt, now.toISOString()).run();
  return { token, expiresAt, user: { id: user.id, name: user.name || "", email: user.email } };
}
async function verifyTurnstile(env, token, request) {
  if (!env.TURNSTILE_SECRET_KEY) return { ok: true, configured: false };
  if (!token) return { ok: false, configured: true };
  const form = new FormData();
  form.set("secret", env.TURNSTILE_SECRET_KEY);
  form.set("response", token);
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.set("remoteip", ip);
  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const result = await response.json().catch(() => null);
  return { ok: Boolean(response.ok && result && result.success), configured: true };
}


export async function verifySupabaseAccessToken(env, accessToken) {
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY ||
      typeof accessToken !== "string" || accessToken.length < 20 || accessToken.length > 8192) {
    return null;
  }
  const baseUrl = String(env.SUPABASE_URL).replace(/\/+$/, "");
  let response;
  try {
    response = await fetch(baseUrl + "/auth/v1/user", {
      method: "GET",
      headers: {
        apikey: env.SUPABASE_PUBLISHABLE_KEY,
        Authorization: "Bearer " + accessToken,
        Accept: "application/json"
      }
    });
  } catch (error) {
    console.error("Supabase identity request failed:", error);
    return null;
  }
  if (!response.ok) return null;
  const identity = await response.json().catch(() => null);
  const email = normalizeEmail(identity && identity.email);
  if (!identity || !identity.id ||
      !(identity.email_confirmed_at || identity.confirmed_at) ||
      !email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return null;
  }
  const identities = Array.isArray(identity.identities) ? identity.identities : [];
  const googleIdentity = identity.app_metadata?.provider === "google" ||
    identities.some(item => item && item.provider === "google");
  if (!googleIdentity) return null;
  const metadata = identity.user_metadata || {};
  const name = String(metadata.full_name || metadata.name || metadata.display_name || email.split("@")[0])
    .trim().slice(0, 80);
  return { id: String(identity.id), email, name };
}

export async function handleAuth(request, env) {
  const requestUrl = new URL(request.url);
  const rateLimitIp = request.headers.get("CF-Connecting-IP") || "unknown";
  const rateLimitResponse = await enforceRateLimit(
    env,
    "AUTH_RATE_LIMITER",
    "auth:" + rateLimitIp
  );
  if (rateLimitResponse) return rateLimitResponse;
  if (requestUrl.pathname === "/api/auth/github" || requestUrl.pathname === "/api/auth/github/callback") return handleGithubOAuth(request, env);
  if (request.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);
  try {
    const body = await request.json();
    const action = body.action;

    if (action === "config") {
      return json({
        success: true,
        appOrigin: APP_ORIGIN,
        turnstileSiteKey: env.TURNSTILE_SITE_KEY || null,
        providers: {
          google: Boolean(env.SUPABASE_URL && env.SUPABASE_PUBLISHABLE_KEY),
          github: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET)
        },
        supabaseUrl: env.SUPABASE_URL || null,
        supabasePublishableKey: env.SUPABASE_PUBLISHABLE_KEY || null
      });
    }

    if (action === "supabase_verify") {
      const identity = await verifySupabaseAccessToken(env, body.accessToken);
      if (!identity) return json({ success: false, error: "Identitas Google belum berhasil diverifikasi oleh Supabase Auth." }, 401);
      return json({ success: true, identity: { id: identity.id, email: identity.email, name: identity.name } });
    }

    if (!env.DB) return json({ success: false, error: "Database belum tersedia." }, 503);

    if (action === "supabase_exchange") {
      const identity = await verifySupabaseAccessToken(env, body.accessToken);
      if (!identity) return json({ success: false, error: "Identitas Supabase tidak valid atau email belum terverifikasi." }, 401);
      let user = await env.DB.prepare("SELECT id, name, email FROM users WHERE email = ?")
        .bind(identity.email).first();
      if (!user) {
        const id = crypto.randomUUID();
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const randomPassword = toHex(crypto.getRandomValues(new Uint8Array(32)));
        const passwordHash = await hashPassword(randomPassword, salt);
        await env.DB.prepare(
          "INSERT INTO users (id, name, email, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(id, identity.name, identity.email, passwordHash, toHex(salt), new Date().toISOString()).run();
        user = { id, name: identity.name, email: identity.email };
      }
      const session = await createSession(env, user);
      const developerEmails = String(env.DEVELOPER_EMAILS || "").split(",").map(normalizeEmail).filter(Boolean);
      const isDeveloper = developerEmails.includes(normalizeEmail(user.email));
      return sessionResponse({ success: true, ...session, isDeveloper, role: isDeveloper ? "developer" : "user" });
    }

    if (action === "logout") {
      const token = String(body.token || cookieValue(request, "nt_session") || "");
      if (!/^[a-f0-9]{64}$/i.test(token)) {
        return json({ success: false, error: "Token sesi tidak valid." }, 401);
      }
      const tokenHash = await hashToken(token);
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
      const response = json({ success: true, message: "Sesi berhasil diakhiri." });
      response.headers.append("Set-Cookie", sessionCookie("", 0));
      return response;
    }

    if (action === "session" || action === "heartbeat") {
      const token = String(body.token || cookieValue(request, "nt_session") || "");
      if (!/^[a-f0-9]{64}$/i.test(token)) return json({ success: false, error: "Sesi tidak valid." }, 401);
      const tokenHash = await hashToken(token);
      const now = new Date().toISOString();
      const user = await env.DB.prepare(`
        SELECT u.id, u.name, u.email, s.id AS session_id
        FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ? LIMIT 1
      `).bind(tokenHash, now).first();
      if (!user) return json({ success: false, error: "Sesi tidak valid atau sudah kedaluwarsa." }, 401);
      const sessionId = user.session_id;
      const publicUser = { id: user.id, name: user.name, email: user.email };
      await env.DB.prepare(`
        INSERT OR REPLACE INTO session_activity (session_id, last_seen_at)
        VALUES (?, ?)
      `).bind(sessionId, now).run();
      const developerEmails = String(env.DEVELOPER_EMAILS || "").split(",").map(normalizeEmail).filter(Boolean);
      const isDeveloper = developerEmails.includes(normalizeEmail(user.email));
      return json({
        success: true, status: "authenticated", online: true, lastSeenAt: now,
        user: publicUser, isDeveloper, role: isDeveloper ? "developer" : "user"
      });
    }

    if (action === "register") {
      const name = String(body.name || "").trim();
      const email = normalizeEmail(body.email);
      const password = body.password;
      if (!name || name.length > 80 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
          typeof password !== "string" || password.length < 12 || password.length > 128 ||
          !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
        return json({ success: false, error: "Nama, email, atau password tidak memenuhi persyaratan." }, 400);
      }
      const captcha = await verifyTurnstile(env, body.turnstileToken, request);
      if (!captcha.ok) return json({ success: false, error: "Verifikasi CAPTCHA gagal. Silakan coba lagi." }, 400);
      const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (existing) return json({ success: false, error: "Akun tidak dapat dibuat dengan data tersebut." }, 409);
      const id = crypto.randomUUID();
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const passwordHash = await hashPassword(password, salt);
      await env.DB.prepare(`
        INSERT INTO users (id, name, email, password_hash, password_salt, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(id, name, email, passwordHash, toHex(salt), new Date().toISOString()).run();
      const session = await createSession(env, { id, name, email });
      return sessionResponse({ success: true, message: "Registrasi berhasil.", ...session }, 201);
    }

    if (action === "login") {
      const email = normalizeEmail(body.email);
      const password = body.password;
      if (!email || typeof password !== "string" || password.length > 128) {
        return json({ success: false, error: "Email atau kata sandi salah." }, 401);
      }
      const user = await env.DB.prepare(`
        SELECT id, name, email, password_hash, password_salt FROM users WHERE email = ?
      `).bind(email).first();
      if (!user) return json({ success: false, error: "Email atau kata sandi salah." }, 401);
      const salt = new Uint8Array(user.password_salt.match(/.{2}/g).map(x => parseInt(x, 16)));
      const calculated = await hashPassword(password, salt);
      if (!safeEqual(calculated, user.password_hash)) return json({ success: false, error: "Email atau kata sandi salah." }, 401);
      const session = await createSession(env, user);
      return sessionResponse({ success: true, ...session });
    }

    return json({ success: false, error: "Aksi autentikasi tidak dikenal." }, 400);
  } catch (error) {
    console.error("Authentication error:", error);
    return json({ success: false, error: "Proses autentikasi gagal." }, 500);
  }
}
