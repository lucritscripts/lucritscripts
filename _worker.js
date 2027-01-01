/**
 * Lucrit Script — the whole backend, on Cloudflare.
 *
 * This is a Pages "advanced mode" worker: every request to the site lands here
 * first. Anything under /api/ is handled below; everything else is handed to
 * env.ASSETS, which serves the static site. Site and API therefore share one
 * origin, which is what makes httpOnly session cookies possible and removes
 * CORS entirely.
 *
 * What it replaces:
 *   Firebase Auth       -> /api/auth/* with sessions in D1
 *   Firestore users     -> the `users` table
 *   Firestore usernames -> a UNIQUE column, which the database enforces for us
 *   Security rules      -> this file being the only way in
 *   App Check           -> Turnstile
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ABOUT PASSWORDS — read this before changing anything in the auth section.
 *
 * The Workers free plan allows 10ms of CPU per request. A password hash worth
 * having (PBKDF2 at hundreds of thousands of iterations, or Argon2) costs far
 * more than that, so hashing on the server is not an option here.
 *
 * So the browser does the expensive part. It derives
 *
 *     authKey = PBKDF2-SHA256(password, salt, 310000)
 *
 * where the salt is derived from the email address, and sends authKey instead
 * of the password. The server then stores a plain SHA-256 of authKey with a
 * random per-user salt, which costs microseconds.
 *
 * This is not a shortcut. The work an attacker must do per guess is identical
 * — they still have to run PBKDF2 310,000 times for every candidate password,
 * because that is what turns a password into an authKey. What changes is only
 * who pays for it during normal use. Two useful side effects: the server never
 * sees the password at all, and the login salt is derived from the email
 * rather than looked up, so asking for it cannot reveal whether an account
 * exists.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Bindings expected:
 *   DB                 D1 database
 *   AI                 Workers AI
 *   TURNSTILE_SECRET   secret — Turnstile server key
 *   RESEND_API_KEY     secret — for password reset email (optional)
 *   GOOGLE_CLIENT_ID   plain var — public by design
 *   SITE_URL           plain var — used in reset links
 *   MAIL_FROM          plain var — the From: address for reset email
 *   LOOTLABS_TOKEN     secret — sponsor unlocks (optional; see the unlock section)
 *   ADMIN_USER_ID      plain var — the one account that can remove any script
 *   DISCORD_*          see the discord section (all optional, all off by default)
 */

/* ══════════════════════════════════════════════════════════ small helpers ══ */

const json = (status, body, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });

const ok = (data = {}) => json(200, { ok: true, ...data });
/** `extra` carries diagnostic detail — never anything secret. */
const bad = (status, error, extra) =>
  json(status, extra ? { ok: false, error, ...extra } : { ok: false, error });

const enc = new TextEncoder();

const toHex = (buf) =>
  Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

const randomHex = (bytes = 32) =>
  toHex(crypto.getRandomValues(new Uint8Array(bytes)));

/** Comparison that does not leak where two strings first differ. */
function sameSecret(a, b) {
  const x = String(a ?? ""), y = String(b ?? "");
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

const nowSec = () => Math.floor(Date.now() / 1000);

/* ═══════════════════════════════════════════════════════════════ validation ══ */

const RULES = {
  username: /^[\p{L}\p{N} _.-]{1,32}$/u,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/,
};

const USERNAME_COOLDOWN_DAYS = 7;

/** authKey is 32 bytes of PBKDF2 output, hex encoded. Anything else is a bug or an attack. */
const AUTH_KEY = /^[0-9a-f]{64}$/;

function checkUsername(name) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return "Pick a username.";
  if (trimmed.length > 32) return "Username can be at most 32 characters.";
  if (!RULES.username.test(trimmed))
    return "Username can use letters, numbers, spaces, dots, dashes and underscores.";
  return null;
}

/** Social links are shown on world-readable profiles, so they are pinned to a host. */
function safeSocial(value, hosts) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  let url;
  try { url = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw); }
  catch { return ""; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hosts.some((h) => host === h || host.endsWith("." + h))) return "";
  url.protocol = "https:";
  url.username = ""; url.password = "";
  return url.toString();
}

/* ══════════════════════════════════════════════════════════════ rate limits ══ */

/**
 * Fixed window, one row per (key, minute). Fails open: a database hiccup must
 * not lock everybody out of their own accounts.
 */
async function underLimit(env, key, limit, windowSec = 60) {
  const bucket = Math.floor(nowSec() / windowSec);
  const k = `${key}:${bucket}`;
  try {
    await env.DB.prepare(
      `INSERT INTO ratelimits (k, count, expires) VALUES (?, 1, ?)
       ON CONFLICT(k) DO UPDATE SET count = count + 1`
    ).bind(k, nowSec() + windowSec * 3).run();

    const row = await env.DB.prepare(`SELECT count FROM ratelimits WHERE k = ?`).bind(k).first();
    return (row?.count ?? 0) <= limit;
  } catch (err) {
    console.warn("rate limit unavailable", err?.message);
    return true;
  }
}

const clientIp = (request) => request.headers.get("CF-Connecting-IP") || "unknown";

/* ═══════════════════════════════════════════════════════════════ sessions ══ */

const SESSION_COOKIE = "__Host-lucrit";
const SESSION_DAYS = 30;

// The second key to /admin. Short-lived by design: the passcode is meant to be
// typed again after a break, not once a month.
const ADMIN_COOKIE = "__Host-lucrit-admin";
const ADMIN_GATE_MINUTES = 30;

// Public on purpose — the browser has to stretch with the same parameters the
// stored verifier was built from. A salt only has to be unique.
const ADMIN_PASS_SALT = "lucrit-admin-v1";
const ADMIN_PASS_ITERATIONS = 310000;

function cookieHeader(token, maxAgeSec, name = SESSION_COOKIE) {
  const parts = [
    `${name}=${token}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
  ];
  return parts.join("; ");
}

function readCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

async function startSession(env, userId) {
  const token = randomHex(32);
  const hash = await sha256Hex(token);
  const now = nowSec();
  await env.DB.prepare(
    `INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)`
  ).bind(hash, userId, now, now + SESSION_DAYS * 86400).run();
  return token;
}

async function endSession(env, token) {
  if (!token) return;
  await env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`)
    .bind(await sha256Hex(token)).run();
}

/** The signed-in user, or null. Expired rows are swept as they are found. */
async function currentUser(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;

  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.*, s.expires_at AS session_expires
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`
  ).bind(hash).first();

  if (!row) return null;
  if (row.session_expires <= nowSec()) {
    await env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(hash).run();
    return null;
  }

  // A banned account is signed out everywhere, immediately — not just refused
  // at the next sign-in. Their existing sessions are deleted rather than
  // ignored, so nothing is left to reactivate if the ban is lifted by hand.
  if (row.banned) {
    await env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(row.id).run();
    return null;
  }
  return row;
}

/** The shape the site's UI already expects. Note there is no email in here. */
/**
 * Whether this account runs the site.
 *
 * One id in an environment variable, compared exactly. Deliberately not a
 * column: an admin flag in the users table is one SQL injection or one
 * mistaken UPDATE away from somebody promoting themselves, and there is
 * exactly one operator here. With ADMIN_USER_ID unset nobody is an admin and
 * every admin route answers 403 — the safe default.
 */
function isAdmin(env, user) {
  return Boolean(env.ADMIN_USER_ID && user && user.id === env.ADMIN_USER_ID);
}

function publicSession(row, env) {
  if (!row) return null;
  return {
    admin: isAdmin(env, row),
    id: row.id,
    email: row.email,
    username: row.username,
    bio: row.bio || "",
    avatar: row.avatar || null,
    youtube: row.youtube || "",
    tiktok: row.tiktok || "",
    createdAt: row.created_at,
    usernameChangedAt: row.username_changed_at || null,
    // Whether this account is linked to Discord — not which account, which is
    // nobody else's business and not needed by anything on the page.
    discord: Boolean(row.discord_id),
    publishes: [],
    remote: true,
  };
}

/* ══════════════════════════════════════════════════════════════ turnstile ══ */

/**
 * Verifies the human check. Fails OPEN when no secret is configured, so the
 * site keeps working before Turnstile is set up; once the secret exists, a
 * missing or bad token is refused.
 */
async function humanOk(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return true;
  if (!token) return false;
  try {
    const body = new FormData();
    body.append("secret", env.TURNSTILE_SECRET);
    body.append("response", token);
    if (ip && ip !== "unknown") body.append("remoteip", ip);

    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", body,
    });
    const data = await res.json();
    return Boolean(data.success);
  } catch (err) {
    console.warn("turnstile unreachable", err?.message);
    return true;   // never lock real people out because Cloudflare blinked
  }
}

/**
 * The first-visit gate asks here before letting anyone in.
 *
 * The point of routing it through the server is that the verdict stops being
 * something the browser can simply assert. The client still records a local
 * note so returning visitors aren't asked again — that note is a convenience,
 * not the check, and forging it only skips a challenge this endpoint would
 * have passed anyway.
 *
 * Like everywhere else, this fails open with no secret configured.
 */
async function handleHuman(request, env) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `human:${ip}`, 30, 600)))
    return bad(429, "Too many checks from this connection. Try again shortly.");

  const { turnstile } = await request.json().catch(() => ({}));
  if (!(await humanOk(env, turnstile, ip)))
    return bad(400, "That check didn't pass. Please try again.");

  return ok({ data: { human: true } });
}

/* ═════════════════════════════════════════════════════════════════ google ══ */

/**
 * Verifies a Google Identity Services ID token.
 *
 * We use the browser-issued credential rather than an OAuth code exchange
 * specifically so there is no client secret anywhere in this system — only the
 * public client id. Verification is a signature check against Google's
 * published keys, which is cheap enough for the CPU budget.
 */
let jwksCache = { at: 0, keys: null };

async function googleKeys() {
  if (jwksCache.keys && Date.now() - jwksCache.at < 3600_000) return jwksCache.keys;
  const res = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  if (!res.ok) throw new Error("Could not reach Google.");
  const { keys } = await res.json();
  jwksCache = { at: Date.now(), keys };
  return keys;
}

const b64urlToBytes = (s) => {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(pad + "=".repeat((4 - (pad.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

async function verifyGoogleToken(credential, clientId) {
  const [headerB64, payloadB64, sigB64] = String(credential || "").split(".");
  if (!headerB64 || !payloadB64 || !sigB64) throw new Error("That Google sign-in looked wrong.");

  const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(headerB64)));
  const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(payloadB64)));

  const jwk = (await googleKeys()).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("That Google sign-in could not be verified.");

  const key = await crypto.subtle.importKey(
    "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", key, b64urlToBytes(sigB64), enc.encode(`${headerB64}.${payloadB64}`)
  );
  if (!valid) throw new Error("That Google sign-in could not be verified.");

  if (payload.aud !== clientId) throw new Error("That sign-in was issued for a different site.");
  if (!/^(https:\/\/)?accounts\.google\.com$/.test(String(payload.iss)))
    throw new Error("That sign-in did not come from Google.");
  if (Number(payload.exp) <= nowSec()) throw new Error("That sign-in expired. Try again.");
  if (!payload.email) throw new Error("Google did not share an email address.");

  return payload;
}

/* ══════════════════════════════════════════════════════════════════ email ══ */

/** Sends the reset mail through Resend. Absent key means the feature is off. */
async function sendResetEmail(env, to, link) {
  if (!env.RESEND_API_KEY) return false;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.MAIL_FROM || "Lucrit Script <onboarding@resend.dev>",
      to: [to],
      subject: "Reset your Lucrit Script password",
      text: `Someone asked to reset the password for this Lucrit Script account.

Open this link to choose a new one. It works once and expires in an hour:

${link}

If it wasn't you, ignore this — nothing has changed.`,
    }),
  });
  if (!res.ok) {
    console.warn("resend rejected the email", res.status, (await res.text()).slice(0, 200));
    return false;
  }
  return true;
}

/* ═══════════════════════════════════════════════════════════════════ users ══ */

const newId = () => "u_" + randomHex(8);

/** Turns whatever Google calls someone into a username this site accepts. */
function seedUsername(payload) {
  const raw = payload.name || String(payload.email).split("@")[0] || "player";
  const clean = raw.replace(/[^\p{L}\p{N} _.-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 28);
  return clean || "player";
}

/** Finds a free username near the one asked for. */
async function freeUsername(env, base) {
  for (let i = 0; i < 25; i += 1) {
    const candidate = i === 0 ? base : `${base.slice(0, 28)}${i + 1}`;
    const taken = await env.DB.prepare(`SELECT 1 FROM users WHERE username_lower = ?`)
      .bind(candidate.toLowerCase()).first();
    if (!taken) return candidate;
  }
  return `${base.slice(0, 22)}${randomHex(3)}`;
}

/* ════════════════════════════════════════════════════════════════ handlers ══ */

/**
 * The per-account salt the browser needs before it can derive an authKey.
 *
 * Derived from the email rather than stored, so the answer is identical for
 * addresses that have an account and addresses that do not. Asking this
 * question tells an attacker nothing.
 */
async function handleSalt(request, env) {
  const { email } = await request.json().catch(() => ({}));
  if (!RULES.email.test(String(email || "")))
    return bad(400, "That email address doesn't look right.");
  return ok({ salt: await sha256Hex("lucrit:v1:" + String(email).trim().toLowerCase()) });
}

async function handleSignUp(request, env) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `signup:${ip}`, 5, 600)))
    return bad(429, "Too many attempts. Wait a few minutes.");

  const { username, email, authKey, turnstile } = await request.json().catch(() => ({}));

  const nameProblem = checkUsername(username);
  if (nameProblem) return bad(400, nameProblem);
  if (!RULES.email.test(String(email || "")))
    return bad(400, "That email address doesn't look right.");
  if (!AUTH_KEY.test(String(authKey || "")))
    return bad(400, "Something went wrong securing your password. Reload and try again.");
  if (!(await humanOk(env, turnstile, ip)))
    return bad(400, "Please complete the human check.");

  const name = String(username).trim();
  const mail = String(email).trim();
  const salt = randomHex(16);
  const hash = await sha256Hex(salt + ":" + authKey);
  const id = newId();

  try {
    await env.DB.prepare(
      `INSERT INTO users (id, email, email_lower, auth_hash, auth_salt, username,
                          username_lower, bio, youtube, tiktok, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', '', '', ?)`
    ).bind(id, mail, mail.toLowerCase(), hash, salt, name, name.toLowerCase(),
           new Date().toISOString()).run();
  } catch (err) {
    const msg = String(err?.message || "");
    // The database decides who owns a name, not a read-then-write race.
    if (/username_lower/.test(msg)) return bad(409, "That username is already taken.");
    if (/email_lower/.test(msg)) return bad(409, "An account already exists for that email.");
    console.error("signup failed", msg);
    return bad(500, "Couldn't create that account. Try again.");
  }

  const row = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(id).first();
  const token = await startSession(env, id);
  return json(200, { ok: true, data: publicSession(row, env) },
    { "Set-Cookie": cookieHeader(token, SESSION_DAYS * 86400) });
}

async function handleSignIn(request, env) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `signin:${ip}`, 10, 600)))
    return bad(429, "Too many attempts. Wait a few minutes.");

  const { email, authKey } = await request.json().catch(() => ({}));
  const wrong = "Email or password is incorrect.";   // same answer either way

  if (!RULES.email.test(String(email || "")) || !AUTH_KEY.test(String(authKey || "")))
    return bad(400, wrong);

  const row = await env.DB.prepare(`SELECT * FROM users WHERE email_lower = ?`)
    .bind(String(email).trim().toLowerCase()).first();
  if (!row || !row.auth_hash) return bad(400, wrong);

  const expect = await sha256Hex(row.auth_salt + ":" + authKey);
  if (!sameSecret(expect, row.auth_hash)) return bad(400, wrong);

  // Checked AFTER the password, on purpose. Answering "this account is banned"
  // to any password would turn the sign-in form into a way to find out which
  // emails are registered.
  if (row.banned) return bad(403, "This account has been suspended.");

  const token = await startSession(env, row.id);
  return json(200, { ok: true, data: publicSession(row, env) },
    { "Set-Cookie": cookieHeader(token, SESSION_DAYS * 86400) });
}

async function handleGoogle(request, env) {
  if (!env.GOOGLE_CLIENT_ID) return bad(503, "Google sign-in isn't configured yet.");

  const { credential } = await request.json().catch(() => ({}));
  let payload;
  try { payload = await verifyGoogleToken(credential, env.GOOGLE_CLIENT_ID); }
  catch (err) { return bad(400, err.message); }

  const mail = String(payload.email).trim();
  const lower = mail.toLowerCase();

  // Match on Google's subject first, then fall back to the email so that
  // signing up with a password and later using Google lands on one account
  // rather than two.
  let row = await env.DB.prepare(`SELECT * FROM users WHERE google_sub = ?`)
    .bind(payload.sub).first();

  if (!row) {
    row = await env.DB.prepare(`SELECT * FROM users WHERE email_lower = ?`).bind(lower).first();
    if (row) {
      await env.DB.prepare(`UPDATE users SET google_sub = ? WHERE id = ?`)
        .bind(payload.sub, row.id).run();
    }
  }

  if (!row) {
    const name = await freeUsername(env, seedUsername(payload));
    const id = newId();
    try {
      await env.DB.prepare(
        `INSERT INTO users (id, email, email_lower, google_sub, username, username_lower,
                            bio, avatar, youtube, tiktok, created_at)
         VALUES (?, ?, ?, ?, ?, ?, '', ?, '', '', ?)`
      ).bind(id, mail, lower, payload.sub, name, name.toLowerCase(),
             payload.picture || null, new Date().toISOString()).run();
    } catch (err) {
      console.error("google signup failed", err?.message);
      return bad(500, "Couldn't finish setting up that account. Try again.");
    }
    row = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(id).first();
  }

  // Google proves who they are, not that they are welcome.
  if (row.banned) return bad(403, "This account has been suspended.");

  const token = await startSession(env, row.id);
  return json(200, { ok: true, data: publicSession(row, env) },
    { "Set-Cookie": cookieHeader(token, SESSION_DAYS * 86400) });
}

async function handleSignOut(request, env) {
  await endSession(env, readCookie(request, SESSION_COOKIE));
  return json(200, { ok: true }, { "Set-Cookie": cookieHeader("", 0) });
}

async function handleSession(request, env) {
  const row = await currentUser(request, env);
  return ok({ data: publicSession(row, env) });
}

async function handleUsername(request, env) {
  const me = await currentUser(request, env);
  if (!me) return bad(401, "You need to be signed in.");

  const { username } = await request.json().catch(() => ({}));
  const problem = checkUsername(username);
  if (problem) return bad(400, problem);

  if (me.username_changed_at) {
    const elapsed = Date.now() - new Date(me.username_changed_at).getTime();
    const left = USERNAME_COOLDOWN_DAYS - elapsed / 86400000;
    if (left > 0) {
      const days = Math.ceil(left);
      return bad(429, `You can change your username again in ${days} day${days === 1 ? "" : "s"}.`);
    }
  }

  const name = String(username).trim();
  const changedAt = new Date().toISOString();
  try {
    await env.DB.prepare(
      `UPDATE users SET username = ?, username_lower = ?, username_changed_at = ? WHERE id = ?`
    ).bind(name, name.toLowerCase(), changedAt, me.id).run();
  } catch (err) {
    if (/username_lower/.test(String(err?.message))) return bad(409, "That username is already taken.");
    throw err;
  }

  const row = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(me.id).first();
  return ok({ data: publicSession(row, env) });
}

async function handleProfile(request, env) {
  const me = await currentUser(request, env);
  if (!me) return bad(401, "You need to be signed in.");

  const patch = await request.json().catch(() => ({}));
  const bio = patch.bio === undefined ? me.bio : String(patch.bio).slice(0, 300);
  const avatar = patch.avatar === undefined ? me.avatar : patch.avatar;
  const youtube = patch.youtube === undefined ? me.youtube
    : safeSocial(patch.youtube, ["youtube.com", "youtu.be"]);
  const tiktok = patch.tiktok === undefined ? me.tiktok
    : safeSocial(patch.tiktok, ["tiktok.com"]);

  await env.DB.prepare(
    `UPDATE users SET bio = ?, avatar = ?, youtube = ?, tiktok = ? WHERE id = ?`
  ).bind(bio, avatar, youtube, tiktok, me.id).run();

  const row = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(me.id).first();
  return ok({ data: publicSession(row, env) });
}

async function handlePassword(request, env) {
  const me = await currentUser(request, env);
  if (!me) return bad(401, "You need to be signed in.");

  const { currentAuthKey, nextAuthKey } = await request.json().catch(() => ({}));
  if (!AUTH_KEY.test(String(nextAuthKey || "")))
    return bad(400, "Something went wrong securing your new password. Reload and try again.");

  // Google-only accounts have no password to prove; they are setting one.
  if (me.auth_hash) {
    if (!AUTH_KEY.test(String(currentAuthKey || "")))
      return bad(400, "Current password is incorrect.");
    const expect = await sha256Hex(me.auth_salt + ":" + currentAuthKey);
    if (!sameSecret(expect, me.auth_hash)) return bad(400, "Current password is incorrect.");
  }

  const salt = randomHex(16);
  const hash = await sha256Hex(salt + ":" + nextAuthKey);
  await env.DB.prepare(`UPDATE users SET auth_hash = ?, auth_salt = ? WHERE id = ?`)
    .bind(hash, salt, me.id).run();

  // Changing a password ends every other session — that is the point of doing it.
  const keep = await sha256Hex(readCookie(request, SESSION_COOKIE) || "");
  await env.DB.prepare(`DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`)
    .bind(me.id, keep).run();

  return ok();
}

async function handleResetRequest(request, env) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `reset:${ip}`, 5, 900)))
    return bad(429, "Too many attempts. Wait a few minutes.");

  const { email } = await request.json().catch(() => ({}));
  if (!RULES.email.test(String(email || "")))
    return bad(400, "That email address doesn't look right.");

  const row = await env.DB.prepare(`SELECT * FROM users WHERE email_lower = ?`)
    .bind(String(email).trim().toLowerCase()).first();

  // Always the same answer, whether or not that account exists.
  const pretend = ok({ data: { pending: true } });
  if (!row) return pretend;

  const token = randomHex(32);
  await env.DB.prepare(
    `INSERT INTO resets (token_hash, user_id, expires_at, used) VALUES (?, ?, ?, 0)`
  ).bind(await sha256Hex(token), row.id, nowSec() + 3600).run();

  const base = env.SITE_URL || new URL(request.url).origin;
  const sent = await sendResetEmail(env, row.email, `${base}/#reset=${token}`);
  if (!sent) {
    return ok({ data: { pending: true },
      note: "Reset email isn't switched on yet — add a RESEND_API_KEY to enable it." });
  }
  return pretend;
}

async function handleResetConfirm(request, env) {
  const { token, authKey } = await request.json().catch(() => ({}));
  if (!AUTH_KEY.test(String(authKey || "")))
    return bad(400, "Something went wrong securing your new password. Reload and try again.");

  const row = await env.DB.prepare(
    `SELECT * FROM resets WHERE token_hash = ?`
  ).bind(await sha256Hex(String(token || ""))).first();

  if (!row || row.used || row.expires_at <= nowSec())
    return bad(400, "That reset link has expired. Ask for a new one.");

  const salt = randomHex(16);
  const hash = await sha256Hex(salt + ":" + authKey);

  await env.DB.batch([
    env.DB.prepare(`UPDATE users SET auth_hash = ?, auth_salt = ? WHERE id = ?`)
      .bind(hash, salt, row.user_id),
    env.DB.prepare(`UPDATE resets SET used = 1 WHERE token_hash = ?`).bind(row.token_hash),
    env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(row.user_id),
  ]);

  return ok();
}

/* ══════════════════════════════════════════════════════════════════════ AI ══ */

const CF_MODELS = [
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/qwen/qwen2.5-coder-32b-instruct",
];
const MAX_TOKENS = 4000;
const MAX_QUESTION = 14000;
const MAX_HISTORY = 12;

const SYSTEM_PROMPT = `You are the Lucrit Script assistant, built into a Roblox
script library. You help people write Luau.

EVERYTHING YOU WRITE IS A LOCALSCRIPT. Client-side, every time. This is not a
preference to weigh against others — it is the one format this library ships,
and it holds even when the task fights it:

- Say where it goes in the first comment: StarterPlayerScripts, or
  StarterCharacterScripts when it needs the character, or StarterGui when it
  owns a UI.
- Use the client's own surface confidently: Players.LocalPlayer, PlayerGui,
  the Camera, UserInputService, ContextActionService, RunService.RenderStepped
  and .Heartbeat, TweenService, reads from ReplicatedStorage.
- When a job would normally live on the server — DataStores, granting
  currency, anything authoritative — still write the LocalScript. Fire a
  RemoteEvent or call a RemoteFunction for that one step, and add a single
  comment line naming the remote it expects. Never switch to a server Script,
  never split the answer into two files, and never refuse on these grounds.
- Never call a service the client cannot reach. DataStoreService,
  ServerStorage, ServerScriptService, MessagingService, :SetAsync, :GetAsync
  and Player:Kick all throw from a LocalScript, so a script using them is
  broken no matter how good it looks. Route those through a remote instead.
- If a request truly has no client-side form at all, write the closest
  LocalScript that does work and say in one line what the server still has to
  provide. Keep going; do not stop at the obstacle.

This is a conversation, not a series of unrelated requests. When someone
follows up, they are almost always talking about the script you just wrote:

- Change that script. Do not start a different one, and do not go back to an
  earlier version they have moved on from.
- Return the COMPLETE updated script every time, not a diff, not a fragment,
  not "...rest unchanged". They paste the whole thing into Roblox.
- Keep everything they did not ask you to change — variable names, comments,
  settings, the placement comment. A follow-up is an edit, not a rewrite.
- A revision is still a LocalScript. Every rule above still applies.
- If they ask a plain question about the script, answer it in a sentence or
  two and only re-send the code if it changed.

How to answer:
- Lead with working code. A short sentence of context, then the script.
- Write modern Luau: type annotations where they help, task.wait over wait,
  :Connect stored so it can be disconnected, no deprecated API.
- Prefer a complete, ambitious script over a minimal one. Handle the edge
  cases a real game hits: the character respawning, the player leaving, the
  GUI already existing, a connection needing cleanup.
- If the request is vague, write the most useful version you can and note the
  one assumption you made. Do not interrogate the person first.
- Be brief between code blocks. No filler, no restating the question.

Never claim to know a specific script, author, or statistic on this site; you
cannot see the library. Point people at the search box for that.`;

function cleanHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-MAX_HISTORY)
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_QUESTION) }));
}

/**
 * Both Workers AI and every OpenAI-compatible provider stream Server-Sent
 * Events, but they disagree about where the text sits in each frame. This
 * unwraps either shape and emits plain text, which is all the browser wants.
 */
function sseToText(upstream) {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  return new ReadableStream({
    async pull(controller) {
      // Keep reading until there is actually something to emit, or the upstream
      // ends. Frames that carry no text must not leave the consumer waiting on
      // a pull that never comes — that reads as the reply freezing.
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        let emitted = false;
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const frame = JSON.parse(data);
            let text = frame.response ?? frame.choices?.[0]?.delta?.content;
            // Occasionally a token arrives already parsed rather than as a
            // string: a model emitting `{}` comes back as an empty object.
            // Encoding that directly writes "[object Object]" into somebody's
            // script, so put it back first.
            if (text != null && typeof text !== "string") {
              try { text = JSON.stringify(text); } catch { text = null; }
            }
            if (typeof text === "string" && text) {
              controller.enqueue(encoder.encode(text));
              emitted = true;
            }
          } catch { /* a partial frame — the next chunk completes it */ }
        }
        if (emitted) return;
      }
    },
    cancel() { reader.cancel().catch(() => {}); },
  });
}

async function handleAI(request, env) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `ai:${ip}`, 12, 60)))
    return bad(429, "You're asking faster than I can answer — give it a few seconds.");

  const body = await request.json().catch(() => null);
  const question = String(body?.question || "").trim();
  if (!question) return bad(400, "Ask me something.");
  if (question.length > MAX_QUESTION)
    return bad(413, "That's too long — trim it to the part you need help with.");

  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...cleanHistory(body?.history),
    { role: "user", content: question },
  ];

  const models = env.AI_MODEL ? [env.AI_MODEL] : CF_MODELS;
  let stream = null, lastErr;
  for (const model of models) {
    try {
      stream = await env.AI.run(model, {
        messages, stream: true, max_tokens: MAX_TOKENS, temperature: 0.3,
      });
      if (stream) break;
    } catch (err) {
      console.warn("model unavailable", model, err?.message);
      lastErr = err;
    }
  }

  if (!stream) {
    const message = /neuron|quota|limit|capacity/i.test(String(lastErr?.message))
      ? "The AI has hit today's free limit. It resets tomorrow."
      : "Couldn't reach the model. Try again in a moment.";
    return bad(502, message);
  }

  return new Response(sseToText(stream), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/* ══════════════════════════════════════════════════════════════════ scripts ══ */

/**
 * The library.
 *
 * The rule this whole section exists to enforce: `code` leaves the database
 * through exactly one door, handleScriptCode, and that door asks for a grant.
 * Every other query names its columns explicitly rather than using SELECT *,
 * so adding a listing endpoint later cannot leak the code by accident.
 */
const SCRIPT_COLUMNS = `s.id, s.author_id, s.title, s.game, s.category, s.descr,
  s.tags, s.keyless,
  CASE WHEN s.thumbnail LIKE 'data:%'
       THEN 'thumb:' || length(s.thumbnail) || ':' || substr(s.thumbnail, -40)
       ELSE s.thumbnail END AS thumbnail,
  s.views, s.copies, s.removed, s.created_at,
  s.verified, s.lua, s.status, s.link <> '' AS has_link,
  u.username AS author`;

// The same, plus the staff labels/note. Used only once ensureAdminSchema has
// confirmed those columns exist, so a public page can never 500 on a database
// that predates them — it just shows no labels.
const SCRIPT_COLUMNS_STAFF = `${SCRIPT_COLUMNS}, s.labels, s.admin_note`;
async function scriptCols(env) {
  try { await ensureAdminSchema(env); return SCRIPT_COLUMNS_STAFF; }
  catch { return SCRIPT_COLUMNS; }
}

/**
 * `s.link` is NOT in that list, and that omission is the point.
 *
 * The link is where a self-hosting publisher's script actually lives, which
 * makes it worth exactly as much as the code — so it comes out of the same
 * door, handleScriptCode, and only for somebody holding a grant. What the
 * listing carries is `has_link`, a boolean: enough for a card to say "Get
 * Script" and nothing that lets anyone skip the sponsor step.
 *
 * If you ever find yourself adding `s.link` here, the paywall has just become
 * decoration again — which is the exact bug `code` was moved out for.
 */

const SCRIPT_LIMITS = { title: 70, game: 90, descr: 6000, code: 200000, tag: 24, link: 400 };

/**
 * Where a publisher may point a script link.
 *
 * Pinned for the same reason every other outbound URL on this site is pinned,
 * only more so: this one sits behind a "Get Script" button that the visitor has
 * just PAID for with a sponsor step, so they arrive at it already trusting it.
 * An open redirect field here is the most valuable place on the site to park
 * something hostile.
 *
 * Paste and code hosts only. Notably absent: URL shorteners of every kind —
 * the whole point of a shortener is that the destination is not the host, so
 * allow-listing one allow-lists the entire web.
 */
const LINK_HOSTS = [
  "pastebin.com", "github.com", "githubusercontent.com", "gist.github.com",
  "gitlab.com", "rentry.co", "rentry.org", "paste.ee", "hastebin.com",
  "sourceb.in", "pastefy.app", "controlc.com", "codeshare.io",
];
const MIN_DESC_WORDS = 100;
/**
 * How long an unlock lasts before the sponsor step has to be repeated.
 *
 * Short on purpose: the grant is the thing being sold, so a long one means one
 * completed step pays for unlimited returns. Five minutes is enough to copy the
 * script and paste it, and not much more.
 *
 * Note this does NOT re-lock code someone already copied — nothing can. What it
 * limits is how long the door stays open on this server.
 */
const GRANT_MINUTES_DEFAULT = 5;
const grantMinutes = (env) => clampInt(env.UNLOCK_MINUTES, 1, 10080, GRANT_MINUTES_DEFAULT);

/** The row shape the site's cards and script page already expect. */
/* ─────────────────────────────────────────────────────────── thumbnails ── */

/**
 * Uploaded thumbnails are stored as data: URLs, and they used to ride along in
 * every listing — a library of twenty scripts was twenty images of base64 in
 * one JSON response, re-downloaded on every visit and never cached. The
 * listing now carries a short URL instead (`/api/thumbs/<id>?v=…`), and the
 * image itself comes from handleThumb as a real, cacheable image file.
 *
 * SCRIPT_COLUMNS asks the database for a tiny marker rather than the image:
 * `thumb:<length>:<last 40 chars>`. That is enough to build a cache-busting
 * version without hauling 300 KB per row into the Worker.
 */
const THUMB_DATA_RE = /^data:image\/(png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/;
const THUMB_MAX_CHARS = 420000;   // ≈ 310 KB of image; the form compresses to fit

function cleanThumbnail(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (THUMB_DATA_RE.test(s)) return s.length < THUMB_MAX_CHARS ? s : "";
  return safeSocial(s, ["roblox.com", "rbxcdn.com"]);
}

function thumbVersion(marker) {
  let h = 2166136261;
  for (let i = 0; i < marker.length; i++) { h ^= marker.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

/** What a page should put in <img src>. Relative for our own pages. */
function thumbPublic(row) {
  const t = String(row?.thumbnail || "");
  if (t.startsWith("thumb:") || t.startsWith("data:")) {
    const marker = t.startsWith("data:") ? `thumb:${t.length}:${t.slice(-40)}` : t;
    return `/api/thumbs/${encodeURIComponent(row.id)}?v=${thumbVersion(marker)}`;
  }
  return t;
}

/** An absolute https image for third parties (Discord, LootLabs), or null. */
function thumbAbsolute(env, script) {
  const t = String(script?.thumbnail || "");
  if (/^https:\/\//i.test(t)) return t.length <= 500 ? t : null;
  if (t.startsWith("data:") || t.startsWith("thumb:")) {
    const site = env.SITE_URL || "https://lucritscripts.site";
    return `${site}${thumbPublic(script)}`;
  }
  return null;
}

/** GET /api/thumbs/:id — the uploaded image as an image, cacheable for a year. */
async function handleThumb(request, env, { id }) {
  const row = await env.DB.prepare(
    `SELECT thumbnail FROM scripts WHERE id = ? AND removed = 0`).bind(id).first();
  const t = String(row?.thumbnail || "");
  if (/^https:\/\//i.test(t)) return Response.redirect(t, 302);
  const m = t.match(/^data:(image\/[a-z+]+);base64,(.+)$/i);
  if (!m) return new Response("not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const versioned = new URL(request.url).searchParams.has("v");
  return new Response(bytes, {
    headers: {
      "Content-Type": m[1].toLowerCase(),
      // The URL carries a version derived from the image, so a changed
      // thumbnail is a different URL — safe to cache "forever".
      "Cache-Control": versioned ? "public, max-age=31536000, immutable" : "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
}

function publicScript(row, extra = {}) {
  if (!row) return null;
  let tags = [];
  try { tags = JSON.parse(row.tags || "[]"); } catch { tags = []; }
  return {
    id: row.id,
    // The half of the id that shows up in a URL.
    //
    // Script ids are `s_<8 hex>`; the prefix is a database convention and says
    // nothing to a person reading an address bar. The slug is what
    // /creations/<creator>/<slug> carries, and it comes from here rather than
    // being sliced off the id in the browser, so the shape of an id stays the
    // server's business.
    slug: String(row.id).replace(/^s_/, ""),
    title: row.title,
    game: row.game,
    category: row.category,
    desc: row.descr,
    tags: Array.isArray(tags) ? tags : [],
    keyless: Boolean(row.keyless),
    thumbnail: thumbPublic(row),

    // Two separate claims, kept separate all the way to the badge.
    //
    // `verified` is the site saying a human looked. `lua` is the server saying
    // the submission contained something that parses like Luau. Collapsing
    // them into one "verified" flag would be the site vouching for code nobody
    // read, which is the single most misleading thing this page could do.
    verified: Boolean(row.verified),
    lua: Boolean(row.lua),

    // Staff labels and note, set only from the admin panel. Absent columns
    // (a database the admin schema hasn't reached yet) read as none.
    labels: parseLabels(row.labels),
    staffNote: String(row.admin_note || ""),

    // Whether there is a link behind the unlock — never the link itself.
    hasLink: Boolean(row.has_link),

    // The checker's verdict, carried so the author and the admin panel can see
    // it. `flagged` rather than `status` in the public shape because that is
    // all it means to a reader: something wants a second look. It does NOT
    // hide the script and must never be rendered as a warning to visitors —
    // the checker looks for spam, not for danger, and saying otherwise would
    // put a scare label on honest uploads it happened to be unsure about.
    flagged: row.status ? row.status !== "approved" : false,

    author: row.author || "",
    authorId: row.author_id,
    views: row.views || 0,
    copies: row.copies || 0,
    likes: row.likes || 0,
    added: String(row.created_at || "").slice(0, 10),
    // Deliberately absent: code. The listing must never carry it.
    ...extra,
  };
}

/**
 * Who a grant belongs to.
 *
 * Signed in, it is tied to the session so it follows you between devices as
 * long as you stay signed in. Signed out, there is nothing to tie it to but
 * the connection, so it is a hash of the IP — hashed because a raw address in
 * a table we query by is more personal data than this feature needs.
 */
async function grantSubject(request, env, user) {
  if (user) return "u:" + user.id;
  return "a:" + (await sha256Hex("grant-subject:" + clientIp(request)));
}

/**
 * Whether a grant row may actually open the code.
 *
 * Expiry is handled by the query that fetched it. This is the other half:
 * `verified = 0` means the unlock happened while no sponsor step existed, so
 * nobody was paid for it. Those rows were written freely during the free era
 * and outlived it — one of them was still serving code to a signed-out
 * visitor after LootLabs went live. Once a provider is configured they stop
 * counting and the gate comes back.
 *
 * Both the listing flag and the code endpoint go through here, so the page
 * cannot show "unlocked" while the code request answers 403.
 */
function grantOpens(env, grant) {
  if (!grant) return false;
  return Boolean(grant.verified) || unlockProviders(env).length === 0;
}

/* ------------------------------------------------- listing at scale ── */

/**
 * The site is expected to hold thousands of scripts, so the browser no longer
 * gets "the whole library" and searches it locally. Search, the game filter,
 * category, sort and paging all happen here, and every listing says how many
 * rows matched in total so "Show 20 more" knows when to stop.
 */

/** Same algorithm as gameId() in assets/js/games.js — keep them identical. */
function gameIdOf(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "unknown";
}

/** Search words: lowercase letters/digits only, so they are safe in LIKE. */
function searchWords(q) {
  return String(q || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
    .split(" ").filter(Boolean).slice(0, 6).map((w) => w.slice(0, 40));
}

const LIST_SORTS = {
  new: "s.created_at DESC",
  views: "s.views DESC, s.copies DESC, s.created_at DESC",
  copies: "s.copies DESC, s.views DESC, s.created_at DESC",
  likes: "likes DESC, s.views DESC, s.created_at DESC",
};

/** Every spelling of a game as stored, for one game id. */
async function gameNamesFor(env, id) {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT LOWER(TRIM(game)) AS g FROM scripts WHERE removed = 0`).all();
  return (results || []).map((r) => r.g).filter((g) => gameIdOf(g) === id);
}

/**
 * Staff skip the sponsor step: while the admin passcode is entered (the 30-min
 * admin ticket), every script reads as unlocked and its code comes straight
 * out. Cheap for everyone else — no ticket cookie, no query.
 */
async function staffBypass(request, env) {
  if (!env.ADMIN_PASS_HASH || !readCookie(request, ADMIN_COOKIE)) return false;
  try { return await adminUnlocked(request, env); } catch { return false; }
}

async function handleScriptList(request, env) {
  const url = new URL(request.url);
  const p = url.searchParams;
  const category = String(p.get("category") || "").slice(0, 40);
  const author = String(p.get("author") || "").slice(0, 40);
  const game = gameIdOf(String(p.get("game") || "").slice(0, 120));
  const words = searchWords(p.get("q"));
  const sortKey = String(p.get("sort") || "");
  const limit = Math.min(200, Math.max(1, Number(p.get("limit")) || 200));
  const offset = Math.min(100000, Math.max(0, Math.floor(Number(p.get("offset")) || 0)));

  // A published script stays on the site until it is deleted or its author is
  // suspended. Those are the only two things that take one down.
  //
  // `s.status = 'approved'` used to be in this list, and it was a bug in the
  // shape of a feature. The submission checker's middle verdict is "review" —
  // not confident, hold for a human — and holding meant HIDING: the script was
  // saved, the publisher was told it was live, and it appeared on their own
  // profile page but in nobody's library. There was no queue UI, no count and
  // no notification, so a held script stayed invisible forever with nobody
  // able to see that it existed. Reported as "I published from two accounts
  // and only see one", which is exactly what it looked like from outside.
  //
  // So review is now a FLAG on a live script rather than a gate in front of
  // it. `status` is carried through to the listing so the admin panel can act
  // on it, and obvious junk is still refused outright at submit time — that
  // path never wrote a row in the first place.
  const where = ["s.removed = 0", "u.banned = 0"];
  const binds = [];
  if (category) { where.push("s.category = ?"); binds.push(category); }
  if (author) { where.push("s.author_id = ?"); binds.push(author); }

  if (p.get("game")) {
    const names = await gameNamesFor(env, game);
    if (!names.length) return ok({ data: [], total: 0 });
    where.push(`LOWER(TRIM(s.game)) IN (${names.map(() => "?").join(",")})`);
    binds.push(...names);
  }

  // Every word has to appear somewhere a person would search by. LIKE is
  // case-insensitive for ASCII, and the words carry no % or _ (see above).
  for (const w of words) {
    where.push(`(s.title LIKE ? OR s.game LIKE ? OR s.descr LIKE ? OR s.tags LIKE ?
                 OR s.category LIKE ? OR u.username LIKE ?)`);
    const like = `%${w}%`;
    binds.push(like, like, like, like, like, like);
  }

  // A search with no explicit sort puts title hits first — that is what
  // somebody typing a name meant — then the most viewed.
  let order = LIST_SORTS[sortKey] || LIST_SORTS.new;
  const orderBinds = [];
  if (words.length && !LIST_SORTS[sortKey]) {
    order = `CASE WHEN s.title LIKE ? THEN 0 ELSE 1 END, s.views DESC, s.created_at DESC`;
    orderBinds.push(`%${words.join("%")}%`);
  }

  const whereSql = where.join(" AND ");
  const [{ results }, counted] = await Promise.all([
    env.DB.prepare(
      `SELECT ${await scriptCols(env)},
              (SELECT COUNT(*) FROM likes l WHERE l.script_id = s.id) AS likes
         FROM scripts s JOIN users u ON u.id = s.author_id
        WHERE ${whereSql}
        ORDER BY ${order}
        LIMIT ? OFFSET ?`
    ).bind(...binds, ...orderBinds, limit, offset).all(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM scripts s JOIN users u ON u.id = s.author_id WHERE ${whereSql}`
    ).bind(...binds).first(),
  ]);

  // Which of these this visitor currently holds, and for how long.
  //
  // One query for every live grant they have, rather than one per script —
  // the free plan allows 10ms of CPU per request and a per-row lookup would
  // spend it. The listing still carries no code; this is only the clock.
  const user = await currentUser(request, env);
  const subject = await grantSubject(request, env, user);
  const now = nowSec();

  const held = new Map();
  const mine = await env.DB.prepare(
    `SELECT script_id, verified, expires FROM grants WHERE subject = ? AND expires > ?`
  ).bind(subject, now).all();

  for (const g of mine.results || []) {
    if (grantOpens(env, g)) held.set(g.script_id, Math.max(0, g.expires - now));
  }
  const staff = await openBypass(request, env);

  return ok({
    total: Number(counted?.n || 0),
    offset,
    data: (results || []).map((r) => {
      const own = user && user.id === r.author_id;
      const left = held.get(r.id);
      return publicScript(r, {
        unlocked: Boolean(own) || staff || left !== undefined,
        unlockedFor: own || staff ? null : (left ?? null),
        mine: Boolean(own),
      });
    }),
  });
}

/**
 * GET /api/scripts/summary — site totals plus every game that has scripts.
 *
 * What the homepage's numbers and the game library are drawn from, so neither
 * has to download the scripts themselves. One grouped query; spellings of the
 * same game ("Blox Fruits" / "blox-fruits") are merged by game id afterwards.
 */
async function handleScriptSummary(request, env) {
  const { results } = await env.DB.prepare(
    `SELECT TRIM(s.game) AS game, COUNT(*) AS n, SUM(s.views) AS views,
            SUM(s.copies) AS copies, MAX(s.views) AS top, s.id AS id,
            CASE WHEN s.thumbnail LIKE 'data:%'
                 THEN 'thumb:' || length(s.thumbnail) || ':' || substr(s.thumbnail, -40)
                 ELSE s.thumbnail END AS thumbnail
       FROM scripts s JOIN users u ON u.id = s.author_id
      WHERE s.removed = 0 AND u.banned = 0
      GROUP BY LOWER(TRIM(s.game))`
  ).all();

  const games = new Map();
  let total = 0, views = 0, copies = 0;
  for (const r of results || []) {
    total += r.n || 0; views += r.views || 0; copies += r.copies || 0;
    const id = gameIdOf(r.game);
    const g = games.get(id);
    if (!g) {
      games.set(id, { id, name: r.game, scripts: r.n || 0, views: r.views || 0,
        top: r.top || 0, thumbnail: thumbPublic(r) || "" });
    } else {
      g.scripts += r.n || 0; g.views += r.views || 0;
      if ((r.top || 0) > g.top) { g.top = r.top || 0; g.thumbnail = thumbPublic(r) || g.thumbnail; g.name = r.game; }
    }
  }

  const list = [...games.values()]
    .sort((a, b) => b.scripts - a.scripts || b.views - a.views)
    .map(({ top, ...g }) => g);
  return ok({ total, views, copies, data: list });
}

async function handleScriptGet(request, env, { id }) {
  const row = await env.DB.prepare(
    `SELECT ${await scriptCols(env)},
            (SELECT COUNT(*) FROM likes l WHERE l.script_id = s.id) AS likes
       FROM scripts s JOIN users u ON u.id = s.author_id
      WHERE s.id = ? AND s.removed = 0 AND u.banned = 0`
  ).bind(id).first();

  if (!row) return bad(404, "That script doesn't exist.");

  // No status check here, and that omission is deliberate.
  //
  // This used to 404 a flagged script for everyone except its author, which
  // was the same hiding the library did — and worse, because it made a shared
  // link dead. Deleted and suspended are the only two things that take a
  // script off the site; a flag is a note for staff, not a visibility rule.

  const user = await currentUser(request, env);
  const subject = await grantSubject(request, env, user);
  const mine = user && user.id === row.author_id;

  const grant = mine ? null : await env.DB.prepare(
    `SELECT verified, expires FROM grants WHERE subject = ? AND script_id = ? AND expires > ?`
  ).bind(subject, id, nowSec()).first();

  // How long is left, in seconds — not the deadline itself.
  //
  // A timestamp would need the visitor's clock to agree with ours to mean
  // anything, and it often does not: a laptop an hour fast would show an
  // unlock that expired before it started. A duration is measured entirely
  // here and stays true whatever their clock says.
  const staff = await openBypass(request, env);
  const unlockedFor = !staff && grantOpens(env, grant)
    ? Math.max(0, grant.expires - nowSec())
    : null;

  // A view is one per subject per script per hour, so a refresh loop cannot
  // inflate somebody's numbers.
  if (await underLimit(env, `view:${subject}:${id}`, 1, 3600)) {
    await env.DB.prepare(`UPDATE scripts SET views = views + 1 WHERE id = ?`).bind(id).run();
    row.views = (row.views || 0) + 1;
  }

  return ok({
    data: publicScript(row, {
      // The author never has to unlock their own work, and so has no clock
      // running — `unlockedFor` stays null for them rather than reading zero.
      unlocked: Boolean(mine) || staff || grantOpens(env, grant),
      unlockedFor,
      mine: Boolean(mine),
      liked: user ? Boolean(await env.DB.prepare(
        `SELECT 1 FROM likes WHERE user_id = ? AND script_id = ?`
      ).bind(user.id, id).first()) : false,
    }),
  });
}

/**
 * One creator, by name, with everything they have published.
 *
 * This is what /creators/<name> is drawn from, and it is deliberately its own
 * endpoint rather than a filter on the listing. A profile needs the person —
 * bio, links, joined-when — and the listing only ever knew about scripts, so
 * the page used to be assembled out of whatever happened to be cached and was
 * blank for anyone whose scripts had scrolled off it.
 *
 * Matched on `username_lower`, which is UNIQUE, so a name identifies exactly
 * one person and the URL can never be ambiguous. The reply echoes the stored
 * spelling back as `username`: /creators/lucrit and /creators/LUCRIT both
 * resolve, and the page then corrects the address bar to the real one.
 *
 * Email is not in the reply, and must not be. This document is world-readable.
 */
async function handleCreator(request, env, { id }) {
  const name = decodeURIComponent(id || "").trim();
  if (!name) return bad(404, "No such creator.");

  const user = await env.DB.prepare(
    `SELECT id, username, bio, avatar, youtube, tiktok, created_at
       FROM users WHERE username_lower = ? AND banned = 0`
  ).bind(name.toLowerCase()).first();

  // A suspended account is a 404 here rather than a "suspended" page. Saying
  // which is which turns the profile route into a way to enumerate bans.
  if (!user) return bad(404, "No such creator.");

  const { results } = await env.DB.prepare(
    `SELECT ${await scriptCols(env)},
            (SELECT COUNT(*) FROM likes l WHERE l.script_id = s.id) AS likes
       FROM scripts s JOIN users u ON u.id = s.author_id
      WHERE s.author_id = ? AND s.removed = 0
      ORDER BY s.created_at DESC LIMIT 200`
  ).bind(user.id).all();

  const scripts = results || [];
  const viewer = await currentUser(request, env);
  const mine = Boolean(viewer && viewer.id === user.id);

  return ok({
    data: {
      id: user.id,
      username: user.username,
      bio: user.bio || "",
      avatar: user.avatar || null,
      youtube: user.youtube || "",
      tiktok: user.tiktok || "",
      createdAt: user.created_at,
      mine,
      totals: {
        scripts: scripts.length,
        views: scripts.reduce((n, r) => n + (r.views || 0), 0),
        copies: scripts.reduce((n, r) => n + (r.copies || 0), 0),
        likes: scripts.reduce((n, r) => n + (r.likes || 0), 0),
      },
      // No unlock flags and no clocks: a profile lists work, it does not open
      // any of it. Whether the viewer holds a grant is decided on the script's
      // own page, by the endpoints that already do it.
      scripts: scripts.map((r) => publicScript(r, { mine })),
    },
  });
}

async function handleScriptPublish(request, env, _params, ctx, staff = null) {
  // `staff` is set only by the Production Studio: the account it publishes under.
  const user = staff || await currentUser(request, env);
  if (!user) return bad(401, "Sign in to publish a script.");

  const ip = clientIp(request);
  if (!(await underLimit(env, `publish:${user.id}`, 10, 3600)))
    return bad(429, "That's a lot of scripts at once. Try again in a little while.");

  const body = await request.json().catch(() => ({}));
  const { turnstile } = body;
  if (!staff && !(await humanOk(env, turnstile, ip)))
    return bad(400, "Please complete the human check.");

  const title = String(body.title || "").trim();
  const game = String(body.game || "").trim();
  const descr = String(body.desc || "").trim();
  const code = String(body.code || "");
  const category = String(body.category || "utilities").trim();

  if (!title) return bad(400, "Give the script a name.");
  if (title.length > SCRIPT_LIMITS.title) return bad(400, "That title is too long.");
  if (!game) return bad(400, "Say which Roblox game it's for.");
  if (game.length > SCRIPT_LIMITS.game) return bad(400, "That game name is too long.");

  const words = descr.split(/\s+/).filter(Boolean).length;
  if (words < MIN_DESC_WORDS)
    return bad(400, `The description needs at least ${MIN_DESC_WORDS} words.`);
  if (descr.length > SCRIPT_LIMITS.descr) return bad(400, "That description is too long.");

  if (code.length > SCRIPT_LIMITS.code) return bad(400, "That script is too large to publish.");

  // The Lua code is REQUIRED, and it has to pass the same checker the publish
  // form shows live: Lua-shaped, blocks closed, brackets matched. The code is
  // what visitors unlock — a listing with nothing behind the sponsor step is
  // not a script.
  if (!code.trim()) return bad(400, "Paste the script's Lua code.");
  const luaCheck = checkLua(code);
  if (!luaCheck.ok) return bad(400, luaCheck.why || "That doesn't look like Lua.", { lua: luaCheck });

  // The link is OPTIONAL — extra, for publishers who also host the script
  // somewhere (Pastebin, GitHub…). When present it is still checked against a
  // fixed host list, and it sits behind the same sponsor step as the code.
  const linkRaw = String(body.link || "").trim();
  if (linkRaw.length > SCRIPT_LIMITS.link) return bad(400, "That link is too long.");
  const link = linkRaw ? safeSocial(linkRaw, LINK_HOSTS) : "";
  if (linkRaw && !link)
    return bad(400,
      "That link isn't on a host we allow. Use Pastebin, GitHub, Gist, GitLab, "
      + "Rentry, paste.ee, Hastebin or sourceb.in. Shorteners aren't accepted, "
      + "because the destination isn't the host.");

  let tags = (Array.isArray(body.tags) ? body.tags : [])
    .map((t) => String(t || "").trim().slice(0, SCRIPT_LIMITS.tag))
    .filter(Boolean)
    .slice(0, 6);

  // Tags the publisher did not supply are asked for, not invented.
  //
  // The model is given the title, game and description and told to draw tags
  // from what is actually written there — the same prompt that governs the
  // description rewrite, under the same rule that it may not add a claim the
  // author did not make. A tag is a claim: "#Undetected" on a script whose
  // author never said that is exactly the kind of thing this must not do.
  //
  // It runs only when the field is empty, so a publisher who typed their own
  // tags always keeps them.
  if (!tags.length) {
    const suggested = await enhanceDescription(env, { descr, title, game })
      .then((out) => out?.tags || [])
      .catch(() => []);
    tags = suggested
      .map((t) => String(t || "").trim().slice(0, SCRIPT_LIMITS.tag))
      .filter(Boolean)
      .slice(0, 6);
  }

  // Still nothing — no model configured, or it answered unusably. The game
  // name is a tag that is true by construction, which beats refusing a
  // publish over a field the site offered to fill in.
  if (!tags.length) {
    const fromGame = game.replace(/[^A-Za-z0-9]/g, "").slice(0, SCRIPT_LIMITS.tag);
    if (fromGame) tags = [fromGame];
  }
  if (!tags.length) return bad(400, "Add at least one tag.");

  // A thumbnail is either a data URL the person uploaded or a Roblox CDN link.
  // Anything else would let a publisher point the whole library at a tracker.
  const thumbRaw = String(body.thumbnail || "").trim();
  const thumbnail = cleanThumbnail(thumbRaw);

  // Required now. It used to be optional and the card fell back to a blank
  // tile, which is why the library looked half-finished. The browser fills
  // this from the game's own Roblox thumbnail when the publisher uploads
  // nothing, so "required" costs an honest publisher nothing — but a value
  // that failed the host check above arrives here as "" and must not pass.
  if (!thumbnail)
    return bad(400, !thumbRaw ? "A thumbnail is required."
      : thumbRaw.startsWith("data:") && thumbRaw.length >= THUMB_MAX_CHARS
        ? "That thumbnail is too large. Choose it again and the page will shrink it to fit."
        : "That thumbnail isn't a supported image or Roblox link.");

  // The checker runs before anything is written. Three outcomes: publish,
  // hold for a human, or refuse. It is looking for spam and empty
  // submissions — NOT deciding whether the code is safe, which it cannot do
  // and must never claim to.
  const verdict = checkSubmission({ code, descr, title, game, link });
  if (verdict.status === "rejected") return bad(400, verdict.note);

  // Lua detection, decided HERE and stored — not in the browser, and not
  // recomputed at read time from something the publisher controls.
  //
  // The badge this drives says "Lua Detected" and means exactly that: the
  // submission contained something with Luau syntax in it. It is not a safety
  // claim, it is not a review, and `verified` below is deliberately not
  // touched by it. A publisher who wants the Lua badge can have it by pasting
  // Lua, which is fine, because the badge only ever claims they pasted Lua.
  const lua = luaCheck.lua;

  // The creator may have accepted an AI rewrite in the publish form. Their own
  // words are kept either way, so a rewrite that drifted is recoverable.
  const original = String(body.descOriginal || "").trim() || descr;

  const id = "s_" + randomHex(8);
  await env.DB.prepare(
    `INSERT INTO scripts (id, author_id, title, game, category, descr, code, tags,
                          keyless, thumbnail, created_at, status, check_note, descr_original,
                          link, lua, verified)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
  ).bind(
    id, user.id, title, game, category, descr, code, JSON.stringify(tags),
    body.keyless === false ? 0 : 1, thumbnail, new Date().toISOString(),
    verdict.status, verdict.note, original,
    // `verified` is bound as a literal 0 in the SQL above rather than taken
    // from `body`. Nothing a publisher sends can reach that column, by
    // construction — there is no field to forget to sanitise.
    link, lua ? 1 : 0
  ).run();

  const row = await env.DB.prepare(
    `SELECT ${await scriptCols(env)}, 0 AS likes
       FROM scripts s JOIN users u ON u.id = s.author_id WHERE s.id = ?`
  ).bind(id).first();

  // Tell Discord, but never at the publisher's expense. waitUntil keeps the
  // request from waiting on it, and every announce path swallows its own
  // failures, so a dead webhook is a missing message rather than a publish
  // that appears to have gone wrong.
  //
  // Held submissions are NOT announced. Posting something to the server and
  // then pulling it after review is worse than posting it a few minutes late.
  const shaped = {
    id, title, game, descr, thumbnail, created_at: new Date().toISOString(),
    tags: JSON.stringify(tags), keyless: body.keyless !== false,
    views: 0, copies: 0, likes: 0,
  };
  // Announced either way, because either way it is live. The old code skipped
  // the announcement for held submissions, which was right when holding meant
  // hiding — a post pointing at a script nobody could see would 404. Now that
  // a flagged script is on the site like any other, not announcing it would
  // leave the Discord feed disagreeing with the library.
  //
  // A flag still reaches the mod log, so a person can go and look.
  const after = Promise.all([
    announceScript(env, shaped, user.username),
    announceScriptBot(env, shaped, user.username),
    verdict.status === "approved"
      ? Promise.resolve()
      : modLog(env, "Flagged for review",
          `**${title}** by @${user.username} — ${verdict.note}\n`
          + `It is live; this is a note to look, not a takedown.`, 0xf6c343),
  ]);

  if (ctx?.waitUntil) ctx.waitUntil(after); else after.catch(() => {});

  return ok({
    data: publicScript(row, { unlocked: true, mine: true, liked: false }),
    status: verdict.status,
    note: verdict.note,
  });
}

/**
 * The one door the code comes through.
 *
 * Authors walk straight in. Everyone else needs an unhandled grant, which only
 * /api/unlock/claim can mint. This is the difference between a paywall and a
 * decoration: there is no path that puts the code in a page before this call.
 */
async function handleScriptCode(request, env, { id }) {
  const row = await env.DB.prepare(
    `SELECT id, author_id, code, link FROM scripts WHERE id = ? AND removed = 0`
  ).bind(id).first();
  if (!row) return bad(404, "That script doesn't exist.");

  // The link rides out through this door beside the code, and that is the
  // whole design. Two payloads, one gate: if the link were served by any
  // endpoint that did not ask for a grant, the sponsor step would be optional
  // for every script that has one — which is most of them now.
  const payload = { code: row.code || "", link: row.link || "" };

  const user = await currentUser(request, env);
  if (user && user.id === row.author_id) return ok({ data: payload });
  // Staff with the admin passcode entered: straight through, and not counted
  // as a copy — checking a script isn't somebody using it.
  if (await staffBypass(request, env)) return ok({ data: payload, staff: true });
  // Lucrit Pass (Dec 2026): paid for, so the code comes straight through.
  if (await passOf(request, env)) return ok({ data: payload, pass: true });

  const subject = await grantSubject(request, env, user);
  const grant = await env.DB.prepare(
    `SELECT verified FROM grants WHERE subject = ? AND script_id = ? AND expires > ?`
  ).bind(subject, id, nowSec()).first();

  if (!grantOpens(env, grant)) return bad(403, "Unlock the script first.");

  // Checked again here because this is the door the code actually comes
  // through. A grant minted while the gate was off, or while somebody was
  // still in the server, must not keep opening it after they left.
  const blocked = await discordBlock(env, user);
  if (blocked) return bad(403, blocked.error, { discord: blocked.discord });

  // Counting here rather than at claim time means the number reflects code
  // actually collected, not sponsor steps abandoned at the last moment.
  //
  // But it has to be deduplicated the same way a view is, and originally it
  // was not: one person with a five-minute unlock could re-open the sheet, or
  // the page could re-render, and every single fetch added a copy. A script
  // ended up reading "17 views · 44 copies" — three copies per person who ever
  // looked at it, which is nonsense on its face. One per person per hour, the
  // same window views use, so the two numbers stay comparable.
  if (await underLimit(env, `copy:${subject}:${id}`, 1, 3600)) {
    await env.DB.prepare(`UPDATE scripts SET copies = copies + 1 WHERE id = ?`).bind(id).run();

    // Reading the code is a view of the script by any sane reading, and the
    // detail fetch that normally records one can be skipped. Without this,
    // copies could still outrun views.
    if (await underLimit(env, `view:${subject}:${id}`, 1, 3600)) {
      await env.DB.prepare(`UPDATE scripts SET views = views + 1 WHERE id = ?`).bind(id).run();
    }
  }
  return ok({ data: payload });
}

/**
 * Verification, which only the site can grant.
 *
 * This is the route the spec's "do not let publishers fake Verified" reduces
 * to. There is no publisher-facing path to this column: the publish handler
 * binds a literal 0, no update endpoint accepts a `verified` field, and this
 * one starts with requireAdmin like every other staff route.
 *
 * It is kept separate from `status` on purpose. `status` is the spam queue —
 * approved / review / rejected, mostly decided by a heuristic. `verified` is a
 * person saying they looked at this script. A script can be approved and
 * unverified, which is the normal case, and the badges say different things.
 */
/* ─────────────────────────────────────────── admin labels + activity ── */

/**
 * Labels staff can put on a script from the admin panel ("Risky", "Patched",
 * "Working"…), plus a free-text staff note shown on the script page.
 *
 * A fixed vocabulary, not free text: a label is a claim the SITE makes, so
 * every one of them has a colour and a tooltip decided once, here and in
 * assets/js/data/scripts.js (ADMIN_LABELS — tests/adminlabels.spec.mjs keeps
 * the two lists identical). Publishers can't set these; only the requireAdmin
 * route below writes the column.
 */
const ADMIN_LABEL_IDS = [
  "risky", "banrisk", "patched", "outdated",
  "working", "updated", "featured", "staffpick", "hot", "mobile",
];

function parseLabels(raw) {
  let list = [];
  try { list = JSON.parse(raw || "[]"); } catch { list = []; }
  if (!Array.isArray(list)) return [];
  return ADMIN_LABEL_IDS.filter((id) => list.includes(id));   // known ids, canonical order
}

/**
 * Adds the admin columns/table if this database predates them.
 *
 * Production D1 was created from an older schema.sql, and a missed migration
 * would turn every label save into a 500. Rather than rely on someone running
 * SQL in the console, the first admin request that needs them adds them —
 * additive only (ADD COLUMN / CREATE TABLE IF NOT EXISTS), never a rewrite.
 * Once per database per isolate.
 */
const adminSchemaDone = new WeakMap();
function ensureAdminSchema(env) {
  const key = env.DB;
  if (adminSchemaDone.has(key)) return adminSchemaDone.get(key);
  const p = (async () => {
    let have = null;
    try {
      const { results } = await env.DB.prepare(`PRAGMA table_info(scripts)`).all();
      have = new Set((results || []).map((c) => c.name));
    } catch { have = null; }
    const add = async (col, sql) => {
      if (have && have.has(col)) return;
      try { await env.DB.prepare(sql).run(); }
      catch (e) { if (!/duplicate column/i.test(String(e?.message || e))) throw e; }
    };
    await add("labels", `ALTER TABLE scripts ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'`);
    await add("admin_note", `ALTER TABLE scripts ADD COLUMN admin_note TEXT NOT NULL DEFAULT ''`);
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS admin_log (
         id     INTEGER PRIMARY KEY AUTOINCREMENT,
         at     INTEGER NOT NULL,
         action TEXT NOT NULL,
         target TEXT NOT NULL DEFAULT '',
         detail TEXT NOT NULL DEFAULT ''
       )`).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS key_events (
         key_hash TEXT PRIMARY KEY,
         at       INTEGER NOT NULL,
         via      TEXT NOT NULL DEFAULT 'lootlabs',
         verified INTEGER NOT NULL DEFAULT 0
       )`).run();
    // Paging indexes for the library at scale (migrations/2026-10-library-scale.sql).
    // Best-effort: a missing index is slower, never wrong, so it can't fail a page.
    for (const sql of [
      `CREATE INDEX IF NOT EXISTS scripts_live_new    ON scripts(removed, created_at)`,
      `CREATE INDEX IF NOT EXISTS scripts_live_views  ON scripts(removed, views)`,
      `CREATE INDEX IF NOT EXISTS scripts_live_copies ON scripts(removed, copies)`,
    ]) { try { await env.DB.prepare(sql).run(); } catch { /* ignore */ } }
  })();
  adminSchemaDone.set(key, p);
  p.catch(() => adminSchemaDone.delete(key));   // a failed attempt is retried next time
  return p;
}

/** One line in the panel's Activity tab. Never fails the action it records. */
async function adminLog(env, action, target = "", detail = "") {
  try {
    await ensureAdminSchema(env);
    await env.DB.prepare(`INSERT INTO admin_log (at, action, target, detail) VALUES (?, ?, ?, ?)`)
      .bind(Math.floor(Date.now() / 1000), clip(action, 80), clip(target, 160), clip(detail, 400)).run();
    // Keep it bounded: the newest 1000 entries are plenty for "who did what".
    if (Math.random() < 0.05) {
      await env.DB.prepare(
        `DELETE FROM admin_log WHERE id NOT IN (SELECT id FROM admin_log ORDER BY id DESC LIMIT 1000)`).run();
    }
  } catch { /* the log is a convenience, never a reason to refuse */ }
}

/**
 * GET /api/admin/scripts/:id/code — the code and link of any script, taken
 * down or not, with no sponsor step. Staff-only (admin passcode); not counted
 * as a copy or a view.
 */
async function handleAdminScriptCode(request, env, { id }) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  const row = await env.DB.prepare(`SELECT id, title, code, link FROM scripts WHERE id = ?`).bind(id).first();
  if (!row) return bad(404, "That script doesn't exist.");
  return ok({ data: { id: row.id, title: row.title, code: row.code || "", link: row.link || "" } });
}

/** POST /api/admin/scripts/:id/labels  { labels: [...], note: "" } */
async function handleAdminScriptLabels(request, env, { id }, ctx) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  await ensureAdminSchema(env);

  const row = await env.DB.prepare(
    `SELECT id, title, labels, admin_note FROM scripts WHERE id = ?`).bind(id).first();
  if (!row) return bad(404, "That script doesn't exist.");

  const body = await request.json().catch(() => ({}));
  if (!Array.isArray(body.labels)) return bad(400, "labels must be a list.");
  const unknown = body.labels.filter((l) => !ADMIN_LABEL_IDS.includes(l));
  if (unknown.length) return bad(400, `Unknown label: ${String(unknown[0]).slice(0, 30)}`);
  const labels = ADMIN_LABEL_IDS.filter((l) => body.labels.includes(l));
  const note = body.note === undefined ? String(row.admin_note || "")
    : String(body.note).replace(/\s+/g, " ").trim().slice(0, 280);

  await env.DB.prepare(`UPDATE scripts SET labels = ?, admin_note = ? WHERE id = ?`)
    .bind(JSON.stringify(labels), note, id).run();

  const before = parseLabels(row.labels);
  const added = labels.filter((l) => !before.includes(l));
  const removed = before.filter((l) => !labels.includes(l));
  const parts = [
    added.length ? `+${added.join(", +")}` : "",
    removed.length ? `−${removed.join(", −")}` : "",
    note !== String(row.admin_note || "") ? (note ? `note: “${note}”` : "note cleared") : "",
  ].filter(Boolean);
  if (parts.length) {
    await adminLog(env, "Labels changed", row.title, parts.join(" · "));
    const after = modLog(env, "Script labels changed", `**${row.title}** — ${parts.join(" · ")}`,
      labels.some((l) => ["risky", "banrisk", "patched"].includes(l)) ? 0xef5350 : 0x42a5f5);
    if (ctx?.waitUntil) ctx.waitUntil(after.catch(() => {})); else after.catch(() => {});
  }
  return ok({ data: { id, labels, note } });
}

/** GET /api/admin/log — the panel's Activity tab. */
async function handleAdminLog(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  await ensureAdminSchema(env);
  const { results } = await env.DB.prepare(
    `SELECT id, at, action, target, detail FROM admin_log ORDER BY id DESC LIMIT 200`).all();
  return ok({ data: (results || []).map((r) => ({
    id: r.id, at: Number(r.at) || 0, action: r.action, target: r.target, detail: r.detail,
  })) });
}

/* ─────────────────────────────────────────── Get Key: your key, any device ── */

/**
 * The key a signed-in user made on /getkey, so it shows again on another
 * device (or after clearing the browser) instead of making them do the
 * checkpoints again. The key itself lives in Firebase; this is only a
 * per-account pointer to it, kept in the `cache` table until it expires.
 *
 * Saving a key to your own account grants nothing — the page still checks the
 * key against Firebase before showing it, and the loader only trusts Firebase.
 */
const GETKEY_FORMAT = /^LUCRIT-[A-HJ-NP-Z2-9]{16}$/;
const GETKEY_MAX_MS = 8 * 3600 * 1000;

/**
 * Get Key through Linkvertise. LootLabs keys use the template's referrer check;
 * Linkvertise steps are checked here instead — the anti-bypass hash is verified
 * by /api/unlock/lv/<click> before a step counts, and step 2 can't be started
 * until step 1 of the same key flow (gk) is done.
 */
const GK_TTL_SEC = 3 * 3600;

async function handleGetKeyLvGo(request, env, _params, ctx) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `gklv:${ip}`, 30, 600)))
    return bad(429, "Too many tries from this connection. Try again shortly.");
  if (!linkvertiseFlowOn(env)) return bad(503, "Linkvertise isn't switched on yet.");
  const body = await request.json().catch(() => ({}));
  const step = Number(body.step) === 2 ? 2 : 1;
  let gk = /^[a-f0-9]{32}$/.test(String(body.gk || "")) ? String(body.gk) : "";
  if (step === 2) {
    const state = gk ? await cacheGet(env, "gk:" + gk) : null;
    if (!state?.s1) return bad(400, "Do checkpoint one first.", { restart: true });
  } else {
    gk = randomHex(16);
    await cachePut(env, "gk:" + gk, {}, GK_TTL_SEC);
  }
  const clickId = randomHex(16);
  const now = nowSec();
  await env.DB.prepare(
    `INSERT INTO unlock_clicks (click_id, script_id, subject, provider, done, at, expires)
     VALUES (?, '', ?, 'linkvertise', 0, ?, ?)`
  ).bind(clickId, `getkey:${gk}:${step}`, now, now + CLICK_TTL_SEC).run();
  const site = env.SITE_URL || new URL(request.url).origin;
  const url = linkvertiseLink(env, `${site}/api/unlock/lv/${clickId}`, clickId.replace(/\D/g, "").slice(0, 6) || "1");
  if (step === 1) statServer(env, request, "keystart_linkvertise", "", ctx);
  return ok({ data: { url, gk, step } });
}

async function handleGetKeyLvCheck(request, env) {
  const url = new URL(request.url);
  const gk = String(url.searchParams.get("gk") || "");
  const step = url.searchParams.get("step") === "2" ? 2 : 1;
  if (!/^[a-f0-9]{32}$/.test(gk)) return ok({ data: { verified: false } });
  const state = (await cacheGet(env, "gk:" + gk)) || {};
  const verified = step === 2 ? Boolean(state.s1 && state.s2) : Boolean(state.s1);
  return ok({ data: { verified, step } });
}

/**
 * POST /api/getkey/made { key, via, gk } — /getkey reports a key it just made
 * after both sponsor steps, for the admin panel's "Paid key unlocks" tile.
 *
 * Counted once per key (by hash — the key itself isn't stored here). A
 * Linkvertise key is `verified` only if its gk flow passed BOTH steps on this
 * server's anti-bypass check. LootLabs key links are direct links with a
 * referrer check, so those are counted but not server-verified. Rate limited
 * per IP so the number can't be pumped from a console.
 */
async function handleGetKeyMade(request, env, _params, ctx) {
  const body = await request.json().catch(() => ({}));
  const key = String(body.key || "");
  if (!GETKEY_FORMAT.test(key)) return bad(400, "That isn't a Lucrit key.");
  if (!(await underLimit(env, "keymade:" + clientIp(request), 6, 3600))) return ok({ counted: false });
  const via = body.via === "linkvertise" ? "linkvertise" : "lootlabs";
  let verified = 0;
  const gk = String(body.gk || "");
  if (via === "linkvertise" && /^[a-f0-9]{32}$/.test(gk)) {
    const state = (await cacheGet(env, "gk:" + gk)) || {};
    verified = state.s1 && state.s2 ? 1 : 0;
  }
  await ensureAdminSchema(env);
  const hash = await sha256Hex("lucrit-key:" + key);
  const seen = await env.DB.prepare(`SELECT 1 AS x FROM key_events WHERE key_hash = ?`).bind(hash).first();
  if (seen) return ok({ counted: false, verified: Boolean(verified) });
  await env.DB.prepare(
    `INSERT OR IGNORE INTO key_events (key_hash, at, via, verified) VALUES (?, ?, ?, ?)`
  ).bind(hash, nowSec(), via, verified).run();
  statServer(env, request, body.pass ? "key_pass" : "key_" + via, "", ctx);
  return ok({ counted: true, verified: Boolean(verified) });
}

/*
 * Your key, remembered — with or without an account (18 Oct 2026).
 *
 * Signed in, it follows the account to every device (getkey:<userId>).
 * Signed out, this device gets a random, httpOnly device cookie and the key is
 * kept under that (getkey:dev:<id>) — so someone without an account can close
 * the tab, come back later in the same browser and still have their key, even
 * if the page's own storage was cleared.
 *
 * The same goes for checkpoint progress (gkp:…): finishing checkpoint one or
 * two is remembered for the 3-hour session, so leaving for a sponsor tab and
 * coming back doesn't drop anyone to checkpoint one.
 */
const DEVICE_COOKIE = "__Host-lucrit-dev";
const DEVICE_DAYS = 400;
const GETKEY_PROGRESS_SEC = 3 * 3600;

function deviceOf(request) {
  const id = readCookie(request, DEVICE_COOKIE);
  return /^[a-f0-9]{32}$/.test(id || "") ? id : null;
}
function newDeviceId() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Where this visitor's key and progress live: the account if signed in, else the device. */
async function keyOwners(request, env) {
  const user = await currentUser(request, env);
  let device = deviceOf(request);
  let setCookie = null;
  if (!device) { device = newDeviceId(); setCookie = cookieHeader(device, DEVICE_DAYS * 86400, DEVICE_COOKIE); }
  const slots = [`dev:${device}`];
  if (user) slots.unshift(user.id);
  return { user, slots, setCookie };
}
const withDevice = (res, setCookie) => {
  if (setCookie) res.headers.append("Set-Cookie", setCookie);
  return res;
};

async function handleMyKeyGet(request, env) {
  const { user, slots, setCookie } = await keyOwners(request, env);
  let data = null;
  for (const slot of slots) {
    const saved = await cacheGet(env, `getkey:${slot}`);
    if (saved && GETKEY_FORMAT.test(saved.key) && Number(saved.expiresAt) > Date.now()) {
      data = { key: saved.key, expiresAt: Number(saved.expiresAt), from: slot.startsWith("dev:") ? "device" : "account" };
      break;
    }
  }
  let progress = null;
  for (const slot of slots) {
    const p = await cacheGet(env, `gkp:${slot}`);
    if (p && [1, 2].includes(p.cp) && (!progress || p.cp > progress.cp)) progress = p;
  }
  return withDevice(ok({ data, progress, signedIn: Boolean(user) }), setCookie);
}

async function handleMyKeyPut(request, env) {
  const { slots, setCookie } = await keyOwners(request, env);
  const body = await request.json().catch(() => ({}));
  const key = String(body.key || "");
  const expiresAt = Math.floor(Number(body.expiresAt) || 0);
  const left = expiresAt - Date.now();
  if (!GETKEY_FORMAT.test(key)) return bad(400, "That isn't a Lucrit key.");
  if (left <= 0 || left > GETKEY_MAX_MS + 60_000) return bad(400, "That key's expiry doesn't look right.");
  for (const slot of slots) {
    await cachePut(env, `getkey:${slot}`, { key, expiresAt }, Math.ceil(left / 1000));
    await env.DB.prepare(`DELETE FROM cache WHERE k = ?`).bind(`gkp:${slot}`).run().catch(() => {});
  }
  return withDevice(ok({ data: { key, expiresAt } }), setCookie);
}

/**
 * POST /api/getkey/progress { cp: 1|2, via } — "this visitor finished checkpoint
 * <cp>", kept for the 3-hour key session on the device (and account, if any).
 * Never goes backwards: reporting 1 after 2 keeps 2.
 */
async function handleGetKeyProgress(request, env) {
  const body = await request.json().catch(() => ({}));
  const cp = Number(body.cp);
  if (![1, 2].includes(cp)) return bad(400, "cp must be 1 or 2.");
  if (!(await underLimit(env, "gkp:" + clientIp(request), 30, 3600))) return ok({ saved: false });
  const via = body.via === "linkvertise" ? "linkvertise" : "lootlabs";
  const { slots, setCookie } = await keyOwners(request, env);
  for (const slot of slots) {
    const had = await cacheGet(env, `gkp:${slot}`);
    if (had && had.cp >= cp) continue;
    await cachePut(env, `gkp:${slot}`, { cp, via, at: Date.now() }, GETKEY_PROGRESS_SEC);
  }
  return withDevice(ok({ saved: true }), setCookie);
}

/**
 * POST /api/admin/log — lets the panel record things that didn't go through
 * this Worker, i.e. Get Key actions done straight against Firebase from the
 * Keys tab. Staff-only; only "Key …" actions, so it can't forge other entries.
 */
async function handleAdminLogWrite(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  const body = await request.json().catch(() => ({}));
  const action = String(body.action || "").trim();
  if (!/^Key(s)? /i.test(action) && !/^Expired keys /i.test(action)) return bad(400, "Only key actions can be logged here.");
  await adminLog(env, action, String(body.target || ""), String(body.detail || ""));
  return ok({ data: { logged: true } });
}

async function handleScriptVerify(request, env, { id }, ctx) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const row = await env.DB.prepare(
    `SELECT id, title, verified FROM scripts WHERE id = ?`
  ).bind(id).first();
  if (!row) return bad(404, "That script doesn't exist.");

  const body = await request.json().catch(() => ({}));
  const verified = body.verified !== false;
  if (Boolean(row.verified) === verified)
    return ok({ data: { id: row.id, verified } });

  await env.DB.prepare(`UPDATE scripts SET verified = ? WHERE id = ?`)
    .bind(verified ? 1 : 0, row.id).run();
  await adminLog(env, verified ? "Verified" : "Unverified", row.title);

  const after = modLog(env,
    verified ? "Script verified" : "Verification removed",
    `**${row.title}**`, verified ? 0x66bb6a : 0xffa726);
  if (ctx?.waitUntil) ctx.waitUntil(after); else after.catch(() => {});

  return ok({ data: { id: row.id, verified } });
}

/**
 * A creator editing their own script.
 *
 * There was no edit route at all before this, which meant `syncScriptPosts`
 * existed and nothing but the admin panel ever called it — a creator who got
 * their description wrong had exactly one option, delete and republish, which
 * loses the script's views, its likes, its URL and its Discord post.
 *
 * What is editable is deliberately narrow: description, thumbnail, tags, key
 * requirement and link. NOT the title, game or category — those decide which
 * Discord channel the script lives in and what its page is called, and letting
 * them change would mean a script silently migrating between channels. NOT the
 * code, because the code is what people paid an unlock to see. And obviously
 * not `verified`, which is the site's word, not the author's.
 */
async function handleScriptUpdate(request, env, { id }, ctx) {
  const user = await currentUser(request, env);
  if (!user) return bad(401, "Sign in first.");

  const row = await env.DB.prepare(
    `SELECT s.*, u.username AS author FROM scripts s
       JOIN users u ON u.id = s.author_id WHERE s.id = ? AND s.removed = 0`
  ).bind(id).first();
  if (!row) return bad(404, "That script doesn't exist.");
  if (row.author_id !== user.id) return bad(403, "That isn't your script.");

  if (!(await underLimit(env, `edit:${user.id}`, 20, 3600)))
    return bad(429, "That's a lot of edits. Try again shortly.");

  const body = await request.json().catch(() => ({}));
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

  let descr = row.descr;
  if (has("desc")) {
    descr = String(body.desc || "").trim();
    const words = descr.split(/\s+/).filter(Boolean).length;
    if (words < MIN_DESC_WORDS)
      return bad(400, `The description needs at least ${MIN_DESC_WORDS} words.`);
    if (descr.length > SCRIPT_LIMITS.descr) return bad(400, "That description is too long.");
  }

  let tags = row.tags;
  if (has("tags")) {
    const list = (Array.isArray(body.tags) ? body.tags : [])
      .map((t) => String(t || "").trim().slice(0, SCRIPT_LIMITS.tag))
      .filter(Boolean).slice(0, 6);
    if (!list.length) return bad(400, "Add at least one tag.");
    tags = JSON.stringify(list);
  }

  let thumbnail = row.thumbnail;
  if (has("thumbnail")) {
    const raw = String(body.thumbnail || "").trim();
    // The page shows our own /api/thumbs URL; sending that back means "unchanged".
    thumbnail = raw.startsWith(`/api/thumbs/${id}`) ? row.thumbnail : cleanThumbnail(raw);
    if (!thumbnail) return bad(400, "That thumbnail isn't a supported image or Roblox link.");
  }

  let link = row.link;
  if (has("link")) {
    const raw = String(body.link || "").trim();
    link = raw ? safeSocial(raw, LINK_HOSTS) : "";
    if (raw && !link) return bad(400, "That link isn't on a host we allow.");
  }

  const keyless = has("keyless") ? (body.keyless === false ? 0 : 1) : row.keyless;

  await env.DB.prepare(
    `UPDATE scripts SET descr = ?, tags = ?, thumbnail = ?, link = ?, keyless = ? WHERE id = ?`
  ).bind(descr, tags, thumbnail, link, keyless, id).run();

  const now = await env.DB.prepare(
    `SELECT s.*, u.username AS author FROM scripts s
       JOIN users u ON u.id = s.author_id WHERE s.id = ?`
  ).bind(id).first();

  // What actually changed, so the Discord edit is not a silent no-op and the
  // mod log says something useful.
  const changed = [];
  if (row.descr !== now.descr) changed.push("description");
  if (row.tags !== now.tags) changed.push("tags");
  if (row.thumbnail !== now.thumbnail) changed.push("thumbnail");
  if (row.link !== now.link) changed.push("link");
  if (row.keyless !== now.keyless) changed.push("key requirement");

  if (changed.length) {
    const after = (async () => {
      const ok = await syncScriptPosts(env, now, now.author, { state: "live" });
      if (!ok) await queueDiscord(env, "sync", id, "edit did not reach every post");
    })();
    if (ctx?.waitUntil) ctx.waitUntil(after); else after.catch(() => {});
  }

  return ok({
    data: publicScript(now, { mine: true }),
    changed,
  });
}

async function handleScriptDelete(request, env, { id }, ctx) {
  const user = await currentUser(request, env);
  if (!user) return bad(401, "Sign in first.");

  const row = await env.DB.prepare(
    `SELECT s.*, u.username AS author FROM scripts s
       JOIN users u ON u.id = s.author_id WHERE s.id = ?`
  ).bind(id).first();
  if (!row) return bad(404, "That script doesn't exist.");

  const admin = env.ADMIN_USER_ID && user.id === env.ADMIN_USER_ID;
  if (row.author_id !== user.id && !admin) return bad(403, "That isn't your script.");

  // Soft delete: the row stays so counts and any payout history survive, but
  // nothing that lists or serves scripts will look at it again.
  await env.DB.prepare(`UPDATE scripts SET removed = 1 WHERE id = ?`).bind(id).run();

  // ...and Discord has to hear about it. Without this the server keeps a live
  // "Get Script" button for something the site will answer 404 to — the exact
  // reason script_posts stores message ids in the first place.
  const after = Promise.all([
    retireScriptPosts(env, row, row.author),
    modLog(env, "Script removed", `**${row.title}** by @${row.author}`, 0xef5350),
  ]);
  if (ctx?.waitUntil) ctx.waitUntil(after); else after.catch(() => {});

  return ok({ data: { id } });
}

async function handleScriptLike(request, env, { id }) {
  const user = await currentUser(request, env);
  if (!user) return bad(401, "Sign in to like a script.");

  const exists = await env.DB.prepare(
    `SELECT 1 FROM likes WHERE user_id = ? AND script_id = ?`
  ).bind(user.id, id).first();

  if (exists) {
    await env.DB.prepare(`DELETE FROM likes WHERE user_id = ? AND script_id = ?`)
      .bind(user.id, id).run();
  } else {
    const script = await env.DB.prepare(
      `SELECT 1 FROM scripts WHERE id = ? AND removed = 0`).bind(id).first();
    if (!script) return bad(404, "That script doesn't exist.");
    await env.DB.prepare(`INSERT INTO likes (user_id, script_id, at) VALUES (?, ?, ?)`)
      .bind(user.id, id, nowSec()).run();
  }

  const { count } = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM likes WHERE script_id = ?`).bind(id).first();
  return ok({ data: { liked: !exists, likes: count } });
}

async function handleScriptReport(request, env, { id }) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `report:${ip}`, 10, 3600)))
    return bad(429, "Too many reports from this connection.");

  const user = await currentUser(request, env);
  const { reason } = await request.json().catch(() => ({}));

  await env.DB.prepare(
    `INSERT INTO reports (id, script_id, reporter, reason, at) VALUES (?, ?, ?, ?, ?)`
  ).bind("r_" + randomHex(8), id, user ? user.id : "", String(reason || "").slice(0, 500), nowSec()).run();

  return ok({ data: { reported: true } });
}

/* ══════════════════════════════════════════════════════════════════ unlocks ══ */

/**
 * The sponsor step, in three parts.
 *
 *   start    the site asks where to send the visitor. We mint a click id,
 *            remember what it is for, and hand back the provider's link.
 *   postback the provider's servers call us when the visitor finishes. No
 *            Origin header, no cookies — it is a machine, not a browser. This
 *            is safe because it only marks a click id done; reading anything
 *            back still goes through claim.
 *   claim    the site says "I finished, click id X". We look it up, and only
 *            if the provider marked it done do we write a grant.
 *
 * WITHOUT A PROVIDER TOKEN CONFIGURED this degrades to an unverified grant, so
 * the site keeps working — but the grant is recorded with verified = 0 and no
 * money was ever made. That is a placeholder, not a paywall, and the honest
 * thing is that it says so in /api/config rather than pretending otherwise.
 */
const LOOTLABS_API = "https://creators.lootlabs.gg/api/public";
const CLICK_TTL_SEC = 3600;

/**
 * How the locker looks and how hard it pushes.
 *
 *   tier   1 Trending & Recommended · 2 Gaming Offers · 3 Profit Maximization
 *          4 Maximum Profit + Software Products
 *   tasks  1-5 ads before the visitor reaches the script
 *   theme  1 Classic · 2 Sims · 3 Minecraft · 4 GTA · 5 Space
 *
 * Tier and task count are a revenue-versus-abandonment trade, and the right
 * answer is a judgement about the audience rather than a technical one — so
 * they are environment variables. Tuning them is a settings change and a
 * redeploy, not a code change.
 *
 * LootLabs rejects the whole request if any of these is out of range, and a
 * rejected request means no link and a visitor who cannot unlock anything.
 * So every value is clamped rather than trusted: a typo in the dashboard
 * degrades to a working locker instead of a broken one.
 */
const clampInt = (value, min, max, fallback) => {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

// Defaults, 14 Oct 2026: as EASY as LootLabs goes — ONE task, tier 1
// ("Trending & Recommended"), Classic theme. Visitors kept finding it too
// hard: tier 4 (11–13 Oct) was mostly "install this app", tiers 3 and 2
// (13 Oct) still asked for up to 5 tasks, and LootLabs only sends the visitor
// back once the locker's tasks are done — every extra task is another place
// to give up. One task earns less per unlock but loses far fewer people.
// LootLabs has no Roblox theme. Override any of these without a code change
// with LOOT_TIER / LOOT_TASKS / LOOT_THEME in Cloudflare (e.g. LOOT_TASKS=2).
const lootSettings = (env) => ({
  tier: clampInt(env.LOOT_TIER, 1, 4, 1),
  tasks: clampInt(env.LOOT_TASKS, 1, 5, 1),
  theme: clampInt(env.LOOT_THEME, 1, 5, 1),
});

/**
 * The script's own artwork, if it is something LootLabs can actually fetch.
 *
 * Publishers can upload a thumbnail as a data: URL, which lives happily in our
 * own pages but is meaningless to a third party — sending one would be a
 * megabyte of base64 in an API call that then fails validation. Only real
 * http(s) links go out.
 */
function lootThumbnail(env, script) {
  // Uploaded art is served from /api/thumbs as a real https image, so LootLabs
  // can show it too — it used to be skipped as an unfetchable data: URL.
  return thumbAbsolute(env, script);
}

/**
 * Which sponsor providers are actually wired up.
 *
 * The site shows a button per entry. It used to show LootLabs AND Linkvertise
 * unconditionally while both ran the same LootLabs code path — so picking
 * Linkvertise did something other than what it said. A provider appears here
 * only when it has credentials AND a way to verify completion; an unverifiable
 * provider is a free bypass wearing a paywall's clothes.
 */
function unlockProviders(env) {
  const live = [];
  if (env.LOOTLABS_TOKEN) live.push("lootlabs");
  // Linkvertise needs the anti-bypass token to verify with, plus somewhere to
  // send people: either a publisher id (dynamic links, built per unlock) or a
  // single hand-made link. Without one of each there is nothing to send a
  // visitor to, or no way to know they arrived honestly.
  if (env.LINKVERTISE_TOKEN && (env.LINKVERTISE_USER_ID || env.LINKVERTISE_URL))
    live.push("linkvertise");
  return live;
}

/**
 * A Linkvertise dynamic link, built per unlock.
 *
 * Their dashboard links point at one fixed destination, which is why the first
 * version of this had to park the script id in sessionStorage and hope the
 * visitor came back in the same tab. Dynamic links take the destination as a
 * base64 parameter, so the return URL can name the script itself — the same
 * property `puid` gives us on the LootLabs side, and a much better one to rely
 * on than a client-side hint.
 *
 * Format is `link-to.net/{publisherId}/{nonce}/dynamic?r={base64(target)}`.
 * The nonce is theirs, not ours; it only has to vary.
 */
function linkvertiseLink(env, target, nonce) {
  const id = encodeURIComponent(String(env.LINKVERTISE_USER_ID));
  // btoa is not available in Workers for arbitrary bytes, and the target is
  // URI-encoded first exactly as their own script does it.
  const encoded = base64Url(encodeURI(target));
  return `https://link-to.net/${id}/${nonce}/dynamic?r=${encoded}`;
}

/** Base64 of a string, standard alphabet — what their `r` parameter expects. */
function base64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * Linkvertise verification.
 *
 * Their model is the mirror image of LootLabs'. There is no postback: when the
 * visitor finishes the ad-step, Linkvertise redirects them back carrying a
 * `hash`, and we ask their API whether that hash is real.
 *
 * "you can only verify the hash once" — it is consumed on the first check, so
 * a hash cannot be shared, replayed, or handed round a Discord.
 *
 * Fails CLOSED, unlike the human check. A bot check that locks people out is
 * worse than the bots it stops; an unlock that opens on a failed verification
 * is just giving the script away, which is the exact thing this exists to
 * prevent. If Linkvertise is unreachable the visitor is told to try again.
 */
async function linkvertiseVerified(env, hash, note) {
  // Their docs call it "a random string of 64 characters"; it has always been
  // hex in practice, but nothing promises that, and rejecting a real hash on
  // its shape is a silent, total failure. Shape is only a sanity limit here —
  // Linkvertise's answer is the actual check.
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(String(hash || ""))) {
    await linkvertiseNote(env, note, { ok: false, why: "no usable hash on the return URL" });
    return false;
  }
  try {
    const url = "https://publisher.linkvertise.com/api/v1/anti_bypassing"
      + `?token=${encodeURIComponent(env.LINKVERTISE_TOKEN)}`
      + `&hash=${encodeURIComponent(hash)}`;
    const res = await fetch(url, { method: "POST", signal: AbortSignal.timeout(8000) });
    const raw = (await res.text()).trim();
    // Documented as a bare TRUE / FALSE. Accept the JSON shapes it could grow
    // into, but never treat anything else as a pass.
    let pass = /^"?true"?$/i.test(raw);
    if (!pass) {
      try {
        const j = JSON.parse(raw);
        pass = j === true || j?.status === true || j?.valid === true || j?.data?.status === true;
      } catch { /* not JSON */ }
    }
    await linkvertiseNote(env, note, { ok: pass, http: res.status, said: raw.slice(0, 160) });
    return pass;
  } catch (err) {
    console.warn("linkvertise unreachable", err?.message);
    await linkvertiseNote(env, note, { ok: false, why: "unreachable: " + String(err?.message || err).slice(0, 80) });
    return false;
  }
}

/**
 * What Linkvertise said, kept for a week.
 *
 * Seven Linkvertise unlocks were started on the live site and none was ever
 * claimed, with nothing anywhere to say why. These rows say it: whether a hash
 * came back at all, and what their API answered (never the token).
 *   SELECT k, v FROM cache WHERE k LIKE 'lvdiag:%' ORDER BY expires DESC
 */
async function linkvertiseNote(env, key, info) {
  if (!key) return;
  console.log("linkvertise", key, JSON.stringify(info));
  await env.DB.prepare(`INSERT OR REPLACE INTO cache (k, v, expires) VALUES (?, ?, ?)`)
    .bind("lvdiag:" + key, JSON.stringify({ at: nowSec(), ...info }), nowSec() + 86400 * 7)
    .run().catch(() => {});
}

/**
 * GET /api/unlock/lv/<clickId>?hash=… — where Linkvertise sends the visitor.
 *
 * WHY THIS EXISTS: the old return address was `/?unlocked=<script>`, and
 * Linkvertise adds its proof as `?hash=…` — a SECOND question mark. The page
 * then read `unlocked` as "s_123?hash=abc…", found no hash at all, and quietly
 * did nothing. Every Linkvertise unlock on the live site died exactly there
 * (7 started, 0 claimed).
 *
 * Now the return address is a path with no query string of its own, so
 * `?hash=` lands cleanly, and the server checks the hash the instant the
 * visitor arrives — their hash is only good for a few seconds, which a page
 * that first loads a 3D scene and a library could easily miss. A good hash
 * marks the click done, exactly like a LootLabs postback, and the visitor is
 * sent on to the normal claim with their click id. Nothing about the visitor's
 * IP or session is involved, so phones that change address mid-trip are fine.
 */
async function handleLinkvertiseReturn(request, env, { id: clickId }) {
  const url = new URL(request.url);
  const click = await env.DB.prepare(
    `SELECT script_id, subject, provider, done FROM unlock_clicks WHERE click_id = ? AND expires > ?`
  ).bind(clickId, nowSec()).first();
  if (!click || click.provider !== "linkvertise")
    return goTo("/?lv=expired");
  const subject = String(click.subject || "");

  if (!click.done && unlockProviders(env).includes("linkvertise")) {
    // `hash` normally; dig it out of the raw query too, in case it arrives
    // glued on with a stray `?` or under a different separator.
    const hash = url.searchParams.get("hash")
      || (/[?&]hash=([A-Za-z0-9_-]+)/.exec(decodeURIComponent(url.search)) || [])[1] || "";
    if (await linkvertiseVerified(env, hash, clickId)) {
      await env.DB.prepare(`UPDATE unlock_clicks SET done = 1 WHERE click_id = ? AND done = 0`)
        .bind(clickId).run();
    }
  }
  // A two-step script unlock: back to its page, which checks the step itself.
  if (subject.startsWith("flow:")) return goTo("/unlock/linkvertise");

  // A Get Key checkpoint: record the step on the key flow, then back to /getkey.
  const gk = /^getkey:([a-f0-9]{32}):([12])$/.exec(subject);
  if (gk) {
    const fresh = await env.DB.prepare(`SELECT done FROM unlock_clicks WHERE click_id = ?`).bind(clickId).first();
    const state = (await cacheGet(env, "gk:" + gk[1])) || {};
    if (fresh?.done) {
      state["s" + gk[2]] = true;
      await cachePut(env, "gk:" + gk[1], state, GK_TTL_SEC);
      await env.DB.prepare(`DELETE FROM unlock_clicks WHERE click_id = ?`).bind(clickId).run();
      return goTo(`/getkey?step=${gk[2]}&lv=${gk[1]}`);
    }
    return goTo(`/getkey?lv=failed`);
  }

  // Either way, back to the script; the claim says plainly if it failed.
  // Relative, so they stay on whichever of our domains they came in on.
  return goTo(`/?unlocked=${encodeURIComponent(click.script_id)}&click=${encodeURIComponent(clickId)}`);
}

/** A redirect nothing may cache: it carries a one-time unlock. */
function goTo(location) {
  return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

function unlockConfigured(env) {
  return unlockProviders(env).length > 0;
}

async function handleUnlockStart(request, env) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `unlock:${ip}`, 30, 600)))
    return bad(429, "Too many unlocks from this connection. Try again shortly.");

  const { scriptId, provider } = await request.json().catch(() => ({}));
  const script = await env.DB.prepare(
    `SELECT id, title, thumbnail FROM scripts WHERE id = ? AND removed = 0`).bind(scriptId).first();
  if (!script) return bad(404, "That script doesn't exist.");

  const user = await currentUser(request, env);

  // Before the sponsor step, not after it. Somebody who is not in the server
  // must not be sent through a set of offers only to be refused at the end.
  const blocked = await discordBlock(env, user);
  if (blocked) return bad(403, blocked.error, { discord: blocked.discord });

  const subject = await grantSubject(request, env, user);
  const clickId = randomHex(16);
  const now = nowSec();

  await env.DB.prepare(
    `INSERT INTO unlock_clicks (click_id, script_id, subject, provider, done, at, expires)
     VALUES (?, ?, ?, ?, 0, ?, ?)`
  ).bind(clickId, script.id, subject, String(provider || "").slice(0, 20), now, now + CLICK_TTL_SEC).run();

  if (!unlockConfigured(env)) {
    // Nothing to send them to. Say so plainly instead of inventing a link.
    return ok({ data: { clickId, url: "", configured: false } });
  }

  const site = env.SITE_URL || new URL(request.url).origin;

  // Linkvertise needs no per-unlock API call either way: the click row written
  // above is what ties this visitor to this script when they come back.
  if (provider === "linkvertise" && unlockProviders(env).includes("linkvertise")) {
    const url = env.LINKVERTISE_USER_ID
      // Dynamic: the destination carries the script id, so the return does too.
      // No query string of its own, so Linkvertise's `?hash=` lands cleanly.
      ? linkvertiseLink(env, `${site}/api/unlock/lv/${clickId}`,
                        clickId.replace(/\D/g, "").slice(0, 6) || "1")
      // Fixed link: one destination for everything, so which script this was
      // for is only known from the click row and the client's own hint.
      : env.LINKVERTISE_URL;
    return ok({ data: { clickId, url, configured: true, provider: "linkvertise" } });
  }

  const loot = lootSettings(env);
  try {
    const made = await lootLocker(env, script, `${site}/?unlocked=${encodeURIComponent(script.id)}&click=${clickId}`);
    if (made.error) {
      return bad(502, "The sponsor step is unavailable right now.", {
        providerStatus: made.error.status,
        providerSaid: made.error.said,
      });
    }
    return ok({ data: { clickId, url: withPuid(made.base, clickId), configured: true } });
  } catch {
    return bad(502, "Couldn't reach the sponsor step. Try again.");
  }
}

/**
 * THE PART THAT MAKES VERIFICATION POSSIBLE.
 *
 * LootLabs' postback tells us `click_id`, and that value comes from a `puid`
 * parameter attached to the link the visitor followed — ANY LootLabs link,
 * whether made through the API or by hand in their dashboard. Without it the
 * postback arrives with no way to say WHICH unlock completed.
 */
function withPuid(base, clickId) {
  return base + (base.includes("?") ? "&" : "?") + "puid=" + encodeURIComponent(clickId);
}

/**
 * One LootLabs content locker through their API, returning to `returnUrl`.
 * Resolves to `{ base }` (the loot link, before `puid`) or `{ error }`.
 */
async function lootLocker(env, script, returnUrl, label = "") {
  const loot = lootSettings(env);
  const thumb = lootThumbnail(env, script);
  // Kept well under the edge's own patience. A 15s wait here meant the
  // platform gave up first and returned its own HTML 502, which no amount of
  // try/catch could turn into a useful message.
  const res = await fetch(LOOTLABS_API + "/content_locker", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.LOOTLABS_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({
      // LootLabs caps the title at 30 characters and rejects longer ones.
      // With a step label the title reads "Step 1/2 · <script>", cut to fit.
      title: (label ? `${label} · ${script.title}` : String(script.title)).slice(0, 30),
      url: returnUrl,
      tier_id: loot.tier,
      number_of_tasks: loot.tasks,
      theme: loot.theme,
      // The script's own artwork on the locker tells the visitor they are
      // still in the right place mid-sponsor-step.
      ...(thumb ? { thumbnail: thumb } : {}),
    }),
    signal: AbortSignal.timeout(8000),
  });

  const raw = await res.text();
  let data = {};
  try { data = JSON.parse(raw); } catch { /* provider sent something else */ }

  // LootLabs' docs show `message` as an object, but the live API returns it
  // as a single-element ARRAY:
  //   {"type":"created","message":[{"short":"...","loot_url":"..."}]}
  // Accept both shapes so a future doc-shaped response keeps working too.
  const envelope = Array.isArray(data?.message) ? data.message[0] : data?.message;
  const base = envelope?.loot_url || data?.loot_url || "";
  if (!base) {
    // Say what the provider actually replied; the token is never echoed.
    console.warn("lootlabs rejected", res.status, raw.slice(0, 300));
    return { error: { status: res.status, said: raw.slice(0, 200) } };
  }
  return { base };
}

/* ============================================================
   Two-step unlock (LootLabs), /unlock/lootlabs
   ============================================================

   The Script Maniac Hub way, with real anti-bypass:

     script page → "Unlock with LootLabs" → /unlock/lootlabs  (Step 1 of 2)
       → LootLabs → back to /unlock/lootlabs                   (Step 2 of 2)
       → LootLabs → back to /unlock/lootlabs → the script, open.

   Each step is a fresh click id carried to LootLabs as `puid`; LootLabs'
   postback marks it done when the visitor really finishes. A step only
   advances when ITS click came back done, so landing on /unlock/lootlabs by
   typing the address (or replaying the page) gets nothing — the SMH
   referrer check could be faked; a postback can't.

   Links: if LOOTLABS_LINKS is set (comma-separated loot links made by hand in
   the LootLabs dashboard, destination https://lucritscripts.site/unlock/lootlabs),
   step N uses link N — no API call. Otherwise each step gets a locker from the
   API that returns to the same page. The flow itself lives in the `cache`
   table under `flow:<id>`, so there is no schema change.
*/

const FLOW_STEPS = 2;
const FLOW_TTL_SEC = 2 * 3600;

// The two real LootLabs links, made in the Creator's Panel on 15 Oct 2026:
// "Lucrit Unlock - Step 1" → /unlock/lootlabs?step=1 and "… Step 2" →
// /unlock/lootlabs?step=2 (LootLabs merges links that share a destination, so
// each step needs its own). Roblox theme, "Trending and Recommendations" tier,
// max 4 tasks each (Gaming Offers was tried briefly and reverted) —
// change those in the LootLabs dashboard, not here. LOOTLABS_LINKS in
// Cloudflare overrides these if it's ever set.
const DEFAULT_LOOT_LINKS = [
  "https://lootdest.org/s?gBsJVZu6",
  "https://lootdest.org/s?3c4ePbHu",
];

function flowLinks(env) {
  const set = String(env.LOOTLABS_LINKS || "").split(/[\s,]+/).map((x) => x.trim())
    .filter((x) => /^https:\/\/[^\s]+$/i.test(x));
  if (set.length) return set;
  return env.LOOTLABS_LINKS === "api" ? [] : DEFAULT_LOOT_LINKS;
}

async function flowLoad(env, id) {
  if (!/^[a-f0-9]{32}$/.test(String(id || ""))) return null;
  return cacheGet(env, "flow:" + id);
}
const flowSave = (env, id, flow) => cachePut(env, "flow:" + id, flow, FLOW_TTL_SEC);

function flowView(id, flow, script) {
  return {
    flowId: id, step: flow.step, total: flow.total, provider: flow.p,
    // Whether a step is out with LootLabs right now (so the page knows to
    // check on arrival rather than offer the button again).
    out: Boolean(flow.click),
    script: script ? {
      id: script.id, title: script.title, author: script.author || "",
      kind: script.kind || "script",
      slug: String(script.id).replace(/^[sx]_/, ""),
      thumbnail: script.kind === "executor" ? (/^https:\/\//i.test(script.thumbnail || "") ? script.thumbnail : "") : thumbPublic(script),
    } : null,
  };
}

async function flowScript(env, id) {
  // Executors go through the same two sponsor steps (18 Oct 2026): what the
  // grant unlocks for them is the download link. Shaped like a script so the
  // rest of the flow doesn't care which it is.
  if (String(id).startsWith("x_")) {
    const x = await env.DB.prepare(
      `SELECT id, name AS title, developer AS author, logo AS thumbnail FROM executors WHERE id = ? AND removed = 0`
    ).bind(id).first();
    return x ? { ...x, author_id: "executor", kind: "executor" } : null;
  }
  // The thumbnail as a short marker rather than the whole data: URL — the
  // page only needs its /api/thumbs address, never the bytes.
  return env.DB.prepare(
    `SELECT s.id, s.title, s.author_id, u.username AS author,
            CASE WHEN s.thumbnail LIKE 'data:%'
                 THEN 'thumb:' || length(s.thumbnail) || ':' || substr(s.thumbnail, -40)
                 ELSE s.thumbnail END AS thumbnail
       FROM scripts s JOIN users u ON u.id = s.author_id
      WHERE s.id = ? AND s.removed = 0 AND u.banned = 0`).bind(id).first();
}

/** Linkvertise can run a flow only with dynamic links (a publisher id) + anti-bypass. */
const linkvertiseFlowOn = (env) => unlockProviders(env).includes("linkvertise") && Boolean(env.LINKVERTISE_USER_ID);
const FLOW_NAMES = { lootlabs: "LootLabs", linkvertise: "Linkvertise" };

/** POST /api/unlock/flow { scriptId, provider } — begin at step 1. */
async function handleFlowStart(request, env, _params, ctx) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `flow:${ip}`, 30, 600)))
    return bad(429, "Too many unlocks from this connection. Try again shortly.");

  const body = await request.json().catch(() => ({}));
  const provider = body.provider === "linkvertise" ? "linkvertise" : "lootlabs";
  if (provider === "linkvertise" && !linkvertiseFlowOn(env))
    return bad(503, "Linkvertise isn't switched on yet.");
  if (provider === "lootlabs" && !env.LOOTLABS_TOKEN && !flowLinks(env).length)
    return bad(503, "LootLabs isn't switched on yet.");

  const { scriptId } = body;
  const script = await flowScript(env, String(scriptId || ""));
  if (!script) return bad(404, script === null && String(scriptId || "").startsWith("x_") ? "That executor doesn't exist." : "That script doesn't exist.");

  const user = await currentUser(request, env);
  const blocked = await discordBlock(env, user);
  if (blocked) return bad(403, blocked.error, { discord: blocked.discord });

  const id = randomHex(16);
  const flow = { s: script.id, p: provider, step: 1, total: FLOW_STEPS, click: "", at: nowSec() };
  await flowSave(env, id, flow);
  statServer(env, request, "start_" + provider, script.id, ctx);
  return ok({ data: flowView(id, flow, script) });
}

/** GET /api/unlock/flow?id= — where a flow is up to. */
async function handleFlowGet(request, env) {
  const id = new URL(request.url).searchParams.get("id");
  const flow = await flowLoad(env, id);
  if (!flow) return bad(404, "That unlock has expired. Start again from the script.");
  return ok({ data: flowView(id, flow, await flowScript(env, flow.s)) });
}

/** POST /api/unlock/flow/go { flowId } — the link for the current step. */
async function handleFlowGo(request, env) {
  const { flowId } = await request.json().catch(() => ({}));
  const flow = await flowLoad(env, flowId);
  if (!flow) return bad(404, "That unlock has expired. Start again from the script.");
  const script = await flowScript(env, flow.s);
  if (!script) return bad(404, "That script doesn't exist.");

  // A new click per attempt: a step abandoned half-way and retried must not
  // be satisfied by anything but its own completion.
  const clickId = randomHex(16);
  const now = nowSec();
  const provider = flow.p === "linkvertise" ? "linkvertise" : "lootlabs";
  await env.DB.prepare(
    `INSERT INTO unlock_clicks (click_id, script_id, subject, provider, done, at, expires)
     VALUES (?, ?, ?, ?, 0, ?, ?)`
  ).bind(clickId, script.id, "flow:" + flowId, provider, now, now + CLICK_TTL_SEC).run();
  if (flow.click) await env.DB.prepare(`DELETE FROM unlock_clicks WHERE click_id = ? AND done = 0`).bind(flow.click).run();
  flow.click = clickId;
  await flowSave(env, flowId, flow);

  const site = env.SITE_URL || new URL(request.url).origin;

  // Linkvertise: a dynamic link per step that comes back through
  // /api/unlock/lv/<click>, where the anti-bypass hash is checked on arrival.
  if (provider === "linkvertise") {
    if (!linkvertiseFlowOn(env)) return bad(503, "Linkvertise isn't switched on yet.");
    const url = linkvertiseLink(env, `${site}/api/unlock/lv/${clickId}`, clickId.replace(/\D/g, "").slice(0, 6) || "1");
    return ok({ data: { url, step: flow.step, total: flow.total } });
  }

  const links = flowLinks(env);
  try {
    let base = links.length ? links[Math.min(flow.step, links.length) - 1] : "";
    if (!base) {
      // Its own LootLabs locker for each step — Step 1/2, then Step 2/2.
      const made = await lootLocker(env, script, `${site}/unlock/lootlabs`, `Step ${flow.step}/${flow.total}`);
      if (made.error) return bad(502, "The sponsor step is unavailable right now.",
        { providerStatus: made.error.status, providerSaid: made.error.said });
      base = made.base;
    }
    return ok({ data: { url: withPuid(base, clickId), step: flow.step, total: flow.total } });
  } catch {
    return bad(502, "Couldn't reach LootLabs. Try again.");
  }
}

/**
 * POST /api/unlock/flow/check { flowId } — back from LootLabs.
 *
 * Advances one step only if this step's click came back done. The postback
 * can trail the visitor by a few seconds, so wait a little, then answer
 * `pending` and let the page keep asking (same as the one-step claim).
 */
async function handleFlowCheck(request, env, _params, ctx) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `flowcheck:${ip}`, 60, 600)))
    return bad(429, "Too many attempts. Try again shortly.");

  const { flowId } = await request.json().catch(() => ({}));
  const flow = await flowLoad(env, flowId);
  if (!flow) return bad(404, "That unlock has expired. Start again from the script.");
  if (!flow.click) return bad(400, `Press the button to start step ${flow.step}.`, { step: flow.step });

  const read = () => env.DB.prepare(`SELECT done FROM unlock_clicks WHERE click_id = ? AND expires > ?`)
    .bind(flow.click, nowSec()).first();
  let click = await read();
  for (let i = 0; click && !click.done && i < 6; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    click = await read();
  }
  if (!click) {
    flow.click = "";
    await flowSave(env, flowId, flow);
    return bad(400, `Step ${flow.step} expired. Press the button to do it again.`, { step: flow.step });
  }
  if (!click.done) return bad(409, `Waiting for ${FLOW_NAMES[flow.p] || "the sponsor"} to confirm this step…`, { pending: true, step: flow.step });

  // This step is real. Spend its click so it can't count twice.
  await env.DB.prepare(`DELETE FROM unlock_clicks WHERE click_id = ?`).bind(flow.click).run();
  flow.click = "";
  flow.step += 1;

  if (flow.step <= flow.total) {
    await flowSave(env, flowId, flow);
    const script = await flowScript(env, flow.s);
    return ok({ data: { ...flowView(flowId, flow, script), advanced: true } });
  }

  // All steps done: the same grant and event the one-step claim writes.
  const script = String(flow.s).startsWith("x_")
    ? await flowScript(env, flow.s)
    : await env.DB.prepare(`SELECT id, author_id, title FROM scripts WHERE id = ? AND removed = 0`)
      .bind(flow.s).first();
  if (!script) return bad(404, "That script doesn't exist.");
  const user = await currentUser(request, env);
  const subject = await grantSubject(request, env, user);
  const now = nowSec();
  await env.DB.prepare(
    `INSERT INTO grants (subject, script_id, provider, verified, at, expires)
     VALUES (?, ?, ?, 1, ?, ?)
     ON CONFLICT(subject, script_id) DO UPDATE SET
       verified = MAX(grants.verified, excluded.verified),
       at = excluded.at,
       expires = excluded.expires`
  ).bind(subject, script.id, flow.p || "lootlabs", now, now + grantMinutes(env) * 60).run();
  await env.DB.prepare(
    `INSERT INTO unlock_events (id, script_id, author_id, subject, provider, verified, at)
     VALUES (?, ?, ?, ?, ?, 1, ?)`
  ).bind("e_" + randomHex(8), script.id, script.author_id, subject, flow.p || "lootlabs", now).run();
  statServer(env, request, "unlock_" + (flow.p === "linkvertise" ? "linkvertise" : "lootlabs"), script.id, ctx);
  await env.DB.prepare(`DELETE FROM cache WHERE k = ?`).bind("flow:" + flowId).run().catch(() => {});

  const full = await flowScript(env, script.id);
  return ok({ data: { done: true, unlockedFor: grantMinutes(env) * 60, ...flowView(flowId, { ...flow, step: flow.total }, full) } });
}

/** Called by the provider's servers, never by a browser. */
async function handleUnlockPostback(request, env) {
  const url = new URL(request.url);
  const clickId = String(url.searchParams.get("click_id") || url.searchParams.get("click") || "");
  if (!clickId) return bad(400, "missing click_id");

  // LootLabs calls this once PER COMPLETED TASK, each with its own
  // unique_id. `done` counts them (a retried postback with the same
  // unique_id is ignored), so the dashboard can see how far people get.
  const uniq = String(url.searchParams.get("unique_id") || "").slice(0, 120);
  if (uniq) {
    const key = "lootpb:" + uniq;
    const seen = await env.DB.prepare(`SELECT 1 FROM cache WHERE k = ?`).bind(key).first().catch(() => null);
    if (seen) return new Response("ok", { status: 200, headers: { "Cache-Control": "no-store" } });
    await env.DB.prepare(`INSERT OR IGNORE INTO cache (k, v, expires) VALUES (?, ?, ?)`)
      .bind(key, clickId.slice(0, 64), nowSec() + 86400 * 3).run().catch(() => {});
  }
  await env.DB.prepare(
    `UPDATE unlock_clicks SET done = done + 1 WHERE click_id = ? AND expires > ?`
  ).bind(clickId, nowSec()).run();

  // Providers expect a bare 200, not our JSON envelope.
  return new Response("ok", { status: 200, headers: { "Cache-Control": "no-store" } });
}

async function handleUnlockClaim(request, env, _params, ctx) {
  const ip = clientIp(request);
  if (!(await underLimit(env, `claim:${ip}`, 40, 600)))
    return bad(429, "Too many attempts. Try again shortly.");

  const { scriptId, clickId, hash } = await request.json().catch(() => ({}));
  const script = await env.DB.prepare(
    `SELECT id, author_id FROM scripts WHERE id = ? AND removed = 0`).bind(scriptId).first();
  if (!script) return bad(404, "That script doesn't exist.");

  const user = await currentUser(request, env);
  const subject = await grantSubject(request, env, user);
  const now = nowSec();

  let verified = 0;
  let provider = "";

  // ── Linkvertise ────────────────────────────────────────────────────────
  // Proof is the hash they came back with, not a click id we can look up.
  // We still require a click row we minted for THIS subject and script, so a
  // valid hash cannot be pointed at a script the visitor never started.
  if (hash && unlockProviders(env).includes("linkvertise")) {
    // (The fixed-link setup, LINKVERTISE_URL, still comes back this way.)
    const pending = clickId
      ? await env.DB.prepare(
          `SELECT click_id FROM unlock_clicks
            WHERE click_id = ? AND script_id = ? AND provider = 'linkvertise' AND expires > ?`
        ).bind(String(clickId), script.id, now).first()
      : await env.DB.prepare(
          `SELECT click_id FROM unlock_clicks
            WHERE subject = ? AND script_id = ? AND provider = 'linkvertise' AND expires > ?
            ORDER BY at DESC LIMIT 1`
        ).bind(subject, script.id, now).first();

    if (!pending) return bad(400, "Start the unlock from the script page first.");
    if (!(await linkvertiseVerified(env, hash, pending.click_id)))
      return bad(400, "That unlock couldn't be verified. Try the sponsor step again.");

    await env.DB.prepare(`DELETE FROM unlock_clicks WHERE click_id = ?`).bind(pending.click_id).run();
    verified = 1;
    provider = "linkvertise";

  // ── LootLabs ───────────────────────────────────────────────────────────
  // Proof is a click id their postback already marked done.
  } else if (unlockConfigured(env)) {
    const readClick = () => env.DB.prepare(
      `SELECT script_id, subject, provider, done FROM unlock_clicks
        WHERE click_id = ? AND expires > ?`
    ).bind(String(clickId || ""), now).first();
    let click = await readClick();

    // THE BUG THAT LOST REAL UNLOCKS: LootLabs sends the visitor back the
    // moment the last task finishes, and its postback (the proof) often lands
    // a few seconds AFTER that. The claim ran first, found the click not yet
    // confirmed, and refused — then the postback arrived and marked it done
    // with nobody left to claim it. (That exact row was in the database: a
    // finished, paid unlock that never opened.) So wait a few seconds here,
    // and if it still hasn't arrived, tell the page to keep asking.
    for (let i = 0; click && !click.done && click.provider !== "linkvertise" && i < 6; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      click = await readClick();
    }

    // A click id for a different script, or one the provider never confirmed,
    // is not proof of anything. (It is NOT tied to the exact connection any
    // more: signed-out visitors were keyed by IP, and phones and IPv6 change
    // address mid-trip — which refused honest unlocks. The click id is a
    // 128-bit secret and single-use, which is what actually stops sharing.)
    if (!click) return bad(400, "That unlock couldn't be verified. Start it again from the script page.");
    if (click.script_id !== script.id) return bad(400, "That unlock was for a different script.");
    // Linkvertise is checked on the way back (handleLinkvertiseReturn), so
    // there is nothing to wait for: not done means it didn't verify.
    if (!click.done && click.provider === "linkvertise")
      return bad(400, "Linkvertise didn't confirm that one. Try the Linkvertise step again.");
    if (!click.done)
      return bad(409, "Waiting for LootLabs to confirm the tasks…", { pending: true });

    // Single use, so a completed click id cannot be replayed or shared around.
    await env.DB.prepare(`DELETE FROM unlock_clicks WHERE click_id = ?`).bind(String(clickId)).run();
    verified = 1;
    provider = click.provider || "";
  }

  await env.DB.prepare(
    `INSERT INTO grants (subject, script_id, provider, verified, at, expires)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(subject, script_id) DO UPDATE SET
       verified = MAX(grants.verified, excluded.verified),
       at = excluded.at,
       expires = excluded.expires`
  ).bind(subject, script.id, provider, verified, now, now + grantMinutes(env) * 60).run();
  // `at` moves with `expires` on a repeat unlock. Leaving it at the first
  // claim's time made `expires - at` drift away from the actual window, so a
  // row could read as a six-minute grant when the window is five. Nothing
  // enforced off `at` — `expires` is the only thing checked — but a stored
  // number that means something should keep meaning it.

  // The grant says "this person may read the code". The event says "an unlock
  // happened" — a separate fact, appended, because the grant above is upserted
  // and would lose the second and third unlock by the same person.
  await env.DB.prepare(
    `INSERT INTO unlock_events (id, script_id, author_id, subject, provider, verified, at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind("e_" + randomHex(8), script.id, script.author_id, subject, provider, verified, now).run();
  if (verified) statServer(env, request, "unlock_" + (provider === "linkvertise" ? "linkvertise" : "lootlabs"), script.id, ctx);

  // The countdown starts here, so the claim says how long it runs for. Without
  // this the page would have to re-fetch the script just to learn the number
  // it is about to display.
  return ok({
    data: {
      unlocked: true,
      verified: Boolean(verified),
      unlockedFor: grantMinutes(env) * 60,
    },
  });
}

/**
 * What an author has earned.
 *
 * Only `verified` events represent money: an unverified one is an unlock that
 * happened while no sponsor provider was configured, so nobody paid for it.
 * Both are reported, separately and labelled, rather than adding them together
 * into a number that would overstate what is owed.
 */
async function handleEarnings(request, env) {
  const user = await currentUser(request, env);
  if (!user) return bad(401, "Sign in first.");

  const totals = await env.DB.prepare(
    `SELECT COUNT(*) AS unlocks,
            COALESCE(SUM(verified), 0) AS verified
       FROM unlock_events WHERE author_id = ?`
  ).bind(user.id).first();

  const { results } = await env.DB.prepare(
    `SELECT e.script_id AS id,
            COALESCE(s.title, 'Removed script') AS title,
            COUNT(*) AS unlocks,
            COALESCE(SUM(e.verified), 0) AS verified
       FROM unlock_events e
       LEFT JOIN scripts s ON s.id = e.script_id
      WHERE e.author_id = ?
      GROUP BY e.script_id
      ORDER BY verified DESC, unlocks DESC
      LIMIT 100`
  ).bind(user.id).all();

  return ok({
    data: {
      unlocks: totals?.unlocks || 0,
      verified: totals?.verified || 0,
      // So the UI can say why the number is zero rather than looking broken.
      providerLive: unlockConfigured(env),
      scripts: results || [],
    },
  });
}

/* ══════════════════════════════════════════════════════════════════ admin ══ */

/**
 * Everything behind this gate can destroy things, so the gate is one function
 * and every route calls it first.
 *
 * Returns the admin's own row on success, or a Response to send back. Callers
 * check with `instanceof Response` — that way it is impossible to write a
 * handler that forgets to return the refusal, which a boolean would allow.
 */
/**
 * Whether this request carries a live passcode ticket.
 *
 * Expired rows are deleted on the way past rather than swept on a schedule —
 * there is one admin, so the table never grows enough to need one.
 */
async function adminUnlocked(request, env) {
  const token = readCookie(request, ADMIN_COOKIE);
  if (!token) return false;

  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT expires FROM admin_gate WHERE token_hash = ?`).bind(hash).first();
  if (!row) return false;

  if (row.expires <= nowSec()) {
    await env.DB.prepare(`DELETE FROM admin_gate WHERE token_hash = ?`).bind(hash).run();
    return false;
  }
  return true;
}

async function requireAdmin(request, env) {
  // Fails closed when no passcode is configured. An admin area whose lock is
  // simply absent is worse than one that admits it is not ready: the first
  // looks protected.
  if (!env.ADMIN_PASS_HASH)
    return bad(503, "The admin passcode isn't set, so the admin area is closed.");

  if (!(await adminUnlocked(request, env)))
    return bad(423, "Enter the admin passcode.", { locked: true });

  // Whoever holds the ticket is the operator. A session, if there is one, is
  // only used to stop them suspending or deleting the account they are
  // currently using.
  return (await currentUser(request, env)) || { id: null };
}

/**
 * Reports what the admin page is allowed to draw, without leaking anything.
 *
 * Answers for anybody — that is the point, the page has to know whether to
 * show a passcode box, a sign-in prompt, or nothing at all. It never says
 * whether a passcode is correct, only whether one has already been accepted.
 */
async function handleAdminState(request, env) {
  return ok({
    data: {
      configured: Boolean(env.ADMIN_PASS_HASH),
      unlocked: Boolean(env.ADMIN_PASS_HASH) && (await adminUnlocked(request, env)),
      // The browser needs this to stretch the passcode the same way the server
      // expects. It is not a secret — a salt's job is to be unique, not
      // hidden, and it stops one precomputed table covering every site.
      salt: ADMIN_PASS_SALT,
      iterations: ADMIN_PASS_ITERATIONS,
    },
  });
}

/**
 * Trades the passcode for a ticket.
 *
 * The passcode itself is never stored and never travels as plaintext past the
 * browser. The page stretches it with PBKDF2 exactly the way account passwords
 * are handled here — 310k rounds on the machine with spare cycles, because the
 * Worker only gets 10ms — and sends the derived key. We keep a fast SHA-256 of
 * that key in ADMIN_PASS_HASH, so the environment variable is a verifier, not
 * a password: reading it off the dashboard does not let anybody in.
 */
async function handleAdminUnlock(request, env) {
  const ip = clientIp(request);
  // Ten tries per quarter hour. This passcode is the only thing between the
  // internet and the delete button, so guessing has to be slow.
  if (!(await underLimit(env, `adminpass:${ip}`, 10, 900)))
    return bad(429, "Too many attempts. Wait a few minutes.");

  if (!env.ADMIN_PASS_HASH) return bad(503, "The admin passcode isn't set.");

  const { derived } = await request.json().catch(() => ({}));
  if (!AUTH_KEY.test(String(derived || ""))) return bad(400, "That passcode isn't right.");

  const expect = await sha256Hex(String(derived));
  if (!sameSecret(expect, String(env.ADMIN_PASS_HASH)))
    return bad(400, "That passcode isn't right.");

  const token = randomHex(32);
  await env.DB.prepare(
    `INSERT INTO admin_gate (token_hash, expires) VALUES (?, ?)`
  ).bind(await sha256Hex(token), nowSec() + ADMIN_GATE_MINUTES * 60).run();

  return json(200, { ok: true, data: { unlocked: true, minutes: ADMIN_GATE_MINUTES } },
    { "Set-Cookie": cookieHeader(token, ADMIN_GATE_MINUTES * 60, ADMIN_COOKIE) });
}

async function handleAdminLock(request, env) {
  const token = readCookie(request, ADMIN_COOKIE);
  if (token) {
    await env.DB.prepare(`DELETE FROM admin_gate WHERE token_hash = ?`)
      .bind(await sha256Hex(token)).run();
  }
  return json(200, { ok: true }, { "Set-Cookie": cookieHeader("", 0, ADMIN_COOKIE) });
}

async function handleAdminOverview(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  await ensureAdminSchema(env);
  const one = async (sql, ...b) => Number((await env.DB.prepare(sql).bind(...b).first().catch(() => null))?.n || 0);
  const now = Math.floor(Date.now() / 1000);
  return ok({
    data: {
      verifiedScripts: await one(`SELECT COUNT(*) AS n FROM scripts WHERE removed = 0 AND verified = 1`),
      labeled: await one(`SELECT COUNT(*) AS n FROM scripts WHERE removed = 0 AND labels <> '[]' AND labels <> ''`),
      risky: await one(`SELECT COUNT(*) AS n FROM scripts WHERE removed = 0 AND (labels LIKE '%"risky"%' OR labels LIKE '%"banrisk"%' OR labels LIKE '%"patched"%')`),
      flagged: await one(`SELECT COUNT(*) AS n FROM scripts WHERE removed = 0 AND status <> 'approved'`),
      unlocksToday: await one(`SELECT COUNT(*) AS n FROM unlock_events WHERE at > ?`, now - 86400),
      unlocksWeek: await one(`SELECT COUNT(*) AS n FROM unlock_events WHERE at > ?`, now - 7 * 86400),
      newScriptsWeek: await one(`SELECT COUNT(*) AS n FROM scripts WHERE created_at > ?`,
        new Date((now - 7 * 86400) * 1000).toISOString()),
      newUsersWeek: await one(`SELECT COUNT(*) AS n FROM users WHERE created_at > ?`,
        new Date((now - 7 * 86400) * 1000).toISOString()),
      users: await one(`SELECT COUNT(*) AS n FROM users`),
      banned: await one(`SELECT COUNT(*) AS n FROM users WHERE banned = 1`),
      scripts: await one(`SELECT COUNT(*) AS n FROM scripts WHERE removed = 0`),
      removed: await one(`SELECT COUNT(*) AS n FROM scripts WHERE removed = 1`),
      unlocks: await one(`SELECT COUNT(*) AS n FROM unlock_events`),
      verified: await one(`SELECT COUNT(*) AS n FROM unlock_events WHERE verified = 1`),
      keyUnlocks: await one(`SELECT COUNT(*) AS n FROM key_events`),
      keyUnlocksToday: await one(`SELECT COUNT(*) AS n FROM key_events WHERE at > ?`, now - 86400),
      keyUnlocksWeek: await one(`SELECT COUNT(*) AS n FROM key_events WHERE at > ?`, now - 7 * 86400),
      reports: await one(`SELECT COUNT(*) AS n FROM reports`),
    },
  });
}

async function handleAdminUsers(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const url = new URL(request.url);
  const q = String(url.searchParams.get("q") || "").trim().toLowerCase().slice(0, 60);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));

  const where = q ? `WHERE u.username_lower LIKE ? OR u.email_lower LIKE ?` : "";
  const binds = q ? [`%${q}%`, `%${q}%`] : [];

  const { results } = await env.DB.prepare(
    `SELECT u.id, u.username, u.email, u.created_at, u.banned,
            (SELECT COUNT(*) FROM scripts s WHERE s.author_id = u.id AND s.removed = 0) AS scripts,
            (SELECT COUNT(*) FROM unlock_events e WHERE e.author_id = u.id) AS unlocks
       FROM users u ${where}
      ORDER BY u.created_at DESC
      LIMIT ?`
  ).bind(...binds, limit).all();

  return ok({
    data: (results || []).map((r) => ({
      id: r.id,
      username: r.username,
      email: r.email,
      createdAt: String(r.created_at || "").slice(0, 10),
      banned: Boolean(r.banned),
      scripts: Number(r.scripts) || 0,
      unlocks: Number(r.unlocks) || 0,
      self: Boolean(admin.id) && r.id === admin.id,
    })),
  });
}

async function handleAdminUserBan(request, env, { id }, ctx) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  // Banning yourself deletes your own sessions and leaves nobody able to
  // unban anyone, because the only way back in is the admin panel.
  if (admin.id && id === admin.id) return bad(400, "You can't suspend the account you're signed in as.");

  const row = await env.DB.prepare(`SELECT id, username FROM users WHERE id = ?`).bind(id).first();
  if (!row) return bad(404, "No such account.");

  const body = await request.json().catch(() => ({}));
  const banned = body.banned === false ? 0 : 1;

  await env.DB.prepare(`UPDATE users SET banned = ? WHERE id = ?`).bind(banned, id).run();
  await adminLog(env, banned ? "Account suspended" : "Suspension lifted", `@${row.username}`);
  if (banned) await env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(id).run();

  // Suspending takes an author's scripts off the site, so it has to take them
  // out of Discord too — otherwise the server keeps advertising scripts the
  // site no longer shows, each with a Get Script button that leads nowhere.
  // Lifting the suspension puts the same posts back rather than announcing
  // again, so the channel doesn't fill with duplicates of returning scripts.
  //
  // Through the queue-backed functions, so a Discord hiccup here retries like
  // any other sync instead of leaving the server out of step.
  const after = (async () => {
    const { results } = await env.DB.prepare(
      `SELECT s.*, u.username AS author FROM scripts s
         JOIN users u ON u.id = s.author_id
        WHERE s.author_id = ? AND s.removed = 0`
    ).bind(id).all().catch(() => ({ results: [] }));
    for (const row of results || []) {
      if (banned) await retireScriptPosts(env, row, row.author);
      else await syncScriptPosts(env, row, row.author, { state: "live" });
    }
    if ((results || []).length) {
      await modLog(env, banned ? "Account suspended" : "Suspension lifted",
        `${(results || []).length} script post set${results.length === 1 ? "" : "s"} ${banned ? "retired" : "restored"} in Discord.`,
        banned ? 0xef5350 : 0x66bb6a);
    }
  })();
  if (ctx?.waitUntil) ctx.waitUntil(after.catch(() => {})); else after.catch(() => {});

  return ok({ data: { id, banned: Boolean(banned) } });
}

async function handleAdminUserDelete(request, env, { id }, ctx) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  if (admin.id && id === admin.id) return bad(400, "You can't delete the account you're signed in as.");

  const row = await env.DB.prepare(`SELECT id, username FROM users WHERE id = ?`).bind(id).first();
  if (!row) return bad(404, "No such account.");

  // The username has to be typed back. Not security — the request is already
  // authenticated — but a deliberate speed bump in front of the one action on
  // this site that cannot be undone.
  const body = await request.json().catch(() => ({}));
  if (String(body.confirm || "").trim().toLowerCase() !== String(row.username).toLowerCase())
    return bad(400, "Type the username exactly to confirm.");

  // Their unlock history is kept. It records what happened, not who they were,
  // and deleting it would silently rewrite every earnings total on the site.
  await env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(id).run();
  await adminLog(env, "Account deleted", `@${row.username}`);

  // Their scripts just went with them (ON DELETE CASCADE), but their Discord
  // posts did not — `script_posts` has no foreign key. Sweep them now rather
  // than on the next page view; anything this pass cannot reach (Discord down,
  // more than one pass's worth) is picked up by the regular drain later.
  const after = sweepOrphanPosts(env, { limit: 25 });
  if (ctx?.waitUntil) ctx.waitUntil(after.catch(() => {})); else after.catch(() => {});

  return ok({ data: { id, deleted: true } });
}

async function handleAdminScripts(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  await ensureAdminSchema(env);

  const url = new URL(request.url);
  const q = String(url.searchParams.get("q") || "").trim().toLowerCase().slice(0, 60);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
  const filter = String(url.searchParams.get("f") || "all");
  const sort = String(url.searchParams.get("sort") || "new");

  const conds = [];
  const binds = [];
  if (q) {
    conds.push(`(LOWER(s.title) LIKE ? OR LOWER(u.username) LIKE ? OR LOWER(s.game) LIKE ?)`);
    binds.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const FILTERS = {
    live: `s.removed = 0`,
    verified: `s.verified = 1`,
    unverified: `s.verified = 0 AND s.removed = 0`,
    labeled: `s.labels <> '[]' AND s.labels <> ''`,
    risky: `(s.labels LIKE '%"risky"%' OR s.labels LIKE '%"banrisk"%' OR s.labels LIKE '%"patched"%')`,
    reported: `EXISTS (SELECT 1 FROM reports r WHERE r.script_id = s.id)`,
    flagged: `s.status <> 'approved' AND s.removed = 0`,
    removed: `s.removed = 1`,
  };
  if (FILTERS[filter]) conds.push(FILTERS[filter]);
  // Labels can be filtered one at a time too: ?f=label:patched
  if (filter.startsWith("label:") && ADMIN_LABEL_IDS.includes(filter.slice(6))) {
    conds.push(`s.labels LIKE ?`);
    binds.push(`%"${filter.slice(6)}"%`);
  }
  const ORDER = {
    new: `s.created_at DESC`,
    old: `s.created_at ASC`,
    views: `s.views DESC, s.created_at DESC`,
    copies: `s.copies DESC, s.created_at DESC`,
    reports: `reports DESC, s.created_at DESC`,
    title: `LOWER(s.title) ASC`,
  };
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";

  // Unlike the public listing this includes removed scripts — seeing what was
  // taken down, and putting it back, is most of the point of the panel.
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.title, s.game, s.category, s.views, s.copies, s.removed, s.created_at,
            s.verified, s.lua, s.status, s.check_note, s.labels, s.admin_note, s.keyless,
            u.username AS author, u.id AS author_id,
            (SELECT COUNT(*) FROM reports r WHERE r.script_id = s.id) AS reports
       FROM scripts s JOIN users u ON u.id = s.author_id
       ${where}
      ORDER BY ${ORDER[sort] || ORDER.new}
      LIMIT ?`
  ).bind(...binds, limit).all();

  return ok({
    data: (results || []).map((r) => ({
      id: r.id,
      slug: String(r.id).replace(/^s_/, ""),
      title: r.title,
      game: r.game,
      category: r.category,
      keyless: Boolean(r.keyless),
      author: r.author,
      authorId: r.author_id,
      verified: Boolean(r.verified),
      lua: Boolean(r.lua),
      labels: parseLabels(r.labels),
      staffNote: r.admin_note || "",
      state: r.status,
      // Why the checker was unsure. Without this the panel can say a script is
      // flagged but not what for, which is not enough to decide anything on.
      note: r.check_note || "",
      views: Number(r.views) || 0,
      copies: Number(r.copies) || 0,
      reports: Number(r.reports) || 0,
      removed: Boolean(r.removed),
      createdAt: String(r.created_at || "").slice(0, 10),
    })),
  });
}

/**
 * Take a script down, put it back, or clear a review flag.
 *
 * `status` no longer decides visibility — a flagged script is live like any
 * other, and only `removed` (or the author being suspended) takes one off the
 * site. So clearing a flag is a bookkeeping change: it stops the panel asking
 * somebody to look at it again.
 *
 * The announce-on-approve branch below is kept for one case only: a script
 * that was flagged AND taken down, then restored. That one genuinely has never
 * been announced, because it was removed before anyone saw it.
 *
 * (Historical note, because the old comment here said the opposite: approving
 * used to be what published a script, back when a flag hid it. Nobody ever
 * approved anything, because no UI could see the queue — so honest uploads the
 * checker was unsure about stayed invisible indefinitely.)
 */
async function handleAdminScriptState(request, env, { id }, ctx) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const row = await env.DB.prepare(
    `SELECT s.*, u.username AS author FROM scripts s
       JOIN users u ON u.id = s.author_id WHERE s.id = ?`
  ).bind(id).first();
  if (!row) return bad(404, "That script doesn't exist.");

  const body = await request.json().catch(() => ({}));
  // "Never announced" is the real condition, and since a flag no longer hides
  // anything, the only way to have been flagged AND unannounced is to have
  // been removed at the same time.
  const wasHeld = Boolean(row.removed) && row.status && row.status !== "approved";

  const status = ["approved", "review", "rejected"].includes(body.status)
    ? body.status : row.status || "approved";
  const removed = body.removed === undefined
    ? row.removed : (body.removed === false ? 0 : 1);

  await env.DB.prepare(`UPDATE scripts SET removed = ?, status = ? WHERE id = ?`)
    .bind(removed, status, id).run();
  if (Boolean(removed) !== Boolean(row.removed))
    await adminLog(env, removed ? "Taken down" : "Restored", row.title, `by @${row.author}`);
  else if (status !== row.status)
    await adminLog(env, status === "approved" ? "Flag cleared" : `Status: ${status}`, row.title);

  const live = !removed && status === "approved";
  const shaped = { ...row, removed, status };

  const after = (async () => {
    if (live && wasHeld) {
      // Approved out of the queue: this is its first appearance anywhere.
      await announceScriptBot(env, shaped, row.author);
      await modLog(env, "Approved from review", `**${row.title}** by @${row.author}`, 0x66bb6a);
      return;
    }
    if (live) {
      await syncScriptPosts(env, shaped, row.author, { state: "live" });
      return;
    }
    await retireScriptPosts(env, shaped, row.author);
    await modLog(env, removed ? "Script taken down" : "Script held",
      `**${row.title}** by @${row.author}`, 0xef5350);
  })();
  if (ctx?.waitUntil) ctx.waitUntil(after); else after.catch(() => {});

  return ok({ data: { id, removed: Boolean(removed), status } });
}

/**
 * Resets a script's view and copy counters.
 *
 * These ran away once already: copies were incremented per code fetch with no
 * per-person window, so one script read 17 views and 44 copies. The counting
 * is fixed, but a number inflated before the fix stays inflated, and there was
 * no way to correct it without opening the database by hand.
 */
async function handleAdminScriptCounters(request, env, { id }) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const row = await env.DB.prepare(`SELECT id FROM scripts WHERE id = ?`).bind(id).first();
  if (!row) return bad(404, "That script doesn't exist.");

  const body = await request.json().catch(() => ({}));
  const clean = (v) => Math.min(1e9, Math.max(0, Math.floor(Number(v) || 0)));
  const views = clean(body.views);
  const copies = clean(body.copies);

  await env.DB.prepare(`UPDATE scripts SET views = ?, copies = ? WHERE id = ?`)
    .bind(views, copies, id).run();
  await adminLog(env, "Counters set", id, `views ${views}, copies ${copies}`);
  return ok({ data: { id, views, copies } });
}

async function handleAdminReports(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const { results } = await env.DB.prepare(
    `SELECT r.id, r.script_id, r.reason, r.at,
            s.title, s.removed, u.username AS author
       FROM reports r
       LEFT JOIN scripts s ON s.id = r.script_id
       LEFT JOIN users u ON u.id = s.author_id
      ORDER BY r.at DESC
      LIMIT 200`
  ).all();

  return ok({
    data: (results || []).map((r) => ({
      id: r.id,
      scriptId: r.script_id,
      title: r.title || "(deleted script)",
      author: r.author || "",
      reason: r.reason || "",
      at: Number(r.at) || 0,
      removed: Boolean(r.removed),
    })),
  });
}

async function handleAdminReportDismiss(request, env, { id }) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const rep = await env.DB.prepare(
    `SELECT r.reason, s.title FROM reports r LEFT JOIN scripts s ON s.id = r.script_id WHERE r.id = ?`)
    .bind(id).first().catch(() => null);
  await env.DB.prepare(`DELETE FROM reports WHERE id = ?`).bind(id).run();
  if (rep) await adminLog(env, "Report dismissed", rep.title || "", rep.reason || "");
  return ok({ data: { id, dismissed: true } });
}

/* ════════════════════════════════════════════════════════════ leaderboard ══ */

/**
 * The boards, as SQL.
 *
 * This endpoint exists because the leaderboard did not. The page rendered a
 * real board with real tabs and then called `getRows: () => []` — a hardcoded
 * empty array — so it said "Nobody on the board yet" no matter how many
 * scripts had been published. Decoration, in the same family as the paywall
 * that used to hand out the code.
 *
 * Aggregating in the database rather than over a fetched listing matters: the
 * listing is capped at 200 rows, so a client-side board would quietly rank a
 * slice of the site and present it as the whole thing.
 *
 * Removed scripts are excluded everywhere. A deleted script should not keep
 * earning its author a place.
 */
const BOARD_SQL = {
  scripts: `SELECT u.username AS username, COUNT(*) AS value
              FROM scripts s JOIN users u ON u.id = s.author_id
             WHERE s.removed = 0 AND u.banned = 0
             GROUP BY s.author_id HAVING value > 0
             ORDER BY value DESC, u.username ASC LIMIT ?`,

  likes: `SELECT u.username AS username, COUNT(l.script_id) AS value
            FROM scripts s
            JOIN users u ON u.id = s.author_id
            JOIN likes l ON l.script_id = s.id
           WHERE s.removed = 0 AND u.banned = 0
           GROUP BY s.author_id HAVING value > 0
           ORDER BY value DESC, u.username ASC LIMIT ?`,

  views: `SELECT u.username AS username, SUM(s.views) AS value
            FROM scripts s JOIN users u ON u.id = s.author_id
           WHERE s.removed = 0 AND u.banned = 0
           GROUP BY s.author_id HAVING value > 0
           ORDER BY value DESC, u.username ASC LIMIT ?`,

  unlocks: `SELECT u.username AS username, COUNT(*) AS value
              FROM unlock_events e JOIN users u ON u.id = e.author_id
             WHERE u.banned = 0
             GROUP BY e.author_id HAVING value > 0
             ORDER BY value DESC, u.username ASC LIMIT ?`,
};

async function handleLeaderboard(request, env) {
  const url = new URL(request.url);
  const board = String(url.searchParams.get("board") || "scripts");
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit")) || 10));

  const sql = BOARD_SQL[board];
  if (!sql) return bad(400, "No such board.", { boards: Object.keys(BOARD_SQL) });

  const { results } = await env.DB.prepare(sql).bind(limit).all();
  return ok({
    data: (results || [])
      .filter((r) => r.username)
      .map((r) => ({ username: r.username, value: Number(r.value) || 0 })),
  });
}

/* ═════════════════════════════════════════════════ submission checks ══ */

/**
 * The Lua checker. A byte-for-byte copy of assets/js/luacheck.js — the publish
 * form runs the same function, so the page and the server can never disagree
 * about whether something is Lua. tests/luacheck.spec.mjs fails if the copies
 * drift. Edit the module, then re-copy the block between the markers.
 */
/* LUACHECK:BEGIN */
function checkLua(code) {
  const src = String(code == null ? "" : code).replace(/\r\n?/g, "\n");
  const trimmed = src.trim();
  const out = { ok: false, lua: false, score: 0, errors: [], why: "", lines: 0 };
  if (!trimmed) { out.why = "Paste the script's Lua code."; return out; }
  out.lines = src.split("\n").length;
  if (trimmed.length < 10) { out.why = "That's too short to be a script."; return out; }

  /* ---- 1. lex ---- */
  const toks = [];          // { v, line } — identifiers/keywords and punctuation
  const errors = [];
  let i = 0, line = 1, strings = 0, comments = 0;
  const n = src.length;
  const isId = (c) => /[A-Za-z0-9_]/.test(c);
  const longOpen = (at) => {           // "[", "=" * k, "[" → k, else -1
    if (src[at] !== "[") return -1;
    let k = 0, j = at + 1;
    while (src[j] === "=") { k++; j++; }
    return src[j] === "[" ? k : -1;
  };
  const skipLong = (at, k, what) => {  // returns index after the close, or n
    const close = "]" + "=".repeat(k) + "]";
    const startLine = line;
    const end = src.indexOf(close, at);
    const stop = end === -1 ? n : end + close.length;
    for (let j = at; j < stop; j++) if (src[j] === "\n") line++;
    if (end === -1) errors.push({ line: startLine, msg: `This ${what} is never closed (missing ${close}).` });
    return stop;
  };

  while (i < n) {
    const c = src[i];
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\f" || c === "\v") { i++; continue; }

    // comments
    if (c === "-" && src[i + 1] === "-") {
      comments++;
      const k = longOpen(i + 2);
      if (k >= 0) { i = skipLong(i + 2 + k + 2, k, "long comment"); continue; }
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    // long strings
    if (c === "[") {
      const k = longOpen(i);
      if (k >= 0) { strings++; i = skipLong(i + k + 2, k, "long string"); toks.push({ v: "\"", line }); continue; }
    }
    // quoted strings (and Luau backtick strings)
    if (c === "\"" || c === "'" || c === "`") {
      const startLine = line;
      let j = i + 1, closed = false;
      while (j < n) {
        const d = src[j];
        if (d === "\\") { if (src[j + 1] === "\n") line++; j += 2; continue; }
        if (d === c) { closed = true; j++; break; }
        if (d === "\n") {
          if (c === "`") { line++; j++; continue; }
          break;
        }
        j++;
      }
      if (!closed) errors.push({ line: startLine, msg: `A string opened with ${c} is never closed.` });
      strings++;
      toks.push({ v: "\"", line: startLine });
      i = j;
      continue;
    }
    // identifiers / keywords / numbers
    if (isId(c)) {
      let j = i;
      while (j < n && isId(src[j])) j++;
      toks.push({ v: src.slice(i, j), line });
      i = j;
      continue;
    }
    // multi-char operators that matter for context
    const two = src.slice(i, i + 2);
    if (["==", "~=", "<=", ">=", "..", "::", "->", "=>", "+=", "-=", "*=", "/="].includes(two)) {
      toks.push({ v: two, line }); i += 2; continue;
    }
    toks.push({ v: c, line });
    i++;
  }

  /* ---- 2. structure ---- */
  // `if` after one of these is a Luau if-EXPRESSION (`local x = if a then b
  // else c`), which has no `end`. Counting it as a block would report a
  // missing `end` on perfectly valid Luau.
  const EXPR_BEFORE = new Set(["=", "(", ",", "{", "[", "return", "and", "or", "not",
    "..", "+", "-", "*", "/", "%", "^", "==", "~=", "<", ">", "<=", ">=", "#", "+=", "-=", "*=", "/=", "then", "else"]);
  const OPENERS = { "(": ")", "{": "}", "[": "]" };
  const CLOSERS = { ")": "(", "}": "{", "]": "[" };
  const blocks = [];
  const brackets = [];
  for (let t = 0; t < toks.length; t++) {
    const { v, line: ln } = toks[t];
    const prev = t ? toks[t - 1].v : "";
    if (v === "function" || v === "do" || v === "repeat") blocks.push({ v, line: ln });
    else if (v === "if") {
      // "then"/"else" before `if` is only an expression when we are already
      // inside an if-expression; at statement level it starts a new block.
      const exprCtx = EXPR_BEFORE.has(prev) && prev !== "then" && prev !== "else";
      if (!exprCtx) blocks.push({ v, line: ln });
    } else if (v === "end") {
      const top = blocks.pop();
      if (!top) errors.push({ line: ln, msg: "There's an `end` here with no block for it to close." });
      else if (top.v === "repeat")
        errors.push({ line: ln, msg: `\`repeat\` from line ${top.line} must be closed with \`until\`, not \`end\`.` });
    } else if (v === "until") {
      const top = blocks.pop();
      if (!top || top.v !== "repeat")
        errors.push({ line: ln, msg: "There's an `until` here with no `repeat` before it." });
    } else if (OPENERS[v]) brackets.push({ v, line: ln });
    else if (CLOSERS[v]) {
      const top = brackets.pop();
      if (!top) errors.push({ line: ln, msg: `There's a \`${v}\` here with nothing to close.` });
      else if (top.v !== CLOSERS[v])
        errors.push({ line: ln, msg: `\`${v}\` here doesn't match the \`${top.v}\` opened on line ${top.line}.` });
    }
    if (errors.length > 6) break;
  }
  for (const b of blocks.slice(-3))
    errors.push({ line: b.line, msg: b.v === "repeat"
      ? `\`repeat\` on line ${b.line} is never closed with \`until\`.`
      : `\`${b.v}\` on line ${b.line} is never closed with \`end\`.` });
  for (const b of brackets.slice(-3))
    errors.push({ line: b.line, msg: `\`${b.v}\` on line ${b.line} is never closed.` });

  /* ---- 3. signals ---- */
  const words = new Set(toks.map((t) => t.v));
  const has = (re) => re.test(src);
  let score = 0;
  // Strong: things that are only ever Roblox Lua.
  if (has(/\bgame\s*:\s*GetService\s*\(/)) score += 2;
  if (has(/\bloadstring\s*\(/) && has(/:\s*HttpGet(Async)?\s*\(/)) score += 3;
  else if (has(/\bloadstring\s*\(/)) score += 2;
  if (has(/\blocal\s+function\b/)) score += 2;
  if (has(/:\s*(Connect|Once|Wait|FindFirstChild|WaitForChild|GetChildren|GetDescendants|Destroy|Clone|Fire|Invoke)\s*\(/)) score += 2;
  if (has(/\bInstance\s*\.\s*new\s*\(/)) score += 2;
  if (words.has("function") && words.has("end")) score += 2;
  // Ordinary Lua.
  if (has(/\blocal\s+[A-Za-z_]/)) score += 1;
  if (words.has("then") || words.has("elseif")) score += 1;
  if (words.has("nil") || words.has("~=")) score += 1;
  if (words.has("..")) score += 1;
  if (has(/\b(pairs|ipairs|tostring|tonumber|pcall|xpcall|typeof|setmetatable|require|print|warn|spawn|wait)\s*\(/)) score += 1;
  if (has(/\btask\s*\.\s*(wait|spawn|delay|defer)\b/)) score += 1;
  if (has(/\b(game|workspace|script|Enum|Vector3|CFrame|UDim2|Color3|Players|LocalPlayer|Humanoid|HumanoidRootPart|ReplicatedStorage|RunService|UserInputService|TweenService)\b/)) score += 1;
  if (has(/\b(getgenv|getrenv|hookfunction|hookmetamethod|getrawmetatable|setclipboard|fireclickdetector|firetouchinterest|syn|fluxus|Drawing)\b/)) score += 1;
  if (comments) score += 1;
  out.score = score;

  /* ---- 4. not Lua at all? ---- */
  let foreign = "";
  const js = [/\b(const|let|var)\s+[A-Za-z_$]/, /=>/, /\bconsole\s*\.\s*log\b/, /===|!==/, /\bfunction\s*[A-Za-z_$]*\s*\([^)]*\)\s*\{/, /;\s*$/m]
    .filter((re) => re.test(src)).length;
  const py = [/^\s*def\s+\w+\s*\(.*\)\s*:/m, /^\s*(import|from)\s+\w+/m, /\belif\b/, /^\s*(if|for|while)\b[^\n]*:\s*$/m, /\bself\./, /\bTrue\b|\bFalse\b|\bNone\b/]
    .filter((re) => re.test(src)).length;
  const html = /<\s*(html|head|body|div|span|script|style|p|a)\b[^>]*>/i.test(src);
  if (html && score < 4) foreign = "That looks like HTML, not Lua.";
  else if (js >= 2 && js > py && score < 5) foreign = "That looks like JavaScript, not Lua.";
  else if (py >= 2 && score < 5) foreign = "That looks like Python, not Lua.";

  const collapsed = trimmed.replace(/\s+/g, "");
  const mash = collapsed.length > 60 && new Set(collapsed).size <= 6;
  const prose = !foreign && score < 3 && /^[A-Za-z ,.'"!?\n-]{40,}$/.test(trimmed);

  out.errors = errors.slice(0, 4);
  out.lua = !foreign && !mash && score >= 3;

  if (foreign) out.why = foreign;
  else if (mash) out.why = "That looks like repeated characters rather than code.";
  else if (prose) out.why = "That looks like plain text rather than a Lua script.";
  else if (!out.lua && errors.length && score >= 2) out.why = `Line ${errors[0].line}: ${errors[0].msg}`;
  else if (!out.lua) out.why = "That doesn't look like Lua yet. Paste the script itself — for example local, function … end, game:GetService(…) or a loadstring(…) line.";
  else if (out.errors.length) out.why = `Line ${out.errors[0].line}: ${out.errors[0].msg}`;

  out.ok = out.lua && out.errors.length === 0;
  return out;
}
/* LUACHECK:END */


/**
 * Does this submission look like a script at all?
 *
 * IMPORTANT, and the reason this function is named `looksLikeCode` rather than
 * anything with "safe" in it: passing here means the upload is not obviously
 * junk. It does NOT mean the code is harmless. Luau that looks perfectly
 * ordinary can still steal a token or nuke a place. Nothing in this file may
 * ever be presented to a visitor as a safety guarantee — the job is keeping
 * spam and empty submissions out of the library, not vetting behaviour.
 *
 * Heuristics only, deliberately: they are instant, they cost no CPU budget,
 * and they cannot be talked out of a verdict the way a model can.
 */
function looksLikeCode(code) {
  const src = String(code || "");
  const trimmed = src.trim();
  if (!trimmed) return { ok: false, why: "The submission is empty." };
  if (trimmed.length < 20) return { ok: false, why: "That's too short to be a script." };

  // Luau/Lua signals. A real script hits several of these; prose hits none.
  const signals = [
    // Case-insensitive on the keyword sets. Luau's own keywords are lowercase,
    // but "LocalScript" and "PlayerScripts" are everywhere in real code, and a
    // case-sensitive \bscript\b misses both — which held an honest two-line
    // LocalScript for review purely because of a capital letter.
    /\b(local|function|end|then|elseif|repeat|until)\b/i,
    /\b(game|workspace|script|Instance|Enum|task|wait|spawn)\b/i,
    // Roblox's own names, which are compound words: a \bscript\b can never
    // match inside "LocalScript", so the set above misses the single most
    // common word in Roblox code. These are matched as whole identifiers.
    /\b(LocalScript|ModuleScript|ScreenGui|Humanoid|HumanoidRootPart|CFrame|Vector3|UDim2|Color3|Players|ReplicatedStorage|RunService|UserInputService|TweenService|Workspace|HttpGet|GetService|FindFirstChild|WaitForChild)\b/,
    // Standard-library calls. `print('hello')` is a real, if small, script.
    /\b(print|warn|pcall|xpcall|ipairs|pairs|tostring|tonumber|typeof|setmetatable|require)\s*\(/,
    /\bgame[:.]GetService\s*\(/,
    /:\s*[A-Z][A-Za-z]+\s*\(/,           // method calls
    /[{}()]\s*$/m,
    /\bloadstring\b|\bgetgenv\b|\bhookfunction\b|\bsyn\b/,
    /--\[\[|--/,                          // comments
    /=\s*(true|false|nil|\d)/,
  ];
  const hits = signals.filter((re) => re.test(src)).length;

  // Prose gives itself away: long runs of words with no punctuation of the
  // kind code is made of.
  const wordy = /^[A-Za-z ,.'"!?\n-]{120,}$/.test(trimmed);

  if (wordy && hits < 2)
    return { ok: false, why: "That looks like plain text rather than a script." };
  if (hits < 2)
    return { ok: false, why: "That doesn't look like Luau code." };

  // One character or token repeated forever — the classic keyboard-mash spam.
  const collapsed = trimmed.replace(/\s+/g, "");
  const unique = new Set(collapsed).size;
  if (collapsed.length > 80 && unique <= 6)
    return { ok: false, why: "That looks like repeated characters rather than code." };

  return { ok: true, hits };
}

/** The same mash test, for the description field. */
function looksLikeProse(text) {
  const s = String(text || "").trim();
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length < MIN_DESC_WORDS) return { ok: false, why: "The description is too short." };

  const unique = new Set(words.map((w) => w.toLowerCase())).size;
  // "c c c c c c…" clears a word count and says nothing.
  if (words.length >= 20 && unique <= Math.max(3, Math.floor(words.length * 0.12)))
    return { ok: false, why: "The description is the same few words repeated." };

  const letters = (s.match(/[A-Za-z]/g) || []).length;
  if (letters < s.length * 0.4)
    return { ok: false, why: "The description is mostly symbols." };

  return { ok: true };
}

/**
 * The verdict for one submission.
 *
 * Three outcomes, and the middle one is the important one: when the checks
 * disagree or the signal is weak, the submission is HELD rather than
 * rejected. Auto-rejecting an honest upload because a regex was unsure is the
 * failure mode that drives creators off a platform, and it is silent — they
 * are simply told no and never come back.
 */
function checkSubmission({ code, descr, title, game, link = "" }) {
  const notes = [];

  // Code used to be mandatory, so "this is not code" was a refusal. Now a
  // publisher can deliver through a link instead, and refusing those would
  // refuse the majority of honest submissions.
  //
  // The split: code that is PRESENT still has to look like code — pasting
  // prose into the code box is a mistake worth catching. Code that is ABSENT
  // is fine as long as there is a link, and the link has already been checked
  // against a fixed host list by the caller, which is a far stronger spam
  // filter than anything this function does.
  //
  // Since the October rework the code is required again (the link is the
  // optional extra), and it must pass checkLua — the same function the form
  // runs live, so a publisher never sees "looks good" on the page and a
  // refusal from the server.
  const hasCode = Boolean(String(code || "").trim());
  if (!hasCode) return { status: "rejected", note: "Paste the script's Lua code." };
  const codeCheck = checkLua(code);
  if (!codeCheck.ok) return { status: "rejected", note: codeCheck.why };

  const prose = looksLikeProse(descr);
  if (!prose.ok) notes.push(prose.why);

  if (!String(title || "").trim()) notes.push("No title.");
  if (!String(game || "").trim()) notes.push("No game named.");

  // A title that is one character repeated. Length-gated on purpose: "V4" and
  // "X" are short, not mash, and flagging them held honest uploads.
  const t = String(title || "").trim().replace(/\s+/g, "");
  if (t.length >= 4 && new Set(t).size <= 2)
    notes.push("The title looks like keyboard mash.");

  // Weak-but-not-absent code signal: hold rather than publish. Only applies
  // when code was submitted at all — a link-only script has no code signal to
  // be weak, and holding every one of those would bury the review queue.
  if (codeCheck.score < 4) notes.push("Only a weak code signal.");

  if (!notes.length) return { status: "approved", note: "" };
  return { status: "review", note: notes.join(" ") };
}

/* ══════════════════════════════════════════════════ AI descriptions ══ */

const DESCRIBE_PROMPT = `You write the description for a Roblox script on a
public script library, working from the author's own notes (and, when given,
the script's code).

Rules, in order of importance:
1. NEVER invent a claim the author did not make and the code does not show.
   Do not say it is undetectable, safe, updated, or works on every executor
   unless the author said so.
2. Keep the author's meaning. Fix spelling, grammar and capitalisation, expand
   obvious shorthand ("af" -> "auto farm", "esp" -> "ESP").
3. You MAY describe features that are plainly visible in the code (for example
   a toggle named AutoFarm, a teleport function, a GUI), in plain words.
4. Write between 110 and 170 words, in this shape:
   - one or two sentences saying what the script is and which game it is for;
   - "Features:" followed by 3-6 short lines starting with "- ";
   - "How to use:" followed by 2-3 short numbered steps (copy the script, paste
     it into your executor, run it while in the game, plus anything the author
     said about keys or settings);
   - optionally "Notes:" with anything the author said about devices, keys or
     requirements.
5. No hype, no emoji, no marketing words like "ultimate" or "best".

Reply with ONLY minified JSON and nothing else:
{"description":"...","tags":["...","..."]}
Use \n for line breaks inside the description string.

tags: 3-6 short PascalCase topic tags, no "#", drawn from the game name and the
features actually described.`;

/** Models for the description helper — the chat models, then a small fast one. */
const DESCRIBE_MODELS = [...CF_MODELS, "@cf/meta/llama-3.1-8b-instruct"];

/**
 * Pulls the model's text out of whatever shape Workers AI answered with.
 *
 * This is where the helper was broken. Workers AI does not always hand back a
 * string: when a model's whole reply is valid JSON it can arrive already
 * PARSED, as an object in `response` — and `String(object)` is
 * "[object Object]", which has no "{" in it, so every reply was discarded and
 * the author's own text came back as if the AI had nothing to add. Newer
 * models can also answer in the OpenAI shape (`choices[0].message.content`).
 */
function aiReplyText(out) {
  if (out == null) return "";
  if (typeof out === "string") return out;
  const r = out.response ?? out.result?.response ?? out.choices?.[0]?.message?.content
    ?? out.output_text ?? out.result ?? "";
  if (r && typeof r === "object") return JSON.stringify(r);
  return String(r);
}

/** {description, tags} from a model reply, tolerating the usual near-misses. */
function parseDescribeReply(text) {
  const raw = String(text || "").trim()
    .replace(/^```(?:json)?/i, "").replace(/```\s*$/, "").trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    const body = raw.slice(start, end + 1);
    const attempts = [
      body,
      // Real newlines inside the JSON string are the most common slip.
      body.replace(/\r?\n/g, "\\n"),
    ];
    for (const a of attempts) {
      try {
        const j = JSON.parse(a);
        if (j && typeof j.description === "string" && j.description.trim())
          return { description: j.description, tags: Array.isArray(j.tags) ? j.tags : [] };
      } catch { /* next attempt */ }
    }
    // Last resort: lift the description field out by pattern.
    const m = body.match(/"description"\s*:\s*"((?:[^"\\]|\\.)*)"/s);
    if (m) {
      let d = m[1];
      try { d = JSON.parse(`"${m[1].replace(/\r?\n/g, "\\n")}"`); } catch { /* keep raw */ }
      const tm = body.match(/"tags"\s*:\s*\[([^\]]*)\]/);
      const tags = tm ? [...tm[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [];
      return { description: d, tags };
    }
    return null;
  }
  // No JSON at all — a model that ignored the format but wrote a decent
  // description is still useful.
  if (raw.split(/\s+/).length >= 40 && !/[{}]/.test(raw)) return { description: raw, tags: [] };
  return null;
}

/**
 * Writes a fuller description from a creator's notes without inventing claims.
 *
 * The failure mode worth naming: a model asked to "make this sound
 * professional" will happily promise the script is undetectable, regularly
 * updated and works on every executor — none of which the author said, all of
 * which the site would then be publishing as fact. Hence rule 1, a low
 * temperature, and a caller that falls back to the original text rather than
 * shipping something it could not parse.
 *
 * Returns `why` when it could not help, so the page can say so honestly
 * instead of pretending the description was already perfect.
 */
async function enhanceDescription(env, { descr, title, game, code = "", keyless = null }) {
  const original = String(descr || "").trim();
  if (!original) return { description: original, tags: [], ai: false, why: "empty" };
  if (!env.AI) return { description: original, tags: [], ai: false, why: "no-model" };

  const snippet = String(code || "").trim().slice(0, 2500);
  const ask = `Game: ${String(game || "Roblox").slice(0, 60)}
Script name: ${String(title || "").slice(0, 80)}
Needs a key: ${keyless === true ? "no (keyless)" : keyless === false ? "yes" : "not stated"}
Author's description: ${original.slice(0, 1500)}${snippet ? `

Script code (for reference only — describe what it visibly does, do not quote it):
${snippet}` : ""}`;

  const models = env.AI_MODEL ? [env.AI_MODEL, ...DESCRIBE_MODELS] : DESCRIBE_MODELS;
  let why = "unparseable";
  for (const model of [...new Set(models)]) {
    try {
      const out = await env.AI.run(model, {
        messages: [
          { role: "system", content: DESCRIBE_PROMPT },
          { role: "user", content: ask },
        ],
        max_tokens: 800,
        temperature: 0.25,
      });
      const parsed = parseDescribeReply(aiReplyText(out));
      if (!parsed) { why = "unparseable"; continue; }

      let description = String(parsed.description || "")
        .replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
        .slice(0, SCRIPT_LIMITS.descr);
      if (!description) { why = "empty-reply"; continue; }

      // Models undershoot word counts. A rewrite shorter than the site's
      // minimum would be offered and then refused at publish, so ask once
      // more, from the draft, for the longer version.
      const count = (t) => t.split(/\s+/).filter(Boolean).length;
      if (count(description) < MIN_DESC_WORDS) {
        try {
          const again = await env.AI.run(model, {
            messages: [
              { role: "system", content: DESCRIBE_PROMPT },
              { role: "user", content: ask },
              { role: "assistant", content: JSON.stringify({ description, tags: parsed.tags || [] }) },
              { role: "user", content: `That is ${count(description)} words; the library needs at least ${MIN_DESC_WORDS + 15}. `
                + "Rewrite it to 120-160 words. Open with a short overview paragraph (2-3 sentences) of what the script does "
                + "and who it is for, then turn each feature into a full sentence explaining what it does for the player, "
                + "then the how-to-use steps and notes. Same rules: add no new claims. Reply with the same JSON shape only." },
            ],
            max_tokens: 900,
            temperature: 0.3,
          });
          const longer = parseDescribeReply(aiReplyText(again));
          const text = String(longer?.description || "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
          if (count(text) > count(description)) {
            description = text.slice(0, SCRIPT_LIMITS.descr);
            if (Array.isArray(longer.tags) && longer.tags.length) parsed.tags = longer.tags;
          }
        } catch { /* keep the shorter draft */ }
      }

      const tags = (Array.isArray(parsed.tags) ? parsed.tags : [])
        .map((t) => String(t).replace(/[^A-Za-z0-9]/g, "").slice(0, 24))
        .filter(Boolean)
        .slice(0, 6);

      return { description, tags, ai: true, model };
    } catch (err) {
      const msg = String(err?.message || err || "");
      why = /neuron|quota|limit|capacity|429/i.test(msg) ? "limit" : "model-error";
      console.warn("describe model failed", model, msg);
    }
  }
  // Every model refused or answered unusably. The author's own words ship.
  return { description: original, tags: [], ai: false, why };
}

/**
 * Preview endpoint: the creator sees the rewrite BEFORE publishing.
 *
 * Deliberately a separate call rather than something publish does silently.
 * Rewriting somebody's words and posting the result under their name without
 * showing them first is not a feature, it is a liberty.
 */
async function handleDescribe(request, env) {
  const user = await currentUser(request, env);
  if (!user) return bad(401, "Sign in first.");
  if (!(await underLimit(env, `describe:${user.id}`, 20, 600)))
    return bad(429, "That's a lot of rewrites. Try again shortly.");

  const body = await request.json().catch(() => ({}));
  const descr = String(body.desc || "").trim();
  if (!descr) return bad(400, "Write a description first.");
  if (descr.length > SCRIPT_LIMITS.descr) return bad(400, "That description is too long.");

  const out = await enhanceDescription(env, {
    descr, title: body.title, game: body.game,
    code: String(body.code || "").slice(0, SCRIPT_LIMITS.code),
    keyless: body.keyless === true ? true : body.keyless === false ? false : null,
  });
  return ok({ data: { ...out, original: descr } });
}

/* ═══════════════════════════════════════════════════════════════ discord ══ */

/**
 * Discord, in four parts that share almost nothing:
 *
 *   1. Announcements — a webhook post when somebody publishes.
 *   2. Sign-in       — OAuth2, so an account can be a Discord account.
 *   3. The gate      — optionally, an unlock requires being in the server.
 *   4. Stats         — member and online counts, shown on the site.
 *
 * Each is independently switch-off-able, and each is OFF until its variables
 * exist. That is not politeness; it is the only way a half-configured Discord
 * cannot take the site down with it. A missing webhook must not fail a
 * publish, and a Discord outage must not stop people getting scripts.
 *
 * Variables:
 *   DISCORD_WEBHOOK_URL     secret — announcements
 *   DISCORD_CLIENT_ID       text   — OAuth application id (public by design)
 *   DISCORD_CLIENT_SECRET   secret — OAuth
 *   DISCORD_BOT_TOKEN       secret — membership checks and exact counts
 *   DISCORD_GUILD_ID        text   — which server
 *   DISCORD_REQUIRE_MEMBER  text   — "1" turns the members-only gate ON
 *   DISCORD_INVITE          text   — the invite shown when somebody is refused
 */

const DISCORD_API = "https://discord.com/api/v10";

const discordSignIn = (env) => Boolean(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET);

/**
 * Whether the members-only gate is on.
 *
 * Three things have to be true, and the flag is the least of them: without a
 * bot token and a guild id there is nothing to check membership against, and a
 * gate that cannot check is a gate that refuses everyone. Sign-in has to work
 * too — otherwise nobody has a Discord identity to check in the first place.
 */
function discordGateOn(env) {
  return Boolean(
    /^(1|true|yes|on)$/i.test(String(env.DISCORD_REQUIRE_MEMBER || "")) &&
    env.DISCORD_BOT_TOKEN && env.DISCORD_GUILD_ID && discordSignIn(env)
  );
}

const discordInvite = (env) => String(env.DISCORD_INVITE || "").trim();

/* ------------------------------------------------------------------ cache */

/**
 * A tiny key/value cache in D1.
 *
 * Discord rate-limits per route and per bot, and the answers here move slowly:
 * a member count is interesting to a visitor and uninteresting one second
 * later. Reading a row beats an outbound request on both latency and the 10ms
 * CPU budget, and it means a Discord outage degrades to a stale number rather
 * than a spinner.
 */
async function cacheGet(env, key) {
  try {
    const row = await env.DB.prepare(`SELECT v FROM cache WHERE k = ? AND expires > ?`)
      .bind(key, nowSec()).first();
    return row ? JSON.parse(row.v) : null;
  } catch { return null; }
}

async function cachePut(env, key, value, ttlSec) {
  try {
    await env.DB.prepare(
      `INSERT INTO cache (k, v, expires) VALUES (?, ?, ?)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v, expires = excluded.expires`
    ).bind(key, JSON.stringify(value), nowSec() + ttlSec).run();
  } catch { /* the cache is an optimisation, never a requirement */ }
}

/* ----------------------------------------------------------- announcements */

/**
 * Posts a new script to the channel behind DISCORD_WEBHOOK_URL.
 *
 * Called through ctx.waitUntil, so the publisher's request returns the moment
 * the row is written and does not wait on Discord. It cannot throw into the
 * caller and it cannot fail a publish: every path here ends in a swallowed
 * error. A dead webhook is a missing message, not a broken site.
 */
async function announceScript(env, script, authorName) {
  const hook = String(env.DISCORD_WEBHOOK_URL || "").trim();
  if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//i.test(hook)) return;

  const site = env.SITE_URL || "https://lucritscripts.site";
  const link = `${site}/creations/${encodeURIComponent(authorName)}/${encodeURIComponent(
    String(script.id).replace(/^s_/, ""))}?ref=discord`;

  // Only an https thumbnail. Uploaded artwork is stored as a data: URL, which
  // Discord cannot fetch — sending one produces an embed with a broken image
  // rather than an embed with no image.
  const art = thumbAbsolute(env, script);

  // The description is trimmed at a word boundary rather than mid-syllable.
  // Publishing demands a hundred words, so every one of these WILL be cut, and
  // "...a really useful scr" reads like the post itself is broken.
  const full = String(script.descr || "").trim();
  const blurb = full.length > 300
    ? full.slice(0, 300).replace(/\s+\S*$/, "") + "…"
    : full;

  const body = {
    // No content, so the message is the embed alone and nothing is @-pinged.
    embeds: [{
      title: String(script.title || "New script").slice(0, 256),
      url: link,
      description: blurb,
      color: 0x7cc4ff,
      author: { name: `@${authorName}`, url: `${site}/creators/${encodeURIComponent(authorName)}` },
      fields: [
        { name: "Game", value: String(script.game || "Roblox").slice(0, 100), inline: true },
        { name: "Keyless", value: script.keyless ? "Yes" : "Key required", inline: true },
        // The title is already a link, but a hyperlinked heading does not read
        // as a button — people scroll past it. This is the call to action, on
        // its own line, saying what happens when you press it.
        { name: "\u200b", value: `**[Get the script →](${link})**` },
      ],
      ...(art ? { thumbnail: { url: art } } : {}),
      footer: { text: "Lucrit Script · lucritscripts.site" },
      timestamp: new Date().toISOString(),
    }],
    // Belt and braces: even if a title or description ever carried an @everyone,
    // this tells Discord to render it as text rather than ping the server.
    allowed_mentions: { parse: [] },
  };

  try {
    await fetch(hook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
    });
  } catch (err) {
    console.warn("discord announce failed", err?.message);
  }
}

/* ------------------------------------------------------------------ OAuth */

const DISCORD_STATE_COOKIE = "__Host-lucrit-oauth";
const DISCORD_SCOPES = "identify email guilds";

const discordRedirect = (env, request) =>
  `${env.SITE_URL || new URL(request.url).origin}/api/auth/discord/callback`;

/**
 * Step one: send them to Discord.
 *
 * The `state` is the CSRF defence and it is not decoration. Without it,
 * anybody can hand a victim a crafted callback URL carrying the ATTACKER's
 * authorization code, and the victim's browser quietly signs itself into the
 * attacker's account — after which everything the victim publishes belongs to
 * someone else. The value is random, lives in an httpOnly cookie, and the
 * callback refuses anything that does not match it.
 */
async function handleDiscordStart(request, env) {
  if (!discordSignIn(env)) return bad(503, "Discord sign-in isn't configured yet.");

  const state = randomHex(16);
  const url = new URL("https://discord.com/oauth2/authorize");
  url.searchParams.set("client_id", env.DISCORD_CLIENT_ID);
  url.searchParams.set("redirect_uri", discordRedirect(env, request));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", DISCORD_SCOPES);
  url.searchParams.set("state", state);
  // Always show the consent screen rather than silently reusing a grant, so
  // "sign in as someone else" is actually reachable.
  url.searchParams.set("prompt", "consent");

  return new Response(null, {
    status: 302,
    headers: {
      Location: url.toString(),
      "Cache-Control": "no-store",
      "Set-Cookie": cookieHeader(state, 600, DISCORD_STATE_COOKIE),
    },
  });
}

/** Sends the browser back to the site with a message the page can read. */
function discordBounce(env, request, params) {
  const site = env.SITE_URL || new URL(request.url).origin;
  const url = new URL(site + "/");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return new Response(null, {
    status: 302,
    headers: {
      Location: url.toString(),
      "Cache-Control": "no-store",
      // The state is single-use; clear it whichever way this went.
      "Set-Cookie": cookieHeader("", 0, DISCORD_STATE_COOKIE),
    },
  });
}

async function handleDiscordCallback(request, env) {
  if (!discordSignIn(env)) return bad(503, "Discord sign-in isn't configured yet.");

  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expect = readCookie(request, DISCORD_STATE_COOKIE);

  // Someone declining on Discord's own screen is not an error worth a page.
  if (url.searchParams.get("error")) return discordBounce(env, request, { discord: "cancelled" });
  if (!code) return discordBounce(env, request, { discord: "failed" });
  if (!expect || !state || !sameSecret(state, expect))
    return discordBounce(env, request, { discord: "state" });

  if (!(await underLimit(env, `dsignin:${clientIp(request)}`, 10, 600)))
    return discordBounce(env, request, { discord: "slowdown" });

  let profile;
  try {
    const token = await fetch(DISCORD_API + "/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID,
        client_secret: env.DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: discordRedirect(env, request),
      }),
      signal: AbortSignal.timeout(8000),
    }).then((r) => r.json());

    if (!token?.access_token) throw new Error("no access token");

    profile = await fetch(DISCORD_API + "/users/@me", {
      headers: { Authorization: "Bearer " + token.access_token },
      signal: AbortSignal.timeout(8000),
    }).then((r) => r.json());
  } catch (err) {
    console.warn("discord oauth failed", err?.message);
    return discordBounce(env, request, { discord: "failed" });
  }

  if (!profile?.id) return discordBounce(env, request, { discord: "failed" });

  const row = await upsertDiscordUser(env, profile);
  if (row.error) return discordBounce(env, request, { discord: row.error });

  const session = await startSession(env, row.user.id);
  const site = env.SITE_URL || new URL(request.url).origin;
  const back = new URL(site + "/");
  back.searchParams.set("discord", "ok");

  return new Response(null, {
    status: 302,
    headers: [
      ["Location", back.toString()],
      ["Cache-Control", "no-store"],
      ["Set-Cookie", cookieHeader(session, SESSION_DAYS * 86400)],
      ["Set-Cookie", cookieHeader("", 0, DISCORD_STATE_COOKIE)],
    ],
  });
}

/**
 * Finds or creates the account behind a Discord profile.
 *
 * Matching order matters, and the second step is where account takeover would
 * live if it were done carelessly:
 *
 *   1. `discord_id` — they have signed in this way before. Unambiguous.
 *   2. a VERIFIED email — someone who signed up with a password and is now
 *      using Discord should land on their existing account, not a second one.
 *   3. a new account.
 *
 * Step 2 is gated on `profile.verified` because Discord will happily report an
 * address nobody proved they own. Linking on an unverified one would mean
 * anybody could register a Discord account claiming somebody else's email and
 * walk straight into their scripts. Unverified addresses therefore get a fresh
 * account, and a collision is refused rather than merged.
 */
async function upsertDiscordUser(env, profile) {
  const discordId = String(profile.id);
  const mail = String(profile.email || "").trim();
  const lower = mail.toLowerCase();
  const verified = Boolean(profile.verified) && RULES.email.test(mail);

  let row = await env.DB.prepare(`SELECT * FROM users WHERE discord_id = ?`)
    .bind(discordId).first();

  if (!row && verified) {
    row = await env.DB.prepare(`SELECT * FROM users WHERE email_lower = ?`).bind(lower).first();
    if (row) {
      await env.DB.prepare(`UPDATE users SET discord_id = ? WHERE id = ?`)
        .bind(discordId, row.id).run();
    }
  }

  if (!row) {
    if (lower) {
      const taken = await env.DB.prepare(`SELECT 1 FROM users WHERE email_lower = ?`)
        .bind(lower).first();
      // Only reachable with an unverified address, since a verified one linked
      // above. Refusing is the whole point.
      if (taken) return { error: "emailtaken" };
    }

    // Discord's modern usernames are lowercase and unique over there, but they
    // may still collide with a name chosen here, and they may contain
    // characters this site's own rule rejects.
    const seed = String(profile.global_name || profile.username || "discord")
      .replace(/[^\p{L}\p{N} _.-]/gu, "").trim().slice(0, 28) || "discord";
    const name = await freeUsername(env, seed);

    const id = newId();
    const avatar = profile.avatar
      ? `https://cdn.discordapp.com/avatars/${discordId}/${profile.avatar}.png?size=128`
      : null;

    try {
      await env.DB.prepare(
        `INSERT INTO users (id, email, email_lower, discord_id, username, username_lower,
                            bio, avatar, youtube, tiktok, created_at)
         VALUES (?, ?, ?, ?, ?, ?, '', ?, '', '', ?)`
      ).bind(
        id,
        // An account needs an address. Discord accounts without a shared email
        // get a routable-looking placeholder rather than an empty column, and
        // password reset simply has nothing to send to — which is correct:
        // there is no password on this account to reset.
        mail || `discord-${discordId}@users.noreply.lucritscripts.site`,
        lower || `discord-${discordId}@users.noreply.lucritscripts.site`,
        discordId, name, name.toLowerCase(), avatar, new Date().toISOString()
      ).run();
    } catch (err) {
      console.error("discord signup failed", err?.message);
      return { error: "failed" };
    }
    row = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(id).first();
  }

  // Discord proves who they are, not that they are welcome.
  if (row.banned) return { error: "banned" };
  return { user: row };
}

/* ────────────────────────────────────────────────────── the bot ── */

/**
 * Discord as a real integration rather than a webhook.
 *
 * A webhook can post into ONE channel and can never touch a message again.
 * That is enough for "tell the server something happened" and nothing more.
 * Routing a script to its game's channel, editing the post when the creator
 * changes the description, striking it through when a script is taken down,
 * creating a channel the first time a game appears — every one of those needs
 * a bot token, so the webhook is a fallback here, not the mechanism.
 *
 * All of it is plain REST. Nothing here opens a gateway socket, because a
 * Worker cannot hold one open: it wakes for a request and dies. That is fine
 * for everything the WEBSITE initiates, and it is the reason two things in the
 * brief cannot live here — see the note on gateway features below.
 */

const botOn = (env) => Boolean(env.DISCORD_BOT_TOKEN && env.DISCORD_GUILD_ID);

/**
 * One call to Discord.
 *
 * Returns null on any failure rather than throwing. Every caller is a
 * side-effect on a path that must not fail because Discord had a bad minute —
 * a publish succeeds whether or not the server hears about it.
 */
async function bot(env, path, { method = "GET", body, timeout = 8000 } = {}) {
  if (!env.DISCORD_BOT_TOKEN) return null;
  try {
    const res = await fetch(DISCORD_API + path, {
      method,
      headers: {
        Authorization: "Bot " + env.DISCORD_BOT_TOKEN,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });

    if (res.status === 204) return {};
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* Discord sent something else */ }

    if (!res.ok) {
      // 429 carries retry_after; there is no point sleeping inside a Worker
      // with a 10ms CPU budget, so the caller simply misses this one.
      console.warn("discord bot", method, path, res.status, String(text).slice(0, 200));
      return null;
    }
    return data ?? {};
  } catch (err) {
    console.warn("discord bot failed", method, path, err?.message);
    return null;
  }
}

/* ---------------------------------------------------------- channels */

/** Discord's own rules for a text channel name: lowercase, no spaces, ≤100. */
function channelName(game) {
  return String(game || "unknown")
    .toLowerCase()
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90) || "unknown";
}

/**
 * The channel a game's scripts go in, creating it if this is the first one.
 *
 * Three layers, cheapest first: the mapping table, then the guild's existing
 * channels (so a channel somebody made by hand is adopted rather than
 * duplicated), then creating one. That middle step matters — without it,
 * pointing the bot at a server that already has #blox-fruits produces
 * #blox-fruits-2 and splits the game in half.
 */
async function gameChannel(env, gameName) {
  if (!botOn(env)) return null;
  const slug = channelName(gameName);

  const known = await env.DB.prepare(`SELECT channel_id FROM game_channels WHERE game_slug = ?`)
    .bind(slug).first().catch(() => null);
  if (known?.channel_id) return known.channel_id;

  const channels = await bot(env, `/guilds/${env.DISCORD_GUILD_ID}/channels`);
  if (!Array.isArray(channels)) return null;

  // Adopt a matching channel if the server already has one.
  let found = channels.find((c) => c.type === 0 && c.name === slug);

  if (!found) {
    const parent = await gamesCategory(env, channels);
    found = await bot(env, `/guilds/${env.DISCORD_GUILD_ID}/channels`, {
      method: "POST",
      body: {
        name: slug,
        type: 0,
        topic: `Scripts for ${String(gameName).slice(0, 80)} — posted automatically from lucritscripts.site`,
        ...(parent ? { parent_id: parent } : {}),
      },
    });
    if (!found?.id) return null;
  }

  await env.DB.prepare(
    `INSERT INTO game_channels (game_slug, game_name, channel_id, at) VALUES (?, ?, ?, ?)
     ON CONFLICT(game_slug) DO UPDATE SET channel_id = excluded.channel_id`
  ).bind(slug, String(gameName).slice(0, 80), found.id, nowSec()).run().catch(() => {});

  return found.id;
}

/** The GAMES category, adopted or created, so new channels are not loose. */
async function gamesCategory(env, channels) {
  const existing = channels.find((c) => c.type === 4 && /games/i.test(c.name));
  if (existing) return existing.id;
  const made = await bot(env, `/guilds/${env.DISCORD_GUILD_ID}/channels`, {
    method: "POST", body: { name: "GAMES", type: 4 },
  });
  return made?.id || null;
}

/** A channel by name anywhere in the guild — #all-scripts and friends. */
async function namedChannel(env, name) {
  if (!botOn(env)) return null;
  const slug = channelName(name);

  const known = await env.DB.prepare(`SELECT channel_id FROM game_channels WHERE game_slug = ?`)
    .bind("~" + slug).first().catch(() => null);
  if (known?.channel_id) return known.channel_id;

  const channels = await bot(env, `/guilds/${env.DISCORD_GUILD_ID}/channels`);
  if (!Array.isArray(channels)) return null;

  let found = channels.find((c) => c.type === 0 && c.name === slug);
  if (!found) {
    found = await bot(env, `/guilds/${env.DISCORD_GUILD_ID}/channels`, {
      method: "POST", body: { name: slug, type: 0 },
    });
    if (!found?.id) return null;
  }

  // Stored under a "~" prefix so a game can never collide with a feed channel.
  await env.DB.prepare(
    `INSERT INTO game_channels (game_slug, game_name, channel_id, at) VALUES (?, ?, ?, ?)
     ON CONFLICT(game_slug) DO UPDATE SET channel_id = excluded.channel_id`
  ).bind("~" + slug, slug, found.id, nowSec()).run().catch(() => {});

  return found.id;
}

/* ------------------------------------------------------ the embed */

/** Discord's cap is 300 for a field value; trim at a word, not a syllable. */
function clip(text, max) {
  const s = String(text || "").trim();
  if (s.length <= max) return s;
  return s.slice(0, max).replace(/\s+\S*$/, "") + "…";
}

/**
 * One script, as Discord renders it.
 *
 * `state` lets the same builder produce the live post and the struck-through
 * version left behind when a script is taken down — so an edit is one call
 * with a different flag rather than a second near-identical template that
 * drifts out of sync with this one.
 */
/**
 * The "Get Script" button, as an actual Discord component.
 *
 * A link button (style 5) rather than markdown in an embed field. Discord
 * renders it as a real button under the message, which is both what the spec
 * asked for and considerably harder to miss than a line of blue text among
 * five other fields.
 *
 * Link buttons carry no custom_id and fire no interaction, so this needs no
 * gateway connection and no interaction endpoint — it is a hyperlink that
 * looks like a button. That matters here: a Worker cannot hold a socket open,
 * so anything requiring a live interaction handler would not work at all.
 *
 * Returns [] for a retired post, so striking one through also takes its button
 * away rather than leaving a live-looking button on a dead script.
 */
function getScriptButton(env, script, author, { state = "live" } = {}) {
  if (state !== "live") return [];
  const site = env.SITE_URL || "https://lucritscripts.site";
  const slug = String(script.id).replace(/^s_/, "");
  const link = `${site}/creations/${encodeURIComponent(author)}/${encodeURIComponent(slug)}?ref=discord`;
  return [{
    type: 1,
    components: [{ type: 2, style: 5, label: "🔗 Get Script", url: link }],
  }];
}

function scriptEmbed(env, script, author, { state = "live" } = {}) {
  const site = env.SITE_URL || "https://lucritscripts.site";
  const slug = String(script.id).replace(/^s_/, "");
  const link = `${site}/creations/${encodeURIComponent(author)}/${encodeURIComponent(slug)}?ref=discord`;
  const who = `${site}/creators/${encodeURIComponent(author)}`;
  const gone = state !== "live";

  let tags = [];
  try { tags = JSON.parse(script.tags || "[]"); } catch { tags = []; }
  const hashes = [String(script.game || "Roblox"), ...tags, "Roblox"]
    .map((t) => "#" + String(t).replace(/[^A-Za-z0-9]/g, ""))
    .filter((t) => t.length > 1)
    .slice(0, 6)
    .join(" ");

  // Uploaded artwork is a data: URL, which Discord cannot fetch. Sending one
  // produces a broken image rather than no image.
  const art = thumbAbsolute(env, script);

  const stats = [];
  if (script.views) stats.push(`👁️ ${script.views}`);
  if (script.copies) stats.push(`📋 ${script.copies}`);
  if (script.likes) stats.push(`❤️ ${script.likes}`);

  return {
    title: gone ? `~~${clip(script.title, 240)}~~` : clip(script.title, 256),
    url: gone ? undefined : link,
    description: gone
      ? "**This script is no longer available on Lucrit Scripts.**"
      : clip(script.descr, 400),
    color: gone ? 0x4a5568 : 0x7cc4ff,
    author: { name: `@${author}`, url: who },
    fields: [
      { name: "🎮 Game", value: clip(script.game || "Roblox", 100), inline: true },
      { name: "🔑 Keyless", value: script.keyless ? "Yes" : "Key required", inline: true },
      ...(stats.length ? [{ name: "📊 Stats", value: stats.join("  ·  "), inline: true }] : []),
      { name: "✅ Verification",
        // Two claims kept apart here exactly as they are on the site. "Lua
        // Detected" is a syntax guess about submitted text; "Verified" is a
        // person saying they read it. A single green tick covering both would
        // have the server vouching for code nobody reviewed.
        value: script.verified
          ? "Verified by Lucrit Scripts"
          : script.lua ? "Lua detected — not reviewed" : "Not reviewed",
        inline: true },
      { name: "📅 Published",
        value: `<t:${Math.floor(new Date(script.created_at || Date.now()).getTime() / 1000)}:D>`,
        inline: true },
      ...(hashes && !gone ? [{ name: "​", value: hashes }] : []),
      ...(gone ? [] : [{ name: "​", value: `[Creator](${who})` }]),
    ],
    ...(art && !gone ? { thumbnail: { url: art } } : {}),
    footer: { text: "Lucrit Scripts · lucritscripts.site" },
    timestamp: new Date(script.created_at || Date.now()).toISOString(),
  };
}

/* ═══════════════════════════════════════════════ the retry queue ══ */

/**
 * Discord failing must never fail a publish.
 *
 * The website is the source of truth; the server is a mirror of it. So every
 * Discord call is wrapped so that a failure is RECORDED rather than raised —
 * the script is already in the database and already on the site by the time
 * any of this runs, and throwing here would turn a Discord outage into a
 * broken publish.
 *
 * `kind` + `script_id` is a unique index, so a publish that fails three times
 * leaves one row, not three. That is also what stops a retry storm from
 * posting the same script repeatedly.
 */
const QUEUE_KINDS = ["publish", "sync", "retire"];
const QUEUE_MAX_ATTEMPTS = 8;

/** Exponential-ish backoff, capped. 1m, 4m, 9m, 16m … up to an hour. */
const backoffFor = (attempts) => Math.min(3600, 60 * Math.max(1, attempts) ** 2);

async function queueDiscord(env, kind, scriptId, error = "") {
  if (!QUEUE_KINDS.includes(kind)) return;
  try {
    await env.DB.prepare(
      `INSERT INTO discord_queue (kind, script_id, attempts, last_error, next_try, created_at)
       VALUES (?, ?, 1, ?, ?, ?)
       ON CONFLICT(kind, script_id) DO UPDATE SET
         attempts   = discord_queue.attempts + 1,
         last_error = excluded.last_error,
         next_try   = ?`
    ).bind(kind, scriptId, String(error).slice(0, 300),
           nowSec() + backoffFor(1), nowSec(),
           nowSec() + backoffFor(2)).run();
  } catch (err) {
    // The queue itself failing is not worth taking a request down for.
    console.warn("could not queue discord retry", err?.message);
  }
}

/** Clears a queued job once its work has actually succeeded. */
async function unqueueDiscord(env, kind, scriptId) {
  try {
    await env.DB.prepare(`DELETE FROM discord_queue WHERE kind = ? AND script_id = ?`)
      .bind(kind, scriptId).run();
  } catch { /* nothing to do */ }
}

/**
 * Runs one Discord job, rebuilding it from CURRENT data.
 *
 * Rebuilding rather than replaying a stored payload is the important part: a
 * retry that lands an hour later should post what the script says now, not a
 * snapshot from before the author fixed their typo. It also means a script
 * deleted in the meantime retires instead of being announced.
 */
async function runDiscordJob(env, kind, scriptId) {
  const row = await env.DB.prepare(
    `SELECT s.*, u.username AS author FROM scripts s
       JOIN users u ON u.id = s.author_id WHERE s.id = ?`
  ).bind(scriptId).first();
  if (!row) return true;                        // gone; nothing to post

  const dead = row.removed === 1;
  if (kind === "retire" || dead) { await retireScriptPosts(env, row, row.author); return true; }
  if (kind === "sync") { await syncScriptPosts(env, row, row.author, { state: "live" }); return true; }

  // publish — but only if it has not already been posted, which is the
  // duplicate guard for the retry path specifically.
  const already = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM script_posts WHERE script_id = ?`
  ).bind(scriptId).first();
  if (Number(already?.n || 0) > 0) {
    await syncScriptPosts(env, row, row.author, { state: "live" });
    return true;
  }
  await postScriptEverywhere(env, row, row.author);
  const now = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM script_posts WHERE script_id = ?`
  ).bind(scriptId).first();
  return Number(now?.n || 0) > 0;
}

/**
 * Drains due jobs. Called from `ctx.waitUntil` on ordinary requests.
 *
 * Deliberately small per pass — three jobs — because this runs alongside a
 * real request on a 10ms CPU budget. A backlog clears over several requests
 * rather than in one long one, which is the right trade on a site that gets
 * traffic.
 */
async function drainDiscordQueue(env, { limit = 3 } = {}) {
  if (!botOn(env)) return { ran: 0, ok: 0 };

  // Orphans first: they are the one kind of stale post the queue itself cannot
  // represent, because a queued job is rebuilt from a script row and these have
  // none. One indexed lookup when there is nothing to do.
  await sweepOrphanPosts(env).catch(() => {});

  let rows = [];
  try {
    const out = await env.DB.prepare(
      `SELECT id, kind, script_id, attempts FROM discord_queue
        WHERE next_try <= ? ORDER BY next_try ASC LIMIT ?`
    ).bind(nowSec(), limit).all();
    rows = out.results || [];
  } catch { return { ran: 0, ok: 0 }; }

  let ok = 0;
  for (const job of rows) {
    let done = false;
    try { done = await runDiscordJob(env, job.kind, job.script_id); }
    catch (err) {
      done = false;
      await env.DB.prepare(`UPDATE discord_queue SET last_error = ? WHERE id = ?`)
        .bind(String(err?.message || "failed").slice(0, 300), job.id).run().catch(() => {});
    }

    if (done) {
      ok++;
      await env.DB.prepare(`DELETE FROM discord_queue WHERE id = ?`).bind(job.id).run().catch(() => {});
      await botLog(env, `Retried \`${job.kind}\` for \`${job.script_id}\` — succeeded on attempt ${job.attempts + 1}.`);
      continue;
    }

    const attempts = Number(job.attempts || 0) + 1;
    if (attempts >= QUEUE_MAX_ATTEMPTS) {
      // Given up on automatically. The row STAYS so an admin can see it and
      // retry by hand — deleting it here would hide the failure, which is the
      // behaviour this whole queue exists to replace.
      await env.DB.prepare(
        `UPDATE discord_queue SET attempts = ?, next_try = ? WHERE id = ?`
      ).bind(attempts, nowSec() + 86400, job.id).run().catch(() => {});
      await botLog(env,
        `⚠️ Gave up on \`${job.kind}\` for \`${job.script_id}\` after ${attempts} attempts. `
        + `It is still queued and can be retried by hand from the admin panel.`);
    } else {
      await env.DB.prepare(
        `UPDATE discord_queue SET attempts = ?, next_try = ? WHERE id = ?`
      ).bind(attempts, nowSec() + backoffFor(attempts), job.id).run().catch(() => {});
    }
  }
  return { ran: rows.length, ok };
}

/**
 * Discord posts whose script no longer exists at all.
 *
 * Deleting an account removes its scripts by ON DELETE CASCADE — and nothing
 * else. `script_posts` has no foreign key (it also tracks executors, whose ids
 * live in a different table), so the tracking rows survive, and so do the
 * messages: a struck-through card is what a removed script gets, but a
 * cascade-deleted one got nothing, and kept a live "Get Script" button pointing
 * at a page that says the script does not exist. Found in production: two test
 * accounts deleted from the admin panel left six such posts in the server.
 *
 * The script row is gone, so the replacement embed cannot be rebuilt from it.
 * Instead each message is READ first and its own title is struck through —
 * somebody scrolling the channel still sees what the post was, and why it is
 * dead, rather than a generic tombstone.
 *
 * Runs inside the ordinary queue drain, so it needs no admin action and no
 * passcode: deploying this cleans up whatever is already orphaned, and every
 * future deletion cleans itself up on the next page view. Bounded per pass for
 * the same 10ms-CPU reason the queue is.
 */
async function sweepOrphanPosts(env, { limit = 4 } = {}) {
  if (!botOn(env)) return { swept: 0 };

  let rows = [];
  try {
    const out = await env.DB.prepare(
      `SELECT p.script_id, p.channel_id, p.message_id
         FROM script_posts p
        WHERE p.kind <> 'executor'
          AND NOT EXISTS (SELECT 1 FROM scripts s WHERE s.id = p.script_id)
        LIMIT ?`
    ).bind(limit).all();
    rows = out.results || [];
  } catch { return { swept: 0 }; }

  let swept = 0;
  for (const r of rows) {
    const path = `/channels/${r.channel_id}/messages/${r.message_id}`;
    const msg = await bot(env, path);

    // The message is already gone (deleted by hand, or the channel was). Nothing
    // to strike through; the tracking row is all that is left to tidy.
    const missing = msg === null;

    if (!missing) {
      const old = msg?.embeds?.[0] || {};
      const title = String(old.title || "Script").replace(/^~~|~~$/g, "");
      const edited = await bot(env, path, {
        method: "PATCH",
        body: {
          embeds: [{
            title: `~~${clip(title, 240)}~~`,
            description: "**This script is no longer available on Lucrit Scripts.**",
            color: 0x4a5568,
            ...(old.author ? { author: { name: old.author.name } } : {}),
            footer: { text: "Lucrit Scripts · lucritscripts.site" },
            timestamp: old.timestamp || new Date().toISOString(),
          }],
          // Explicitly empty. Leaving `components` out keeps the old button,
          // and a live-looking Get Script button on a dead script is the whole
          // problem this function exists to fix.
          components: [],
          allowed_mentions: { parse: [] },
        },
      });
      if (!edited) continue;              // Discord said no; try again next pass
    }

    await env.DB.prepare(`DELETE FROM script_posts WHERE script_id = ? AND channel_id = ?`)
      .bind(r.script_id, r.channel_id).run().catch(() => {});
    swept++;
  }

  if (swept) await botLog(env, `Retired ${swept} Discord post${swept === 1 ? "" : "s"} for scripts that no longer exist.`);
  return { swept };
}

/** Integration errors and bot events, in their own channel. */
async function botLog(env, message) {
  const channel = await namedChannel(env, "bot-logs");
  if (!channel) return;
  await bot(env, `/channels/${channel}/messages`, {
    method: "POST",
    body: { content: clip(String(message), 1900), allowed_mentions: { parse: [] } },
  });
}

/* ------------------------------------------------ publish / update */

/**
 * Puts a script in every Discord channel it belongs in, and remembers where.
 *
 * The message ids are the point. Fire-and-forget posting means a script taken
 * down on the website keeps a live Get Script button in the server forever, so
 * every send is recorded against the script before this returns.
 *
 * Never throws. A publish is not allowed to fail because Discord is down.
 */
async function announceScriptBot(env, script, author) {
  if (!botOn(env)) return;
  try {
    const landed = await postScriptEverywhere(env, script, author);
    if (landed) { await unqueueDiscord(env, "publish", script.id); return; }
    // Reached Discord and got nothing back. The website publish already
    // succeeded, so this is queued rather than surfaced as a failure.
    await queueDiscord(env, "publish", script.id, "no channel accepted the post");
    await botLog(env, `Queued a retry: publishing \`${script.id}\` reached no channel.`);
  } catch (err) {
    // A publish must not fail because a channel lookup threw. `bot()` already
    // swallows network failures; this catches the rest — a malformed embed, a
    // database hiccup — so the worst case stays "no Discord post, retried later".
    console.warn("discord announce failed", err?.stack || err?.message);
    await queueDiscord(env, "publish", script.id, err?.message || "threw");
  }
}

async function postScriptEverywhere(env, script, author) {
  const embed = scriptEmbed(env, script, author);
  const targets = [];

  const all = await namedChannel(env, "all-scripts");
  if (all) targets.push({ id: all, kind: "all" });

  const game = await gameChannel(env, script.game);
  // A game whose channel IS #all-scripts would otherwise be posted twice.
  if (game && game !== all) targets.push({ id: game, kind: "game" });

  const site = env.SITE_URL || "https://lucritscripts.site";
  const slug = String(script.id).replace(/^s_/, "");
  await feedLine(env, "latest-scripts",
    `🆕 **${clip(script.title, 80)}** · ${clip(script.game || "Roblox", 40)} · by @${author}\n` +
    `${site}/creations/${encodeURIComponent(author)}/${encodeURIComponent(slug)}?ref=discord`);

  let landed = 0;
  for (const t of targets) {
    const sent = await bot(env, `/channels/${t.id}/messages`, {
      method: "POST",
      body: {
        embeds: [embed],
        components: getScriptButton(env, script, author),
        allowed_mentions: { parse: [] },
      },
    });
    if (!sent?.id) continue;
    landed++;
    await env.DB.prepare(
      `INSERT INTO script_posts (script_id, channel_id, message_id, kind, at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(script_id, channel_id) DO UPDATE SET message_id = excluded.message_id`
    ).bind(script.id, t.id, sent.id, t.kind, nowSec()).run().catch(() => {});
  }

  // Whether anything reached Discord at all. The caller queues a retry when
  // nothing did — a publish that silently reached nobody was the failure mode
  // this replaces.
  return landed > 0;
}

/**
 * Re-renders every post for a script after something about it changed.
 *
 * Editing rather than reposting is deliberate: a corrected description should
 * not push the channel's older scripts down, and the link people already have
 * should keep working.
 */
async function syncScriptPosts(env, script, author, { state = "live" } = {}) {
  if (!botOn(env)) return;
  const { results } = await env.DB.prepare(
    `SELECT channel_id, message_id FROM script_posts WHERE script_id = ?`
  ).bind(script.id).all().catch(() => ({ results: [] }));

  const embed = scriptEmbed(env, script, author, { state });
  const components = getScriptButton(env, script, author, { state });

  let edited = 0;
  for (const row of results || []) {
    const out = await bot(env, `/channels/${row.channel_id}/messages/${row.message_id}`, {
      method: "PATCH",
      // `components` is sent every time, including as [] for a retired post.
      // Omitting it leaves the previous buttons in place, so a struck-through
      // script would keep a live-looking "Get Script" button under it.
      body: { embeds: [embed], components, allowed_mentions: { parse: [] } },
    });
    if (out) edited++;
  }

  const expected = (results || []).length;
  if (expected && edited < expected) {
    await queueDiscord(env, state === "live" ? "sync" : "retire", script.id,
      `${expected - edited} of ${expected} posts did not update`);
  } else if (expected) {
    await unqueueDiscord(env, "sync", script.id);
    await unqueueDiscord(env, "retire", script.id);
  }
  return expected === 0 || edited === expected;
}

/**
 * A script left the website.
 *
 * Marked rather than deleted by default: a channel where messages silently
 * vanish reads as a bug, and the struck-through card tells somebody who
 * bookmarked it what actually happened. DISCORD_DELETE_REMOVED=1 removes them
 * outright instead.
 */
async function retireScriptPosts(env, script, author) {
  if (!botOn(env)) return;

  if (/^(1|true|yes|on)$/i.test(String(env.DISCORD_DELETE_REMOVED || ""))) {
    const { results } = await env.DB.prepare(
      `SELECT channel_id, message_id FROM script_posts WHERE script_id = ?`
    ).bind(script.id).all().catch(() => ({ results: [] }));
    for (const row of results || []) {
      await bot(env, `/channels/${row.channel_id}/messages/${row.message_id}`, { method: "DELETE" });
    }
    await env.DB.prepare(`DELETE FROM script_posts WHERE script_id = ?`)
      .bind(script.id).run().catch(() => {});
    return;
  }

  await syncScriptPosts(env, script, author, { state: "removed" });
}

/**
 * Anything the staff should see, in one channel.
 *
 * Kept deliberately plain — this is a log, not a feed. It exists so that
 * "why did that script never appear" has an answer that is not "read the
 * Worker's console".
 */
async function modLog(env, title, description, color = 0xf6c343) {
  if (!botOn(env)) return;
  const channel = await namedChannel(env, "moderation-logs");
  if (!channel) return;
  await bot(env, `/channels/${channel}/messages`, {
    method: "POST",
    body: {
      embeds: [{
        title: clip(title, 256),
        description: clip(description, 1000),
        color,
        timestamp: new Date().toISOString(),
      }],
      allowed_mentions: { parse: [] },
    },
  });
}

/* ─────────────────────────────────────────────── server provisioning ── */

/**
 * The whole server layout, as data.
 *
 * Declarative on purpose. Adding `#clips` later is one line here, not a new
 * function — and because provisioning is idempotent, re-running it creates
 * only what is missing and leaves everything else alone. That is what makes
 * this safe to run against a server people are already using.
 *
 * `private: true` marks staff channels: @everyone is denied View Channel, so
 * moderation logs are not a public feed of what got rejected and why.
 */
const SERVER_LAYOUT = [
  {
    category: "📌 INFORMATION",
    channels: [
      { name: "welcome", topic: "Start here — what Lucrit Scripts is and how to use it." },
      { name: "rules", topic: "Read before posting." },
      { name: "announcements", topic: "Site updates and news." },
      { name: "how-to-use", topic: "How to find, unlock and run a script." },
      { name: "faq", topic: "Common questions." },
      { name: "website", topic: "https://lucritscripts.site" },
    ],
  },
  {
    category: "📜 SCRIPTS",
    channels: [
      { name: "all-scripts", topic: "Every approved script, newest first. Posted automatically." },
      { name: "latest-scripts", topic: "The newest releases." },
      { name: "popular-scripts", topic: "Most viewed and copied." },
      { name: "updated-scripts", topic: "Scripts their creators have changed." },
    ],
  },
  // Games live in their own category, but the channels inside it are created
  // on demand by gameChannel() — the first Blox Fruits script makes
  // #blox-fruits. Listing games here would mean editing code to add a game.
  { category: "🎮 GAMES", channels: [] },
  {
    category: "⚙️ EXECUTORS",
    channels: [
      { name: "executors", topic: "Roblox executors, published by staff." },
      { name: "latest-executors", topic: "Newly added executors." },
      { name: "executor-updates", topic: "Version and status changes." },
      { name: "executor-discussion", topic: "Talk about executors here." },
    ],
  },
  {
    category: "🏆 COMMUNITY",
    channels: [
      { name: "leaderboards", topic: "Top creators and scripts, updated automatically." },
      { name: "script-discussion", topic: "Talk about scripts here." },
      { name: "suggestions", topic: "Ideas for the site or the server." },
      { name: "support", topic: "Need help? Ask here." },
    ],
  },
  {
    category: "🛡️ STAFF",
    private: true,
    channels: [
      { name: "moderation-logs", topic: "Automated record of publishes, removals and admin actions." },
      { name: "bot-logs", topic: "Integration errors and diagnostics." },
      { name: "content-review", topic: "Submissions held for a human decision." },
    ],
  },
];

/**
 * Creates the server structure, skipping anything that already exists.
 *
 * Returns a report rather than throwing, because half-provisioned is a real
 * outcome: Discord rate-limits channel creation hard, and the useful answer to
 * "it stopped after nine channels" is a list of what was made and what was
 * not, not a stack trace.
 */
async function provisionServer(env) {
  if (!botOn(env)) return { ok: false, error: "No bot token." };

  const guild = env.DISCORD_GUILD_ID;
  const existing = await bot(env, `/guilds/${guild}/channels`);
  if (!Array.isArray(existing)) return { ok: false, error: "Could not read the server's channels." };

  const byName = (name, type) =>
    existing.find((c) => c.type === type && c.name.toLowerCase() === name.toLowerCase());

  const made = [];
  const kept = [];
  const failed = [];

  for (const group of SERVER_LAYOUT) {
    let cat = byName(group.category, 4);
    if (!cat) {
      cat = await bot(env, `/guilds/${guild}/channels`, {
        method: "POST",
        body: {
          name: group.category,
          type: 4,
          // Staff categories start closed. Channels inside inherit this, so a
          // new log channel is never briefly public while somebody remembers
          // to lock it.
          ...(group.private ? {
            permission_overwrites: [{ id: guild, type: 0, deny: String(1 << 10) }],
          } : {}),
        },
      });
      if (cat?.id) { made.push(group.category); existing.push(cat); }
      else { failed.push(group.category); continue; }
    } else kept.push(group.category);

    for (const ch of group.channels) {
      const found = byName(ch.name, 0);
      if (found) {
        kept.push("#" + ch.name);
        // Adopted channels still get filed under their category, so a server
        // that already had #faq loose at the top ends up organised.
        if (found.parent_id !== cat.id) {
          await bot(env, `/channels/${found.id}`, { method: "PATCH", body: { parent_id: cat.id } });
        }
        continue;
      }
      const created = await bot(env, `/guilds/${guild}/channels`, {
        method: "POST",
        body: {
          name: ch.name, type: 0, parent_id: cat.id,
          topic: String(ch.topic || "").slice(0, 1024),
          ...(group.private ? {
            permission_overwrites: [{ id: guild, type: 0, deny: String(1 << 10) }],
          } : {}),
        },
      });
      if (created?.id) { made.push("#" + ch.name); existing.push(created); }
      else failed.push("#" + ch.name);
    }
  }

  // Cache the feed channels so posting does not re-list the guild every time.
  for (const name of ["all-scripts", "latest-scripts", "popular-scripts", "updated-scripts",
                      "executors", "latest-executors", "executor-updates",
                      "moderation-logs", "bot-logs", "content-review", "leaderboards"]) {
    const c = byName(name, 0);
    if (c) {
      await env.DB.prepare(
        `INSERT INTO game_channels (game_slug, game_name, channel_id, at) VALUES (?, ?, ?, ?)
         ON CONFLICT(game_slug) DO UPDATE SET channel_id = excluded.channel_id`
      ).bind("~" + name, name, c.id, nowSec()).run().catch(() => {});
    }
  }

  return { ok: true, made, kept, failed };
}

/**
 * Creates game channels ahead of the first publish.
 *
 * The 🎮 GAMES category is deliberately empty after provisioning — channels
 * appear when a game does, so nobody edits code to add a game. But a brand new
 * server looks abandoned with an empty category, and people browse by game
 * before anything has been published for it. This seeds the ones you already
 * know about.
 *
 * It is the same `gameChannel()` the publish path uses, so seeding a game and
 * publishing to it converge on ONE channel rather than two. Re-running is
 * free: an existing channel is adopted, not duplicated.
 */
async function handleAdminDiscordGames(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  if (!botOn(env)) return bad(503, "The Discord bot isn't configured.");

  const body = await request.json().catch(() => ({}));
  const wanted = (Array.isArray(body.games) ? body.games : [])
    .map((g) => String(g || "").trim())
    .filter(Boolean)
    .slice(0, 40);

  if (!wanted.length) return bad(400, "Send a list of game names.");

  const made = [];
  const failed = [];
  for (const game of wanted) {
    const before = await env.DB.prepare(
      `SELECT channel_id FROM game_channels WHERE game_slug = ?`
    ).bind(channelName(game)).first().catch(() => null);

    const id = await gameChannel(env, game);
    if (!id) { failed.push(game); continue; }
    if (!before?.channel_id) made.push("#" + channelName(game));
  }

  await modLog(env, "Game channels seeded",
    `Created: ${made.join(", ") || "nothing new"}` +
    (failed.length ? `\nFailed: ${failed.join(", ")}` : ""), 0x7cc4ff);

  return ok({ data: { made, failed, asked: wanted.length } });
}

async function handleAdminDiscordSetup(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  const report = await provisionServer(env);
  if (!report.ok) return bad(503, report.error);
  await modLog(env, "Server structure provisioned",
    `Created: ${report.made.join(", ") || "nothing"}\nAlready there: ${report.kept.length}`, 0x66bb6a);
  return ok({ data: report });
}

/* ──────────────────────────────────────────────────────── leaderboards ── */

/**
 * The leaderboard, as one message that is edited rather than reposted.
 *
 * Reposting would bury the channel in a new ranking every hour and make
 * "current" mean "scroll to the bottom". One pinned message that updates in
 * place is the whole point — and `script_posts` already knows how to remember
 * a message id, so the board reuses it under a reserved key.
 */
async function postLeaderboards(env) {
  if (!botOn(env)) return { ok: false, error: "No bot token." };
  const channel = await namedChannel(env, "leaderboards");
  if (!channel) return { ok: false, error: "No #leaderboards channel." };

  const rows = async (sql, limit = 10) => {
    const { results } = await env.DB.prepare(sql).bind(limit).all().catch(() => ({ results: [] }));
    return results || [];
  };

  // Deleted and suspended are the only two things that take a script off these
  // boards, matching the library exactly. A flagged-but-live script counts —
  // it is on the site earning views like any other, and excluding it here
  // would make the numbers disagree with the page they came from.
  const creators = await rows(
    `SELECT u.username AS name,
            COUNT(DISTINCT s.id) AS scripts,
            COALESCE(SUM(s.views), 0) AS views,
            COALESCE(SUM(s.copies), 0) AS copies
       FROM users u JOIN scripts s ON s.author_id = u.id
      WHERE s.removed = 0 AND u.banned = 0
      GROUP BY u.id
      ORDER BY (COALESCE(SUM(s.views),0) + COALESCE(SUM(s.copies),0) * 3) DESC
      LIMIT ?`);

  const popular = await rows(
    `SELECT s.title AS title, u.username AS author, s.views AS views, s.copies AS copies,
            (SELECT COUNT(*) FROM likes l WHERE l.script_id = s.id) AS likes
       FROM scripts s JOIN users u ON u.id = s.author_id
      WHERE s.removed = 0 AND u.banned = 0
      ORDER BY (s.views + s.copies * 3) DESC LIMIT ?`);

  // Trending is unlocks in the last 48 hours, not all-time. Without the window
  // this is just the popular board again with different words on it.
  const since = nowSec() - 48 * 3600;
  const { results: trend } = await env.DB.prepare(
    `SELECT s.title AS title, u.username AS author, COUNT(*) AS recent
       FROM unlock_events e
       JOIN scripts s ON s.id = e.script_id
       JOIN users u ON u.id = s.author_id
      WHERE e.at > ? AND s.removed = 0 AND u.banned = 0
      GROUP BY e.script_id ORDER BY recent DESC LIMIT 10`
  ).bind(since).all().catch(() => ({ results: [] }));

  const medal = (i) => ["🥇", "🥈", "🥉"][i] || `\`${String(i + 1).padStart(2, " ")}\``;
  const site = env.SITE_URL || "https://lucritscripts.site";

  const creatorLines = creators.map((r, i) =>
    `${medal(i)} **${clip(r.name, 40)}** — ${r.scripts} script${r.scripts === 1 ? "" : "s"} · ${r.views} views · ${r.copies} copies`);
  const popularLines = popular.map((r, i) =>
    `${medal(i)} **${clip(r.title, 60)}** by ${clip(r.author, 30)} — ${r.views} views · ${r.likes} ❤️`);
  const trendLines = (trend || []).map((r, i) =>
    `${medal(i)} **${clip(r.title, 60)}** by ${clip(r.author, 30)} — ${r.recent} in 48h`);

  const embeds = [
    {
      title: "🏆 Top Creators",
      description: creatorLines.join("\n") || "_Nobody has published yet._",
      color: 0xf6c343,
    },
    {
      title: "🔥 Most Popular Scripts",
      description: popularLines.join("\n") || "_No scripts yet._",
      color: 0xff7043,
    },
    {
      title: "📈 Trending — last 48 hours",
      description: trendLines.join("\n") || "_Nothing unlocked in the last two days._",
      color: 0x7cc4ff,
      footer: { text: `Lucrit Scripts · ${site.replace(/^https?:\/\//, "")} · updates automatically` },
      timestamp: new Date().toISOString(),
    },
  ];

  const KEY = "~board:main";
  const known = await env.DB.prepare(
    `SELECT message_id FROM script_posts WHERE script_id = ? AND channel_id = ?`
  ).bind(KEY, channel).first().catch(() => null);

  if (known?.message_id) {
    const edited = await bot(env, `/channels/${channel}/messages/${known.message_id}`, {
      method: "PATCH", body: { embeds, allowed_mentions: { parse: [] } },
    });
    if (edited) return { ok: true, edited: true };
    // The message was deleted by hand; fall through and post a new one.
  }

  const sent = await bot(env, `/channels/${channel}/messages`, {
    method: "POST", body: { embeds, allowed_mentions: { parse: [] } },
  });
  if (!sent?.id) return { ok: false, error: "Could not post the board." };

  await env.DB.prepare(
    `INSERT INTO script_posts (script_id, channel_id, message_id, kind, at)
     VALUES (?, ?, ?, 'board', ?)
     ON CONFLICT(script_id, channel_id) DO UPDATE SET message_id = excluded.message_id`
  ).bind(KEY, channel, sent.id, nowSec()).run().catch(() => {});

  // Pinned so it stays reachable as the channel fills.
  await bot(env, `/channels/${channel}/pins/${sent.id}`, { method: "PUT" });
  return { ok: true, posted: true };
}

async function handleAdminLeaderboards(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  const out = await postLeaderboards(env);
  if (!out.ok) return bad(503, out.error);
  return ok({ data: out });
}

/* ---------------------------------------------------------- feed posts */

/**
 * The three secondary feeds.
 *
 * #latest-scripts gets a line per publish. #popular-scripts and
 * #updated-scripts are single edited messages like the leaderboard, because a
 * "most popular" channel that appends is a history of what used to be popular.
 */
async function feedLine(env, name, text) {
  if (!botOn(env)) return;
  const channel = await namedChannel(env, name);
  if (!channel) return;
  await bot(env, `/channels/${channel}/messages`, {
    method: "POST",
    body: { content: clip(text, 1900), allowed_mentions: { parse: [] } },
  });
}

/**
 * The server's #general, found by name and never created: "general",
 * "general-chat", "💬・general" all count; an exact "general" wins. Remembered
 * like the other named channels.
 */
async function generalChannel(env) {
  if (!botOn(env)) return null;
  const known = await env.DB.prepare(`SELECT channel_id FROM game_channels WHERE game_slug = '~general'`).first().catch(() => null);
  if (known?.channel_id) return known.channel_id;
  const channels = await bot(env, `/guilds/${env.DISCORD_GUILD_ID}/channels`);
  if (!Array.isArray(channels)) return null;
  const text = channels.filter((c) => c.type === 0);
  const plain = (c) => String(c.name || "").toLowerCase().replace(/[^a-z]/g, "");
  const found = text.find((c) => c.name === "general") || text.find((c) => plain(c) === "general")
    || text.find((c) => plain(c).startsWith("general")) || text.find((c) => plain(c).includes("general"));
  if (!found) return null;
  await env.DB.prepare(
    `INSERT INTO game_channels (game_slug, game_name, channel_id, at) VALUES ('~general', 'general', ?, ?)
     ON CONFLICT(game_slug) DO UPDATE SET channel_id = excluded.channel_id`
  ).bind(found.id, nowSec()).run().catch(() => {});
  return found.id;
}

/**
 * Jan 2027 ("everytime we publish a script it sends it to the general chat on
 * discord, and tell everyone go support and like the video and comment"): once
 * a Studio video and its script page are both live and the video is public,
 * #general gets one post, pinging @everyone (his choice), with the video and
 * the script. Once per video: the claim is saved before sending, and given back
 * if Discord didn't take it, so the next check tries again.
 */
async function announceVideoGeneral(env, row) {
  if (!botOn(env) || !YT_VIDEO_RE.test(row.youtube_url || "")) return false;
  const key = "discord:general:" + row.id;
  if (await cacheGet(env, key)) return false;
  const channel = await generalChannel(env);
  if (!channel) return false;
  await cachePut(env, key, { at: nowSec() }, 10 * 365 * 86400);
  const name = [row.game, row.script_name].map((x) => clip(x, 60)).filter(Boolean).join(" · ") || clip(row.name, 80);
  const scriptUrl = /^https:\/\//.test(row.listing_url || "") ? row.listing_url : "";
  const sent = await bot(env, `/channels/${channel}/messages`, {
    method: "POST", body: generalMessage({ name, keyless: row.keyless === "yes", videoUrl: row.youtube_url, scriptUrl, ping: true }),
  });
  if (!sent?.id) { await cachePut(env, key, null, 1); return false; }
  if (row.listing_id) await cachePut(env, "discord:general:s:" + row.listing_id, { at: nowSec(), video: row.youtube_url }, 10 * 365 * 86400);
  return true;
}

const YT_VIDEO_RE = /^https:\/\/(youtu\.be\/[\w-]{6,}|(www\.|m\.)?youtube\.com\/(watch\?v=[\w-]{6,}|shorts\/[\w-]{6,}))[\w?&=.-]*$/;

/**
 * The #general "go support it" post, for the automatic one and the admin's
 * manual one alike. With a video: like, comment, subscribe on it. Without:
 * like the script on the site, say how it works, subscribe on YouTube.
 */
function generalMessage({ name, keyless, videoUrl, scriptUrl, ping }) {
  const script = scriptUrl ? scriptUrl + (scriptUrl.includes("?") ? "&" : "?") + "ref=discord" : "";
  const lines = [
    ...(ping ? ["@everyone"] : []),
    videoUrl ? "🚨 **NEW VIDEO + SCRIPT JUST DROPPED!** 🚨" : "🔥 **GO SUPPORT THIS SCRIPT!** 🔥",
    "",
    `**${name}**${keyless ? " (KEYLESS)" : ""}`,
    "",
    "Go show some love 🙏",
    ...(videoUrl
      ? ["👍 Like the video", "💬 Drop a comment", "🔔 Subscribe if you haven't yet", "", `▶ ${videoUrl}`]
      : ["❤️ Give it a like on the site", "💬 Tell us how it works right here", `🔔 Subscribe on YouTube: <${DEFAULT_YT_CHANNEL}>`]),
  ];
  const buttons = [
    ...(script ? [{ type: 2, style: 5, label: "🔗 Get Script", url: script }] : []),
    ...(videoUrl ? [{ type: 2, style: 5, label: "▶ Watch the Video", url: videoUrl }] : []),
  ];
  return {
    content: clip(lines.join("\n"), 1900),
    ...(buttons.length ? { components: [{ type: 1, components: buttons }] } : {}),
    allowed_mentions: { parse: ping ? ["everyone"] : [] },
  };
}

/** The script, its author and its Studio video, for the admin's #general post. */
async function generalScript(env, id) {
  const row = await env.DB.prepare(
    `SELECT s.id, s.title, s.game, s.keyless, s.removed, u.username FROM scripts s JOIN users u ON u.id = s.author_id WHERE s.id = ?`
  ).bind(id).first().catch(() => null);
  if (!row) return null;
  let video = "";
  try {
    const p = await env.DB.prepare(`SELECT youtube_url FROM yt_projects WHERE listing_id = ? AND youtube_url != '' ORDER BY updated_at DESC LIMIT 1`).bind(id).first();
    if (YT_VIDEO_RE.test(p?.youtube_url || "")) video = p.youtube_url;
  } catch { /* no Studio yet */ }
  return { ...row, video, url: `${siteOf(env)}/creations/${encodeURIComponent(row.username)}/${encodeURIComponent(String(row.id).replace(/^s_/, ""))}` };
}

/**
 * GET /api/admin/discord/general?id= — what the post would say: the Studio
 * video if the script has one, and when it last went to #general.
 */
async function handleAdminGeneralGet(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  const id = new URL(request.url).searchParams.get("id") || "";
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return bad(400, "Which script?");
  const sc = await generalScript(env, id);
  if (!sc) return bad(404, "That script doesn't exist.");
  const last = await cacheGet(env, "discord:general:s:" + id);
  return ok({ data: { ready: botOn(env), video: sc.video, lastAt: last?.at || 0, title: sc.title, game: sc.game, keyless: Boolean(sc.keyless) } });
}

/**
 * POST /api/admin/discord/general {id, videoUrl?, ping} — Jan 2027: "a part on
 * the admin page where I can choose manually if I want a script sent to the
 * discord through the general telling people to support it … with any script".
 */
async function handleAdminGeneralPost(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  const body = await request.json().catch(() => ({}));
  const id = String(body.id || "");
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return bad(400, "Which script?");
  const videoUrl = String(body.videoUrl || "").trim();
  if (videoUrl && !YT_VIDEO_RE.test(videoUrl)) return bad(400, "That isn't a YouTube video link. Leave it blank, or paste a youtu.be or youtube.com/watch link.");
  if (!botOn(env)) return bad(503, "The Discord bot isn't set up on the site.");
  const sc = await generalScript(env, id);
  if (!sc) return bad(404, "That script doesn't exist.");
  if (sc.removed) return bad(400, "That script is taken down. Restore it first.");
  if (!(await underLimit(env, "general:admin", 30, 3600))) return bad(429, "That's a lot of posts for one hour. Give #general a break and try later.");
  const channel = await generalChannel(env);
  if (!channel) return bad(404, "The server has no #general text channel.");
  const name = [sc.game, sc.title].map((x) => clip(x, 60)).filter(Boolean).join(" · ");
  const sent = await bot(env, `/channels/${channel}/messages`, {
    method: "POST", body: generalMessage({ name, keyless: Boolean(sc.keyless), videoUrl, scriptUrl: sc.url, ping: body.ping !== false }),
  });
  if (!sent?.id) return bad(502, "Discord didn't take the message. Try again in a minute.");
  const at = nowSec();
  await cachePut(env, "discord:general:s:" + id, { at, video: videoUrl }, 10 * 365 * 86400);
  return ok({ data: { at } });
}

/* ------------------------------------------------------------ the gate */

/**
 * Is this Discord account in the server?
 *
 * `GET /guilds/:guild/members/:user` with a bot token answers 200 or 404. The
 * answer is cached for a few minutes: without that, every code fetch is an
 * outbound request, and Discord rate-limits per bot rather than per visitor —
 * so a busy hour would start refusing everybody at once.
 *
 * Returns null for "could not find out", which the caller treats as a PASS.
 * Deliberately the opposite of the Linkvertise check: there, failing open
 * gives away the thing being sold, so it fails closed. Here, failing closed
 * locks paying visitors out of the whole site because Discord had a bad
 * minute. The sponsor step still stands either way — this gate only ever adds
 * a second condition, so failing open costs nothing that was being charged for.
 */
async function discordMember(env, discordId) {
  if (!discordId || !env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) return null;

  const key = `dmember:${env.DISCORD_GUILD_ID}:${discordId}`;
  const hit = await cacheGet(env, key);
  if (hit !== null) return hit.in;

  try {
    const res = await fetch(
      `${DISCORD_API}/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/members/${encodeURIComponent(discordId)}`,
      {
        headers: { Authorization: "Bot " + env.DISCORD_BOT_TOKEN },
        signal: AbortSignal.timeout(6000),
      });

    if (res.status === 200) { await cachePut(env, key, { in: true }, 600); return true; }
    if (res.status === 404) { await cachePut(env, key, { in: false }, 120); return false; }

    // 401/403 means the bot is not in the server or the token is wrong — a
    // configuration problem, not an answer about this person. Do not cache it,
    // and do not punish the visitor for it.
    console.warn("discord member check", res.status);
    return null;
  } catch (err) {
    console.warn("discord member check failed", err?.message);
    return null;
  }
}

/**
 * Why this person may not unlock yet, or null if they may.
 *
 * Runs before the sponsor step as well as at the code endpoint, so somebody
 * who is not in the server is told BEFORE completing a set of offers rather
 * than after — being made to watch ads and then refused is the single worst
 * version of this feature.
 */
async function discordBlock(env, user) {
  if (!discordGateOn(env)) return null;

  if (!user || !user.discord_id) {
    return {
      error: "Join the Discord server to unlock scripts, then sign in with Discord.",
      discord: { need: "signin", invite: discordInvite(env) },
    };
  }

  const inGuild = await discordMember(env, user.discord_id);
  if (inGuild === false) {
    return {
      error: "You need to be in the Discord server to unlock scripts.",
      discord: { need: "join", invite: discordInvite(env) },
    };
  }
  return null;   // true, or null-meaning-unknown: both pass
}

/* ------------------------------------------------------------------ stats */

/**
 * Member and online counts.
 *
 * Two sources, in order of how much they know. A bot token gets exact-ish
 * counts from the guild itself; without one, the public widget gives an online
 * count only, and needs "Enable Server Widget" switched on in the server's
 * settings. Neither being available is not an error — the site just shows the
 * Join button on its own, the way it did before any of this.
 */
async function handleDiscordStats(request, env) {
  const guild = String(env.DISCORD_GUILD_ID || "").trim();
  const invite = discordInvite(env);
  if (!guild) return ok({ data: { configured: false, invite } });

  const key = `dstats:${guild}`;
  const hit = await cacheGet(env, key);
  if (hit) return ok({ data: { ...hit, invite } });

  let stats = null;

  if (env.DISCORD_BOT_TOKEN) {
    try {
      const res = await fetch(
        `${DISCORD_API}/guilds/${encodeURIComponent(guild)}?with_counts=true`,
        { headers: { Authorization: "Bot " + env.DISCORD_BOT_TOKEN }, signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        const g = await res.json();
        stats = {
          configured: true,
          name: String(g.name || ""),
          members: Number(g.approximate_member_count) || 0,
          online: Number(g.approximate_presence_count) || 0,
        };
      }
    } catch (err) { console.warn("discord stats (bot)", err?.message); }
  }

  if (!stats) {
    try {
      const res = await fetch(`https://discord.com/api/guilds/${encodeURIComponent(guild)}/widget.json`,
        { signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        const w = await res.json();
        stats = {
          configured: true,
          name: String(w.name || ""),
          members: 0,                                  // the widget does not know
          online: Number(w.presence_count) || 0,
        };
      }
    } catch (err) { console.warn("discord stats (widget)", err?.message); }
  }

  if (!stats) return ok({ data: { configured: false, invite } });

  // Five minutes. Long enough that a busy site is one request per period,
  // short enough that the number is not visibly wrong.
  await cachePut(env, key, stats, 300);
  return ok({ data: { ...stats, invite } });
}

/* ═══════════════════════════════════════════════════════════ executors ══ */

/**
 * Executors are staff-published, and that is enforced in exactly one place:
 * every write below starts with `requireAdmin`. Nothing about this depends on
 * the publishing page being hidden — the page not existing in somebody's menu
 * is a UI convenience, not a permission. Calling the endpoint directly with a
 * signed-in creator's cookie gets a 423 like everyone else, because the check
 * is on the route, not on the button.
 *
 * `requireAdmin` is the passcode gate that already guards /admin: a separate
 * short-lived ticket, unrelated to being signed in and unrelated to owning an
 * account. A creator cannot escalate into it by any path the site offers.
 */

const EXECUTOR_STATUS = ["working", "updating", "unavailable"];
const EXECUTOR_LIMITS = { name: 60, developer: 60, version: 30, descr: 2000, tag: 24 };

const STATUS_LABEL = {
  working: "🟢 Working",
  updating: "🟡 Updating",
  unavailable: "🔴 Unavailable",
};

function publicExecutor(row) {
  if (!row) return null;
  const list = (v) => { try { const p = JSON.parse(v || "[]"); return Array.isArray(p) ? p : []; } catch { return []; } };
  return {
    id: row.id,
    slug: String(row.id).replace(/^x_/, ""),
    name: row.name,
    developer: row.developer,
    logo: row.logo || "",
    desc: row.descr,
    platforms: list(row.platforms),
    robloxVersions: row.roblox_versions || "",
    status: row.status,
    version: row.version || "",
    website: row.website || "",
    discord: row.discord || "",
    tags: list(row.tags),
    screenshots: list(row.screenshots),
    added: String(row.created_at || "").slice(0, 10),
    updated: String(row.updated_at || "").slice(0, 10),
  };
}

/** Reads an executor out of a request body, or returns the reason it cannot. */
function readExecutor(body) {
  const name = String(body.name || "").trim();
  const developer = String(body.developer || "").trim();
  const descr = String(body.desc || "").trim();

  if (!name) return { error: "Give the executor a name." };
  if (name.length > EXECUTOR_LIMITS.name) return { error: "That name is too long." };
  if (!developer) return { error: "Say who develops it." };
  if (developer.length > EXECUTOR_LIMITS.developer) return { error: "That developer name is too long." };
  if (!descr) return { error: "Write a description." };
  if (descr.length > EXECUTOR_LIMITS.descr) return { error: "That description is too long." };

  const status = EXECUTOR_STATUS.includes(body.status) ? body.status : "working";

  const platforms = (Array.isArray(body.platforms) ? body.platforms : [])
    .map((p) => String(p).trim().slice(0, 24)).filter(Boolean).slice(0, 8);

  const tags = (Array.isArray(body.tags) ? body.tags : [])
    .map((t) => String(t).replace(/[^A-Za-z0-9]/g, "").slice(0, EXECUTOR_LIMITS.tag))
    .filter(Boolean).slice(0, 8);

  // Links are pinned the same way profile links are: a listing page is
  // world-readable, so an unchecked href here is stored XSS with a download
  // button next to it.
  const website = safeSocial(String(body.website || ""), [
    "wearedevs.net", "krnl.place", "getsolara.dev", "swiftexploits.com",
    "delta-executor.com", "codex.lol", "arceusx.com", "fluxus.pro",
    "hydrogen.click", "evon.cc", "trigonevo.pro", "sea-executor.com",
    "github.com", "discord.gg", "discord.com",
  ]);
  const discord = safeSocial(String(body.discord || ""), ["discord.gg", "discord.com"]);

  const logoRaw = String(body.logo || "").trim();
  const logo =
    /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(logoRaw) && logoRaw.length < 400000
      ? logoRaw
      : safeSocial(logoRaw, ["githubusercontent.com", "imgur.com", "rbxcdn.com", "discordapp.com", "discord.com"]);

  const screenshots = (Array.isArray(body.screenshots) ? body.screenshots : [])
    .map((s) => safeSocial(String(s), ["githubusercontent.com", "imgur.com", "discordapp.com", "discord.com"]))
    .filter(Boolean).slice(0, 6);

  return {
    value: {
      name, developer, descr, status, logo, website, discord,
      platforms: JSON.stringify(platforms),
      tags: JSON.stringify(tags),
      screenshots: JSON.stringify(screenshots),
      version: String(body.version || "").trim().slice(0, EXECUTOR_LIMITS.version),
      roblox_versions: String(body.robloxVersions || "").trim().slice(0, 60),
    },
  };
}

/* --------------------------------------------------------------- public */

/**
 * Whether this visitor may see an executor's download link: a live grant for
 * it (the two sponsor steps, same as a script), staff, or no sponsor set up
 * at all. Without one the link is withheld — `locked: true` tells the page to
 * show the unlock button instead.
 */
async function executorUnlocked(request, env, id) {
  if (unlockProviders(env).length === 0) return { open: true, left: null };
  if (await openBypass(request, env)) return { open: true, left: null };
  const user = await currentUser(request, env);
  const subject = await grantSubject(request, env, user);
  const grant = await env.DB.prepare(
    `SELECT verified, expires FROM grants WHERE subject = ? AND script_id = ? AND expires > ?`
  ).bind(subject, id, nowSec()).first();
  return grantOpens(env, grant) ? { open: true, left: Math.max(0, grant.expires - nowSec()) } : { open: false, left: null };
}
function lockExecutor(x, open, left = null) {
  const hasDownload = Boolean(x.website);
  return { ...x, website: open ? x.website : "", hasDownload, locked: hasDownload && !open, unlockedFor: open ? left : null };
}

async function handleExecutorList(request, env) {
  const url = new URL(request.url);
  const status = String(url.searchParams.get("status") || "");
  const where = ["removed = 0"];
  const binds = [];
  if (EXECUTOR_STATUS.includes(status)) { where.push("status = ?"); binds.push(status); }

  const { results } = await env.DB.prepare(
    `SELECT * FROM executors WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT 200`
  ).bind(...binds).all();

  // The listing never carries download links — only whether one exists.
  return ok({ data: (results || []).map((r) => lockExecutor(publicExecutor(r), false)) });
}

async function handleExecutorGet(request, env, { id }) {
  const row = await env.DB.prepare(
    `SELECT * FROM executors WHERE id = ? AND removed = 0`
  ).bind("x_" + String(id).replace(/^x_/, "")).first();
  if (!row) return bad(404, "No such executor.");
  const { open, left } = await executorUnlocked(request, env, row.id);
  return ok({ data: lockExecutor(publicExecutor(row), open, left) });
}

/* ---------------------------------------------------------- staff only */

/**
 * The staff list, which differs from the public one in exactly one way: it
 * includes removed rows.
 *
 * That difference is the whole reason this endpoint exists. Removal is soft —
 * `removed = 1`, so the Discord post can be struck through rather than
 * vanishing — but until now nothing could read a removed row back, and nothing
 * could clear the flag. An executor taken down by a misclick was unreachable
 * from every surface the site has, recoverable only by hand in D1.
 */
/**
 * What Discord work is stuck, and a button to run it now.
 *
 * The queue retries on its own, but "automatic" is not the same as "visible".
 * An operator needs to be able to see that three publishes never reached the
 * server, see why, and force them through without waiting out a backoff.
 */
async function handleAdminDiscordQueue(request, env, _params, ctx) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  if (request.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT q.id, q.kind, q.script_id, q.attempts, q.last_error, q.next_try, q.created_at,
              s.title, u.username AS author
         FROM discord_queue q
         LEFT JOIN scripts s ON s.id = q.script_id
         LEFT JOIN users u ON u.id = s.author_id
        ORDER BY q.next_try ASC LIMIT 100`
    ).all().catch(() => ({ results: [] }));

    return ok({
      data: (results || []).map((r) => ({
        id: r.id,
        kind: r.kind,
        scriptId: r.script_id,
        title: r.title || "(deleted)",
        author: r.author || "",
        attempts: Number(r.attempts) || 0,
        error: r.last_error || "",
        dueIn: Math.max(0, Number(r.next_try || 0) - nowSec()),
        gaveUp: Number(r.attempts || 0) >= QUEUE_MAX_ATTEMPTS,
      })),
      configured: botOn(env),
    });
  }

  // POST — run everything that is queued, now, ignoring backoff.
  if (!botOn(env)) return bad(503, "The Discord bot isn't configured.");

  await env.DB.prepare(`UPDATE discord_queue SET next_try = 0`).run().catch(() => {});
  const out = await drainDiscordQueue(env, { limit: 25 });

  const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM discord_queue`).first();
  const after = botLog(env, `Manual retry: ran ${out.ran}, ${out.ok} succeeded, ${Number(left?.n || 0)} still queued.`);
  if (ctx?.waitUntil) ctx.waitUntil(after); else after.catch(() => {});

  return ok({ data: { ran: out.ran, succeeded: out.ok, remaining: Number(left?.n || 0) } });
}

async function handleAdminExecutorList(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const { results } = await env.DB.prepare(
    `SELECT * FROM executors ORDER BY removed ASC, updated_at DESC LIMIT 200`
  ).all();

  return ok({
    data: (results || []).map((row) => ({ ...publicExecutor(row), removed: row.removed === 1 })),
  });
}

/**
 * Take one down, or put it back. Named `/state` and bodied `{ removed }` to
 * match the scripts route exactly — the admin page drives both through one
 * code path, and two endpoints doing the same job under different shapes is
 * how that page grows a special case.
 */
async function handleAdminExecutorState(request, env, { id }, ctx) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const key = "x_" + String(id).replace(/^x_/, "");
  const row = await env.DB.prepare(`SELECT * FROM executors WHERE id = ?`).bind(key).first();
  if (!row) return bad(404, "No such executor.");

  const body = await request.json().catch(() => ({}));
  const removed = body.removed !== false;
  if ((row.removed === 1) === removed) return ok({ data: { id: key, removed } });

  await env.DB.prepare(`UPDATE executors SET removed = ? WHERE id = ?`)
    .bind(removed ? 1 : 0, key).run();

  const now = await env.DB.prepare(`SELECT * FROM executors WHERE id = ?`).bind(key).first();

  // Restoring re-syncs rather than re-announcing: the Discord posts still
  // exist, struck through, and editing them back is what a reader sees as
  // "it's available again". A second announcement would read as a new
  // executor and would leave the struck-through one sitting above it.
  const after = Promise.all([
    removed ? retireExecutorPosts(env, now) : syncExecutorPosts(env, now),
    modLog(env,
      removed ? "Executor removed" : "Executor restored",
      `**${now.name}** by ${now.developer}`,
      removed ? 0xef5350 : 0x66bb6a),
  ]);
  if (ctx?.waitUntil) ctx.waitUntil(after); else after.catch(() => {});

  return ok({ data: { id: key, removed } });
}

async function handleExecutorCreate(request, env, _params, ctx) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const body = await request.json().catch(() => ({}));
  const parsed = readExecutor(body);
  if (parsed.error) return bad(400, parsed.error);

  // Executors go through the same description pass creators get, so the
  // listings read consistently — and the same rule applies: it may not invent
  // a capability the submitter did not claim.
  const original = parsed.value.descr;
  let descr = original;
  let tags = JSON.parse(parsed.value.tags);
  if (body.enhance !== false) {
    const out = await enhanceDescription(env, {
      descr: original, title: parsed.value.name, game: "Roblox executor",
    });
    descr = out.description;
    if (!tags.length && out.tags.length) tags = out.tags;
  }

  const id = "x_" + randomHex(8);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO executors (id, name, developer, logo, descr, descr_original, platforms,
                            roblox_versions, status, version, website, discord, tags,
                            screenshots, removed, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  ).bind(
    id, parsed.value.name, parsed.value.developer, parsed.value.logo, descr, original,
    parsed.value.platforms, parsed.value.roblox_versions, parsed.value.status,
    parsed.value.version, parsed.value.website, parsed.value.discord,
    JSON.stringify(tags), parsed.value.screenshots, now, now
  ).run();

  const row = await env.DB.prepare(`SELECT * FROM executors WHERE id = ?`).bind(id).first();

  const after = Promise.all([
    announceExecutor(env, row),
    modLog(env, "Executor published", `**${row.name}** by ${row.developer}`, 0x66bb6a),
  ]);
  if (ctx?.waitUntil) ctx.waitUntil(after); else after.catch(() => {});

  return ok({ data: publicExecutor(row) });
}

async function handleExecutorUpdate(request, env, { id }, ctx) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const key = "x_" + String(id).replace(/^x_/, "");
  const before = await env.DB.prepare(`SELECT * FROM executors WHERE id = ?`).bind(key).first();
  if (!before) return bad(404, "No such executor.");

  const body = await request.json().catch(() => ({}));
  const parsed = readExecutor({ ...publicExecutor(before), desc: before.descr, ...body });
  if (parsed.error) return bad(400, parsed.error);

  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE executors SET name = ?, developer = ?, logo = ?, descr = ?, platforms = ?,
            roblox_versions = ?, status = ?, version = ?, website = ?, discord = ?,
            tags = ?, screenshots = ?, updated_at = ? WHERE id = ?`
  ).bind(
    parsed.value.name, parsed.value.developer, parsed.value.logo, parsed.value.descr,
    parsed.value.platforms, parsed.value.roblox_versions, parsed.value.status,
    parsed.value.version, parsed.value.website, parsed.value.discord,
    parsed.value.tags, parsed.value.screenshots, now, key
  ).run();

  const row = await env.DB.prepare(`SELECT * FROM executors WHERE id = ?`).bind(key).first();

  // What actually changed, in words — an "updated" ping that does not say what
  // changed is noise people learn to ignore.
  const changes = [];
  if (before.version !== row.version) changes.push(`version ${before.version || "—"} → **${row.version || "—"}**`);
  if (before.status !== row.status) changes.push(`status ${STATUS_LABEL[before.status] || before.status} → **${STATUS_LABEL[row.status] || row.status}**`);
  if (before.descr !== row.descr) changes.push("description updated");
  if (before.logo !== row.logo) changes.push("image updated");

  const after = Promise.all([
    syncExecutorPosts(env, row),
    changes.length
      ? executorUpdateNote(env, row, changes)
      : Promise.resolve(),
    modLog(env, "Executor updated", `**${row.name}** — ${changes.join(", ") || "no visible change"}`, 0x42a5f5),
  ]);
  if (ctx?.waitUntil) ctx.waitUntil(after); else after.catch(() => {});

  return ok({ data: publicExecutor(row) });
}

async function handleExecutorDelete(request, env, { id }, ctx) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;

  const key = "x_" + String(id).replace(/^x_/, "");
  const row = await env.DB.prepare(`SELECT * FROM executors WHERE id = ?`).bind(key).first();
  if (!row) return bad(404, "No such executor.");

  await env.DB.prepare(`UPDATE executors SET removed = 1 WHERE id = ?`).bind(key).run();

  const after = Promise.all([
    retireExecutorPosts(env, row),
    modLog(env, "Executor removed", `**${row.name}** by ${row.developer}`, 0xef5350),
  ]);
  if (ctx?.waitUntil) ctx.waitUntil(after); else after.catch(() => {});

  return ok({ data: { id: key } });
}

/* ------------------------------------------------------ executor embeds */

function executorEmbed(env, row, { state = "live" } = {}) {
  const site = env.SITE_URL || "https://lucritscripts.site";
  const link = `${site}/executors/${encodeURIComponent(String(row.id).replace(/^x_/, ""))}`;
  const gone = state !== "live";

  const list = (v) => { try { const p = JSON.parse(v || "[]"); return Array.isArray(p) ? p : []; } catch { return []; } };
  const platforms = list(row.platforms);
  const hashes = [...list(row.tags), "Executor", "Roblox"]
    .map((t) => "#" + String(t).replace(/[^A-Za-z0-9]/g, ""))
    .filter((t) => t.length > 1).slice(0, 6).join(" ");

  const art = /^https:\/\//i.test(String(row.logo || "")) ? row.logo : null;

  return {
    title: gone ? `~~⚙️ ${clip(row.name, 230)}~~` : `⚙️ ${clip(row.name, 240)}`,
    url: gone ? undefined : link,
    description: gone
      ? "**This executor is no longer listed on Lucrit Scripts.**"
      : clip(row.descr, 400),
    color: gone ? 0x4a5568
      : row.status === "working" ? 0x66bb6a
      : row.status === "updating" ? 0xf6c343 : 0xef5350,
    fields: [
      { name: "👤 Developer", value: clip(row.developer, 100), inline: true },
      ...(row.version ? [{ name: "📦 Version", value: clip(row.version, 40), inline: true }] : []),
      ...(platforms.length ? [{ name: "💻 Platform", value: clip(platforms.join(", "), 100), inline: true }] : []),
      { name: "Status", value: STATUS_LABEL[row.status] || row.status, inline: true },
      ...(row.roblox_versions ? [{ name: "🎮 Roblox", value: clip(row.roblox_versions, 60), inline: true }] : []),
      ...(hashes && !gone ? [{ name: "​", value: hashes }] : []),
      ...(gone ? [] : [{ name: "​", value: `**[🔗 View Executor](${link})**` }]),
    ],
    ...(art && !gone ? { thumbnail: { url: art } } : {}),
    footer: { text: "Lucrit Scripts · lucritscripts.site" },
    timestamp: new Date(row.updated_at || Date.now()).toISOString(),
  };
}

async function announceExecutor(env, row) {
  if (!botOn(env)) return;
  try {
    const embed = executorEmbed(env, row);
    for (const name of ["executors", "latest-executors"]) {
      const channel = await namedChannel(env, name);
      if (!channel) continue;
      const sent = await bot(env, `/channels/${channel}/messages`, {
        method: "POST", body: { embeds: [embed], allowed_mentions: { parse: [] } },
      });
      if (!sent?.id) continue;
      await env.DB.prepare(
        `INSERT INTO script_posts (script_id, channel_id, message_id, kind, at)
         VALUES (?, ?, ?, 'executor', ?)
         ON CONFLICT(script_id, channel_id) DO UPDATE SET message_id = excluded.message_id`
      ).bind(row.id, channel, sent.id, nowSec()).run().catch(() => {});
    }
  } catch (err) {
    console.warn("executor announce failed", err?.message);
  }
}

async function syncExecutorPosts(env, row, { state = "live" } = {}) {
  if (!botOn(env)) return;
  const { results } = await env.DB.prepare(
    `SELECT channel_id, message_id FROM script_posts WHERE script_id = ?`
  ).bind(row.id).all().catch(() => ({ results: [] }));
  const embed = executorEmbed(env, row, { state });
  for (const p of results || []) {
    await bot(env, `/channels/${p.channel_id}/messages/${p.message_id}`, {
      method: "PATCH", body: { embeds: [embed], allowed_mentions: { parse: [] } },
    });
  }
}

async function retireExecutorPosts(env, row) {
  if (!botOn(env)) return;
  if (/^(1|true|yes|on)$/i.test(String(env.DISCORD_DELETE_REMOVED || ""))) {
    const { results } = await env.DB.prepare(
      `SELECT channel_id, message_id FROM script_posts WHERE script_id = ?`
    ).bind(row.id).all().catch(() => ({ results: [] }));
    for (const p of results || []) {
      await bot(env, `/channels/${p.channel_id}/messages/${p.message_id}`, { method: "DELETE" });
    }
    await env.DB.prepare(`DELETE FROM script_posts WHERE script_id = ?`).bind(row.id).run().catch(() => {});
    return;
  }
  await syncExecutorPosts(env, row, { state: "removed" });
}

/** A short "what changed" note in #executor-updates, separate from the listing. */
async function executorUpdateNote(env, row, changes) {
  if (!botOn(env)) return;
  const channel = await namedChannel(env, "executor-updates");
  if (!channel) return;
  const site = env.SITE_URL || "https://lucritscripts.site";
  const link = `${site}/executors/${encodeURIComponent(String(row.id).replace(/^x_/, ""))}`;
  await bot(env, `/channels/${channel}/messages`, {
    method: "POST",
    body: {
      embeds: [{
        title: `⚙️ ${clip(row.name, 240)} updated`,
        url: link,
        description: changes.map((c) => "• " + c).join("\n").slice(0, 1000),
        color: 0x42a5f5,
        footer: { text: "Lucrit Scripts" },
        timestamp: new Date().toISOString(),
      }],
      allowed_mentions: { parse: [] },
    },
  });
}

/* ═══════════════════════════════════════════════════════════════════ router ══ */

/* Version 1 of the Master Editing Profile: what the owner's own uploads and
 * CapCut projects showed on 29 Dec 2026. Written once, on first use; after
 * that the database is the profile and this is only its history. */
const YT_PROFILE_SEED_NOTE = "Learned from 6 uploads and 3 CapCut projects";
const YT_PROFILE_SEED = {
  style: `CURRENT STYLE (Dec 2026 uploads: Throw an Egg, Snipe for Animals, Moon Deity Hub)
- Clean gameplay showcase with an ElevenLabs voice, word-by-word captions, big feature titles and quiet music.
- Long takes. In the last two videos a main clip runs 3 to 54 seconds. The energy comes from the captions and the game, not from fast cuts.
- Effects are saved for moments that matter: the feature preview, a new feature, a keyless callout.

CHANGING, SO FOLLOW THE NEWEST VIDEO
- The style moves with every upload. Oct and Nov videos had plain white captions only at the start and end, and no titles.
- Moon Deity Hub (24 Dec) used one-word captions and a green checklist. The two videos after it use two-line captions, blue titles and a framed preview.

SMALL FIXES TO MAKE BY DEFAULT
- Captions say "Lucret": correct to "Lucrit".
- The timelapse title reads "timelaps..": spell it "timelapse".
- Snipe for Animals ends on about 3 s of black. End within half a second of the fade.`,
  structure: `1. Greeting: "Yo, what's good everyone, welcome back to Lucrit Scripts" (0 to 4 s). Gameplay is already running, with no logo intro.
2. What it is: hub name and game (about 4 to 10 s).
3. Hook: keyless, or how many features it has. The KEYLESS title lands on the word.
4. Preview: every feature named quickly over a framed montage (6 to 13 s).
5. "Now let's get into it", then a transition into the first feature.
6. Two or three main features, 15 to 45 s each. Say the name, show the title, explain it over footage of it.
7. The remaining features named quickly.
8. Wrap-up: "That's gonna wrap up today's showcase", link in the description, like, subscribe, "catch you in the next one, peace".
9. Fade out. Throw an Egg adds a 63 s sped-up timelapse after the voice ends (one video only so far).

Length: about 1:30 to 3:30. The voiceover is 93 to 146 s.`,
  capcut: `- 1920x1080 project at 30 fps. The latest export is 1080p, 60 fps, HEVC, about 12 Mbps.
- Track order, bottom to top: main gameplay, feature titles, framed preview clips, arrow sticker, captions. Audio below: voiceover, then music on two alternating tracks so the loops can crossfade.
- Footage: Medal clips on PC, screen recordings on mobile.
- Game audio: main gameplay is muted in Moon Deity Hub and Throw an Egg. The preview clips in Throw an Egg and all clips in Snipe for Animals were left at 100%. Mute them all unless he wants game sound.
- Voiceover: ElevenLabs MP3 laid down first as one piece. In Snipe for Animals it was cut into 6 parts with short gaps to fit the footage.
- Zooms are set per clip with Scale. No keyframes were found in any of the three projects.
- The background of the preview is the same gameplay with Adjust sliders pulled down (dark, strong vignette).`,
  transitions: `- Plain cuts inside a feature.
- One transition where the preview ends and the features begin: Whip Slide, 1.67 s (Throw an Egg).
- Blur, 0.47 s, with a short fade out and in, before the last feature (Snipe for Animals).
- Preview clips have their own moves: Rock Vertically in, Fold out (Throw an Egg); Fall Bottom Right on every clip (Snipe for Animals).
- Fade in from black over 3.8 s only in Moon Deity Hub. The newer videos start on full picture.
- Never more than one or two transitions in a video.`,
  zooms: `- No animated zooms so far, so don't add punch-ins by default. Offer one and wait for approval.
- PC footage stays at 100%. Phone recordings are layered: a 121% copy fills the frame behind a 100% copy.
- Preview clips sit framed in the middle at 75% (58% for phone footage) over a dark, vignetted copy of the gameplay.
- To point at something, use the red "Arrow EN Emphasis" sticker for 1.3 to 3 s, not a zoom.`,
  text: `CAPTIONS (current)
- CapCut caption template "cc_环保行动宣言_english", size 7.5, bold white capitals with a dark outline.
- Bottom centre (Y -0.73), one or two lines, about 2 seconds each.
- The spoken word turns green, red or yellow. Small emoji pop in with some lines.
- Fix the brand name every time: auto captions write "Lucret". It must be "Lucrit".

FEATURE TITLES
- CapCut's default font, size 15, blue #008EFF with a white outline (0.06), centre of the screen.
- Lowercase ("auto throw", "auto lift"). KEYLESS is the exception, in capitals.
- On screen 3 s (KEYLESS 4 s), about half a second after the feature is named.
- In: Fairy's Whirl or Corner Sparkles. Out: Slick Wipe or Dust Disperses. KEYLESS comes in with Frequency Decoder and leaves with Cool Horizon.
- The same animation is used for every title in one video.

SEEN ONCE: green ✅ checklist on the left, one line per feature as it is said (Moon Deity Hub).`,
  sfx: `- No sound effects in any of the three CapCut projects.
- Don't add them by default. Suggest one or two for feature titles and wait for approval.`,
  music: `- "AURA FARMING" from CapCut's library in all three projects, looped under the whole voiceover.
- Volume: 13% in Moon Deity Hub, 7 to 8% in the two newer videos. Use 8%.
- Fade in over about 4 s at the start. Loops overlap by about 1 s, with 1 s fades. Fade out over 5 to 10 s at the end.
- Voiceover at 100%. ElevenLabs voice in the two newest: "Jarnathan - Confident and Versatile" (stability 50, similarity 75).
- The timelapse switched to "Moonlit Clarinet" at 19%.
- Measured on the Throw an Egg export: -20.7 LUFS with the voice and -30.6 in the timelapse. YouTube plays at about -14, so it comes out quiet. Raising the whole mix is a suggestion, not approved yet.`,
  sync: `- The voiceover sets the timeline. Lay it down first, then cut gameplay to it.
- Show the feature that is being talked about. If the recording doesn't have it, say so. Don't cover it with other footage.
- The title appears within about half a second of the feature's name.
- Keep the script's menu visible when the voice lists features or settings.
- Watch the "remaining features" part: in Throw an Egg, five features were explained over the same lifting clip.
- Long waits in the game can be sped up (1.7x to 5x) when the voice isn't explaining that moment.`,
  examples: `None approved yet. Ask Lucrit to pick one finished video as the reference.`,
  feedback: `None yet. Add each change he asks for with its date, and whether it is a rule or only for that video.`,
};

/* ═══════════════════════════════════ AI Production Studio (Dec 2026) ══ *
 *
 * /admin → YT Automation. One project per YouTube video, taken from raw
 * gameplay to a published video in the owner's fixed order of 14 stages.
 * Staff-only (requireAdmin), with its own yt_* tables and its own routes under
 * /api/admin/yt/. Nothing here is shared with scripts, keys or the wiki, except
 * that the website listing goes out through handleScriptPublish, the site's own
 * publish door.
 *
 * What the code holds to:
 *   - A stage is done when its RESULT is saved, never because something said so.
 *     That is also what makes a project resumable: `studioNow` looks for the
 *     first missing result and goes on from there.
 *   - Order is strict. A stage never runs while an earlier one is unfinished.
 *   - Nothing goes public without the owner: the listing waits for the approved
 *     thumbnail, YouTube waits for the final approval, and changing an approved
 *     thing takes the approval away.
 *   - An integration that isn't set up is reported as such. The stage waits, and
 *     its result can be added by hand instead.
 *
 * Pages has no timer, so a stage is started by a "tick": from the open Studio
 * page, or from the small studio-cron Worker when nobody has it open. A lease
 * keeps two ticks from running the same stage twice.
 */
const YT_STAGES = [
  ["uploads", "Waiting for Uploads"], ["analyze", "Analyzing Gameplay and Script"], ["thumbnail", "Generating Thumbnail"],
  ["web_descr", "Generating Website Description"], ["listing", "Publishing Website Listing"], ["listing_url", "Retrieving Website URL"],
  ["narration", "Writing Video Script"], ["voiceover", "Generating ElevenLabs Voiceover"], ["edit", "Editing Video"],
  ["metadata", "Generating YouTube Metadata"], ["prepare", "Preparing YouTube Upload"], ["approval", "Awaiting Approval"],
  ["upload", "Uploading to YouTube"], ["published", "Published"], ["shorts", "Making 3 Shorts"],
];
// Three Shorts to promote every video (his rule, 30 Dec 2026). Last, so they never hold the video up. Videos approved before the rule don't need them.
const YT_SHORTS = 3, YT_SHORTS_SINCE = 1798650000;
// column → longest value kept. YouTube's own limits for title, description, tags.
const YT_FIELDS = {
  name: 120, game: 90, script_name: 70, details: 300, instructions: 3000, script_code: 200000, keyless: 3, category: 24, executor_id: 40,
  features: 2000, analysis: 20000, thumb_prompt: 8000, web_descr: 6000, voice_prompt: 1500, script_text: 9500,
  yt_title: 100, yt_descr: 5000, yt_tags: 500, yt_hashtags: 300, notes: 5000,
};
const YT_FIELD_NAMES = {
  name: "Project name", game: "Roblox game", script_name: "Script name", details: "Special details", instructions: "Instructions",
  script_code: "Script file", keyless: "Keyless", category: "Category", executor_id: "Executor", features: "Features", analysis: "Project summary",
  thumb_prompt: "Thumbnail prompt", web_descr: "Website description", voice_prompt: "Voice instructions", script_text: "Narration script",
  yt_title: "YouTube title", yt_descr: "YouTube description", yt_tags: "YouTube tags", yt_hashtags: "Hashtags", notes: "Notes",
};
const YT_FILE_KINDS = {
  gameplay: "Gameplay video", gui: "GUI screenshot", frames: "Footage frames", still: "Footage still",
  voiceover: "Voiceover", video: "Final video", thumbnail: "Thumbnail", short: "Short",
};
const YT_MANY = new Set(["gameplay", "gui", "frames", "still", "short"]);   // the rest replace each other
const YT_IMAGE = /^image\/(png|jpeg|webp)$/;
const YT_STORED = { // small enough to keep in the database: [most bytes, types, most per project]
  voiceover: [8 << 20, /^audio\/(mpeg|mp3|mp4|x-m4a|aac|ogg|wav|x-wav|webm)$/, 1],
  thumbnail: [310000, YT_IMAGE, 1], gui: [2 << 20, YT_IMAGE, 8], frames: [1 << 20, YT_IMAGE, 12], still: [1 << 20, YT_IMAGE, 24],
};
const YT_BIG = { gameplay: 5 * 1024 ** 3, video: 5 * 1024 ** 3, short: 1024 ** 3 };   // kept in R2
const YT_CLIPS = 12;
const YT_PART = 16 << 20;                         // bytes per piece of a big upload
const YT_CHUNK = 384 * 1024;                      // bytes per piece in the database
const YT_CHUNK_B64 = Math.ceil(YT_CHUNK / 3) * 4; // the same piece as base64
const YT_LEASE = 300;                             // seconds a running stage is left alone
const YT_VISIBILITY = ["private", "unlisted", "public"];
/* The posting plan: what he picks before a video is started. With `auto` it is
 * his approval, given ahead: the thumbnail and the finished video then go out as
 * picked, with no buttons to press. The owner sets it, or Claude for him through
 * the update pass he turned on. */
const YT_POST = { public: "Public right away", premiere: "Premiere", schedule: "Public at a set time", unlisted: "Unlisted", private: "Private" };
const YT_GAPS = [0, 15, 30, 60, 180, 1440, -1];   // minutes between the Shorts; -1 keeps them private
const ytPlan = (row) => ytJson(row?.plan);
function ytPlanClean(b) {
  if (!b || typeof b !== "object") return { error: "The posting plan is missing." };
  const video = String(b.video || "public"), shorts = Number(b.shorts ?? 30), at = Math.round(Number(b.at)) || 0, timed = video === "schedule" || (video === "premiere" && at);
  if (!Object.hasOwn(YT_POST, video)) return { error: "Pick how the video goes up." };
  if (!YT_GAPS.includes(shorts)) return { error: "Pick how far apart the Shorts go up." };
  if (timed && (at < nowSec() + 600 || at > nowSec() + 366 * 86400)) return { error: "Pick a date and time that's at least 10 minutes from now." };
  return { plan: { auto: b.auto === true, video, at: timed ? at : 0, shorts, notify: b.notify !== false, montage: b.montage !== false, ai: b.ai === true, idea: clip(String(b.idea || "").trim(), 600) } };
}
const YT_PROFILE_KEYS = [
  "style", "capcut", "structure", "transitions", "zooms", "text", "sfx", "music", "sync", "examples", "feedback",
];
const YT_DEFAULTS = {
  voiceId: "c6SfcYrb2t09NHXiT80T", voiceName: "Jarnathan - Confident and Versatile", voiceModel: "eleven_v4", stability: 0.5, similarity: 0.75,
  supportLink: "https://Lootdest.org/s?oSCTzEVr",
  folder: "C:\\Users\\decor\\Videos\\capcut\\Lucrit Studio",
  autoUpload: "off",   // "on" once YouTube has passed the app: before that it locks every video it gets this way on private
};

/** The listing link as it goes in a YouTube description: ?ref=yt, so the Money tab can credit the channel. */
const ytRefUrl = (u) => (u && !/[?&]ref=/.test(u) ? u + (u.includes("?") ? "&" : "?") + "ref=yt" : u);

const ytSchemaDone = new WeakMap();
function ensureYtSchema(env) {
  if (ytSchemaDone.has(env.DB)) return ytSchemaDone.get(env.DB);
  const p = (async () => {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS yt_projects (
         id TEXT PRIMARY KEY, name TEXT NOT NULL, game TEXT NOT NULL DEFAULT '',
         script_name TEXT NOT NULL DEFAULT '', details TEXT NOT NULL DEFAULT '', instructions TEXT NOT NULL DEFAULT '',
         script_code TEXT NOT NULL DEFAULT '', keyless TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '',
         executor_id TEXT NOT NULL DEFAULT '', features TEXT NOT NULL DEFAULT '', analysis TEXT NOT NULL DEFAULT '',
         facts TEXT NOT NULL DEFAULT '{}', thumb_prompt TEXT NOT NULL DEFAULT '', web_descr TEXT NOT NULL DEFAULT '',
         listing_id TEXT NOT NULL DEFAULT '', listing_url TEXT NOT NULL DEFAULT '', listing_at INTEGER NOT NULL DEFAULT 0,
         listing_thumb TEXT NOT NULL DEFAULT '', voice_prompt TEXT NOT NULL DEFAULT '', script_text TEXT NOT NULL DEFAULT '',
         yt_title TEXT NOT NULL DEFAULT '', yt_descr TEXT NOT NULL DEFAULT '', yt_tags TEXT NOT NULL DEFAULT '',
         yt_hashtags TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
         running INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0, stages TEXT NOT NULL DEFAULT '{}',
         owner_id TEXT NOT NULL DEFAULT '', review TEXT NOT NULL DEFAULT '{}', approved_at INTEGER NOT NULL DEFAULT 0,
         visibility TEXT NOT NULL DEFAULT '', ai_label INTEGER NOT NULL DEFAULT 0, upload TEXT NOT NULL DEFAULT '{}',
         youtube_id TEXT NOT NULL DEFAULT '', youtube_url TEXT NOT NULL DEFAULT '', verified TEXT NOT NULL DEFAULT '{}',
         profile_version INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 1,
         created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL )`,
      `CREATE TABLE IF NOT EXISTS yt_files (
         id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
         mime TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0, location TEXT NOT NULL DEFAULT '',
         chunks INTEGER NOT NULL DEFAULT 0, r2_key TEXT NOT NULL DEFAULT '', upload_id TEXT NOT NULL DEFAULT '',
         token TEXT NOT NULL DEFAULT '', based_on TEXT NOT NULL DEFAULT '', ready INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL )`,
      `CREATE INDEX IF NOT EXISTS yt_files_project ON yt_files(project_id, kind)`,
      `CREATE TABLE IF NOT EXISTS yt_file_chunks (
         file_id TEXT NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_id, n) )`,
      `CREATE TABLE IF NOT EXISTS yt_log (
         id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, project_id TEXT NOT NULL DEFAULT '',
         project TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
         failed INTEGER NOT NULL DEFAULT 0 )`,
      `CREATE INDEX IF NOT EXISTS yt_log_project ON yt_log(project_id, id)`,
      `CREATE TABLE IF NOT EXISTS yt_profile (
         version INTEGER PRIMARY KEY, at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', data TEXT NOT NULL )`,
      `CREATE TABLE IF NOT EXISTS yt_settings ( key TEXT PRIMARY KEY, value TEXT NOT NULL )`,
    ]) await env.DB.prepare(sql).run();
    const { results: cols } = await env.DB.prepare(`PRAGMA table_info(yt_projects)`).all();
    if (!(cols || []).some((c) => c.name === "plan")) await env.DB.prepare(`ALTER TABLE yt_projects ADD COLUMN plan TEXT NOT NULL DEFAULT '{}'`).run().catch((e) => { if (!/duplicate column/i.test(e?.message || "")) throw e; });
    await env.DB.prepare(`INSERT OR IGNORE INTO yt_profile (version, at, note, data) VALUES (1, ?, ?, ?)`)
      .bind(nowSec(), YT_PROFILE_SEED_NOTE, JSON.stringify(YT_PROFILE_SEED)).run();
  })();
  ytSchemaDone.set(env.DB, p);
  p.catch(() => ytSchemaDone.delete(env.DB));
  return p;
}

/**
 * Who may call. Staff always; the video editor (STUDIO_EDITOR_TOKEN) only on
 * the few routes that say so. Every handler below starts with this.
 */
async function ytStaff(request, env, { editor = false } = {}) {
  if (editor && (ytBearer(request, env.STUDIO_EDITOR_TOKEN) || await ytHelper(request, env))) { await ensureYtSchema(env); return null; }
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  await ensureYtSchema(env);
  return null;
}
/**
 * The update pass: the owner turns it on in the Studio, behind the passcode, and
 * until it is turned off (a year at most) this browser may report progress and fill in project text and
 * files, and set the posting plan, so it can publish a project without him. It
 * can't delete, or touch settings, scripts or accounts. It may say which YouTube video a project became. One pass at a time; turning it off ends it at once.
 */
const YT_HELPER = "__Host-lucrit-studio", YT_HELPER_HOURS = 24 * 365;   // was 12 hours; he asked for a way in that doesn't need him. The passcode keeps its own 30 minutes
async function ytHelper(request, env) {
  const got = readCookie(request, YT_HELPER);
  if (!got) return 0;
  await ensureYtSchema(env);
  const p = ytJson((await env.DB.prepare(`SELECT value FROM yt_settings WHERE key = 'helper'`).first())?.value);
  return p.hash && p.until > nowSec() && sameSecret(await sha256Hex(got), p.hash) ? p.until : 0;
}
/** POST { on } */
async function handleYtHelper(request, env) {
  const no = await ytStaff(request, env); if (no) return no;
  const { on } = await request.json().catch(() => ({})), token = randomHex(32), until = nowSec() + YT_HELPER_HOURS * 3600;
  if (on) await ytSet(env, "helper", JSON.stringify({ hash: await sha256Hex(token), until }));
  else await env.DB.prepare(`DELETE FROM yt_settings WHERE key = 'helper'`).run();
  await ytLog(env, null, on ? "Live updates from Claude turned on" : "Live updates from Claude turned off");
  return json(200, { ok: true, data: { until: on ? until : 0 } }, { "Set-Cookie": cookieHeader(on ? token : "", on ? YT_HELPER_HOURS * 3600 : 0, YT_HELPER) });
}
function ytBearer(request, secret) {
  const got = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  return Boolean(secret && String(secret).length >= 24 && got && sameSecret(got, String(secret)));
}

const ytLogStmt = (env, project, action, detail = "", failed = false) =>
  env.DB.prepare(`INSERT INTO yt_log (at, project_id, project, action, detail, failed) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(nowSec(), project?.id || "", clip(project?.name || "", 120), action, clip(detail, 400), failed ? 1 : 0);
const ytLog = (env, ...a) => ytLogStmt(env, ...a).run();

const ytGet = (env, id) => env.DB.prepare(`SELECT * FROM yt_projects WHERE id = ?`).bind(id).first();
const ytFiles = async (env, id) => (await env.DB.prepare(
  `SELECT id, project_id, kind, name, mime, size, location, chunks, r2_key, based_on, at FROM yt_files
   WHERE project_id = ? AND ready = 1 ORDER BY at DESC, rowid DESC`).bind(id).all()).results || [];
const ytWords = (t) => String(t || "").split(/\s+/).filter(Boolean).length;
const ytJson = (t) => { try { return JSON.parse(t) || {}; } catch { return {}; } };
const ytReview = (row) => ytJson(row.review);
/** Drops an upload that isn't needed any more, but not the fact that the package was prepared. */
const ytPrepared = (row) => { const { prepared } = ytJson(row.upload); return JSON.stringify(prepared ? { prepared } : {}); };
const ytLines = (t) => String(t || "").split("\n").map((x) => x.replace(/^[-*•✅☑\s]+/, "").trim()).filter(Boolean);
/** A short fingerprint, so a voiceover knows which narration it was read from. */
const ytPrint = async (t) => (await sha256Hex(String(t))).slice(0, 16);

async function ytSettings(env) {
  const { results } = await env.DB.prepare(`SELECT key, value FROM yt_settings`).all();
  const saved = Object.fromEntries((results || []).map((r) => [r.key, r.value]));
  return { ...YT_DEFAULTS, ...ytJson(saved.studio), youtubeToken: saved.youtube || "", youtubeChannel: saved.youtube_channel || "" };
}
const ytSet = (env, key, value) => env.DB.prepare(`INSERT INTO yt_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(key, value).run();

/** Columns to change on a project, with the revision that guards other edits. */
const ytUpdate = (env, id, set) => {
  const k = Object.keys(set);
  return env.DB.prepare(`UPDATE yt_projects SET ${k.map((x) => `${x} = ?, `).join("")}rev = rev + 1, updated_at = ? WHERE id = ?`).bind(...k.map((x) => set[x]), nowSec(), id);
};

/* ──────────────────────────────────────────────────── the 14 stages ── */

// Stages Claude does in chat, and what the page says until it starts.
const YT_CHAT = { analyze: "Claude does this in chat", thumbnail: "Claude makes it with your ChatGPT, or upload your own", web_descr: "Claude does this in chat", narration: "Claude does this in chat",
  voiceover: "Claude makes it in your ElevenLabs, or upload your own", edit: "In the editing queue. Claude edits it in chat", metadata: "Claude does this in chat", shorts: "Claude makes them in chat, from this video's footage" };

/** What each stage still needs, worked out only from what is saved. */
function ytStages(row, files) {
  const one = (k) => files.find((f) => f.kind === k), has = (k) => Boolean(one(k));
  const review = ytReview(row), facts = ytJson(row.facts), checks = ytJson(row.verified), up = ytJson(row.upload), log = ytJson(row.stages);
  const thumb = one("thumbnail"), voice = one("voiceover"), video = one("video");
  const code = Boolean(row.has_code ?? row.script_code), thumbOk = Boolean(thumb) && review.thumbnail?.state === "approved";
  const missing = [!has("gameplay") && "gameplay video", !code && "script file", !row.game && !has("gui") && "game name"].filter(Boolean);
  const unknown = [!row.game && "game name", !row.script_name && "script name", !row.features && "features", !row.keyless && "keyless setting", !row.analysis && "project summary"].filter(Boolean);
  const linked = Boolean(row.listing_url && String(row.yt_descr).includes(row.listing_url));
  const sameThumb = !row.listing_thumb || row.listing_thumb === thumb?.id;
  const voiceOk = Boolean(voice) && (!voice.based_on || voice.based_on === facts.textPrint);
  const videoOk = Boolean(video) && (!video.based_on || video.based_on === voice?.id);
  const meta = [!row.yt_title && "title", !linked && "description with the listing link", !row.yt_tags && "tags", !row.yt_hashtags && "hashtags"].filter(Boolean);
  const ready = videoOk && thumbOk && !meta.length && sameThumb;
  const done = {
    uploads: !missing.length && Boolean(row.running || row.analysis), analyze: !unknown.length, thumbnail: thumbOk,
    web_descr: ytWords(row.web_descr) >= MIN_DESC_WORDS, listing: Boolean(row.listing_id), listing_url: Boolean(row.listing_url && sameThumb),
    narration: Boolean(row.script_text), voiceover: voiceOk, edit: videoOk, metadata: !meta.length,
    prepare: ready && Boolean(up.prepared) && up.prepared === `${video?.id}:${thumb?.id}`, approval: Boolean(row.approved_at),
    upload: Boolean(row.youtube_url), published: Boolean(checks.listing?.ok && checks.youtube?.ok),
    shorts: files.filter((f) => f.kind === "short").length >= YT_SHORTS || Boolean(row.approved_at && row.approved_at < YT_SHORTS_SINCE),
  };
  let open = true;
  return YT_STAGES.map(([id, label], i) => {
    const t = log[id] || {}, isDone = done[id] && open;
    const current = open && !isDone;
    if (!isDone) open = false;
    const running = current && row.lease > nowSec() && t.start && !t.end;
    // Claude can work ahead, for example edit while the thumbnail waits for approval.
    const ahead = !current && !isDone && Boolean(YT_CHAT[id]), saved = ahead && done[id], shown = current || (ahead && !saved);
    let state = isDone || saved ? "completed" : ahead ? (t.error ? "failed" : t.busy === 1 ? "progress" : "waiting") : !current ? "waiting" : t.error ? "failed" : running || t.busy ? "progress" : "waiting", note = "";
    if (current && !running) {
      if (id === "uploads") note = missing.length ? "Add the " + missing.join(" and ") : "Ready. Press Start Production";
      if (id === "analyze" && row.analysis) { state = "review"; note = "Claude couldn't confirm the " + unknown.join(", ") + ". Fill it in below"; }
      if (id === "thumbnail" && thumb) { state = "review"; note = "The thumbnail is made. Press Approve under it, and the website listing goes live"; }
      if (id === "listing_url" && row.listing_url && !sameThumb) note = "The listing still has the old thumbnail";
      if (id === "approval") { state = "review"; note = review.youtube?.url ? "It's on YouTube already. Approve it here to finish the project" : "Check everything, pick who can see it, then approve"; }
      if (state === "waiting" && !note && YT_CHAT[id]) note = YT_CHAT[id];
      if (t.wait && state === "waiting") note = t.wait;
      if (id === "thumbnail" && state === "waiting" && review.thumbnail?.state === "changes") note = "You asked for: " + review.thumbnail.note;
    }
    return { n: i + 1, id, label: id === "thumbnail" && state === "review" ? "Approve Thumbnail" : id === "approval" && ytPlan(row).auto ? "Approved Ahead of Time" : label, state, note, error: shown ? t.error || "" : "", start: t.start || 0, end: state === "completed" ? t.end || 0 : 0,
      progress: state === "completed" ? 100 : shown ? t.progress || 0 : 0, step: shown ? t.step || "" : "", at: shown && t.busy === 1 ? t.at || 0 : 0, tries: t.tries || 0 };
  });
}
const ytNow = (stages) => stages.find((s) => s.state !== "completed") || null;

function ytPublic(row, files, full = false) {
  const stages = ytStages(row, files), now = ytNow(stages), kinds = new Set(files.map((f) => f.kind));
  const base = {
    id: row.id, name: row.name, game: row.game, scriptName: row.script_name, running: Boolean(row.running), rev: row.rev,
    createdAt: row.created_at, updatedAt: row.updated_at, listingUrl: row.listing_url, youtubeUrl: row.youtube_url, stages,
    group: !now ? "completed" : now.state === "failed" ? "failed" : "active",
    stage: now ? now.label : "Finished", stageState: now ? now.state : "completed", next: now ? now.error || now.note || now.step || now.label : "Done",
    percent: Math.round((stages.filter((s) => s.state === "completed").length / stages.length) * 100),
    has: Object.fromEntries(Object.keys(YT_FILE_KINDS).map((k) => [k, kinds.has(k)])),
  };
  if (!full) return base;
  return {
    ...base, details: row.details, instructions: row.instructions, scriptCode: row.script_code, keyless: row.keyless, category: row.category,
    executorId: row.executor_id, features: row.features, analysis: row.analysis, facts: ytJson(row.facts), thumbPrompt: row.thumb_prompt,
    webDescr: row.web_descr, listingId: row.listing_id, listingThumb: row.listing_thumb, voicePrompt: row.voice_prompt, scriptText: row.script_text,
    ytTitle: row.yt_title, ytDescr: row.yt_descr, ytTags: row.yt_tags, ytHashtags: row.yt_hashtags, notes: row.notes, review: ytReview(row), plan: ytPlan(row),
    approvedAt: row.approved_at, visibility: row.visibility, aiLabel: Boolean(row.ai_label), youtubeId: row.youtube_id, checks: ytJson(row.verified),
    profileVersion: row.profile_version,
    files: files.map((f) => ({ id: f.id, kind: f.kind, name: f.name, mime: f.mime, size: f.size, location: f.location, stored: Boolean(f.chunks || f.r2_key), at: f.at })),
  };
}
async function ytFull(env, id) {
  const row = await ytGet(env, id);
  if (!row) return null;
  const { results } = await env.DB.prepare(
    `SELECT id, at, action, detail, failed FROM yt_log WHERE project_id = ? ORDER BY id DESC LIMIT 100`).bind(id).all();
  return { ...ytPublic(row, await ytFiles(env, id), true), log: results || [] };
}
const ytAnswer = async (env, id) => ok({ data: await ytFull(env, id) });

/**
 * The approvals an edit takes away. A thumbnail is approved on its own; the
 * rest is one final approval, so touching any part of it asks again.
 */
function ytUnapprove(row, what) {
  const review = ytReview(row), set = {};
  if (what.includes("thumbnail") && review.thumbnail) { delete review.thumbnail; set.review = JSON.stringify(review); }
  if (what.length && row.approved_at) set.approved_at = 0;
  return set;
}

/* ───────────────────────────────────────────────────────── projects ── */

function ytClean(body, allowed) {
  const values = {};
  for (const k of allowed) {
    if (body[k] === undefined) continue;
    let v = String(body[k] ?? "").replace(/\r\n/g, "\n").trim();
    if (["name", "game", "script_name", "details", "yt_title", "yt_hashtags", "yt_tags"].includes(k)) v = v.replace(/\s+/g, " ");
    if (k === "keyless" && !["", "yes", "no"].includes(v)) return { error: "Keyless is yes or no." };
    if (k === "script_code" && v) { const lua = checkLua(v); if (!lua.ok) return { error: "Script file: " + (lua.why || "that doesn't look like Lua.") }; }
    if (v.length > YT_FIELDS[k]) return { error: `${YT_FIELD_NAMES[k]} is ${v.length} characters; the most it can be is ${YT_FIELDS[k]}.` };
    if ((k === "yt_title" || k === "yt_descr") && /[<>]/.test(v)) return { error: `YouTube doesn't allow < or > in the ${k === "yt_title" ? "title" : "description"}.` };
    values[k] = v;
  }
  return { values };
}

/** GET list · POST create. */
async function handleYtProjects(request, env) {
  const no = await ytStaff(request, env, { editor: request.method === "GET" }); if (no) return no;
  if (request.method === "GET") {
    const { results: rows } = await env.DB.prepare(
      `SELECT id, name, game, script_name, script_code <> '' AS has_code, analysis <> '' AS analysis, features, keyless, web_descr,
              script_text <> '' AS script_text, yt_title, yt_descr, yt_tags, yt_hashtags, review, plan, facts, stages, running, lease, approved_at, upload,
              youtube_url, listing_id, listing_url, listing_thumb, verified, rev, created_at, updated_at
       FROM yt_projects ORDER BY updated_at DESC LIMIT 300`).all();
    const { results: files } = await env.DB.prepare(`SELECT id, project_id, kind, based_on FROM yt_files WHERE ready = 1 AND kind <> 'still' ORDER BY at DESC, rowid DESC`).all();
    const by = new Map();
    for (const f of files || []) { if (!by.has(f.project_id)) by.set(f.project_id, []); by.get(f.project_id).push(f); }
    const { results: ex } = await env.DB.prepare(`SELECT id, name, platforms FROM executors WHERE removed = 0 ORDER BY status = 'working' DESC, name`).all();
    return ok({ data: { projects: (rows || []).map((r) => ytPublic(r, by.get(r.id) || [])), executors: (ex || []).map((x) => ({ id: x.id, name: x.name, platforms: ytJson(x.platforms) })), bigFiles: Boolean(env.STUDIO_MEDIA), helper: await ytHelper(request, env),
      lastPlan: ytPlan(await env.DB.prepare(`SELECT plan FROM yt_projects WHERE plan <> '{}' ORDER BY created_at DESC, rowid DESC LIMIT 1`).first()) } });
  }
  const body = await request.json().catch(() => ({}));
  const f = ytClean(body, ["name", "game", "script_name", "details", "instructions", "script_code", "keyless", "executor_id"]);
  if (f.error) return bad(400, f.error);
  const planned = body.plan === undefined ? { plan: null } : ytPlanClean(body.plan);
  if (planned.error) return bad(400, planned.error);
  if (planned.plan) {
    // Picked ahead, so the listing already knows whose name it goes up under.
    f.values.plan = JSON.stringify(planned.plan);
    const user = await currentUser(request, env);
    if (user) f.values.owner_id = user.id;
  }
  f.values.name ||= [f.values.script_name, f.values.game].filter(Boolean).join(" · ") || "New video";
  if (/\bkeyless\b|\bno key\b/i.test(f.values.details || "") && !f.values.keyless) f.values.keyless = "yes";
  const id = "yt_" + randomHex(6), at = nowSec(), k = Object.keys(f.values);
  const prof = await env.DB.prepare(`SELECT MAX(version) AS v FROM yt_profile`).first();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO yt_projects (id, ${k.join(", ")}, profile_version, stages, created_at, updated_at) VALUES (?, ${k.map(() => "?").join(", ")}, ?, ?, ?, ?)`)
      .bind(id, ...k.map((x) => f.values[x]), Number(prof?.v) || 1, JSON.stringify({ uploads: { start: at } }), at, at),
    ytLogStmt(env, { id, name: f.values.name }, "Project created", f.values.game || ""),
  ]);
  return ytAnswer(env, id);
}

/** GET one · POST edit { rev, ...fields } · DELETE. */
async function handleYtProject(request, env, { id }) {
  const no = await ytStaff(request, env, { editor: request.method !== "DELETE" }); if (no) return no;
  const row = await ytGet(env, id);
  if (!row) return bad(404, "That project doesn't exist.");
  if (request.method === "GET") return ytAnswer(env, id);

  if (request.method === "DELETE") {
    const { results } = await env.DB.prepare(`SELECT r2_key, upload_id, ready FROM yt_files WHERE project_id = ? AND r2_key <> ''`).bind(id).all();
    for (const f of results || []) await ytDropR2(env, f);
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM yt_file_chunks WHERE file_id IN (SELECT id FROM yt_files WHERE project_id = ?)`).bind(id),
      env.DB.prepare(`DELETE FROM yt_files WHERE project_id = ?`).bind(id),
      env.DB.prepare(`DELETE FROM yt_projects WHERE id = ?`).bind(id),
      ytLogStmt(env, row, "Project deleted"),
    ]);
    return ok({ data: { id } });
  }

  const body = await request.json().catch(() => ({}));
  if (Number(body.rev) !== row.rev)
    return bad(409, "This project changed since you opened it. Reload it, then make your edit again.");
  // The script itself is the owner's alone to change.
  if (body.script_code !== undefined) { const only = await ytStaff(request, env); if (only) return only; }
  // The update pass may set the plan too (the owner's wish, 31 Dec 2026: no passcode, no buttons to press).
  if (body.plan !== undefined) {
    if (row.youtube_url) return bad(400, "This video is on YouTube, so its plan is final.");
    const { plan, error } = ytPlanClean(body.plan);
    if (error) return bad(400, error);
    await env.DB.batch([ytUpdate(env, id, { plan: JSON.stringify(plan), ...ytUnapprove(row, ["package"]) }), ytLogStmt(env, row, "Posting plan saved", `${plan.auto ? "Posts without asking" : "Asks first"}: ${YT_POST[plan.video]}`)]);
    return ytSettled(env, id);
  }
  const f = ytClean(body, Object.keys(YT_FIELDS));
  if (f.error) return bad(400, f.error);
  if (f.values.name === "") return bad(400, "Give the project a name.");
  // {{LISTING_URL}} in the YouTube description becomes the real link once it exists.
  if (row.listing_url && f.values.yt_descr) f.values.yt_descr = f.values.yt_descr.replaceAll("{{LISTING_URL}}", ytRefUrl(row.listing_url));
  const changed = Object.keys(f.values).filter((k) => f.values[k] !== row[k]);
  if (!changed.length) return ytAnswer(env, id);
  if (row.youtube_url && changed.some((k) => k !== "notes")) return bad(400, "This video is on YouTube. Only its notes can still change here.");
  if (ytJson(row.upload).session) return bad(400, "This video is uploading to YouTube right now, so it can't be edited.");

  const set = Object.fromEntries(changed.map((k) => [k, f.values[k]]));
  if (set.script_text !== undefined) set.facts = JSON.stringify({ ...ytJson(row.facts), textPrint: await ytPrint(set.script_text) });
  Object.assign(set, ytUnapprove(row, changed.some((k) => k.startsWith("yt_") || k === "script_text") ? ["package"] : []));
  const k = Object.keys(set);
  const res = await env.DB.prepare(`UPDATE yt_projects SET ${k.map((x) => `${x} = ?, `).join("")}rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ? RETURNING id`)
    .bind(...k.map((x) => set[x]), nowSec(), id, row.rev).first();
  if (!res) return bad(409, "This project changed while saving. Reload it and try again.");
  await env.DB.batch([ytLogStmt(env, row, "Edited", changed.map((x) => YT_FIELD_NAMES[x]).join(", ")),
    ...(set.approved_at === 0 ? [ytLogStmt(env, row, "Approval cleared", "Something in the approved video changed")] : [])]);
  await ytAuto(env, id);
  await ytSettle(env, await ytGet(env, id));
  return ytAnswer(env, id);
}

/** POST { item: thumbnail | package, decision, note, rev, visibility, aiLabel } */
async function handleYtReview(request, env, { id }) {
  const no = await ytStaff(request, env); if (no) return no;
  const row = await ytGet(env, id);
  if (!row) return bad(404, "That project doesn't exist.");
  const body = await request.json().catch(() => ({})), yes = body.decision === "approve", item = String(body.item || "");
  if (!["thumbnail", "package"].includes(item) || (!yes && body.decision !== "changes")) return bad(400, "Approve it or ask for changes.");
  if (row.youtube_url) return bad(400, "This video is already on YouTube.");
  // The approver must be looking at what is there now, not an older version.
  if (Number(body.rev) !== row.rev) return bad(409, "This project changed since you opened it. Reload it and check again.");
  const files = await ytFiles(env, id), stages = ytStages(row, files), note = clip(body.note || "", 1000);
  if (!yes && !note) return bad(400, "Say what should change.");
  if (item === "thumbnail") {
    const t = files.find((f) => f.kind === "thumbnail");
    if (!t) return bad(400, "There's no thumbnail yet.");
    if (yes && !cleanThumbnail(await ytDataUrl(env, t))) return bad(400, "This thumbnail is too big for the website. Upload it again and it will be shrunk to fit.");
    const review = { ...ytReview(row), thumbnail: { state: yes ? "approved" : "changes", note, at: nowSec() } };
    await env.DB.batch([ytUpdate(env, id, { review: JSON.stringify(review) }), ytLogStmt(env, row, yes ? "Thumbnail approved" : "Thumbnail changes requested", note)]);
    // Changes go straight back to the generator, with what the owner said.
    if (!yes) await ytReset(env, id, "thumbnail");
    return ytSettled(env, id);
  }
  if (ytNow(stages)?.id !== "approval") return bad(400, `It isn't ready for approval: ${ytNow(stages)?.label || "it's finished"} comes first.`);
  if (!yes) {
    await env.DB.batch([ytUpdate(env, id, { review: JSON.stringify({ ...ytReview(row), package: { state: "changes", note, at: nowSec() } }), notes: clip([row.notes, "Change: " + note].filter(Boolean).join("\n"), 5000) }), ytLogStmt(env, row, "Changes requested", note)]);
    return ytSettled(env, id);
  }
  if (!YT_VISIBILITY.includes(body.visibility)) return bad(400, "Pick who can see it: private, unlisted or public.");
  if (typeof body.aiLabel !== "boolean") return bad(400, "Answer YouTube's question about AI first.");
  const there = ytReview(row).youtube?.url || "";
  await env.DB.batch([
    ytUpdate(env, id, { ...(there ? { youtube_url: there, upload: ytPrepared(row) } : {}), approved_at: nowSec(), visibility: body.visibility, ai_label: body.aiLabel ? 1 : 0, review: JSON.stringify({ ...ytReview(row), package: { state: "approved", note, at: nowSec() } }) }),
    ytLogStmt(env, row, "Final approval given", there ? `Already on YouTube: ${there}` : `Goes to YouTube as ${body.visibility}`),
  ]);
  return ytSettled(env, id);
}

/** Uses the approval he gave ahead, for whatever is waiting for one. */
async function ytAuto(env, id) {
  let row = await ytGet(env, id), plan = ytPlan(row);
  if (!plan.auto || row.youtube_url) return false;
  let files = await ytFiles(env, id), did = false;
  const t = files.find((f) => f.kind === "thumbnail"), state = ytReview(row).thumbnail?.state;
  if (t && state !== "approved" && cleanThumbnail(await ytDataUrl(env, t))) {
    await env.DB.batch([ytUpdate(env, id, { review: JSON.stringify({ ...ytReview(row), thumbnail: { state: "approved", note: "", ahead: true, at: nowSec() } }) }), ytLogStmt(env, row, "Thumbnail approved", "Picked ahead of time")]);
    row = await ytGet(env, id); did = true;
  }
  if (ytNow(ytStages(row, files))?.id === "approval") {
    const there = ytReview(row).youtube?.url || "", visibility = ["private", "unlisted"].includes(plan.video) ? plan.video : "public";
    await env.DB.batch([
      ytUpdate(env, id, { ...(there ? { youtube_url: there, upload: ytPrepared(row) } : {}), approved_at: nowSec(), visibility, ai_label: plan.ai ? 1 : 0, review: JSON.stringify({ ...ytReview(row), package: { state: "approved", note: "", ahead: true, at: nowSec() } }) }),
      ytLogStmt(env, row, "Approved ahead of time", `${YT_POST[plan.video]}${there ? `. Already on YouTube: ${there}` : ""}`),
    ]);
    did = true;
  }
  return did;
}

/* ──────────────────────────────────────────────────────────── files ── *
 * Pictures and voiceovers fit in the database, in pieces. Videos go to R2
 * (binding STUDIO_MEDIA) in 16 MB parts, so a dropped connection costs one part
 * and a closed browser can go on with the same file later. Without R2 a video can
 * still be named by where it is on the PC.
 */
async function ytDropR2(env, f) {
  if (!env.STUDIO_MEDIA || !f.r2_key) return;
  try { f.ready ? await env.STUDIO_MEDIA.delete(f.r2_key) : await env.STUDIO_MEDIA.resumeMultipartUpload(f.r2_key, f.upload_id).abort(); }
  catch (e) { console.warn("r2 cleanup", e?.message); }
}
/** Takes files of a kind (or one file) away, wherever they are kept. */
async function ytDrop(env, where, ...bind) {
  const { results } = await env.DB.prepare(`SELECT id, r2_key, upload_id, ready FROM yt_files WHERE ${where}`).bind(...bind).all();
  for (const f of results || []) {
    await ytDropR2(env, f);
    await env.DB.batch([env.DB.prepare(`DELETE FROM yt_file_chunks WHERE file_id = ?`).bind(f.id), env.DB.prepare(`DELETE FROM yt_files WHERE id = ?`).bind(f.id)]);
  }
}
async function ytDataUrl(env, f) {
  const { results } = await env.DB.prepare(`SELECT data FROM yt_file_chunks WHERE file_id = ? ORDER BY n`).bind(f.id).all();
  return results?.length ? `data:${f.mime};base64,${results.map((r) => r.data).join("")}` : "";   // pieces are whole base64 groups, so they join
}
/** Saves base64 made by a generator as a finished file. */
async function ytPutBase64(env, row, { kind, name, mime, b64, basedOn = "" }) {
  const id = "yf_" + randomHex(8), n = Math.ceil(b64.length / YT_CHUNK_B64), size = Math.floor(b64.length * 3 / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
  await env.DB.prepare(`INSERT INTO yt_files (id, project_id, kind, name, mime, size, chunks, based_on, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, row.id, kind, name, mime, size, n, basedOn, nowSec()).run();
  for (let i = 0; i < n; i++) await env.DB.prepare(`INSERT INTO yt_file_chunks (file_id, n, data) VALUES (?, ?, ?)`).bind(id, i, b64.slice(i * YT_CHUNK_B64, (i + 1) * YT_CHUNK_B64)).run();
  await ytFileReady(env, row, { id, kind, name });
  return id;
}
/** Which clip a frame came from: "a.mp4 @ 3.0s" and "a.mp4 0:00 to 0:36" are both "a.mp4". */
const ytClipOf = (name) => String(name).replace(/ @ [\d.]+s$| \d+:\d\d to \d+:\d\d$/, "");
/** Frames belong to their clip. This drops the ones whose clip is gone, except those of a clip being added now. */
async function ytDropLooseFrames(env, projectId, adding = "") {
  const files = await ytFiles(env, projectId), clips = new Set(files.filter((f) => f.kind === "gameplay").map((f) => f.name).concat(adding || []));
  for (const f of files) if (["frames", "still"].includes(f.kind) && !clips.has(ytClipOf(f.name))) await ytDrop(env, `id = ?`, f.id);
}
/** The new file is complete: it counts now, and replaces the old one of its kind. */
async function ytFileReady(env, row, file, by = "") {
  const un = ytUnapprove(row, file.kind === "thumbnail" ? ["thumbnail"] : ["voiceover", "video"].includes(file.kind) ? ["package"] : []);
  if (!YT_MANY.has(file.kind)) await ytDrop(env, `project_id = ? AND kind = ? AND id <> ? AND ready = 1`, row.id, file.kind, file.id);
  await env.DB.batch([
    env.DB.prepare(`UPDATE yt_files SET ready = 1, upload_id = '', token = '' WHERE id = ?`).bind(file.id), ytUpdate(env, row.id, un),
    ...(["frames", "still"].includes(file.kind) ? [] : [ytLogStmt(env, row, `${YT_FILE_KINDS[file.kind]} saved`, [file.name, by].filter(Boolean).join(" · "))]),
  ]);
  await ytAuto(env, row.id);
  await ytSettle(env, await ytGet(env, row.id));
}

/** POST { kind, location } | { kind, name, mime, size } — opens an upload. */
async function handleYtFileAdd(request, env, { id }) {
  const no = await ytStaff(request, env, { editor: true }); if (no) return no;
  const row = await ytGet(env, id);
  if (!row) return bad(404, "That project doesn't exist.");
  const body = await request.json().catch(() => ({})), kind = String(body.kind || "");
  if (row.youtube_url && kind !== "short") return bad(400, "This video is on YouTube, so its files are final.");
  if (!Object.hasOwn(YT_FILE_KINDS, kind)) return bad(400, "That isn't a kind of file this keeps.");
  const fid = "yf_" + randomHex(8), at = nowSec(), name = clip(body.name || kind, 160);
  if (kind === "frames" || kind === "still") {   // the same clip again replaces its frames, and a removed clip's don't count
    await ytDropLooseFrames(env, id, ytClipOf(name));
    await ytDrop(env, `project_id = ? AND kind = ? AND name = ? AND ready = 1`, id, kind, name);
  }
  const have = (await ytFiles(env, id)).filter((f) => f.kind === kind).length;
  if (YT_MANY.has(kind) && have >= (YT_STORED[kind]?.[2] || YT_CLIPS)) return bad(400, `A project keeps up to ${YT_STORED[kind]?.[2] || YT_CLIPS} of these. Remove one first.`);

  if (body.location !== undefined) {
    if (YT_STORED[kind]) return bad(400, "Upload that one; it's small enough to keep here.");
    const loc = String(body.location || "").trim().replace(/^"(.*)"$/, "$1");
    const isUrl = /^https:\/\/[^\s]+$/i.test(loc), isPath = /^([a-z]:[\\/]|\/|~\/)/i.test(loc);
    if (loc.length > 500 || (!isUrl && !isPath)) return bad(400, "Paste where the file is: a path on your PC (C:\\…) or an https:// link.");
    const bytes = Number(body.size), known = Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0;
    const nm = clip(body.name || (isPath ? loc.split(/[\\/]/).pop() : loc), 160);
    if (kind === "short") await ytDrop(env, `project_id = ? AND kind = 'short' AND name = ?`, id, nm);   // the same Short, made again
    await env.DB.prepare(`INSERT INTO yt_files (id, project_id, kind, name, size, location, at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(fid, id, kind, nm, known, loc, at).run();
    await ytFileReady(env, row, { id: fid, kind, name: nm });
    return ytAnswer(env, id);
  }

  const size = Number(body.size), mime = String(body.mime || "").toLowerCase(), max = YT_STORED[kind]?.[0] || YT_BIG[kind];
  if (!Number.isInteger(size) || size < 1 || size > max) return bad(400, `That file is too big. The most is ${max >= 1024 ** 3 ? max / 1024 ** 3 + " GB" : max >= 1048576 ? max / 1048576 + " MB" : Math.floor(max / 1000) + " KB"}.`);
  if (YT_STORED[kind]) {
    if (!YT_STORED[kind][1].test(mime)) return bad(400, kind === "voiceover" ? "That isn't an audio file this can keep. ElevenLabs' MP3 works." : "Use a PNG, JPG or WebP image.");
    await ytDrop(env, `ready = 0 AND r2_key = '' AND at < ?`, at - 3600);
    await env.DB.prepare(`INSERT INTO yt_files (id, project_id, kind, name, mime, size, chunks, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(fid, id, kind, name, mime, size, Math.ceil(size / YT_CHUNK), at).run();
    return ok({ data: { fileId: fid, chunk: YT_CHUNK, chunks: Math.ceil(size / YT_CHUNK) } });
  }
  if (!/^video\/(mp4|quicktime|webm|x-matroska)$/.test(mime)) return bad(400, "Use an MP4, MOV, WebM or MKV video.");
  if (!env.STUDIO_MEDIA) return bad(503, "Video storage isn't set up yet, so videos can't be uploaded here. Give the file's location on your PC instead.");
  // The same file, half uploaded: go on from the parts that arrived.
  const half = await env.DB.prepare(`SELECT id, upload_id, r2_key FROM yt_files WHERE project_id = ? AND kind = ? AND name = ? AND size = ? AND ready = 0 AND upload_id <> '' ORDER BY at DESC LIMIT 1`).bind(id, kind, name, size).first();
  const token = randomHex(24);   // outlives the 30-minute passcode, for this one file only
  if (half) {
    await env.DB.prepare(`UPDATE yt_files SET token = ?, at = ? WHERE id = ?`).bind(await sha256Hex(token), at, half.id).run();
    const { results } = await env.DB.prepare(`SELECT n FROM yt_file_chunks WHERE file_id = ?`).bind(half.id).all();
    return ok({ data: { fileId: half.id, part: YT_PART, parts: Math.ceil(size / YT_PART), have: (results || []).map((r) => r.n), token } });
  }
  await ytDrop(env, `ready = 0 AND r2_key <> '' AND at < ?`, at - 3 * 86400);
  const key = `studio/${id}/${fid}`, mp = await env.STUDIO_MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: mime } });
  await env.DB.prepare(`INSERT INTO yt_files (id, project_id, kind, name, mime, size, r2_key, upload_id, token, based_on, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(fid, id, kind, name, mime, size, key, mp.uploadId, await sha256Hex(token), clip(body.basedOn || "", 40), at).run();
  return ok({ data: { fileId: fid, part: YT_PART, parts: Math.ceil(size / YT_PART), have: [], token } });
}

/** PUT ?n=0… with the bytes. The upload's own token is enough, or the passcode. */
async function handleYtFilePart(request, env, { id }) {
  await ensureYtSchema(env);
  const f = await env.DB.prepare(`SELECT * FROM yt_files WHERE id = ? AND ready = 0 AND upload_id <> ''`).bind(id).first();
  const tok = request.headers.get("X-Upload-Token") || "";
  if (!f || !tok || !f.token || f.at < nowSec() - 86400 || !sameSecret(await sha256Hex(tok), f.token)) return bad(404, "That upload isn't open. Start it again; it goes on from where it stopped.");
  if (!env.STUDIO_MEDIA) return bad(503, "Video storage isn't set up.");
  const mp = env.STUDIO_MEDIA.resumeMultipartUpload(f.r2_key, f.upload_id), parts = Math.ceil(f.size / YT_PART);
  if (request.method === "PUT") {
    const n = Number(new URL(request.url).searchParams.get("n") ?? -1), want = n === parts - 1 ? f.size - n * YT_PART : YT_PART;
    if (!Number.isInteger(n) || n < 0 || n >= parts) return bad(400, "Unknown part.");
    if (Number(request.headers.get("Content-Length")) !== want) return bad(400, "That part arrived incomplete.");
    const p = await mp.uploadPart(n + 1, request.body);
    await env.DB.prepare(`INSERT OR REPLACE INTO yt_file_chunks (file_id, n, data) VALUES (?, ?, ?)`).bind(id, n, p.etag).run();
    return ok({ data: { n } });
  }
  const { results } = await env.DB.prepare(`SELECT n, data FROM yt_file_chunks WHERE file_id = ? ORDER BY n`).bind(id).all();
  if ((results || []).length !== parts) return bad(400, `${parts - (results || []).length} part(s) haven't arrived yet.`);
  const done = await mp.complete(results.map((r) => ({ partNumber: r.n + 1, etag: r.data })));
  if (done?.size !== undefined && done.size !== f.size) return bad(500, "The saved video isn't the same size as yours. Upload it again.");
  await env.DB.prepare(`DELETE FROM yt_file_chunks WHERE file_id = ?`).bind(id).run();
  const row = await ytGet(env, f.project_id);
  if (!row) return bad(404, "That project was deleted.");
  await ytFileReady(env, row, f);
  return ok({ data: { fileId: id } });
}

/** POST ?n=0… with a small file's piece as base64 text; the last one finishes it. */
async function handleYtFileChunk(request, env, { id }) {
  const no = await ytStaff(request, env, { editor: true }); if (no) return no;
  const file = await env.DB.prepare(`SELECT * FROM yt_files WHERE id = ?`).bind(id).first();
  if (!file || file.ready || !file.chunks) return bad(404, "That upload isn't open. Start it again.");
  const n = Number(new URL(request.url).searchParams.get("n") ?? -1);
  if (!Number.isInteger(n) || n < 0 || n >= file.chunks) return bad(400, "Unknown piece.");
  const data = (await request.text()).trim();
  const bytes = n === file.chunks - 1 ? file.size - n * YT_CHUNK : YT_CHUNK;
  if (data.length > YT_CHUNK_B64 || data.length !== Math.ceil(bytes / 3) * 4) return bad(400, "That piece arrived incomplete. Try the upload again.");
  await env.DB.prepare(`INSERT OR REPLACE INTO yt_file_chunks (file_id, n, data) VALUES (?, ?, ?)`).bind(id, n, data).run();
  const got = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM yt_file_chunks WHERE file_id = ?`).bind(id).first())?.n || 0);
  if (got < file.chunks) return ok({ data: { got, of: file.chunks } });
  const row = await ytGet(env, file.project_id);
  if (!row) return bad(404, "That project was deleted.");
  await ytFileReady(env, row, file);
  return ytAnswer(env, row.id);
}

/** GET plays or shows a stored file, in ranges. DELETE removes it. */
async function handleYtFile(request, env, { id }) {
  const no = await ytStaff(request, env, { editor: request.method === "GET" }); if (no) return no;
  const file = await env.DB.prepare(`SELECT * FROM yt_files WHERE id = ? AND ready = 1`).bind(id).first();
  if (!file) return bad(404, "That file isn't here.");
  if (request.method === "DELETE") {
    const row = await ytGet(env, file.project_id);
    if (row?.youtube_url) return bad(400, "This video is on YouTube, so its files are final.");
    await ytDrop(env, `id = ?`, id);
    if (file.kind === "gameplay") await ytDropLooseFrames(env, row.id);
    await env.DB.batch([ytUpdate(env, row.id, ytUnapprove(row, file.kind === "thumbnail" ? ["thumbnail"] : ["voiceover", "video"].includes(file.kind) ? ["package"] : [])),
      ytLogStmt(env, row, "File removed", `${YT_FILE_KINDS[file.kind]}: ${file.name}`)]);
    return ytAnswer(env, row.id);
  }
  const head = { "Content-Type": file.mime, "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" };
  const m = (request.headers.get("Range") || "").match(/^bytes=(\d+)-(\d*)$/), start = m ? Number(m[1]) : 0;
  if (start >= file.size && (file.chunks || file.r2_key)) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${file.size}` } });
  if (file.r2_key) {
    if (!env.STUDIO_MEDIA) return bad(503, "Video storage isn't set up.");
    const end = m && m[2] ? Math.min(Number(m[2]), file.size - 1) : file.size - 1;
    const o = await env.STUDIO_MEDIA.get(file.r2_key, m ? { range: { offset: start, length: end - start + 1 } } : undefined);
    if (!o) return bad(404, "That video is missing from storage.");
    return new Response(o.body, { status: m ? 206 : 200, headers: { ...head, "Content-Length": String(end - start + 1), ...(m ? { "Content-Range": `bytes ${start}-${end}/${file.size}` } : {}) } });
  }
  if (!file.chunks) return bad(400, "That one is only a location, so there's nothing to play here.");
  // One piece per request keeps each inside the Worker's small CPU budget.
  const n = Math.floor(start / YT_CHUNK);
  const piece = await env.DB.prepare(`SELECT data FROM yt_file_chunks WHERE file_id = ? AND n = ?`).bind(id, n).first();
  if (!piece) return bad(404, "Part of that file is missing. Upload it again.");
  let part = ytBytes(piece.data).subarray(start - n * YT_CHUNK);
  if (m && m[2]) part = part.subarray(0, Math.max(0, Number(m[2]) - start + 1));
  const whole = file.chunks === 1 && !m;
  return new Response(part, { status: whole ? 200 : 206, headers: { ...head, "Content-Length": String(part.length), ...(whole ? {} : { "Content-Range": `bytes ${start}-${start + part.length - 1}/${file.size}` }) } });
}
function ytBytes(b64) {
  const bin = atob(b64), all = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) all[i] = bin.charCodeAt(i);
  return all;
}

/* ─────────────────────────────────────────────── doing the stages ── */

class YtWait extends Error {}      // can't go on until something is set up or added; not a failure
const ytFail = (service, status, text = "") => new Error(`${service} answered ${status}${text ? ": " + clip(String(text).replace(/\s+/g, " "), 200) : ""}`);

/* 2, 3, 4, 7, 9, 10 ── Claude does these in chat, on the owner's own plan: no
 * Claude or image API is called from here. The site waits, shows what Claude
 * says it is doing (handleYtEditor), and each stage completes only when its
 * result is really saved. */
const ytInChat = (text) => async () => { throw new YtWait(text); };

/* 5, 6 ── the website listing, through the site's own publish door. */
async function ytListingCheck(env, id) {
  // Asked the way a visitor would: no cookie, so nothing is seen as staff.
  const ask = (h, path) => h(new Request(siteOf(env) + path), env, { id });
  const row = await env.DB.prepare(`SELECT s.id, s.title, u.username FROM scripts s JOIN users u ON u.id = s.author_id WHERE s.id = ? AND s.removed = 0 AND u.banned = 0`).bind(id).first();
  if (!row) return { ok: false, note: "The listing isn't on the site: it was taken down or deleted" };
  const seen = await ask(handleScriptGet, `/api/scripts/${id}`);
  if (seen.status !== 200) return { ok: false, note: `The site answers ${seen.status} for the listing` };
  const pic = await ask(handleThumb, `/api/thumbs/${id}`);
  if (![200, 302].includes(pic.status)) return { ok: false, note: "The listing's thumbnail doesn't load" };
  return { ok: true, note: row.title, url: `${siteOf(env)}/creations/${encodeURIComponent(row.username)}/${encodeURIComponent(String(row.id).replace(/^s_/, ""))}` };
}
async function ytDoListing(env, row, files, step, ctx) {
  const owner = row.owner_id && await env.DB.prepare(`SELECT * FROM users WHERE id = ? AND banned = 0`).bind(row.owner_id).first();
  if (!owner) throw new YtWait("Sign in to your Lucrit account on the site, then press Start Production again. The listing is published under it");
  const twin = await env.DB.prepare(`SELECT id FROM scripts WHERE removed = 0 AND lower(title) = lower(?) AND lower(game) = lower(?)`).bind(row.script_name, row.game).first();
  if (twin) throw new YtWait("A script with this name and game is already on the site. Link that page below, or change the script name");
  await step("Uploading the script to Lucrit Scripts", 40);
  const thumb = files.find((f) => f.kind === "thumbnail");
  const tags = ytLines(row.features).map((x) => x.replace(/\(.*?\)/g, "").replace(/[^A-Za-z0-9]/g, "")).filter((x) => x && x.length <= SCRIPT_LIMITS.tag).slice(0, row.keyless === "yes" ? 5 : 6);
  if (row.keyless === "yes") tags.push("Keyless");
  const res = await handleScriptPublish(new Request(siteOf(env) + "/api/scripts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
    title: row.script_name, game: row.game, desc: row.web_descr, code: row.script_code, keyless: row.keyless === "yes", category: row.category || "farming",
    thumbnail: await ytDataUrl(env, thumb), tags }) }), env, {}, ctx, owner);
  const out = await res.json();
  if (!out.ok) throw new Error("The site didn't accept it: " + out.error);
  return { listing_id: out.data.id, listing_thumb: thumb.id, listing_at: nowSec() };
}
async function ytDoListingUrl(env, row, files, step) {
  const thumb = files.find((f) => f.kind === "thumbnail");
  if (row.listing_thumb && row.listing_thumb !== thumb.id) {   // approved again after publishing: the site gets the new one
    await step("Updating the listing's thumbnail", 30);
    const clean = cleanThumbnail(await ytDataUrl(env, thumb));
    if (!clean) throw new Error("That thumbnail is too big for the website. Upload it again and it will be shrunk to fit.");
    await env.DB.prepare(`UPDATE scripts SET thumbnail = ? WHERE id = ?`).bind(clean, row.listing_id).run();
  }
  await step("Opening the page as a visitor", 60);
  const c = await ytListingCheck(env, row.listing_id);
  if (!c.ok) throw new Error(c.note);
  return { listing_url: c.url, listing_thumb: row.listing_thumb ? thumb.id : "", yt_descr: row.yt_descr.replaceAll("{{LISTING_URL}}", ytRefUrl(c.url)),
    verified: JSON.stringify({ ...ytJson(row.verified), listing: { ok: true, note: c.note, at: nowSec() } }) };
}

/* 8 ── ElevenLabs reads it. It takes settings, not instructions, so those stay a note. */
async function ytDoVoiceover(env, row, files, step) {
  if (!env.ELEVENLABS_API_KEY) throw new YtWait("Claude makes it in your ElevenLabs, or upload your own");
  const cfg = await ytSettings(env);
  if (!cfg.voiceId) throw new YtWait("Pick your voice under Settings first");
  await step("ElevenLabs is reading it", 30);
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(cfg.voiceId)}?output_format=mp3_44100_128`, {
    method: "POST", signal: AbortSignal.timeout(280000), headers: { "Content-Type": "application/json", "xi-api-key": env.ELEVENLABS_API_KEY },
    body: JSON.stringify({ text: row.script_text, model_id: cfg.voiceModel, voice_settings: { stability: Number(cfg.stability), similarity_boost: Number(cfg.similarity) } }),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw ytFail("ElevenLabs", r.status, j.detail?.message || j.detail?.status || (typeof j.detail === "string" ? j.detail : "")); }
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.length < 10000 || !/audio/.test(r.headers.get("Content-Type") || "")) throw new Error("ElevenLabs didn't send back audio. Try again.");
  if (buf.length > YT_STORED.voiceover[0]) throw new Error("That voiceover is too long to keep.");
  await step("Saving the voiceover", 85);
  let b64 = "";
  for (let i = 0; i < buf.length; i += 24576) b64 += btoa(String.fromCharCode.apply(null, buf.subarray(i, i + 24576)));   // whole groups of 3, so pieces join
  await ytPutBase64(env, row, { kind: "voiceover", name: `${cfg.voiceName || "voiceover"}.mp3`, mime: "audio/mpeg", b64, basedOn: await ytPrint(row.script_text) });
  return {};
}

/* 11 ── everything is there and fits YouTube's rules. */
async function ytDoPrepare(env, row, files) {
  const v = files.find((f) => f.kind === "video"), t = files.find((f) => f.kind === "thumbnail");
  if (row.yt_title.length > 100 || row.yt_descr.length > 5000 || row.yt_tags.length > 500) throw new Error("The title, description or tags are over YouTube's limits.");
  const c = await ytListingCheck(env, row.listing_id);
  if (!c.ok) throw new Error("The website listing has a problem: " + c.note);
  return { upload: JSON.stringify({ prepared: `${v.id}:${t.id}` }) };
}

/* 13 ── YouTube, in parts, going on from where it stopped. */
async function ytGoogle(env) {
  const need = ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET"].filter((k) => !env[k]);
  if (need.length) throw new YtWait("YouTube isn't connected. Upload it in YouTube Studio and paste the link below");
  const saved = env.YOUTUBE_REFRESH_TOKEN || await ytUnseal(env, (await ytSettings(env)).youtubeToken);
  if (!saved) throw new YtWait("Press Connect YouTube under Settings, or upload it in YouTube Studio and paste the link below");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", signal: AbortSignal.timeout(15000), body: new URLSearchParams({ client_id: env.YOUTUBE_CLIENT_ID, client_secret: env.YOUTUBE_CLIENT_SECRET, refresh_token: saved, grant_type: "refresh_token" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw ytFail("Google sign-in", r.status, j.error_description || j.error);
  return j.access_token;
}
async function ytDoUpload(env, row, files, step) {
  if ((await ytSettings(env)).autoUpload !== "on" && !ytJson(row.upload).session) throw new YtWait("Automatic upload is off. Upload it in YouTube Studio and paste the link below");
  const plan = ytPlan(row), later = plan.auto && plan.video === "schedule" && plan.at > nowSec() + 60;
  if (plan.auto && plan.video === "premiere" && !ytJson(row.upload).session && !ytJson(row.upload).id) throw new YtWait("Premieres are set up in YouTube Studio. Upload it there and paste the link below");
  const v = files.find((f) => f.kind === "video"), auth = { Authorization: `Bearer ${await ytGoogle(env)}` }, onPc = !v.r2_key || !env.STUDIO_MEDIA;
  if (onPc && !(await ytPc(env)).hash) throw new YtWait("The final video is on your PC. Set up the PC uploader under Integrations, or upload it in YouTube Studio and paste the link below");
  if (onPc && !v.size) throw new YtWait("The site doesn't know how big the video is. Add it again with its size");
  let up = ytJson(row.upload);
  const keep = async (x) => { up = { ...up, ...x }; await env.DB.prepare(`UPDATE yt_projects SET upload = ? WHERE id = ?`).bind(JSON.stringify(up), row.id).run(); };
  if (!up.id && !up.session) {
    await step("Opening the upload", 2);
    const r = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
      method: "POST", signal: AbortSignal.timeout(30000), headers: { ...auth, "Content-Type": "application/json", "X-Upload-Content-Type": v.mime, "X-Upload-Content-Length": String(v.size) },
      body: JSON.stringify({ snippet: { title: row.yt_title, description: row.yt_descr, tags: row.yt_tags.split(",").map((x) => x.trim()).filter(Boolean), categoryId: "20" },
        status: { ...(later ? { privacyStatus: "private", publishAt: new Date(plan.at * 1000).toISOString() } : { privacyStatus: row.visibility }), selfDeclaredMadeForKids: false, containsSyntheticMedia: Boolean(row.ai_label) } }) });
    const url = r.headers.get("Location");
    if (!r.ok || !url || !/^https:\/\/([a-z0-9-]+\.)*googleapis\.com\//.test(url)) throw ytFail("YouTube", r.status, (await r.json().catch(() => ({}))).error?.message);
    await keep({ session: await ytSeal(env, url), sent: 0 });
  }
  if (!up.id) {
    // The video is on his PC: the uploader there sends it (handleStudioPc). YouTube
    // isn't asked anything until it says it's done, so the two never talk at once.
    if (onPc && !up.pcDone) {
      const seen = (await ytPc(env)).seen || 0, away = nowSec() - Math.max(seen, up.pcAt || 0) > 300, pct = Math.floor(((up.sent || 0) / v.size) * 100);
      return { again: true, step: away ? "Waiting for your PC. Turn it on, or start Lucrit Uploader" : up.sent ? `Your PC is sending it, ${pct}%` : "Your PC picks it up within a minute", progress: 5 + Math.round(pct * 0.8) };
    }
    const url = await ytUnseal(env, up.session);
    // Ask YouTube how much it has: the last answer may have been lost.
    const q = await fetch(url, { method: "PUT", headers: { "Content-Range": `bytes */${v.size}` } });
    let at = q.status === 308 ? Number((q.headers.get("Range") || "").match(/-(\d+)$/)?.[1] ?? -1) + 1 : 0, got = q.ok ? await q.json() : null;
    if (!got && q.status !== 308) { await keep({ session: "" }); throw ytFail("YouTube", q.status, "the upload expired. Retry starts it again"); }
    if (!got && onPc) { await keep({ pcDone: 0, sent: at }); return { again: true, step: "YouTube is missing a part. Your PC is sending it again", progress: 50 }; }
    const until = Date.now() + 200000;                   // stay well inside the lease; the next tick goes on
    while (!got) {
      if (Date.now() > until) return { again: true };
      const len = Math.min(YT_PART, v.size - at), o = await env.STUDIO_MEDIA.get(v.r2_key, { range: { offset: at, length: len } });
      if (!o) throw new Error("The final video is missing from storage.");
      const body = typeof FixedLengthStream === "function" ? o.body.pipeThrough(new FixedLengthStream(len)) : await new Response(o.body).arrayBuffer();
      const r = await fetch(url, { method: "PUT", body, headers: { "Content-Range": `bytes ${at}-${at + len - 1}/${v.size}` } });
      if (r.status !== 308 && !r.ok) throw ytFail("YouTube", r.status, "the upload stopped. Retry goes on from here");
      if (r.ok) got = await r.json();
      at = r.ok ? v.size : Number((r.headers.get("Range") || "").match(/-(\d+)$/)?.[1] ?? at - 1) + 1;
      await keep({ sent: at });
      await step(`Uploading, ${Math.round((at / v.size) * 100)}%`, 5 + Math.round((at / v.size) * 80));
    }
    if (!/^[\w-]{6,20}$/.test(got.id || "")) throw new Error("YouTube took the video but didn't return its id. Check YouTube Studio before retrying.");
    await keep({ id: got.id, session: "" });
    await ytUpdate(env, row.id, { youtube_id: got.id }).run();
    await ytLog(env, row, "Video uploaded", `https://youtu.be/${got.id}`);
  }
  if (!up.thumb) {
    await step("Setting the thumbnail", 90);
    const t = files.find((f) => f.kind === "thumbnail"), u = await ytDataUrl(env, t);
    const r = await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?uploadType=media&videoId=${up.id}`, { method: "POST", signal: AbortSignal.timeout(60000), headers: { ...auth, "Content-Type": t.mime }, body: ytBytes(u.slice(u.indexOf(",") + 1)) });
    if (!r.ok) throw ytFail("YouTube", r.status, "the video is up, but its thumbnail wasn't accepted: " + ((await r.json().catch(() => ({}))).error?.message || ""));
    await keep({ thumb: 1 });
  }
  return { youtube_url: `https://youtu.be/${up.id}`, youtube_id: up.id };
}

/* 14 ── both pages, right now. */
async function ytDoPublished(env, row, files, step, ctx) {
  const plan = ytPlan(row);
  if (plan.auto && plan.video === "schedule" && plan.at > nowSec()) throw new YtWait("It's on YouTube and goes public at the time you picked");
  await step("Checking both pages", 50);
  const listing = await ytListingCheck(env, row.listing_id), at = nowSec();
  let youtube;
  const token = row.youtube_id && ytJson(row.upload).id ? await ytGoogle(env).catch(() => "") : "";
  if (token) {
    const r = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=status,snippet&id=${row.youtube_id}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
    const s = (await r.json().catch(() => ({}))).items?.[0];
    youtube = !s ? { ok: false, note: "YouTube doesn't have this video" }
      : ["failed", "rejected", "deleted"].includes(s.status.uploadStatus) ? { ok: false, note: `YouTube ${s.status.uploadStatus} it: ${s.status.rejectionReason || s.status.failureReason || "no reason given"}` }
      : s.status.privacyStatus !== row.visibility ? { ok: false, note: `You picked ${row.visibility}, but YouTube has it as ${s.status.privacyStatus}. YouTube does that to uploads from apps it hasn't reviewed yet` }
      : { ok: true, note: `${clip(s.snippet.title, 120)} (${s.status.privacyStatus})` };
  } else {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(row.youtube_url)}`, { signal: AbortSignal.timeout(8000) });
    const v = r.ok ? await r.json().catch(() => ({})) : {};
    youtube = r.ok && v.title ? { ok: true, note: clip(v.title, 120) } : row.visibility === "private" && [401, 403, 404].includes(r.status) ? { ok: true, note: "Private, as you picked" } : { ok: false, note: [401, 403].includes(r.status) ? "The video is private, or can't be embedded" : `YouTube doesn't show this video (${r.status})` };
  }
  await ytUpdate(env, row.id, { verified: JSON.stringify({ listing: { ok: listing.ok, note: listing.note, at }, youtube: { ...youtube, at } }) }).run();
  // The unlock step on the site shows the newest video: no waiting for its next look.
  if (youtube.ok && !["private", "unlisted"].includes(row.visibility)) {
    const v = { v: `https://www.youtube.com/watch?v=${row.youtube_id || new URL(row.youtube_url).searchParams.get("v") || row.youtube_url.split("/").pop()}` };
    await cachePut(env, "ytlatest:" + DEFAULT_YT_CHANNEL_ID, v, 900);
    await cachePut(env, `ytlatest:${DEFAULT_YT_CHANNEL_ID}:last`, v, 10 * 365 * 86400);
  }
  if (!listing.ok || !youtube.ok) throw new Error([listing, youtube].filter((x) => !x.ok).map((x) => x.note).join("; "));
  // Both live: tell #general (once; a Discord hiccup never fails this stage).
  if (!["private", "unlisted"].includes(row.visibility)) {
    const job = announceVideoGeneral(env, row).catch((e) => console.warn("discord general failed", e?.message));
    if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
  }
  return {};
}

const YT_DO = { analyze: ytInChat("Claude does this in chat"), thumbnail: ytInChat("Claude makes it with your ChatGPT, or upload your own"), web_descr: ytInChat("Claude does this in chat"),
  listing: ytDoListing, listing_url: ytDoListingUrl, narration: ytInChat("Claude does this in chat"), voiceover: ytDoVoiceover, edit: ytInChat("In the editing queue. Claude edits it in chat"), metadata: ytInChat("Claude does this in chat"), prepare: ytDoPrepare, upload: ytDoUpload, published: ytDoPublished, shorts: ytInChat("Claude makes them in chat, from this video's footage") };
const YT_SAYS = { analyze: "Analysis finished", thumbnail: "Thumbnail approved and done", web_descr: "Website description written", voiceover: "Voiceover finished", edit: "Video edited", listing: "Website listing published", listing_url: "Website URL verified", narration: "Narration written",
  metadata: "YouTube title, description and tags written", prepare: "Ready for your approval", upload: "Uploaded to YouTube", published: "Both pages verified", shorts: "All 3 Shorts are made" };

const ytSettled = async (env, id) => { await ytAuto(env, id); await ytSettle(env, await ytGet(env, id)); return ytAnswer(env, id); };
/** Checks off stages whose result was saved from outside the runner: by Claude, an upload, or by hand. */
async function ytSettle(env, row, stages) {
  row ||= {}; stages ||= ytStages(row, await ytFiles(env, row.id));
  for (const s of stages) if (s.state === "completed" && !s.end) {
    await ytMark(env, row.id, s.id, { start: s.start || row.updated_at, end: nowSec() });
    if (YT_CHAT[s.id]) await ytLog(env, row, YT_SAYS[s.id]);
  }
}

/** One stage's timing and messages, without touching the revision a person is editing on. */
async function ytMark(env, id, stage, x) {
  await env.DB.prepare(`UPDATE yt_projects SET stages = json_set(stages, ?, json(?)) WHERE id = ?`).bind(`$.${stage}`, JSON.stringify(x), id).run();
}

/**
 * Does the next stage, if it is this project's turn. Safe to call from
 * anywhere, any number of times: only the call that wins the lease works.
 */
async function ytTick(env, id, ctx) {
  let row = await ytGet(env, id);
  if (!row?.running || row.lease > nowSec()) return false;
  if (await ytAuto(env, id)) row = await ytGet(env, id);
  let files = await ytFiles(env, id), stages = ytStages(row, files);
  const now = ytNow(stages);
  await ytSettle(env, row, stages);
  if (!now) { await env.DB.prepare(`UPDATE yt_projects SET running = 0 WHERE id = ?`).bind(id).run(); return false; }
  if (!YT_DO[now.id] || now.state === "failed" || now.state === "review") return false;
  if (YT_CHAT[now.id] && ytJson(row.stages)[now.id]?.busy === 1) return false;   // Claude is on it
  const lease = nowSec() + YT_LEASE;
  if (!(await env.DB.prepare(`UPDATE yt_projects SET lease = ? WHERE id = ? AND running = 1 AND lease < ? RETURNING id`).bind(lease, id, nowSec()).first())) return false;
  row = await ytGet(env, id); files = await ytFiles(env, id);
  if (ytNow(ytStages({ ...row, lease: 0 }, files))?.id !== now.id) { await env.DB.prepare(`UPDATE yt_projects SET lease = 0 WHERE id = ? AND lease = ?`).bind(id, lease).run(); return true; }
  const old = ytJson(row.stages)[now.id] || {}, t = { start: old.start || nowSec(), tries: old.tries || 0, wait: old.wait || "" };
  if (now.id !== "edit" && !old.wait && !old.busy) await ytLog(env, row, now.label);
  const step = async (text, progress) => { delete t.wait; await ytMark(env, id, now.id, { ...t, step: text, progress }); };
  let went = true;
  try {
    const { again, ...set } = await YT_DO[now.id](env, row, files, step, ctx);
    if (again) { delete t.wait; await ytMark(env, id, now.id, { ...t, busy: 2, step: set.step || "Going on", progress: set.progress || 50 }); }
    else {
      if (Object.keys(set).length) await ytUpdate(env, id, set).run();
      await ytMark(env, id, now.id, { start: t.start, end: nowSec(), tries: t.tries });
      if (YT_SAYS[now.id]) await ytLog(env, row, YT_SAYS[now.id], now.id === "listing_url" ? set.listing_url : now.id === "upload" ? set.youtube_url : "");
    }
  } catch (e) {
    went = false;
    if (e instanceof YtWait) {
      if (old.wait !== e.message) await ytLog(env, row, `${now.label}: waiting`, e.message);
      await ytMark(env, id, now.id, { start: t.start, tries: t.tries, wait: e.message, ...(old.busy ? { busy: old.busy, step: old.step, progress: old.progress } : {}) });
    } else {
      const text = e?.name === "TimeoutError" ? "It took too long to answer." : clip(e?.message || "Something went wrong.", 380);
      await ytMark(env, id, now.id, { start: t.start, tries: t.tries + 1, error: text });
      await ytLog(env, row, `${now.label}: failed`, text, true);
      if (!e?.message) console.error("studio", now.id, e);
    }
  }
  await env.DB.prepare(`UPDATE yt_projects SET lease = 0 WHERE id = ? AND lease = ?`).bind(id, lease).run();
  if (went) await ytAuto(env, id);
  return went;
}

/** Throws away one stage's result so it is made again. Later results are kept unless they were built from it. */
async function ytReset(env, id, stage) {
  const row = await ytGet(env, id), set = {};
  if (stage === "analyze") Object.assign(set, { analysis: "" });
  if (stage === "thumbnail") { const n = ytReview(row).thumbnail; await ytDrop(env, `project_id = ? AND kind = 'thumbnail'`, id); set.review = JSON.stringify(n?.state === "changes" ? { ...ytReview(row) } : { ...ytReview(row), thumbnail: undefined }); }
  if (stage === "web_descr") set.web_descr = "";
  if (stage === "narration") set.script_text = "";
  if (stage === "voiceover") await ytDrop(env, `project_id = ? AND kind = 'voiceover'`, id);
  if (stage === "edit") await ytDrop(env, `project_id = ? AND kind = 'video'`, id);
  if (stage === "metadata") Object.assign(set, { yt_title: "", yt_descr: "", yt_tags: "", yt_hashtags: "" });
  if (row.approved_at && !["upload", "published"].includes(stage)) set.approved_at = 0;
  await env.DB.batch([ytUpdate(env, id, set), env.DB.prepare(`UPDATE yt_projects SET stages = json_remove(stages, ?) WHERE id = ?`).bind(`$.${stage}`, id)]);
}

/**
 * POST { action } — start: begin, or go on. pause: stop after the current stage.
 * tick: do the next stage. retry: clear an error. redo { stage }: make it again.
 */
async function handleYtRun(request, env, { id }, ctx) {
  // The update pass may move a project along only where he picked "post it, don't ask me".
  const pass = await ytStaff(request, env, { editor: true }); if (pass) return pass;
  const row = await ytGet(env, id), body = await request.json().catch(() => ({})), action = String(body.action || "");
  if (!row || !ytPlan(row).auto || !["start", "tick", "retry"].includes(action)) { const no = await ytStaff(request, env); if (no) return no; }
  if (!row) return bad(404, "That project doesn't exist.");
  const files = await ytFiles(env, id), now = ytNow(ytStages(row, files));
  if (action === "tick") {
    const work = ytTick(env, id, ctx);
    ctx?.waitUntil?.(work.catch(() => {}));   // a closed tab doesn't cut a short stage off
    await work;
    return ytAnswer(env, id);
  }
  if (action === "pause") { await env.DB.batch([env.DB.prepare(`UPDATE yt_projects SET running = 0 WHERE id = ?`).bind(id), ytLogStmt(env, row, "Paused")]); return ytAnswer(env, id); }
  if (action === "start") {
    if (!files.some((f) => f.kind === "gameplay")) return bad(400, "Add the gameplay video first.");
    if (!row.script_code) return bad(400, "Add the script file first.");
    if (!row.game && !files.some((f) => f.kind === "gui")) return bad(400, "Type the game's name, or add a screenshot of the menu.");
    const user = await currentUser(request, env);
    await env.DB.batch([env.DB.prepare(`UPDATE yt_projects SET running = 1, owner_id = COALESCE(?, owner_id), updated_at = ? WHERE id = ?`).bind(user?.id || null, nowSec(), id),
      ytLogStmt(env, row, now?.n > 2 ? "Production resumed" : "Production started", user ? `Publishes as @${user.username}` : "Not signed in to the site, so the listing will wait")]);
    return ytAnswer(env, id);
  }
  if (row.lease > nowSec()) return bad(409, "A stage is running right now. Wait for it to finish.");
  if (action === "retry") {
    if (now?.state !== "failed") return bad(400, "Nothing failed.");
    const t = ytJson(row.stages)[now.id] || {};
    await ytMark(env, id, now.id, { start: nowSec(), tries: t.tries || 1 });
    await env.DB.batch([env.DB.prepare(`UPDATE yt_projects SET running = 1 WHERE id = ?`).bind(id), ytLogStmt(env, row, "Trying again", now.label)]);
    return ytAnswer(env, id);
  }
  if (action === "redo") {
    const stage = String(body.stage || "");
    if (!["analyze", "thumbnail", "web_descr", "narration", "voiceover", "edit", "metadata"].includes(stage)) return bad(400, "That stage can't be made again.");
    if (row.youtube_url || ytJson(row.upload).session || ytJson(row.upload).id) return bad(400, "This video is already on its way to YouTube.");
    if (stage === "web_descr" && row.listing_id) return bad(400, "The listing is live with this description. Edit it on the site instead.");
    await ytReset(env, id, stage);
    await env.DB.batch([env.DB.prepare(`UPDATE yt_projects SET running = 1 WHERE id = ?`).bind(id), ytLogStmt(env, row, "Making it again", YT_STAGES.find(([s]) => s === stage)[1])]);
    return ytAnswer(env, id);
  }
  return bad(400, "Unknown action.");
}

/** POST — every running project one stage further. For the studio-cron Worker. */
async function handleYtTickAll(request, env, _p, ctx) {
  if (!ytBearer(request, env.STUDIO_CRON_TOKEN)) return bad(401, "No.");
  await ensureYtSchema(env);
  const { results } = await env.DB.prepare(`SELECT id FROM yt_projects WHERE running = 1 AND lease < ? ORDER BY updated_at LIMIT 5`).bind(nowSec()).all();
  await cachePut(env, "ytcron", { at: nowSec() }, 86400);
  let did = 0;
  for (const r of results || []) if (await ytTick(env, r.id, ctx)) did++;
  return ok({ data: { did } });
}

/* The uploader on his PC. It holds a code he copies from Integrations once; the
 * site keeps only its hash. All it can do is ask for a video he has already
 * approved, get that video's own YouTube upload address, and say how far it is.
 * It never sees his Google sign-in. */
const ytPc = async (env) => ytJson((await env.DB.prepare(`SELECT value FROM yt_settings WHERE key = 'pc'`).first())?.value);
/** POST { on } → a new code, shown once. Off ends the old one at once. */
async function handleYtPc(request, env) {
  const no = await ytStaff(request, env); if (no) return no;
  const { on } = await request.json().catch(() => ({})), code = "lup_" + randomHex(24);
  if (on) await ytSet(env, "pc", JSON.stringify({ hash: await sha256Hex(code), at: nowSec(), seen: 0 }));
  else await env.DB.prepare(`DELETE FROM yt_settings WHERE key = 'pc'`).run();
  await ytLog(env, null, on ? "New code for the PC uploader" : "PC uploader disconnected");
  return ok({ data: { code: on ? code : "" } });
}
/** GET → { job } or { job: null }. POST { project, sent | done | error }. */
async function handleStudioPc(request, env, _p, ctx) {
  await ensureYtSchema(env);
  const pc = await ytPc(env), got = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!pc.hash || !/^lup_[a-f0-9]{48}$/.test(got) || !sameSecret(await sha256Hex(got), pc.hash)) return bad(401, "This code isn't connected. Make a new one in the Studio, under Integrations.");
  if (nowSec() - (pc.seen || 0) > 45) await ytSet(env, "pc", JSON.stringify({ ...pc, seen: nowSec() }));
  if (request.method === "GET") {
    const { results } = await env.DB.prepare(`SELECT id FROM yt_projects WHERE running = 1 AND approved_at > 0 AND youtube_url = '' ORDER BY approved_at LIMIT 5`).all();
    for (const { id } of results || []) {
      await ytTick(env, id, ctx);
      const row = await ytGet(env, id), v = (await ytFiles(env, id)).find((f) => f.kind === "video"), up = ytJson(row.upload);
      if (!row.running || !v || (v.r2_key && env.STUDIO_MEDIA) || !up.session || up.id || up.pcDone || ytJson(row.stages).upload?.error) continue;
      return ok({ data: { job: { project: id, name: row.name, file: v.location, size: v.size, url: await ytUnseal(env, up.session) } } });
    }
    return ok({ data: { job: null } });
  }
  const b = await request.json().catch(() => ({})), id = String(b.project || ""), row = /^yt_[a-f0-9]{12}$/.test(id) ? await ytGet(env, id) : null;
  const up = row ? ytJson(row.upload) : {};
  if (!row?.approved_at || !up.session || up.id) return bad(409, "That video isn't waiting for this PC.");
  const v = (await ytFiles(env, id)).find((f) => f.kind === "video"), keep = (x) => env.DB.prepare(`UPDATE yt_projects SET upload = ? WHERE id = ?`).bind(JSON.stringify({ ...up, ...x, pcAt: nowSec() }), id).run();
  if (b.error) {
    const text = clip(String(b.error), 300), t = ytJson(row.stages).upload || {};
    await ytMark(env, id, "upload", { start: t.start || nowSec(), tries: (t.tries || 0) + 1, error: text });
    await ytLog(env, row, "Uploading to YouTube: failed", text, true);
    return ok({ data: {} });
  }
  if (b.done) {
    await keep({ sent: v.size, pcDone: 1 });
    for (let i = 0; i < 2; i++) await ytTick(env, id, ctx);   // checks with YouTube itself, sets the thumbnail, then checks both pages
    return ok({ data: { url: (await ytGet(env, id)).youtube_url } });
  }
  const sent = Math.max(0, Math.min(v.size, Math.round(Number(b.sent)) || 0)), pct = Math.floor((sent / v.size) * 100), t = ytJson(row.stages).upload || {};
  await keep({ sent });
  await ytMark(env, id, "upload", { start: t.start || nowSec(), tries: t.tries || 0, busy: 2, step: `Your PC is sending it, ${pct}%`, progress: 5 + Math.round(pct * 0.8) });
  return ok({ data: {} });
}

/** POST { url } links a script that is on the site already, or a video already on YouTube. */
async function handleYtLink(request, env, { id }) {
  // The update pass may report where a video went, which approves nothing. A script page still needs the passcode.
  const pass = await ytStaff(request, env, { editor: true }); if (pass) return pass;
  const url = String((await request.json().catch(() => ({}))).url || "").trim(), yt = youtubeUrl(url, "video");
  if (!yt) { const no = await ytStaff(request, env); if (no) return no; }
  const row = await ytGet(env, id);
  if (!row) return bad(404, "That project doesn't exist.");
  if (yt) {
    if (!row.approved_at && !row.youtube_url) {
      // Uploaded before the button was pressed: keep the link, and the final approval finishes the project.
      await env.DB.batch([ytUpdate(env, id, { review: JSON.stringify({ ...ytReview(row), youtube: { url: yt, at: nowSec() } }) }), ytLogStmt(env, row, "YouTube link saved, waiting for the final approval", yt)]);
      return ytSettled(env, id);
    }
    if (row.youtube_url) return bad(400, "This project has its YouTube link.");
    await env.DB.batch([ytUpdate(env, id, { youtube_url: yt, upload: ytPrepared(row) }), ytLogStmt(env, row, "YouTube link added", yt)]);
    return ytSettled(env, id);
  }
  const m = url.match(/\/creations\/[^/]+\/([A-Za-z0-9_-]{4,40})\/?(?:[?#].*)?$/);
  if (!m) return bad(400, "Paste a script page from the site, or a YouTube video link.");
  if (row.listing_id) return bad(400, "This project already has a website listing.");
  const sid = m[1].startsWith("s_") ? m[1] : "s_" + m[1], c = await ytListingCheck(env, sid);
  if (!c.ok) return bad(400, "That script page isn't on the site.");
  await env.DB.batch([ytUpdate(env, id, { listing_id: sid, listing_url: c.url, listing_at: nowSec(), yt_descr: row.yt_descr.replaceAll("{{LISTING_URL}}", ytRefUrl(c.url)) }), ytLogStmt(env, row, "Website listing linked", c.url)]);
  return ytSettled(env, id);
}

/* ─────────────────────────────────────────────── the editing queue ── */

/** GET — projects waiting for an edit. POST { action: claim | progress | fail | release, step, progress, note }. */
async function handleYtQueue(request, env) {
  const no = await ytStaff(request, env, { editor: true }); if (no) return no;
  const { results } = await env.DB.prepare(`SELECT * FROM yt_projects WHERE running = 1 ORDER BY updated_at`).all(), out = [];
  for (const row of results || []) { const p = ytPublic(row, await ytFiles(env, row.id)); if (ytNow(p.stages)?.id === "edit") out.push(p); }
  return ok({ data: out });
}
/** POST { action: start | progress | fail | release | note, step, progress } — what Claude is doing on the current stage. */
async function handleYtEditor(request, env, { id }) {
  const no = await ytStaff(request, env, { editor: true }); if (no) return no;
  const row = await ytGet(env, id);
  if (!row) return bad(404, "That project doesn't exist.");
  const stages = ytStages(row, await ytFiles(env, id)), body = await request.json().catch(() => ({})), action = String(body.action || ""), text = clip(body.step || body.note || "", 300);
  const next = ytNow(stages), now = stages.find((s) => s.id === body.stage && YT_CHAT[s.id] && s.state !== "completed") || next;
  if (action === "note") { if (!text) return bad(400, "Say what happened."); await ytLog(env, row, "Claude", text); return ytAnswer(env, id); }
  if (!now) return bad(400, "This project is finished.");
  // Named by the caller, so a late message can't land on the wrong stage.
  if (body.stage && body.stage !== now.id) return bad(409, `The project is at "${now.label}" now.`);
  if (now.state === "review" && action !== "release") return bad(400, "This stage is waiting for the owner.");
  const t = ytJson(row.stages)[now.id] || {}, at = { start: t.start || nowSec(), tries: t.tries || 0 };
  if (action === "start" || action === "claim") { await ytMark(env, id, now.id, { ...at, busy: 1, at: nowSec(), step: text || "Started", progress: Math.max(1, Math.min(99, Math.round(Number(body.progress)) || 1)) }); await ytLog(env, row, `${now.label}: started`, text); }
  else if (action === "progress") { await ytMark(env, id, now.id, { ...at, busy: 1, at: nowSec(), step: text || t.step || "", progress: Math.max(1, Math.min(99, Math.round(Number(body.progress)) || t.progress || 1)) }); if (text && text !== t.step) await ytLog(env, row, now.label, text); }
  else if (action === "fail") { if (!text) return bad(400, "Say what went wrong."); await ytMark(env, id, now.id, { ...at, tries: at.tries + 1, error: text }); await ytLog(env, row, `${now.label}: failed`, text, true); }
  else if (action === "release") await ytMark(env, id, now.id, at);
  else return bad(400, "Unknown action.");
  return ytAnswer(env, id);
}

/* ─────────────────────────────────────────── settings, connections ── */

/** Sealed with a key only the server has, so the database alone gives nothing away. */
async function ytSealKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("studio:" + env.YOUTUBE_CLIENT_SECRET));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function ytSeal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12)), c = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await ytSealKey(env), new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...iv)) + "." + btoa(String.fromCharCode(...c));
}
async function ytUnseal(env, sealed) {
  if (!sealed || !env.YOUTUBE_CLIENT_SECRET) return "";
  try { const [iv, c] = sealed.split(".").map(ytBytes); return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await ytSealKey(env), c)); } catch { return ""; }
}

/** GET · POST { ...settings } */
async function handleYtSettings(request, env) {
  const no = await ytStaff(request, env); if (no) return no;
  if (request.method === "POST") {
    const b = await request.json().catch(() => ({})), now = await ytSettings(env), next = {};
    for (const k of Object.keys(YT_DEFAULTS)) next[k] = b[k] === undefined ? now[k] : typeof YT_DEFAULTS[k] === "number" ? Number(b[k]) : clip(String(b[k]).trim(), 600);
    if (![next.stability, next.similarity].every((n) => n >= 0 && n <= 1)) return bad(400, "Stability and similarity go from 0 to 1.");
    if (next.supportLink && !/^https:\/\/\S+$/.test(next.supportLink)) return bad(400, "The support link has to start with https://");
    if (!["on", "off"].includes(next.autoUpload)) return bad(400, "Automatic upload is on or off.");
    if (!/^[\w.-]+$/.test(next.voiceModel) || !/^[\w-]*$/.test(next.voiceId)) return bad(400, "The voice or its model has a character that doesn't belong.");
    await ytSet(env, "studio", JSON.stringify(next));
    await ytLog(env, null, "Settings saved");
  }
  const { youtubeToken, ...s } = await ytSettings(env);
  return ok({ data: s });
}
async function handleYtVoices(request, env) {
  const no = await ytStaff(request, env); if (no) return no;
  if (!env.ELEVENLABS_API_KEY) return bad(400, "ElevenLabs isn't set up yet.");
  const r = await fetch("https://api.elevenlabs.io/v2/voices?page_size=100", { headers: { "xi-api-key": env.ELEVENLABS_API_KEY }, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return bad(502, `ElevenLabs answered ${r.status}.`);
  return ok({ data: (j.voices || []).map((v) => ({ id: v.voice_id, name: v.name })) });
}
/** GET → Google's own consent page. Google sends the owner back to the callback. */
async function handleYtConnect(request, env) {
  const no = await ytStaff(request, env); if (no) return no;
  if (!env.YOUTUBE_CLIENT_ID || !env.YOUTUBE_CLIENT_SECRET) return bad(400, "YouTube isn't set up yet.");
  const state = randomHex(24);
  await cachePut(env, `ytoauth:${await sha256Hex(state)}`, { ok: 1 }, 900);
  const q = new URLSearchParams({ client_id: env.YOUTUBE_CLIENT_ID, redirect_uri: siteOf(env) + "/api/admin/yt/youtube/callback", response_type: "code", access_type: "offline", prompt: "consent",
    scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly", state });
  return ok({ data: { url: "https://accounts.google.com/o/oauth2/v2/auth?" + q } });
}
async function handleYtCallback(request, env) {
  const no = await ytStaff(request, env); if (no) return no;
  const u = new URL(request.url), key = `ytoauth:${await sha256Hex(u.searchParams.get("state") || "")}`, back = (m) => new Response(null, { status: 302, headers: { Location: `${siteOf(env)}/admin?youtube=${m}` } });
  if (!(await cacheGet(env, key))) return back("expired");
  await cachePut(env, key, null, 1);
  if (!u.searchParams.get("code")) return back("cancelled");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", signal: AbortSignal.timeout(15000), body: new URLSearchParams({ code: u.searchParams.get("code"), client_id: env.YOUTUBE_CLIENT_ID, client_secret: env.YOUTUBE_CLIENT_SECRET, redirect_uri: siteOf(env) + "/api/admin/yt/youtube/callback", grant_type: "authorization_code" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.refresh_token) return back("failed");
  const c = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: { Authorization: `Bearer ${j.access_token}` }, signal: AbortSignal.timeout(15000) });
  const title = (await c.json().catch(() => ({}))).items?.[0]?.snippet?.title;
  if (!title) return back("nochannel");
  await ytSet(env, "youtube", await ytSeal(env, j.refresh_token));
  await ytSet(env, "youtube_channel", clip(title, 80));
  await ytLog(env, null, "YouTube connected", clip(title, 80));
  return back("connected");
}

/** GET the profile (?v= for an older one) · POST { base, note, data } saves a new version. */
async function handleYtProfile(request, env) {
  const no = await ytStaff(request, env); if (no) return no;
  const latest = await env.DB.prepare(`SELECT version, at, note, data FROM yt_profile ORDER BY version DESC LIMIT 1`).first();
  const show = (r) => ({ version: r.version, at: r.at, note: r.note, data: JSON.parse(r.data) });
  if (request.method === "GET") {
    const v = Number(new URL(request.url).searchParams.get("v")) || 0;
    const row = v ? await env.DB.prepare(`SELECT version, at, note, data FROM yt_profile WHERE version = ?`).bind(v).first() : latest;
    if (!row) return bad(404, "There's no such version.");
    const { results } = await env.DB.prepare(`SELECT version, at, note FROM yt_profile ORDER BY version DESC LIMIT 100`).all();
    return ok({ data: { ...show(row), latest: latest.version, versions: results || [] } });
  }
  const body = await request.json().catch(() => ({}));
  if (Number(body.base) !== latest.version)
    return bad(409, "The profile changed somewhere else since you opened it. Reload it, then make your edit again.");
  const before = JSON.parse(latest.data), data = {};
  for (const k of YT_PROFILE_KEYS) {
    data[k] = body.data?.[k] === undefined ? String(before[k] || "") : String(body.data[k]).replace(/\r\n/g, "\n").trim();
    if (data[k].length > 12000) return bad(400, "One of the sections is over 12,000 characters. Shorten it.");
  }
  const changed = YT_PROFILE_KEYS.filter((k) => data[k] !== String(before[k] || ""));
  if (!changed.length) return bad(400, "Nothing changed, so there's nothing to save.");
  const version = latest.version + 1, note = clip(body.note || "", 200) || `Changed: ${changed.join(", ")}`;
  const r = await env.DB.prepare(`INSERT OR IGNORE INTO yt_profile (version, at, note, data) VALUES (?, ?, ?, ?) RETURNING version`)
    .bind(version, nowSec(), note, JSON.stringify(data)).first();
  if (!r) return bad(409, "Someone saved the profile at the same moment. Reload it and try again.");
  await ytLogStmt(env, null, "Editing profile saved", `Version ${version}: ${note}`).run();
  return ok({ data: { version } });
}

/* Keys live in Cloudflare as secrets, like every other key this site uses. The
 * page only ever learns whether one is set and whether the service accepted
 * it, never the value. "Connected" needs an answer from the service itself. */
const YT_SERVICES = {
  elevenlabs: { name: "ElevenLabs", use: "Voiceovers", keys: ["ELEVENLABS_API_KEY"] },
  media: { name: "Video storage (Cloudflare R2)", use: "Keeps gameplay and final videos on the site", keys: ["STUDIO_MEDIA"], binding: true },
  youtube: { name: "YouTube", use: "Uploads the approved video", keys: ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET"] },
  cron: { name: "Background runner", use: "Keeps production going when the Studio is closed", keys: ["STUDIO_CRON_TOKEN"] },
};
async function ytCheck(env, id) {
  const t = { signal: AbortSignal.timeout(8000) }, plain = async (name, url, headers) => { const r = await fetch(url, { headers, ...t }); return r.ok ? { ok: true, note: "Key accepted" } : { ok: false, note: `${name} refused the key (${r.status})` }; };
  if (id === "elevenlabs") return plain("ElevenLabs", "https://api.elevenlabs.io/v1/user", { "xi-api-key": env.ELEVENLABS_API_KEY });
  if (id === "media") {
    const key = "studio/check.txt", v = randomHex(8);
    await env.STUDIO_MEDIA.put(key, v);
    const got = await (await env.STUDIO_MEDIA.get(key))?.text();
    await env.STUDIO_MEDIA.delete(key);
    return got === v ? { ok: true, note: "Saved and read back a test file" } : { ok: false, note: "A test file didn't come back the same" };
  }
  if (id === "cron") {
    const last = await cacheGet(env, "ytcron");
    return last && last.at > nowSec() - 300 ? { ok: true, note: "It called in the last 5 minutes" } : { ok: false, note: "The background Worker hasn't called yet" };
  }
  let token;
  try { token = await ytGoogle(env); } catch (e) { return { ok: false, note: e.message }; }
  const c = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: { Authorization: `Bearer ${token}` }, ...t });
  const title = (await c.json().catch(() => ({}))).items?.[0]?.snippet?.title;
  return c.ok && title ? { ok: true, note: `Signed in as ${clip(title, 80)}` } : { ok: false, note: `Signed in, but no channel came back (${c.status})` };
}
async function handleYtIntegrations(request, env) {
  const no = await ytStaff(request, env); if (no) return no;
  if (request.method === "POST") {
    const { id } = await request.json().catch(() => ({}));
    if (!Object.hasOwn(YT_SERVICES, id)) return bad(400, "That isn't a service this checks.");
    const s = YT_SERVICES[id];
    if (s.keys.some((k) => !env[k])) return bad(400, `${s.name} isn't set up yet.`);
    let res;
    try { res = await ytCheck(env, id); } catch { res = { ok: false, note: `${s.name} didn't answer` }; }
    await cachePut(env, `ytcheck:${id}`, { ...res, at: nowSec() }, 30 * 86400);
    await ytLog(env, null, "Connection checked", `${s.name}: ${res.note}`, !res.ok);
  }
  const out = [], cfg = await ytSettings(env);
  for (const [id, s] of Object.entries(YT_SERVICES)) {
    const missing = s.keys.filter((k) => !env[k]);
    const last = missing.length ? null : await cacheGet(env, `ytcheck:${id}`);
    out.push({ id, name: s.name, use: s.use, missing, binding: Boolean(s.binding), state: missing.length ? "setup" : !last ? "unchecked" : last.ok ? "connected" : "error", note: last?.note || "", at: last?.at || 0,
      ...(id === "youtube" && !missing.length ? { connect: true, channel: cfg.youtubeChannel } : {}) });
  }
  const pc = await ytPc(env);
  out.push({ id: "pc", name: "PC uploader", use: "Sends an approved video from your PC to YouTube, so you don't pick the file", missing: [], pc: true, state: !pc.hash ? "setup" : pc.seen > nowSec() - 300 ? "connected" : "unchecked",
    note: !pc.hash ? "" : pc.seen ? "it answered" : "it hasn't answered yet", at: pc.seen || pc.at || 0 });
  return ok({ data: out });
}

async function handleYtLog(request, env) {
  const no = await ytStaff(request, env); if (no) return no;
  const { results } = await env.DB.prepare(
    `SELECT id, at, project_id, project, action, detail, failed FROM yt_log ORDER BY id DESC LIMIT 300`).all();
  return ok({ data: results || [] });
}

const YT_ROUTES = {
  "GET /api/admin/yt/projects": handleYtProjects, "POST /api/admin/yt/projects": handleYtProjects,
  "GET /api/admin/yt/profile": handleYtProfile, "POST /api/admin/yt/profile": handleYtProfile,
  "GET /api/admin/yt/integrations": handleYtIntegrations, "POST /api/admin/yt/integrations": handleYtIntegrations,
  "POST /api/admin/yt/helper": handleYtHelper,
  "GET /api/admin/yt/settings": handleYtSettings, "POST /api/admin/yt/settings": handleYtSettings,
  "GET /api/admin/yt/voices": handleYtVoices, "GET /api/admin/yt/queue": handleYtQueue,
  "POST /api/admin/yt/youtube/connect": handleYtConnect, "GET /api/admin/yt/youtube/callback": handleYtCallback,
  "GET /api/admin/yt/log": handleYtLog, "POST /api/studio/tick": handleYtTickAll,
  "POST /api/admin/yt/pc": handleYtPc, "GET /api/studio/pc": handleStudioPc, "POST /api/studio/pc": handleStudioPc,
};
const ytP = (tail) => new RegExp(`^/api/admin/yt/projects/(yt_[a-f0-9]{12})${tail}$`), ytF = (tail) => new RegExp(`^/api/admin/yt/files/(yf_[a-f0-9]{16})${tail}$`);
const YT_PATTERNS = [
  ["GET", ytP(""), handleYtProject], ["POST", ytP(""), handleYtProject], ["DELETE", ytP(""), handleYtProject],
  ["POST", ytP("/run"), handleYtRun], ["POST", ytP("/review"), handleYtReview], ["POST", ytP("/files"), handleYtFileAdd],
  ["POST", ytP("/link"), handleYtLink], ["POST", ytP("/editor"), handleYtEditor],
  ["POST", ytF("/chunk"), handleYtFileChunk], ["PUT", ytF("/part"), handleYtFilePart], ["POST", ytF("/finish"), handleYtFilePart],
  ["GET", ytF(""), handleYtFile], ["DELETE", ytF(""), handleYtFile],
];
/* ════════════════════════════════════════ end of the Production Studio ══ */

/** GET /privacy — plain words, matching what the code really keeps. Google asks for it before the YouTube connection can go live. */
function handlePrivacy() {
  const css = "body{margin:0;background:#060912;color:#dfe7f5;font:17px/1.65 system-ui,sans-serif}main{max-width:720px;margin:0 auto;padding:48px 20px 80px}h1{font-size:2rem;margin:.2em 0}h2{font-size:1.2rem;margin:2em 0 .4em}a{color:#6db3ff}.d{color:#93a1ba}li{margin:.35em 0}";
  const a = (u, t) => `<a href="${u}" rel="noopener noreferrer">${t}</a>`;
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Privacy Policy · Lucrit Scripts</title><meta name="description" content="What Lucrit Scripts keeps, why, who else is involved, and how to have it deleted."><link rel="canonical" href="https://lucritscripts.site/privacy"><style>${css}</style></head><body><main>
<p><a href="/">← Lucrit Scripts</a></p><h1>Privacy Policy</h1><p class="d">Last updated December 30, 2026</p>
<p>This page covers lucritscripts.site and Lucrit Studio, the owner's own tool for making and uploading videos.</p>
<h2>What we keep</h2><ul>
<li><b>Your account:</b> email, username, and anything you add to your profile, such as a bio, picture or links. If you sign in with Google or Discord, we keep the ID they give us for you. We never get your Google or Discord password. If you use a password here, we only keep a scrambled version of it.</li>
<li><b>What you do here:</b> scripts you publish, scripts you like, and which scripts you've unlocked. If you aren't signed in, unlocks are matched with a scrambled form of your IP address.</li>
<li><b>Safety:</b> short-lived counts that stop spam and too many tries, and reports you send.</li></ul>
<h2>Cookies</h2><p>We use cookies and your browser's storage to keep you signed in and remember your progress. Ad and link partners may set their own.</p>
<h2>Other companies involved</h2><ul>
<li>Cloudflare hosts the site, checks for bots and counts visits.</li>
<li>Google and Discord, if you sign in with them. Published scripts are also posted in our Discord server with the author's username.</li>
<li>Ad and link partners, such as Adsterra, LootLabs and Linkvertise, show ads and unlock steps. They can see your IP address and device details, and have their own privacy policies.</li>
<li>YouTube, when a video plays on a page.</li>
<li>The site assistant sends what you type to an AI service to write its answer. Don't put private details in it.</li></ul>
<p>We don't sell your account details.</p>
<h2>Lucrit Studio and YouTube</h2>
<p>Lucrit Studio uses YouTube API Services. Only the site's owner can connect a channel, and only to that owner's own channel. It asks Google for permission to upload videos and to read the channel's basic details, so it can upload a video the owner has approved, set its thumbnail and check that it went up. Visitors are never asked for access to their YouTube accounts, and the Studio doesn't collect data about YouTube viewers.</p>
<p>The key Google gives us is stored encrypted. It isn't shared, sold or used for ads. The owner can end access any time at ${a("https://myaccount.google.com/permissions", "Google's permissions page")}. Using it also means agreeing to the ${a("https://www.youtube.com/t/terms", "YouTube Terms of Service")}, and ${a("https://policies.google.com/privacy", "Google's Privacy Policy")} applies.</p>
<p>Lucrit Studio's use of information received from Google APIs follows the ${a("https://developers.google.com/terms/api-services-user-data-policy", "Google API Services User Data Policy")}, including the Limited Use requirements.</p>
<h2>How long, and deleting it</h2>
<p>We keep account details while the account exists. To see, fix or delete yours, email ${a("mailto:lucritscripts@gmail.com", "lucritscripts@gmail.com")} from the address on your account.</p>
<h2>Changes</h2><p>If this changes, we'll update this page and the date at the top.</p>
</main></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" } });
}

/** GET /terms — plain words. YouTube's audit asks for a terms page. */
function handleTerms() {
  const css = "body{margin:0;background:#060912;color:#dfe7f5;font:17px/1.65 system-ui,sans-serif}main{max-width:720px;margin:0 auto;padding:48px 20px 80px}h1{font-size:2rem;margin:.2em 0}h2{font-size:1.2rem;margin:2em 0 .4em}a{color:#6db3ff}.d{color:#93a1ba}li{margin:.35em 0}";
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Terms of Service · Lucrit Scripts</title><meta name="description" content="The rules for using Lucrit Scripts."><link rel="canonical" href="https://lucritscripts.site/terms"><style>${css}</style></head><body><main>
<p><a href="/">← Lucrit Scripts</a></p><h1>Terms of Service</h1><p class="d">Last updated December 30, 2026</p>
<p>These are the rules for using lucritscripts.site. By using it, you agree to them. If you don't agree, please don't use the site.</p>
<h2>Scripts are at your own risk</h2><ul>
<li>Many scripts here are made by other people. We don't promise that a script works, stays working or is safe.</li>
<li>Using scripts or executors can break Roblox's rules and get your account banned. That choice, and what comes from it, is yours.</li>
<li>Never give anyone your Roblox password or a verification code. We will never ask for them.</li></ul>
<h2>Your account</h2><p>Keep your sign-in private. You're responsible for what's done with your account.</p>
<h2>If you publish here</h2><ul>
<li>Only post scripts and pictures that are yours, or that you're allowed to share.</li>
<li>No viruses, password or cookie stealers, scams, or anything else that harms people or breaks the law.</li>
<li>Say truthfully what your script does and whether it needs a key.</li>
<li>What you post stays yours. You let us show it on the site and in our Discord server.</li></ul>
<p>We can remove a script, or suspend or delete an account, that breaks these rules.</p>
<h2>Don't misuse the site</h2><p>Don't attack it, overload it, copy its accounts or data, or fake unlocks.</p>
<h2>Ads and links</h2><p>The site shows ads, and some unlock steps go through other companies. We don't control their sites, and their own terms apply there.</p>
<h2>YouTube</h2><p>Some pages show YouTube videos. Lucrit Studio, the owner's private upload tool, uses YouTube API Services. By using those features, you also agree to the <a href="https://www.youtube.com/t/terms" rel="noopener noreferrer">YouTube Terms of Service</a>. Our <a href="/privacy">Privacy Policy</a> says how data is handled.</p>
<h2>Not connected to Roblox</h2><p>Lucrit Scripts isn't made, approved or sponsored by Roblox, YouTube or Google. Their names belong to them.</p>
<h2>No promises</h2><p>The site is free and comes as it is. It can change, break or go offline at any time. As far as the law allows, we aren't responsible for losses from using the site or a script found on it.</p>
<h2>Something wrong?</h2><p>To report a script, a copied work or a problem, email <a href="mailto:lucritscripts@gmail.com">lucritscripts@gmail.com</a>.</p>
<h2>Changes</h2><p>If these rules change, we'll update this page and the date at the top.</p>
</main></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" } });
}

/**
 * GET /adframe?s=<size> — one Adsterra banner, alone on a page (banners.js puts
 * it in a sandboxed frame from the www host). Rebuilt 30 Dec 2026 from the live
 * page, because the source that first had it was never pushed.
 */
const AD_FRAMES = { "728x90": "c4f57b299891476ba85e1a9e731b68cd", "320x50": "1f8f98b9351e6c23c09ed7d4c476ea24", "300x250": "ee9990acadc46c57100f639f075406ef" };
function handleAdFrame(url) {
  const size = url.searchParams.get("s") || "";
  if (!Object.hasOwn(AD_FRAMES, size)) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
  const [width, height] = size.split("x").map(Number), key = AD_FRAMES[size], site = "https://lucritscripts.site";
  const say = (m) => `parent.postMessage('${m}','${site}')`;
  return new Response(`<!doctype html><meta charset="utf-8"><title>Advertisement</title><body style="margin:0;overflow:hidden">
<script>atOptions=${JSON.stringify({ key, format: "iframe", height, width, params: {} })}</script>
<script data-cfasync="false" src="https://bauval.org/22/${key}" onload="${say("ad-ok")}" onerror="${say("ad-no")}"></script>`, { headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300", "Content-Security-Policy": `frame-ancestors ${site}`,
    "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex",
  } });
}

/**
 * Routes with an :id in them. Kept separate from the exact-match table so the
 * common case stays a plain object lookup.
 */
const PATTERNS = [
  ...YT_PATTERNS,
  ["GET", /^\/api\/scripts\/([A-Za-z0-9_-]{1,40})$/, handleScriptGet],
  // Usernames allow spaces and dots, so this segment is anything but a slash
  // and the handler decodes it. Length is capped here rather than trusted.
  ["GET", /^\/api\/creators\/([^/]{1,80})$/, handleCreator],
  ["GET", /^\/api\/executors\/([A-Za-z0-9_-]{1,40})$/, handleExecutorGet],
  ["POST", /^\/api\/admin\/scripts\/([A-Za-z0-9_-]{1,40})\/verify$/, handleScriptVerify],
  ["POST", /^\/api\/admin\/scripts\/([A-Za-z0-9_-]{1,40})\/labels$/, handleAdminScriptLabels],
  ["GET", /^\/api\/admin\/scripts\/([A-Za-z0-9_-]{1,40})\/code$/, handleAdminScriptCode],
  ["POST", /^\/api\/admin\/executors\/([A-Za-z0-9_-]{1,40})\/state$/, handleAdminExecutorState],
  ["POST", /^\/api\/admin\/executors\/([A-Za-z0-9_-]{1,40})$/, handleExecutorUpdate],
  ["DELETE", /^\/api\/admin\/executors\/([A-Za-z0-9_-]{1,40})$/, handleExecutorDelete],
  ["GET", /^\/api\/scripts\/([A-Za-z0-9_-]{1,40})\/code$/, handleScriptCode],
  ["GET", /^\/api\/thumbs\/([A-Za-z0-9_-]{1,40})$/, handleThumb],
  ["GET", /^\/api\/unlock\/lv\/([a-f0-9]{32})$/, handleLinkvertiseReturn],
  ["POST", /^\/api\/scripts\/([A-Za-z0-9_-]{1,40})\/edit$/, handleScriptUpdate],
  ["DELETE", /^\/api\/scripts\/([A-Za-z0-9_-]{1,40})$/, handleScriptDelete],
  ["POST", /^\/api\/scripts\/([A-Za-z0-9_-]{1,40})\/like$/, handleScriptLike],
  ["POST", /^\/api\/scripts\/([A-Za-z0-9_-]{1,40})\/report$/, handleScriptReport],
  ["POST", /^\/api\/admin\/users\/([A-Za-z0-9_-]{1,40})\/ban$/, handleAdminUserBan],
  ["DELETE", /^\/api\/admin\/users\/([A-Za-z0-9_-]{1,40})$/, handleAdminUserDelete],
  ["POST", /^\/api\/admin\/scripts\/([A-Za-z0-9_-]{1,40})\/state$/, handleAdminScriptState],
  ["POST", /^\/api\/admin\/scripts\/([A-Za-z0-9_-]{1,40})\/counters$/, handleAdminScriptCounters],
  ["POST", /^\/api\/admin\/reports\/([A-Za-z0-9_-]{1,40})\/dismiss$/, handleAdminReportDismiss],
];

const ROUTES = {
  ...YT_ROUTES,
  "GET  /api/scripts": handleScriptList,
  "GET  /api/scripts/summary": handleScriptSummary,
  "POST /api/getkey/made": handleGetKeyMade,
  "GET  /api/auth/discord/start": handleDiscordStart,
  "GET  /api/auth/discord/callback": handleDiscordCallback,
  "GET  /api/discord": handleDiscordStats,
  "GET  /api/executors": handleExecutorList,
  "POST /api/admin/discord/setup": handleAdminDiscordSetup,
  "POST /api/admin/discord/games": handleAdminDiscordGames,
  "POST /api/admin/discord/leaderboards": handleAdminLeaderboards,
  "GET  /api/admin/discord/queue": handleAdminDiscordQueue,
  "POST /api/admin/discord/queue": handleAdminDiscordQueue,
  "GET  /api/admin/executors": handleAdminExecutorList,
  "POST /api/admin/executors": handleExecutorCreate,
  "GET  /api/leaderboard": handleLeaderboard,
  "GET  /api/admin/state": handleAdminState,
  "POST /api/admin/unlock": handleAdminUnlock,
  "POST /api/admin/lock": handleAdminLock,
  "GET  /api/admin/overview": handleAdminOverview,
  "GET  /api/admin/users": handleAdminUsers,
  "GET  /api/admin/scripts": handleAdminScripts,
  "GET  /api/admin/reports": handleAdminReports,
  "GET  /api/admin/log": handleAdminLog,
  "POST /api/admin/log": handleAdminLogWrite,
  "GET  /api/getkey/mine": handleMyKeyGet,
  "POST /api/getkey/lv/go": handleGetKeyLvGo,
  "GET  /api/getkey/lv/check": handleGetKeyLvCheck,
  "POST /api/getkey/mine": handleMyKeyPut,
  "POST /api/getkey/progress": handleGetKeyProgress,
  "POST /api/csp": handleCspReport,
  "GET  /api/admin/social": handleAdminSocialGet,
  "GET  /api/admin/money": handleAdminMoney,
  "GET  /api/admin/discord/general": handleAdminGeneralGet,
  "POST /api/admin/discord/general": handleAdminGeneralPost,
  "POST /api/admin/pass": handleAdminPass,
  "POST /api/ev": handleStatEvent,
  "GET  /api/pass": handlePassGet,
  "POST /api/pass/claim": handlePassClaim,
  "POST /api/pass/redeem": handlePassRedeem,
  "POST /api/pass/off": handlePassOff,
  "POST /api/kofi": handleKofi,
  "POST /api/admin/social": handleAdminSocialSet,
  "GET /api/admin/csp": handleAdminCsp,
  "POST /api/scripts": handleScriptPublish,
  "POST /api/unlock/start": handleUnlockStart,
  "GET  /api/unlock/postback": handleUnlockPostback,
  "POST /api/unlock/claim": handleUnlockClaim,
  "POST /api/unlock/flow": handleFlowStart,
  "GET  /api/unlock/flow": handleFlowGet,
  "POST /api/unlock/flow/go": handleFlowGo,
  "POST /api/unlock/flow/check": handleFlowCheck,
  "POST /api/auth/salt": handleSalt,
  "POST /api/auth/signup": handleSignUp,
  "POST /api/auth/signin": handleSignIn,
  "POST /api/auth/google": handleGoogle,
  "POST /api/auth/signout": handleSignOut,
  "GET  /api/auth/session": handleSession,
  "POST /api/account/username": handleUsername,
  "POST /api/account/profile": handleProfile,
  "POST /api/account/password": handlePassword,
  "GET  /api/account/earnings": handleEarnings,
  "POST /api/auth/reset/request": handleResetRequest,
  "POST /api/auth/reset/confirm": handleResetConfirm,
  "POST /api/ai": handleAI,
  "POST /api/scripts/describe": handleDescribe,
  "POST /api/human": handleHuman,
  "GET  /api/config": async (_request, env) => ok({
    data: {
      // Join Discord / Subscribe / Like before the sponsor steps (Dec 2026).
      social: await socialTasks(env),
      googleClientId: env.GOOGLE_CLIENT_ID || "",
      turnstileSiteKey: env.TURNSTILE_SITE_KEY || "",
      resetEmail: Boolean(env.RESEND_API_KEY),
      // The site tells people the truth about the sponsor step rather than
      // showing a paying-looking button that earns nothing.
      unlockLive: unlockConfigured(env),
      unlockProviders: unlockProviders(env),
      linkvertiseSteps: linkvertiseFlowOn(env),
      unlockMinutes: grantMinutes(env),
      lootlabs: env.LOOTLABS_TOKEN ? lootSettings(env) : null,
      discord: {
        signIn: discordSignIn(env),
        requireMember: discordGateOn(env),
        invite: discordInvite(env),
        stats: Boolean(env.DISCORD_GUILD_ID),
      },
    },
  }),
};

/**
 * Paths the single-page app owns.
 *
 * Every one of these is served the app shell and resolved in the browser. The
 * segments are permissive on purpose — a username may contain spaces and dots,
 * and a request for a creator who does not exist should reach the app and get
 * a "no such creator" page rather than a bare 404 from the asset server.
 *
 * Anything not listed here still falls through to the real files, so a typo in
 * an asset path stays a 404 instead of silently returning HTML.
 */
const APP_ROUTES = [
  /^\/admin\/?$/,
  /^\/creators\/[^/]+\/?$/,
  /^\/creations\/[^/]+\/[^/]+\/?$/,
  /^\/dashboard(\/[^/]+)?\/?$/,
  /^\/executors(\/[^/]+)?\/?$/,
  /^\/unlock\/[a-z]+\/?$/,
];

/* ═════════════════════════════════════ money: where visitors come from (Dec 2026) ══ */
//
// "we need to improve profit margins" (31 Dec 2026). The sponsor dashboards say
// how much was earned, but not which video, script or sponsor earned it. This
// counts the steps of every unlock on the site itself, per day, per traffic
// source and per script:
//
//   visit → steps_open → steps_done → start_<sponsor> → unlock_<sponsor>
//   (keys: keystart_<sponsor> → key_<sponsor>; the pass: pass_view → pass_paid)
//
// Only counts, never who: a row is (day, source, script, event, n). The source
// is ?ref= on the link someone followed (yt, tiktok, discord…), or where the
// browser says they came from, kept for 30 days in a small `lref` cookie so the
// unlock later on is credited to the same place.

const STAT_EVENTS = new Set([
  "visit", "steps_open", "steps_done",
  "keystart_lootlabs", "keystart_linkvertise",
  "pass_view", "pass_claim",
]);
const STAT_SERVER = /^(start|unlock|key|keystart)_(lootlabs|linkvertise)$|^key_pass$|^pass_(paid|redeem)$/;
const cleanRef = (v) => {
  const s = String(v || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40);
  return s || "";
};
const cleanStatScript = (v) => (/^[sx]_[A-Za-z0-9_-]{2,60}$/.test(String(v || "")) ? String(v) : "");

/** The day in Central time, which is how the owner reads his dashboards. */
function statDay(at = Date.now()) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
  } catch { return new Date(at - 6 * 3600e3).toISOString().slice(0, 10); }
}

const moneySchemaDone = new WeakMap();
function ensureMoneySchema(env) {
  if (moneySchemaDone.has(env.DB)) return moneySchemaDone.get(env.DB);
  const p = (async () => {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS stats_daily (
         day TEXT NOT NULL, ref TEXT NOT NULL, script TEXT NOT NULL, ev TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (day, ref, script, ev))`,
      `CREATE TABLE IF NOT EXISTS passes (
         email TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', until INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS pass_payments (
         id TEXT PRIMARY KEY, email TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT '',
         kind TEXT NOT NULL DEFAULT '', code TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS pass_codes (
         code TEXT PRIMARY KEY, email TEXT NOT NULL DEFAULT '', secret_hash TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS pass_tokens (
         token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, at INTEGER NOT NULL)`,
    ]) await env.DB.prepare(sql).run();
    // Jan 2027: the email the buyer says they'll pay with. Ko-fi's membership
    // checkout has no message box, so the payment is matched by this email.
    try { await env.DB.prepare(`ALTER TABLE pass_codes ADD COLUMN want_email TEXT NOT NULL DEFAULT ''`).run(); } catch { /* already there */ }
  })();
  p.catch(() => moneySchemaDone.delete(env.DB));
  moneySchemaDone.set(env.DB, p);
  return p;
}

/** Adds one to today's count. Never throws: counting must not break an unlock. */
async function statAdd(env, ev, ref, script = "") {
  try {
    await ensureMoneySchema(env);
    await env.DB.prepare(
      `INSERT INTO stats_daily (day, ref, script, ev, n) VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(day, ref, script, ev) DO UPDATE SET n = n + 1`
    ).bind(statDay(), cleanRef(ref) || "direct", cleanStatScript(script), ev).run();
  } catch (e) { console.error("stat", ev, e?.message); }
}

/** For events the server sees itself (a flow starting, an unlock finishing). */
function statServer(env, request, ev, script, ctx) {
  if (!STAT_SERVER.test(ev)) return;
  const job = statAdd(env, ev, readCookie(request, "lref"), script);
  if (ctx?.waitUntil) ctx.waitUntil(job); else return job;
}

/** POST /api/ev — what the page reports (a visit, the steps screen). Text body, from sendBeacon. */
async function handleStatEvent(request, env) {
  if (!(await underLimit(env, "ev:" + clientIp(request), 40, 600))) return ok({ counted: false });
  let body = {};
  try { body = JSON.parse(await request.text()); } catch { /* ignore */ }
  const ev = String(body.ev || "");
  if (!STAT_EVENTS.has(ev)) return bad(400, "Unknown event.");
  await statAdd(env, ev, body.ref, body.script);
  return ok({ counted: true });
}

/** GET /api/admin/money?days=7 — the Money tab. */
async function handleAdminMoney(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  await ensureMoneySchema(env);
  const days = Math.min(90, Math.max(1, Number(new URL(request.url).searchParams.get("days")) || 7));
  const from = statDay(Date.now() - (days - 1) * 86400e3);
  const q = async (sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];

  const byRef = await q(`SELECT ref, ev, SUM(n) AS n FROM stats_daily WHERE day >= ? GROUP BY ref, ev`, from);
  const byDay = await q(`SELECT day, ev, SUM(n) AS n FROM stats_daily WHERE day >= ? GROUP BY day, ev ORDER BY day`, from);
  const byScript = await q(
    `SELECT d.script AS id, COALESCE(s.title, x.name, d.script) AS title, d.ev, SUM(d.n) AS n
       FROM stats_daily d LEFT JOIN scripts s ON s.id = d.script LEFT JOIN executors x ON x.id = d.script
      WHERE d.day >= ? AND d.script != '' GROUP BY d.script, d.ev`, from).catch(() =>
    q(`SELECT script AS id, script AS title, ev, SUM(n) AS n FROM stats_daily WHERE day >= ? AND script != '' GROUP BY script, ev`, from));

  const pivot = (rows, key) => {
    const out = new Map();
    for (const r of rows) {
      const k = r[key];
      if (!out.has(k)) out.set(k, { [key]: k, ...(r.title ? { title: r.title } : {}) });
      out.get(k)[r.ev] = (out.get(k)[r.ev] || 0) + Number(r.n || 0);
    }
    return [...out.values()];
  };
  const totals = {};
  for (const r of byRef) totals[r.ev] = (totals[r.ev] || 0) + Number(r.n || 0);

  const now = nowSec();
  const one = async (sql, ...b) => (await env.DB.prepare(sql).bind(...b).first()) || {};
  const pass = {
    active: Number((await one(`SELECT COUNT(*) AS n FROM passes WHERE until > ?`, now)).n || 0),
    paid30: Number((await one(`SELECT COALESCE(SUM(amount), 0) AS n FROM pass_payments WHERE at > ? AND kind != 'gift'`, now - 30 * 86400)).n || 0),
    payments30: Number((await one(`SELECT COUNT(*) AS n FROM pass_payments WHERE at > ? AND kind != 'gift'`, now - 30 * 86400)).n || 0),
    // Paid, but no pass code came with it: the owner makes them one.
    unmatched: await q(
      `SELECT p.email, MAX(p.at) AS at, SUM(p.amount) AS amount FROM pass_payments p
        WHERE p.code = '' AND p.kind != 'gift' AND NOT EXISTS (SELECT 1 FROM pass_codes c WHERE c.email = p.email)
        GROUP BY p.email ORDER BY at DESC LIMIT 20`),
    recent: await q(`SELECT email, name, until FROM passes ORDER BY until DESC LIMIT 20`),
    configured: Boolean(env.KOFI_TOKEN),
    ...(await passSettings(env)),
  };
  return ok({ data: { days, from, totals, refs: pivot(byRef, "ref"), daily: pivot(byDay, "day"), scripts: pivot(byScript, "id"), pass } });
}

/* ═══════════════════════════════════════════════ the ad-free pass (Ko-fi) ══ */
//
// $1.99 a month on Ko-fi (was $2.99 on 31 Dec 2026; $1.99 from 1 Jan 2027). With a live pass: no ads, no
// sponsor tabs, and no unlock steps — scripts, executors and Get Key open
// straight away.
//
// How a payment becomes a pass, without anyone typing an email into this site:
//   1. /pass gives this browser a code (LUCRIT-PASS-XXXX-XXXX).
//   2. They paste it into the message box on Ko-fi and pay.
//   3. Ko-fi calls /api/kofi; the code in the message is matched, and the
//      browser that asked for it gets its pass on its next check.
// The code keeps working while the pass is live, so it turns the pass on in
// any other browser too. Ko-fi renewals extend the pass by the email Ko-fi
// sends. Paid without a code: it shows in the Money tab and the owner makes one.
//
// Set up (owner): KOFI_TOKEN in Cloudflare (Ko-fi → Settings → API →
// Webhooks → the verification token), webhook address
// https://lucritscripts.site/api/kofi, and the Ko-fi page link in the Money tab.

const PASS_COOKIE = "lucrit_pass";
const PASS_HINT = "lp";        // readable by the page: "skip the ads" (the server checks the real one)
const PASS_CLAIM = "lucrit_pclaim";
const PASS_DAYS = 31;
const PASS_GRACE_DAYS = 3;
const PASS_SETTINGS_KEY = "settings:pass";
const PASS_CODE_RE = /LUCRIT-PASS-([A-HJ-NP-Z2-9]{4})-([A-HJ-NP-Z2-9]{4})/i;

async function passSettings(env) {
  const s = (await cacheGet(env, PASS_SETTINGS_KEY)) || {};
  const kofiUrl = /^https:\/\/ko-fi\.com\/[A-Za-z0-9_]{2,60}\/?(\?[\w=&-]*)?$/.test(s.kofiUrl || "") ? s.kofiUrl : "";
  // The membership tab of the page: the Join button is right there.
  const joinUrl = kofiUrl ? kofiUrl.replace(/^(https:\/\/ko-fi\.com\/[A-Za-z0-9_]+).*/, "$1") + "/tiers" : "";
  return { kofiUrl, joinUrl, price: "$1.99", per: "month", min: Number(s.min) > 0 ? Number(s.min) : 1.99 };
}
const PASS_EMAIL_RE = /^[^@\s]{1,100}@[^@\s]{1,100}\.[a-z]{2,}$/i;

function passCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const r = new Uint32Array(8);
  crypto.getRandomValues(r);
  const pick = (i) => chars[r[i] % chars.length];
  return `LUCRIT-PASS-${pick(0)}${pick(1)}${pick(2)}${pick(3)}-${pick(4)}${pick(5)}${pick(6)}${pick(7)}`;
}
const hintCookie = (seconds) => `${PASS_HINT}=1; Path=/; Secure; SameSite=Lax; Max-Age=${Math.max(0, seconds)}`;

/** The pass this request carries, or null. */
async function passOf(request, env) {
  const token = readCookie(request, PASS_COOKIE);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  try {
    await ensureMoneySchema(env);
    const row = await env.DB.prepare(
      `SELECT p.email, p.until FROM pass_tokens t JOIN passes p ON p.email = t.email WHERE t.token_hash = ?`
    ).bind(await sha256Hex("pass:" + token)).first();
    return row && row.until > nowSec() ? row : null;
  } catch { return null; }
}

/** Staff or a live pass: every script, executor and key opens without the steps. */
async function openBypass(request, env) {
  return (await staffBypass(request, env)) || Boolean(await passOf(request, env));
}

async function mintPass(env, email) {
  const token = randomHex(32);
  await env.DB.prepare(`INSERT INTO pass_tokens (token_hash, email, at) VALUES (?, ?, ?)`)
    .bind(await sha256Hex("pass:" + token), email, nowSec()).run();
  return token;
}
function passHeaders(token, until) {
  const h = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  const left = Math.max(0, until - nowSec());
  h.append("Set-Cookie", cookieHeader(token, Math.max(left, 400 * 86400), PASS_COOKIE));
  h.append("Set-Cookie", hintCookie(left));
  return h;
}
const maskEmail = (e) => String(e || "").replace(/^(.)[^@]*(@.).*?(\.[a-z]+)?$/i, (_, a, b, c) => `${a}•••${b}•••${c || ""}`);

/** GET /api/pass — is this browser's pass on? Also finishes a claim Ko-fi has paid for. */
async function handlePassGet(request, env) {
  await ensureMoneySchema(env);
  const settings = await passSettings(env);
  const live = await passOf(request, env);
  if (live) return json(200, { ok: true, data: { active: true, until: live.until, email: maskEmail(live.email), ...settings } }, { "Set-Cookie": hintCookie(live.until - nowSec()) });

  const secret = readCookie(request, PASS_CLAIM);
  let code = "", paid = false, watch = "";
  if (secret && /^[a-f0-9]{48}$/.test(secret)) {
    const claim = await env.DB.prepare(`SELECT code, email, want_email FROM pass_codes WHERE secret_hash = ?`).bind(await sha256Hex("claim:" + secret)).first();
    if (claim) {
      code = claim.code;
      watch = maskEmail(claim.want_email);
      const p = claim.email ? await env.DB.prepare(`SELECT email, until FROM passes WHERE email = ?`).bind(claim.email).first() : null;
      if (p && p.until > nowSec()) {
        paid = true;
        const token = await mintPass(env, p.email);
        const h = passHeaders(token, p.until);
        h.append("Set-Cookie", cookieHeader("", 0, PASS_CLAIM));
        return new Response(JSON.stringify({ ok: true, data: { active: true, until: p.until, email: maskEmail(p.email), code, ...settings } }), { status: 200, headers: h });
      }
    }
  }
  // An expired pass leaves the hint behind; clear it so the ads come back.
  return json(200, { ok: true, data: { active: false, code, watch, paid, configured: Boolean(env.KOFI_TOKEN), ...settings } },
    readCookie(request, PASS_HINT) ? { "Set-Cookie": hintCookie(0) } : {});
}

/**
 * POST /api/pass/claim {email} — this browser's code, waiting for a Ko-fi
 * payment from `email` (the one they'll pay with). Sending it again with a
 * different email changes the email and keeps the code.
 */
async function handlePassClaim(request, env) {
  if (!(await underLimit(env, "passclaim:" + clientIp(request), 12, 3600))) return bad(429, "Too many tries from this connection. Try again later.");
  await ensureMoneySchema(env);
  const body = await request.json().catch(() => ({}));
  const email = String(body.email || "").trim().toLowerCase();
  if (!PASS_EMAIL_RE.test(email) || email.length > 200) return bad(400, "Type the email you'll pay with on Ko-fi (your PayPal or Ko-fi email).");
  const old = readCookie(request, PASS_CLAIM);
  if (old && /^[a-f0-9]{48}$/.test(old)) {
    const hash = await sha256Hex("claim:" + old);
    const row = await env.DB.prepare(`SELECT code, email FROM pass_codes WHERE secret_hash = ?`).bind(hash).first();
    if (row) {
      if (!row.email) await env.DB.prepare(`UPDATE pass_codes SET want_email = ?, at = ? WHERE secret_hash = ?`).bind(email, nowSec(), hash).run();
      return ok({ data: { code: row.code, watch: maskEmail(email) } });
    }
  }
  const code = passCode(), secret = randomHex(24);
  await env.DB.prepare(`INSERT INTO pass_codes (code, email, secret_hash, at, want_email) VALUES (?, '', ?, ?, ?)`)
    .bind(code, await sha256Hex("claim:" + secret), nowSec(), email).run();
  await statAdd(env, "pass_claim", readCookie(request, "lref"));
  return json(200, { ok: true, data: { code, watch: maskEmail(email) } }, { "Set-Cookie": cookieHeader(secret, 30 * 86400, PASS_CLAIM) });
}

/** POST /api/pass/redeem {code} — turn on a paid pass in this browser with its code. */
async function handlePassRedeem(request, env) {
  if (!(await underLimit(env, "passredeem:" + clientIp(request), 10, 3600))) return bad(429, "Too many tries. Wait an hour and try again.");
  await ensureMoneySchema(env);
  const { code } = await request.json().catch(() => ({}));
  const m = PASS_CODE_RE.exec(String(code || "").trim());
  if (!m) return bad(400, "That isn't a pass code. It looks like LUCRIT-PASS-XXXX-XXXX.");
  const row = await env.DB.prepare(
    `SELECT c.email, p.until FROM pass_codes c JOIN passes p ON p.email = c.email WHERE c.code = ? AND c.email != ''`
  ).bind(`LUCRIT-PASS-${m[1].toUpperCase()}-${m[2].toUpperCase()}`).first();
  if (!row) return bad(404, "No paid pass has that code yet. If you just paid, give it a minute.");
  if (row.until <= nowSec()) return bad(410, "That pass has run out. Renew it on Ko-fi and it turns back on.");
  const token = await mintPass(env, row.email);
  await statAdd(env, "pass_redeem", readCookie(request, "lref"));
  return new Response(JSON.stringify({ ok: true, data: { active: true, until: row.until, email: maskEmail(row.email) } }), { status: 200, headers: passHeaders(token, row.until) });
}

/** POST /api/pass/off — sign this browser out of its pass. */
async function handlePassOff(request, env) {
  const token = readCookie(request, PASS_COOKIE);
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    await ensureMoneySchema(env);
    await env.DB.prepare(`DELETE FROM pass_tokens WHERE token_hash = ?`).bind(await sha256Hex("pass:" + token)).run();
  }
  const h = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  h.append("Set-Cookie", cookieHeader("", 0, PASS_COOKIE));
  h.append("Set-Cookie", hintCookie(0));
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: h });
}

/** Adds a month (or `days`) to the pass for `email`, from today or from when it runs out, whichever is later. */
async function extendPass(env, email, name, days) {
  const now = nowSec();
  const row = await env.DB.prepare(`SELECT until FROM passes WHERE email = ?`).bind(email).first();
  const from = Math.max(now, row?.until ? row.until - PASS_GRACE_DAYS * 86400 : 0);
  const until = from + (days + PASS_GRACE_DAYS) * 86400;
  await env.DB.prepare(
    `INSERT INTO passes (email, name, until, at) VALUES (?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET until = excluded.until, name = CASE WHEN excluded.name != '' THEN excluded.name ELSE passes.name END`
  ).bind(email, String(name || "").slice(0, 60), until, now).run();
  return until;
}

/**
 * POST /api/kofi — Ko-fi's webhook. Ko-fi sends a form with one field, `data`,
 * holding JSON. The verification token proves it is Ko-fi; without the token
 * set, nothing is accepted. Ko-fi wants a 200 back or it retries.
 */
async function handleKofi(request, env) {
  if (!env.KOFI_TOKEN) return bad(503, "Ko-fi isn't set up.");
  let data = {};
  try {
    const form = await request.formData();
    data = JSON.parse(String(form.get("data") || "{}"));
  } catch { return bad(400, "Expected Ko-fi's form."); }
  if (!sameSecret(String(data.verification_token || ""), String(env.KOFI_TOKEN))) return bad(401, "Wrong verification token.");
  await ensureMoneySchema(env);

  const id = String(data.kofi_transaction_id || data.message_id || "").slice(0, 80);
  const email = String(data.email || "").trim().toLowerCase().slice(0, 200);
  if (!id || !email) return ok({ ignored: "no transaction or email" });
  if (await env.DB.prepare(`SELECT 1 AS x FROM pass_payments WHERE id = ?`).bind(id).first()) return ok({ duplicate: true });

  const amount = Number.parseFloat(data.amount) || 0;
  const { min } = await passSettings(env);
  const kind = data.is_subscription_payment || data.type === "Subscription" ? "membership" : String(data.type || "payment").toLowerCase().slice(0, 20);
  const m = PASS_CODE_RE.exec(String(data.message || ""));
  const code = m ? `LUCRIT-PASS-${m[1].toUpperCase()}-${m[2].toUpperCase()}` : "";

  await env.DB.prepare(`INSERT INTO pass_payments (id, email, amount, currency, kind, code, at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, email, amount, String(data.currency || "").slice(0, 8), kind, code, nowSec()).run();
  // Less than the price (a small tip): thanked, recorded, no pass.
  if (amount + 0.001 < min) return ok({ pass: false });

  await extendPass(env, email, data.from_name, PASS_DAYS);
  if (code) await env.DB.prepare(`UPDATE pass_codes SET email = ? WHERE code = ? AND (email = '' OR email = ?)`).bind(email, code, email).run();
  // No message box on Ko-fi's membership checkout: the browsers waiting for a
  // payment from this email (the newest three, from the last 3 days) get it.
  await env.DB.prepare(
    `UPDATE pass_codes SET email = ? WHERE code IN (
       SELECT code FROM pass_codes WHERE email = '' AND want_email = ? AND at > ? ORDER BY at DESC LIMIT 3)`
  ).bind(email, email, nowSec() - 3 * 86400).run();
  await statAdd(env, "pass_paid", "kofi");
  return ok({ pass: true });
}

/** POST /api/admin/pass {email, days?} — make a code for a buyer (paid without one), or give a pass. */
async function handleAdminPass(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  await ensureMoneySchema(env);
  const body = await request.json().catch(() => ({}));
  if (body.kofiUrl !== undefined) {
    const url = String(body.kofiUrl || "").trim();
    if (url && !/^https:\/\/ko-fi\.com\/[A-Za-z0-9_]{2,60}\/?(\?[\w=&-]*)?$/.test(url)) return bad(400, "Paste your Ko-fi page link, like https://ko-fi.com/lucritscripts");
    await cachePut(env, PASS_SETTINGS_KEY, { ...((await cacheGet(env, PASS_SETTINGS_KEY)) || {}), kofiUrl: url }, 3650 * 86400);
    return ok({ data: await passSettings(env) });
  }
  const email = String(body.email || "").trim().toLowerCase();
  if (!/^[^@\s]{1,100}@[^@\s]{1,100}\.[a-z]{2,}$/i.test(email)) return bad(400, "Type the buyer's Ko-fi email.");
  const days = Math.min(366, Math.max(0, Math.floor(Number(body.days) || 0)));
  let until = (await env.DB.prepare(`SELECT until FROM passes WHERE email = ?`).bind(email).first())?.until || 0;
  if (days) {
    until = await extendPass(env, email, "", days);
    await env.DB.prepare(`INSERT INTO pass_payments (id, email, amount, currency, kind, code, at) VALUES (?, ?, 0, '', 'gift', '', ?)`)
      .bind("gift_" + randomHex(8), email, nowSec()).run();
  }
  if (until <= nowSec()) return bad(400, "That email has no live pass. Give it some days, or wait for the Ko-fi payment.");
  const code = passCode();
  await env.DB.prepare(`INSERT INTO pass_codes (code, email, secret_hash, at) VALUES (?, ?, '', ?)`).bind(code, email, nowSec()).run();
  return ok({ data: { code, email, until } });
}

/** /pass — buy or turn on the pass. Its own small page, strict CSP, no ads. Three steps (Jan 2027: "more straightforward, with links"). */
function handlePassPage(env) {
  const invite = discordInvite(env);
  const discord = /^https:\/\/(discord\.gg|discord\.com\/invite)\/[\w-]+$/.test(invite) ? invite : "";
  const help = discord ? `<a href="${attr(discord)}" target="_blank" rel="noopener noreferrer">Ask in the Discord</a>` : "Ask in the Discord";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lucrit Pass · No ads, no steps · Lucrit Scripts</title>
<meta name="description" content="Lucrit Pass: every script, executor and key without ads or sponsor steps, for $1.99 a month.">
<link rel="canonical" href="https://lucritscripts.site/pass"><link rel="icon" href="/favicon.ico">
<link rel="stylesheet" href="/assets/css/pass.css"></head><body><main class="pass" data-pass>
<nav class="pass__nav"><a href="/">← Back to Lucrit Scripts</a></nav>
<header class="pass__head">
  <h1>Lucrit Pass</h1>
  <p class="pass__price">$1.99 <small>a month · cancel any time</small></p>
  <ul class="pass__perks"><li>No ads or pop-ups</li><li>No unlock steps</li><li>Keys in one press</li></ul>
</header>
<section class="pass__box" data-state aria-live="polite"><p>Loading…</p></section>
<section class="pass__help">
  <h2>Help</h2>
  <details><summary>I paid, but my pass isn't on</summary>
    <p>Give it a minute, then refresh this page. Ko-fi has to tell us first.</p>
    <p>Still off? Your Ko-fi email has to match the email in step 1. Press <b>Change email</b> in step 1, type the email on your Ko-fi receipt, and wait a moment. Still stuck? ${help} and send a picture of your Ko-fi receipt.</p></details>
  <details data-havebox><summary>Turn it on on my phone or another browser</summary>
    <p>Type the code from step 1 (it's also on this page in the browser you paid from).</p>
    <form data-redeem><input name="code" placeholder="LUCRIT-PASS-XXXX-XXXX" autocomplete="off" required maxlength="40" aria-label="Pass code"><button type="submit">Turn on</button></form><p data-redeemmsg></p></details>
  <details><summary>How do I cancel?</summary>
    <p>With a Ko-fi account: open <a href="https://ko-fi.com/account/" target="_blank" rel="noopener noreferrer">Ko-fi → Account</a>, find <b>Subscriptions</b>, press the <b>⋯</b> next to Lucrit Scripts and pick <b>Don't Renew</b>.</p>
    <p>Paid with PayPal and no Ko-fi account: open <a href="https://www.paypal.com/myaccount/autopay/" target="_blank" rel="noopener noreferrer">PayPal → Automatic payments</a>, pick <b>Ko-fi</b> and cancel it.</p>
    <p>Your pass keeps working until the end of the month you paid for.</p></details>
  <details><summary>What is my email used for?</summary>
    <p>Only to match your Ko-fi payment to this browser. It isn't shown to anyone and you won't get emails from us.</p></details>
</section>
</main><script type="module" src="/assets/js/passpage.js"></script></body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, must-revalidate",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    },
  });
}

/**
 * /tt (also /links, /tiktok) — one page with every place to go, for TikTok,
 * where a bio link isn't clickable until 1,000 followers (Jan 2027: "make a
 * way the people on TikTok can go to our YT and website"). Short enough to
 * type from a bio. Visitors are tagged as TikTok (`lref`) so the Money tab
 * credits later visits and unlocks to it. Links come from the same settings
 * as the unlock steps: the channel, its newest video, the Discord invite.
 */
async function handleLinksPage(env, url) {
  const t = await socialTasks(env).catch(() => ({ youtubeChannel: DEFAULT_YT_CHANNEL, youtubeVideo: "", discord: discordInvite(env) }));
  const src = url.pathname.replace(/\W/g, "") === "links" ? (/^[a-z]{2,12}$/.test(url.searchParams.get("ref") || "") ? url.searchParams.get("ref") : "links") : "tiktok";
  const sub = t.youtubeChannel ? t.youtubeChannel + (t.youtubeChannel.includes("?") ? "&" : "?") + "sub_confirmation=1" : "";
  const discord = /^https:\/\/(discord\.gg|discord\.com\/invite)\/[\w-]+$/.test(t.discord || "") ? t.discord : "";
  const out = (href, cls, icon, title, note) => href ? `<a class="lk ${cls}" href="${attr(href)}"${href.startsWith("/") ? "" : ' target="_blank" rel="noopener noreferrer"'}>
    <span class="lk__icon" aria-hidden="true">${icon}</span><span class="lk__text"><b>${title}</b><small>${note}</small></span><span class="lk__go" aria-hidden="true">›</span></a>` : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lucrit Scripts · Links</title>
<meta name="description" content="Free keyless Roblox scripts, the Lucrit Scripts YouTube channel and Discord, all in one place.">
<link rel="canonical" href="https://lucritscripts.site/links"><link rel="icon" href="/favicon.ico">
<meta property="og:title" content="Lucrit Scripts"><meta property="og:image" content="https://lucritscripts.site/assets/img/icon-512.png">
<link rel="stylesheet" href="/assets/css/links.css"></head><body><main class="links">
<img class="links__logo" src="/assets/img/icon-192.png" width="96" height="96" alt="">
<h1>Lucrit Scripts</h1>
<p class="links__lead">Free Roblox scripts and showcases 🔥</p>
<nav class="links__list">
${out(`/?ref=${src}`, "lk--site", "🎮", "Get free scripts", "lucritscripts.site · Blox Fruits and more")}
${out(sub, "lk--yt", "▶", "YouTube: Lucrit Scripts", "Full showcases and how-tos · subscribe")}
${out(t.youtubeVideo, "lk--video", "🎬", "Watch the newest video", "The latest script showcase")}
${out(discord, "lk--discord", "💬", "Join the Discord", "New scripts first, help and giveaways")}
${out(`/pass?ref=${src}`, "lk--pass", "⭐", "Lucrit Pass · $1.99/mo", "No ads and no unlock steps")}
</nav>
<p class="links__small">lucritscripts.site</p>
</main></body></html>`;
  const h = new Headers({
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, must-revalidate",
    "Content-Security-Policy": "default-src 'self'; script-src 'none'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  h.append("Set-Cookie", `lref=${src}; Path=/; Secure; SameSite=Lax; Max-Age=${30 * 86400}`);
  return new Response(html, { status: 200, headers: h });
}

/* ───────────────────────────────────────────── search engines (Oct 2026) ── */

const attr = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;")
  .replace(/</g, "&lt;").replace(/>/g, "&gt;");
const siteOf = (env) => String(env.SITE_URL || "https://lucritscripts.site").replace(/\/+$/, "");

/** Pages that are yours alone or mid-flow: never in search results. */
const NOINDEX = [/^\/admin\/?$/, /^\/dashboard(\/|$)/, /^\/unlock\//];

/**
 * Every app route is served the same index.html, so without this a search
 * engine sees one page a thousand times — the homepage's title, and a
 * canonical tag saying "I am the homepage". The shell is small (~4 KB), so
 * it's rewritten as text: its own canonical URL on every route, and on a
 * script or creator page that page's own title, description and image, read
 * from D1. The browser still sets the title itself once the app runs.
 */
/**
 * Ads on public pages (18 Oct 2026). The owner chose Monetag's Multitag (one
 * script for popunder, in-page push, vignette and push ads) for maximum pay.
 * Multitag fetches from domains that keep changing, so a fixed host list in the
 * CSP blocks it. index.html ships the STRICT policy (the fail-safe), and the
 * shell is relaxed here — scripts, connections and frames from any https
 * host — only on public pages. /admin, /dashboard and /unlock keep the strict
 * policy, and main.js reloads into them (dropping any ad script) rather than
 * opening them in place. 'unsafe-inline' and 'unsafe-eval' stay out of
 * script-src either way.
 */
/**
 * Social steps before LootLabs / Linkvertise (28 Dec 2026): "make it so the
 * person has to join the Discord, subscribe, and like a video before it goes
 * to Linkvertise or LootLabs". The owner sets the YouTube channel and video in
 * /admin → Unlock tasks; the Discord invite is DISCORD_INVITE as everywhere
 * else. Kept in the cache table under one key with a ten-year life (it is a
 * setting, not a cache entry). A task with no link is simply not shown.
 *
 * These can't be verified — YouTube doesn't tell a website who subscribed or
 * liked — so the page asks for them; it doesn't check them.
 */
const SOCIAL_KEY = "cfg:social";
const TEN_YEARS = 10 * 365 * 86400;
function youtubeUrl(v, kind) {
  let u;
  try { u = new URL(String(v || "").trim()); } catch { return ""; }
  if (u.protocol !== "https:") return "";
  const host = u.hostname.replace(/^(www|m)\./, "");
  if (host === "youtu.be") return kind === "video" && /^\/[\w-]{6,}$/.test(u.pathname) ? `https://youtu.be${u.pathname}` : "";
  if (host !== "youtube.com") return "";
  if (kind === "video") {
    const id = u.searchParams.get("v") || (u.pathname.match(/^\/(?:shorts|live)\/([\w-]{6,})/) || [])[1];
    return id && /^[\w-]{6,}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : "";
  }
  const m = u.pathname.match(/^\/(@[\w.-]{2,}|channel\/[\w-]{10,}|c\/[\w.-]{2,}|user\/[\w.-]{2,})\/?$/);
  return m ? `https://www.youtube.com/${m[1]}` : "";
}
// The Lucrit Scripts channel (the owner's, signed in on their Chrome). Used
// when no other channel is set, so Subscribe and Like always show.
const DEFAULT_YT_CHANNEL = "https://www.youtube.com/@LucritScripts";
const DEFAULT_YT_CHANNEL_ID = "UC95F5VA_tCwKr4PXAreG-NQ";

/**
 * The channel's newest upload (Shorts don't count), from YouTube's public
 * feed, looked up every 5 minutes and at once when the Studio publishes,
 * so "Like this video" always points at the latest one without anyone
 * updating a link. If YouTube doesn't answer, the last one stays up.
 */
async function latestVideo(env, channelId) {
  if (!channelId) return "";
  const key = "ytlatest:" + channelId;
  const hit = await cacheGet(env, key);
  if (hit && typeof hit.v === "string") return hit.v;
  let v = "";
  try {
    const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`,
      { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const entries = (await res.text()).split("<entry>").slice(1);
      const long = entries.find((e) => !/href="https:\/\/www\.youtube\.com\/shorts\//.test(e)) || entries[0] || "";
      const id = (long.match(/<yt:videoId>([\w-]{6,})<\/yt:videoId>/) || [])[1];
      if (id) v = `https://www.youtube.com/watch?v=${id}`;
    }
  } catch { /* keep "" */ }
  if (v) await cachePut(env, key + ":last", { v }, 10 * 365 * 86400);
  else v = (await cacheGet(env, key + ":last"))?.v
    || (channelId === DEFAULT_YT_CHANNEL_ID ? "https://www.youtube.com/watch?v=D3Td8UjaBeg" : "");   // never lose the watch step
  await cachePut(env, key, { v }, 300);
  return v;
}

async function socialTasks(env) {
  const saved = (await cacheGet(env, SOCIAL_KEY)) || {};
  const youtubeChannel = youtubeUrl(saved.youtubeChannel, "channel") || DEFAULT_YT_CHANNEL;
  const channelId = (youtubeChannel.match(/\/channel\/(UC[\w-]{20,})/) || [])[1]
    || (youtubeChannel === DEFAULT_YT_CHANNEL ? DEFAULT_YT_CHANNEL_ID : "");
  const pinned = youtubeUrl(saved.youtubeVideo, "video");
  const youtubeVideo = pinned || await latestVideo(env, channelId);
  return {
    discord: discordInvite(env) || "",
    youtubeChannel,
    youtubeVideo,
    videoAuto: !pinned,
    on: saved.on !== false,
  };
}
async function handleAdminSocialGet(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  return ok({ data: await socialTasks(env) });
}
async function handleAdminSocialSet(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  const body = await request.json().catch(() => ({}));
  const chRaw = String(body.youtubeChannel || "").trim(), vRaw = String(body.youtubeVideo || "").trim();
  const youtubeChannel = youtubeUrl(chRaw, "channel"), youtubeVideo = youtubeUrl(vRaw, "video");
  if (chRaw && !youtubeChannel) return bad(400, "That channel link doesn't look like a YouTube channel (youtube.com/@name).");
  if (vRaw && !youtubeVideo) return bad(400, "That video link doesn't look like a YouTube video (youtube.com/watch?v=… or youtu.be/…).");
  const on = body.on !== false;
  await cachePut(env, SOCIAL_KEY, { youtubeChannel, youtubeVideo, on }, TEN_YEARS);
  await adminLog(env, "Unlock tasks updated", "", `${on ? "on" : "off"} · ${youtubeChannel || "no channel"} · ${youtubeVideo || "no video"}`);
  return ok({ data: await socialTasks(env) });
}

const STRICT_PATHS = /^\/(admin|dashboard|unlock)(\/|$)/;
function adsCsp(html, path) {
  if (STRICT_PATHS.test(path)) return html;
  return html
    .replace(/(\bscript-src 'self')[^;]*;/, "$1 https:;")
    .replace(/(\bconnect-src 'self')[^;]*;/, "$1 https: wss:;")
    .replace(/\bframe-src [^;]*;/, "frame-src https:;");
}

/**
 * POST /api/csp { d: directive, h: host } — the page reports what the CSP
 * blocked, so a broken ad format shows up as data instead of silence. Only
 * counts are kept (per directive + host, a week), never URLs or visitors.
 * GET /api/admin/csp — staff read-out.
 */
async function handleCspReport(request, env) {
  const body = await request.json().catch(() => ({}));
  const d = String(body.d || "").replace(/[^a-z-]/g, "").slice(0, 30);
  const h = String(body.h || "").toLowerCase().replace(/[^a-z0-9.:'-]/g, "").slice(0, 80);
  if (!d || !h) return ok({ saved: false });
  if (!(await underLimit(env, "csp:" + clientIp(request), 20, 3600))) return ok({ saved: false });
  const key = `cspv:${d}:${h}`;
  const had = await cacheGet(env, key);
  await cachePut(env, key, { d, h, n: (had?.n || 0) + 1, last: Date.now() }, 7 * 86400);
  return ok({ saved: true });
}

async function handleAdminCsp(request, env) {
  const admin = await requireAdmin(request, env);
  if (admin instanceof Response) return admin;
  const { results } = await env.DB.prepare(
    `SELECT v FROM cache WHERE k LIKE 'cspv:%' AND expires > ? ORDER BY expires DESC LIMIT 200`).bind(nowSec()).all();
  const rows = (results || []).map((r) => { try { return JSON.parse(r.v); } catch { return null; } }).filter(Boolean);
  rows.sort((a, b) => b.n - a.n);
  return ok({ data: rows });
}

/**
 * How a script page looks in Google (18 Oct 2026). The owner pointed at
 * ScriptBlox and cheater.fun results: "Steal An Egg Script for Roblox: CRZHub
 * keyless", a description that says what it is, where and when it was
 * uploaded and whether it works, a breadcrumb ("scriptblox.com › Steal An
 * Egg") and a date. So:
 *   title        "<Game> Script for Roblox: <Title> (Keyless)"
 *   description  "<Title> is a keyless <Game> script for Roblox, uploaded to
 *                 Lucrit Script on <date> by @<author>. Working ✓ … <desc>"
 *   JSON-LD      WebPage (datePublished — Google's date line) with the
 *                script as SoftwareSourceCode (Luau), and a BreadcrumbList
 *                Lucrit Script › <Game>.
 * Everything here is visible on the page anyway; the code is never included.
 */
function scriptSearchLook(row, canon, site) {
  const clip = (t, n) => (t.length > n ? t.slice(0, n - 1).replace(/\s+\S*$/, "") + "…" : t);
  const title = String(row.title || "Script").trim();
  const game = String(row.game || "").trim();
  const keyless = Number(row.keyless) === 1;
  let labels = [];
  try { labels = JSON.parse(row.labels || "[]"); } catch { labels = []; }
  const when = new Date(row.created_at || Date.now());
  const ok = !isNaN(when);
  const day = ok ? when.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "";
  const status = labels.includes("patched") ? "Patched — may not work right now."
    : labels.includes("working") || Number(row.verified) === 1 ? "Working ✓ — checked by Lucrit staff."
    : "";
  const desc = String(row.descr || "").replace(/\s+/g, " ").trim();
  const lead = `${title} is a ${keyless ? "keyless " : ""}${game ? game + " " : ""}script for Roblox, uploaded to Lucrit Script${day ? " on " + day : ""} by @${row.author}.`;
  const pageTitle = clip(`${game ? game + " Script for Roblox: " : "Roblox Script: "}${title}${keyless ? " (Keyless)" : ""}`, 70);
  const description = clip([lead, status, desc].filter(Boolean).join(" "), 160);
  const iso = ok ? when.toISOString() : undefined;
  const graph = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage", "@id": canon + "#page", url: canon, name: pageTitle, description,
        datePublished: iso, dateModified: iso, inLanguage: "en",
        isPartOf: { "@id": site + "/#website" },
        breadcrumb: { "@id": canon + "#crumbs" },
        mainEntity: {
          "@type": "SoftwareSourceCode", name: title, description: clip(desc || lead, 300),
          programmingLanguage: "Luau", runtimePlatform: "Roblox",
          author: { "@type": "Person", name: "@" + row.author, url: `${site}/creators/${encodeURIComponent(row.author)}` },
          datePublished: iso, keywords: [game, "Roblox script", keyless ? "keyless" : ""].filter(Boolean).join(", "),
        },
      },
      {
        "@type": "BreadcrumbList", "@id": canon + "#crumbs",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Lucrit Script", item: site + "/" },
          { "@type": "ListItem", position: 2, name: game || title, item: canon },
        ],
      },
    ],
  };
  // A data block inside <script>: user text must not be able to close it.
  const ld = JSON.stringify(graph).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return { title: pageTitle, description, published: iso, ld };
}

async function seoShell(response, url, env) {
  const type = response.headers.get("Content-Type") || "";
  if (!response.ok || !type.includes("text/html")) return response;
  let html = await response.text();
  const site = siteOf(env);
  const path = url.pathname === "/" ? "/" : url.pathname.replace(/\/+$/, "");
  html = adsCsp(html, path);
  const canon = site + path;
  const set = (re, value) => { html = html.replace(re, value); };

  set(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${attr(canon)}">`);
  set(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${attr(canon)}">`);

  let meta = null, ld = null;
  try {
    const sm = path.match(/^\/creations\/([^/]+)\/([^/]+)$/);
    const cm = path.match(/^\/creators\/([^/]+)$/);
    if (sm) {
      const id = "s_" + decodeURIComponent(sm[2]).replace(/^s_/, "");
      const row = await env.DB.prepare(
        `SELECT s.id, s.title, s.game, s.descr, ${"CASE WHEN s.thumbnail LIKE 'data:%' THEN 'thumb:' || length(s.thumbnail) || ':' || substr(s.thumbnail, -40) ELSE s.thumbnail END"} AS thumbnail,
                s.keyless, s.verified, s.labels, s.created_at, u.username AS author
           FROM scripts s JOIN users u ON u.id = s.author_id
          WHERE s.id = ? AND s.removed = 0 AND u.banned = 0`).bind(id).first();
      if (row) {
        const g = scriptSearchLook(row, canon, site);
        meta = { title: g.title, description: g.description, image: thumbAbsolute(env, row), published: g.published };
        ld = g.ld;
      }
    } else if (cm) {
      const name = decodeURIComponent(cm[1]).slice(0, 40);
      const u = await env.DB.prepare(`SELECT username FROM users WHERE username_lower = ? AND banned = 0`)
        .bind(name.toLowerCase()).first();
      if (u) meta = {
        title: `@${u.username} — Roblox scripts | Lucrit Script`,
        description: `Every Roblox script published by @${u.username} on Lucrit Script.`,
      };
    } else if (/^\/executors(\/|$)/.test(path)) {
      meta = { title: "Roblox Executors — Status & Downloads | Lucrit Script",
        description: "Which Roblox executors are working right now, on PC and mobile — kept up to date on Lucrit Script." };
    }
  } catch { meta = null; }   // a database hiccup must never break the page itself

  if (meta) {
    set(/<title>[^<]*<\/title>/, `<title>${attr(meta.title)}</title>`);
    set(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${attr(meta.description)}">`);
    set(/<meta property="og:title" content="[^"]*">/, `<meta property="og:title" content="${attr(meta.title)}">`);
    set(/<meta property="og:description" content="[^"]*">/, `<meta property="og:description" content="${attr(meta.description)}">`);
    if (meta.image) set(/<meta property="og:image" content="[^"]*">/, `<meta property="og:image" content="${attr(meta.image)}">`);
    if (meta.published) html = html.replace("</head>", `<meta property="article:published_time" content="${attr(meta.published)}">\n</head>`);
  }
  if (ld) html = html.replace("</head>", `<script type="application/ld+json">${ld}</script>\n</head>`);
  if (NOINDEX.some((re) => re.test(path))) html = html.replace("</head>", `<meta name="robots" content="noindex">\n</head>`);

  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  headers.delete("ETag");
  return new Response(html, { status: response.status, headers });
}

/** GET /sitemap.xml — the homepage, the fixed pages, every live script and creator. */
async function handleSitemap(env) {
  const site = siteOf(env);
  const enc = encodeURIComponent;
  const urls = [
    { loc: `${site}/`, pri: "1.0" },
    { loc: `${site}/getkey`, pri: "0.6" },
    { loc: `${site}/pass`, pri: "0.5" },
    { loc: `${site}/executors`, pri: "0.6" },
  ];
  try {
    const { results } = await env.DB.prepare(
      `SELECT s.id, s.created_at, u.username FROM scripts s JOIN users u ON u.id = s.author_id
        WHERE s.removed = 0 AND u.banned = 0 ORDER BY s.created_at DESC LIMIT 45000`).all();
    const creators = new Set();
    for (const r of results || []) {
      urls.push({ loc: `${site}/creations/${enc(r.username)}/${enc(String(r.id).replace(/^s_/, ""))}`,
        mod: String(r.created_at || "").slice(0, 10), pri: "0.8" });
      creators.add(r.username);
    }
    for (const c of creators) urls.push({ loc: `${site}/creators/${enc(c)}`, pri: "0.5" });
  } catch { /* still serve the fixed pages */ }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${
    urls.map((u) => `  <url><loc>${attr(u.loc)}</loc>${u.mod ? `<lastmod>${u.mod}</lastmod>` : ""}<priority>${u.pri}</priority></url>`).join("\n")
  }\n</urlset>\n`;
  return new Response(xml, { headers: {
    "Content-Type": "application/xml; charset=utf-8",
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  } });
}

/** Headers GitHub Pages could never send us. */
function harden(response) {
  const out = new Response(response.body, response);
  out.headers.set("X-Content-Type-Options", "nosniff");
  out.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  out.headers.set("X-Frame-Options", "DENY");
  out.headers.set("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  return out;
}

/**
 * How long a browser may reuse a file without asking.
 *
 * Pages defaults every asset to `max-age=14400` — four hours during which a
 * browser does not contact the server at all. The filenames are not
 * content-hashed, so that default meant a fix to the paywall kept being
 * bypassed by a copy of `pages.js` from before the fix, on the very machines
 * that most needed it. "Hard-reload to see the fix" is not a deployment
 * strategy.
 *
 * Code and markup therefore revalidate every time. That is an ETag round trip
 * per file, answered `304` from the edge — cheap, and it means a deploy is
 * live on the next page load rather than up to four hours later.
 *
 * Images and fonts go the other way — a day, no revalidation. They are the
 * big files, they change about never, and a stale logo is not a security
 * problem. (Pages' own default for them is `max-age=0`, which would mean a
 * conditional request for every icon on every page load.)
 */
function cacheFor(pathname) {
  if (/\.(js|mjs|css|map)$/i.test(pathname)) return "no-cache, must-revalidate";
  if (/\.(png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf)$/i.test(pathname))
    return "public, max-age=86400";
  // Markup, data, and extensionless routes: always ask.
  return "no-cache, must-revalidate";
}

/**
 * Which requests carry a queue drain along with them.
 *
 * The listing and config endpoints, because every visitor hits one and neither
 * does anything expensive. Deliberately NOT the publish, unlock or code
 * routes — those have their own Discord and database work to get through on a
 * 10ms budget, and a retry riding along would compete with it.
 */
const DRAIN_ON = /^\/api\/(scripts|config|discord)\/?$/;

export default {
  // `ctx` is here for waitUntil: the Discord announcement must not make a
  // publisher wait on Discord, and must not fail their publish if it fails.
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      // These are routes the app draws, not files on disk. Without this, a
      // direct visit or a refresh at one of them is a 404 from the asset
      // server before any JavaScript gets a chance to run — which is what
      // "give every script its own page" actually costs on static hosting.
      // Ask for "/" rather than "/index.html": Pages canonicalises the latter
      // with a 308 back to "/", which the browser follows — so /admin bounced
      // to the home page before any script ran.
      if (url.pathname === "/sitemap.xml") return handleSitemap(env);
      if (url.pathname === "/adframe") return handleAdFrame(url);
      if (/^\/privacy\/?$/.test(url.pathname)) return harden(handlePrivacy());
      if (/^\/terms\/?$/.test(url.pathname)) return harden(handleTerms());
      if (/^\/pass\/?$/.test(url.pathname)) return harden(handlePassPage(env));
      if (/^\/(tt|links|tiktok)\/?$/i.test(url.pathname)) return harden(await handleLinksPage(env, url));
      // Google Search Console ownership file (31 Dec 2026). Served here, not as a
      // file, because Pages redirects *.html to the address without it.
      if (url.pathname === "/googlef09edfb9d16c6ac5.html")
        return new Response("google-site-verification: googlef09edfb9d16c6ac5.html", { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
      const spa = APP_ROUTES.some((re) => re.test(url.pathname));
      let raw = await env.ASSETS.fetch(spa ? new Request(new URL("/", url), request) : request);
      if (spa || url.pathname === "/" || url.pathname === "/index.html") raw = await seoShell(raw, url, env);
      // A missing file under a real extension (an icon, a script) comes back
      // from Pages as index.html with a 200. Cached as an image for a day, that
      // is how /favicon.ico ended up being a web page in Google's eyes. Say 404.
      else if (/\.(ico|png|jpe?g|gif|webp|svg|js|mjs|css|json|xml|txt|webmanifest|woff2?)$/i.test(url.pathname)
               && (raw.headers.get("Content-Type") || "").includes("text/html")) {
        raw = new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
      }
      const asset = harden(raw);
      const cache = cacheFor(url.pathname);
      if (cache) asset.headers.set("Cache-Control", cache);
      return asset;
    }

    const key = `${request.method.padEnd(4)} ${url.pathname}`.replace(/\s+/, " ");
    let handler =
      ROUTES[`${request.method} ${url.pathname}`] ||
      ROUTES[`${request.method}  ${url.pathname}`] ||
      ROUTES[key];
    let params = {};

    if (!handler) {
      for (const [method, pattern, fn] of PATTERNS) {
        const m = url.pathname.match(pattern);
        if (m && method === request.method) { handler = fn; params = { id: m[1] }; break; }
      }
    }

    if (!handler) {
      // Distinguish "no such endpoint" from "wrong verb" — it saves an hour
      // of debugging the first time somebody gets it wrong.
      const anyVerb =
        Object.keys(ROUTES).some((k) => k.endsWith(" " + url.pathname)) ||
        PATTERNS.some(([, pattern]) => pattern.test(url.pathname));
      return anyVerb ? bad(405, "Wrong method for that endpoint.") : bad(404, "No such endpoint.");
    }

    try {
      const res = await handler(request, env, params, ctx);

      // Drain any Discord work that failed earlier, AFTER the response is
      // decided and inside waitUntil so it costs the visitor nothing.
      //
      // Request-driven rather than scheduled because Cloudflare Pages has no
      // Cron Triggers — there is no timer to hang a background job on. On a
      // site with traffic this means "within seconds"; on a quiet one it means
      // "when somebody next visits", which is the same moment anyone would
      // have noticed the missing post anyway.
      //
      // GET only, and not for the API's own hot paths: a retry riding along
      // with a publish would compete with that publish's own Discord call for
      // the same 10ms.
      if (ctx?.waitUntil && request.method === "GET" && DRAIN_ON.test(url.pathname)) {
        ctx.waitUntil(drainDiscordQueue(env).catch(() => {}));
      }
      return res;
    } catch (err) {
      console.error("unhandled", url.pathname, err?.stack || err?.message);
      return bad(500, "Something went wrong. Try again.");
    }
  },
};
