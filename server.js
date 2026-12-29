/* =============================================================
   CUELISTR SERVER - TABLE OF CONTENTS
   Search the file for any title below (they appear as section banners).
   Rule of thumb: helpers and settings live at the top, guest routes next,
   then admin routes, then visuals / lyrics feeds, then startup at the bottom.
   -------------------------------------------------------------
   - SETUP & DEPENDENCIES
   - RATE LIMITS
   - MIDDLEWARE
   - ACCOUNT SESSIONS & PASSWORD-RESET EMAIL
   - SPOTIFY PLAYBACK CONTROL
   - SCHEDULER TIME & RULE HELPERS
   - MUSIC-VIDEO MATCHING RULES
   - YOUTUBE API: QUOTA, SEARCH & CACHES
   - VIDEO PICKING & VERIFICATION
   - VISUALS SETTINGS (PER EVENT)
   - SCHEDULED PLAYLIST SWITCHING
   - QUEUE, BLOCKLIST & COOLDOWN HELPERS
   - Global (non-event) routes: creating events, and the one fixed
   - Accounts: signup / login / logout / session / My Events
   - Event-scoped routes: everything under /e/:slug/*
   - Basic / Full site mode
   - ADMIN & MASTER AUTH
   - MASTER CONSOLE ROUTES
   - CURATED PLAYLISTS CATALOGUE
   - CURATED VISUALS CATALOGUE
   - GUEST: CONFIG & SEARCH
   - Rotating 6-digit venue code
   - GUEST: SONG REQUESTS
   - Approval mode: requests wait in event.pendingRequests until the DJ accepts
   - GUEST: USERNAME, VOTES & LIVE DATA
   - ADMIN: DASHBOARD DATA & STATS
   - ADMIN: SETTINGS & SPOTIFY CONNECTION
   - ADMIN: MUSIC SCHEDULER & AMBIENT MEDIA
   - ADMIN: PLAYBACK CONTROLS
   - ADMIN: SITE TOGGLES & KIOSK SETTINGS
   - ADMIN: VISUALS SCREEN SETTINGS
   - ADMIN: BLOCKLISTS
   - ADMIN: SEARCH, ADD TRACK & QUEUE ACTIONS
   - NOW-PLAYING SYNC
   - VISUALS SCREEN FEEDS
   - LYRICS
   - BPM, KARAOKE & VIDEO FEEDBACK
   - Fallback routes
   - SHUTDOWN & STARTUP
   ============================================================= */

// =========================================================
// SETUP & DEPENDENCIES
// Libraries, optional heavy modules (ytdl / ffmpeg / TensorFlow), YouTube request gate
// =========================================================

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fetch = require('node-fetch');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
const events = require('./eventStore');
// Curated music-video catalog (see videoCatalog.js): the primary source of
// music videos. Rows live in one global Redis hash, edited from the Videos tab
// on /master.
const createVideoCatalog = require('./videoCatalog');
const videoCatalog = createVideoCatalog({ redis: events.redis });
const { RATINGS: VIDEO_RATINGS, ratingAllowed: videoRatingAllowed, RATING_LABELS: VIDEO_RATING_LABELS } = createVideoCatalog;
// The old automatic pipeline (YouTube search -> ytdl -> ffmpeg -> audio
// cross-correlation -> frame checks) is permanently OFF: the only music videos
// that ever play are the ones in the catalog. (It used to be switchable with the
// MV_AUTO_MATCH environment variable; that variable is now ignored.)
const MV_AUTO_MATCH = false;
// @distube/ytdl-core checks GitHub for its own updates on require by
// default - harmless normally, but seen 403'ing in production (GitHub
// rate-limiting the check itself) and adds noise/latency for something
// that has nothing to do with actually serving requests. Must be set
// before the require() below; setting it in Render's own env vars would
// also work, but doing it here means it's not a step anyone deploying
// this can forget.
process.env.YTDL_NO_UPDATE = '1';
// Heavy Full-mode dependencies (music-video matching: ytdl, ffmpeg, TensorFlow,
// nsfwjs) are loaded on first use instead of at startup. A Basic install
// (see PACKAGE-BASIC.txt) simply doesn't have them, and never touches them.
function lazyRequire(name) {
    let mod;
    return () => {
        if (!mod) {
            try { mod = require(name); }
            catch (e) {
                throw new Error(`"${name}" isn't installed - this is a Basic install. Run the full "npm install" (package.json, not package.basic.json) to use Full-mode features.`);
            }
        }
        return mod;
    };
}
const getYtdl = lazyRequire('@distube/ytdl-core');
const getFfmpegPath = lazyRequire('ffmpeg-static');
const ytdl = new Proxy(function () {}, {
    apply: (_t, _this, args) => getYtdl()(...args),
    get: (_t, prop) => getYtdl()[prop]
});

// --- ytdl access: throttling + optional proxy/cookies -------------------------
// YouTube answers bursts of audio/frame downloads with HTTP 429 (seen in the
// logs: "Audio stream error ... Status code: 429"), especially from shared
// hosting IPs like Render's. Every ytdl download/frame grab therefore goes
// through ONE queue (one at a time, small gap between), and a 429 pauses the
// whole queue for a while instead of hammering on.
// Optional env vars if the host IP is throttled even at a gentle rate:
//   YTDL_PROXY_URL      e.g. http://user:pass@host:port   (residential/other IP)
//   YTDL_COOKIES_JSON   a JSON array of YouTube cookies (from a logged-in browser)
let ytdlAgent;
try {
    if (process.env.YTDL_PROXY_URL) ytdlAgent = ytdl.createProxyAgent({ uri: process.env.YTDL_PROXY_URL });
    else if (process.env.YTDL_COOKIES_JSON) ytdlAgent = ytdl.createAgent(JSON.parse(process.env.YTDL_COOKIES_JSON));
} catch (e) {
    console.error('[MV-MATCH] Could not set up ytdl proxy/cookies agent:', e.message);
}
const ytdlOpts = ytdlAgent ? { agent: ytdlAgent } : {};
const YTDL_MIN_GAP_MS = 1000;
const YTDL_429_COOLDOWN_MS = 90000;
let ytdlCooldownUntil = 0;
let ytdlChain = Promise.resolve();
function ytdlNoteThrottled(ms = YTDL_429_COOLDOWN_MS) {
    ytdlCooldownUntil = Math.max(ytdlCooldownUntil, Date.now() + ms);
    console.warn(`[MV-MATCH] YouTube is throttling downloads - pausing ytdl work for ${Math.round(ms / 1000)}s.`);
}
function withYtdlGate(fn) {
    const run = async () => {
        const wait = ytdlCooldownUntil - Date.now();
        if (wait > 0) await new Promise(r => setTimeout(r, Math.min(wait, YTDL_429_COOLDOWN_MS + 5000)));
        try { return await fn(); }
        finally { await new Promise(r => setTimeout(r, YTDL_MIN_GAP_MS)); }
    };
    const p = ytdlChain.then(run, run);
    ytdlChain = p.catch(() => {});
    return p;
}
const { spawn } = require('child_process');
const app = express();
const PORT = process.env.PORT || 10000;

// =========================================================
// RATE LIMITS
// Throttles for event creation, logins, password resets and guest actions
// =========================================================

// --- Rate limiting ---
// Event creation needs no auth at all (anyone can spin one up), so without a
// limit it's a free unauthenticated way to burn disk, memory, and CPU (every
// create does a real scrypt hash). 20/hour/IP is generous for someone
// legitimately setting up an event and still shuts down a flood.
const createEventLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many events created from this address recently. Try again later.' }
});

// Applies to every /e/:slug/api/admin/* call. skipSuccessfulRequests means a
// DJ typing their correct password repeatedly is never affected - only wrong
// guesses count against the limit, which is what actually matters for both
// brute-force resistance and stopping a flood of bad guesses from queuing up
// expensive scrypt verifications.
const adminAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${req.params.slug}`,
    // Only a real, failed password GUESS should count toward the lockout.
    // Requests that carry no password at all (a stale/expired session token
    // after a server restart, or a page that auto-polls after it has locked
    // itself and so sends an empty password) are 401s too, but they aren't
    // guesses. Counting them used to let a single forgotten tab lock the DJ
    // out of the event - even with the right password - until it was closed.
    requestWasSuccessful: (req, res) => {
        if (res.statusCode < 400) return true;
        const pw = req.headers['x-admin-password'];
        return typeof pw !== 'string' || pw === '';
    },
    // Safety valve: someone who actually knows the master password is never
    // throttled (a constant-time sha256 compare, so it costs nothing to check).
    skip: (req) => verifyMasterPassword(req.headers['x-admin-password']),
    message: { error: 'Too many failed admin attempts. Try again later.' }
});

// Account signup/login - same shape as adminAuthLimiter (only failures
// count), keyed by IP alone since there's no per-event slug to scope it to.
const accountAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    message: { error: 'Too many attempts. Try again later.' }
});

// Forgot-password is rate-limited harder and on BOTH outcomes (not just
// failures) - each successful call sends a real email through Brevo's daily
// quota, so this needs to cap total volume, not just brute-force guessing.
const forgotPasswordLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many reset requests from this address. Try again later.' }
});

// Support form: every accepted message sends a real email through Brevo, so cap total volume per address.
const supportLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 6,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'You\u2019ve sent a few messages already. Please try again in a bit.' }
});

// Render (and most hosts) terminate HTTPS at a proxy in front of your app -
// needed so secure cookies and req.protocol behave correctly.
app.set('trust proxy', 1);

// Tiny health check for uptime monitors (UptimeRobot etc.): touches no event,
// no Redis and no Spotify, so pinging it keeps Render awake at zero cost.
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

// =========================================================
// MIDDLEWARE
// JSON parsing, guest identity cookie, static files
// =========================================================

app.use(express.json());

// Keep private/app pages out of Google (the public guest pages stay indexable)
const NOINDEX_PATH = /^\/(?:(?:admin|account|approve|manager|kiosk|master|new|new-event|scheduler|reset-password|reset|visuals|landing|help|support)(?:\.html)?|e\/[^/]+\/(?:admin|manager|kiosk|visuals))(?:\/|$)/;
app.use((req, res, next) => {
    if (NOINDEX_PATH.test(req.path)) res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
});

const VOTER_COOKIE = 'crowddj_vid';

function parseCookies(req) {
    const header = req.headers.cookie;
    const out = {};
    if (!header) return out;
    header.split(';').forEach(pair => {
        const idx = pair.indexOf('=');
        if (idx === -1) return;
        out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
    });
    return out;
}

// Assigns every guest a server-issued, HttpOnly identity cookie, scoped to
// this one event's path (/e/{slug}) rather than the whole site. This is what
// credits/votes/request-history are keyed on, instead of a voterId the client
// generates itself - a value the client fully controls can be reset just by
// clearing localStorage, which defeats the point of a "credit limit". Scoping
// the cookie's path per-event also means the same guest visiting two
// different events on the same phone gets two independent identities/credit
// banks, same as if they were two totally separate sites.
function voterIdentityMiddleware(req, res, next) {
    const slug = req.params.slug;
    const cookieName = VOTER_COOKIE;
    const cookies = parseCookies(req);
    let vid = cookies[cookieName];
    // Because the cookie is path-scoped, a guest with no cookie for THIS event's
    // path may still be sending a cookie of the same name scoped to a different
    // event's path - the browser only sends the one matching the current path,
    // so this is safe, but we always re-issue if it's missing rather than trust
    // a value that might have leaked in from elsewhere.
    if (!vid) {
        vid = crypto.randomUUID();
        res.cookie(cookieName, vid, {
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            path: `/e/${slug}`,
            maxAge: 1000 * 60 * 60 * 24 * 30 // 30 days
        });
    }
    req.serverVoterId = vid;
    next();
}

// { index: false } stops express.static from auto-serving public/index.html
// for GET '/' - without this, requests to the bare root would silently serve
// the guest page directly, bypassing new-event.html and every /e/:slug route
// below entirely (since static-file serving runs before our own routes).
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
// Optional - the Music Videos lane (see getActiveMusicVideoRule) simply
// never matches anything without this set, same as any other Spotify/
// Brevo feature here degrading gracefully when its key is absent.
const YOUTUBE_API_KEY = (process.env.YOUTUBE_API_KEY || '').trim();

// --- Signed session tokens -------------------------------------------
// Login state used to live in in-memory Maps, so every restart/deploy logged
// everyone out. Tokens are now self-contained and HMAC-signed: nothing is stored
// server-side, so they survive restarts and deploys as long as the signing secret
// stays the same. Set SESSION_SECRET in Render's env vars (any long random string).
// Falls back to VENUE_CODE_SECRET / ADMIN_PASSWORD so it works with no new config;
// with none of those set, a random key is used and sessions reset on restart (warned below).
const SESSION_SECRET_RAW = process.env.SESSION_SECRET || process.env.VENUE_CODE_SECRET || process.env.ADMIN_PASSWORD || '';
if (!SESSION_SECRET_RAW) console.warn('[SESSIONS] No SESSION_SECRET (or VENUE_CODE_SECRET / ADMIN_PASSWORD) set - logins will not survive a restart.');
const SESSION_KEY = crypto.createHash('sha256').update('cuelistr-session|' + (SESSION_SECRET_RAW || crypto.randomBytes(32).toString('hex'))).digest();

function signToken(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', SESSION_KEY).update(body).digest('base64url');
    return body + '.' + sig;
}
// Returns the payload if the signature is valid and the token is of the expected kind, else null.
function readToken(token, kind) {
    if (typeof token !== 'string' || token.length > 2048) return null;
    const dot = token.indexOf('.');
    if (dot < 1) return null;
    const body = token.slice(0, dot);
    const sig = Buffer.from(token.slice(dot + 1));
    const want = Buffer.from(crypto.createHmac('sha256', SESSION_KEY).update(body).digest('base64url'));
    if (sig.length !== want.length || !crypto.timingSafeEqual(sig, want)) return null;
    try {
        const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        return p && p.k === kind ? p : null;
    } catch (e) { return null; }
}

// --- Account sessions -------------------------------------------------
// Signed cookie holding { username, createdAt, issuedAt, passwordFingerprint }.
//   - Idle timeout (slides): a session unused for SESSION_IDLE_TIMEOUT_MS ends.
//     The cookie is re-issued at most once an hour while you keep using the site.
//   - Hard cap (SESSION_MAX_AGE_MS): after this you log in again regardless.
//   - Changing the account password invalidates every older session automatically
//     (the fingerprint no longer matches), and so does deleting the account.
const ACCOUNT_COOKIE = 'crowddj_session';
// "Stay signed in" ticked at login (the default):
const SESSION_IDLE_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1000; // 30 days of inactivity
const SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;      // never longer than 90 days
// Unticked: a browser-session cookie (gone when the browser closes) with short limits.
const SHORT_SESSION_IDLE_MS = 8 * 60 * 60 * 1000;         // 8 hours of inactivity
const SHORT_SESSION_MAX_MS = 24 * 60 * 60 * 1000;         // never longer than 24 hours
const SESSION_REFRESH_MS = 60 * 60 * 1000;                // re-issue the cookie at most hourly
// =========================================================
// ACCOUNT SESSIONS & PASSWORD-RESET EMAIL
// Login sessions, session cleanup, Brevo reset emails
// =========================================================

function passwordFingerprint(user) {
    return crypto.createHash('sha256').update(String(user.passwordHash || '')).digest('hex').slice(0, 16);
}

// Builds a session token for this account (looked up so the current password is baked in).
async function createAccountSession(username, stay = true) {
    const user = await events.getUser(username);
    if (!user) return null;
    const now = Date.now();
    return signToken({ k: 'acct', u: user.username, ct: now, iat: now, pv: passwordFingerprint(user), st: stay ? 1 : 0 });
}
// Whether the session in this request's cookie was started with "Stay signed in" (defaults to yes).
function sessionStaysSignedIn(req) {
    const p = readToken(parseCookies(req)[ACCOUNT_COOKIE], 'acct');
    return !p || p.st !== 0;
}

// Reads + validates the session cookie and returns the logged-in username or null.
// Pass `res` so a still-valid session gets its cookie quietly refreshed (sliding timeout).
async function getSessionUsername(req, res) {
    const cookies = parseCookies(req);
    const p = readToken(cookies[ACCOUNT_COOKIE], 'acct');
    if (!p || typeof p.u !== 'string') return null;
    const now = Date.now();
    const stay = p.st !== 0;
    if (now - p.iat > (stay ? SESSION_IDLE_TIMEOUT_MS : SHORT_SESSION_IDLE_MS) || now - p.ct > (stay ? SESSION_MAX_AGE_MS : SHORT_SESSION_MAX_MS)) return null;
    const user = await events.getUser(p.u);
    if (!user || user.approved === false || passwordFingerprint(user) !== p.pv) return null;
    if (res && !res.headersSent && now - p.iat > SESSION_REFRESH_MS) {
        setSessionCookie(res, signToken({ k: 'acct', u: user.username, ct: p.ct, iat: now, pv: p.pv, st: stay ? 1 : 0 }), stay);
    }
    return user.username;
}

// Tokens are stateless, so logout just clears the cookie in the browser.
function destroySessionFromCookie(req) {}

function setSessionCookie(res, token, stay = true) {
    const opts = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };
    // Ticked: a long-lived cookie, renewed whenever the token is refreshed.
    // Unticked: no maxAge, so it is a browser-session cookie that goes when the browser closes.
    if (stay) opts.maxAge = SESSION_IDLE_TIMEOUT_MS;
    res.cookie(ACCOUNT_COOKIE, token, opts);
}

// Gate for routes that require a logged-in account (creating an event,
// viewing "My Events", etc).
async function requireAccountAuth(req, res, next) {
    try {
        const username = await getSessionUsername(req, res);
        if (!username) return res.status(401).json({ error: 'Please log in first.' });
        req.accountUsername = username;
        next();
    } catch (err) {
        console.error('[SESSIONS] Account auth check failed:', err.message);
        res.status(503).json({ error: 'Could not check your login right now. Try again.' });
    }
}

// --- Password-reset email (Brevo) --------------------------------------
// Plain REST call, same style as the Upstash calls in eventStore.js - no
// SMTP driver or SDK needed. BREVO_FROM_EMAIL must be verified as a sender
// in the Brevo dashboard before this will deliver to real recipients (their
// shared/unverified state only delivers to the Brevo account's own inbox).
const BREVO_API_KEY = (process.env.BREVO_API_KEY || '').trim();
const BREVO_FROM_EMAIL = (process.env.BREVO_FROM_EMAIL || '').trim();
const BREVO_FROM_NAME = process.env.BREVO_FROM_NAME || 'Cuelistr';

// --- Owner approval of new accounts + other emails -----------------------------
// OWNER_EMAIL: where "new account waiting" emails go. PUBLIC_URL: the site's fixed
// address (e.g. https://cuelistr.onrender.com), used for links in emails so they
// can't be pointed somewhere else with a forged Host header.
const OWNER_EMAIL = (process.env.OWNER_EMAIL || '').trim();
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
function siteOrigin(req) { return PUBLIC_URL || `${req.protocol}://${req.get('host')}`; }

const APPROVAL_SECRET = process.env.VENUE_CODE_SECRET || process.env.ADMIN_PASSWORD || '';
function approvalToken(user) {
    if (!APPROVAL_SECRET) return null;
    return crypto.createHmac('sha256', APPROVAL_SECRET).update(`approve:${user.username}:${user.createdAt}`).digest('hex');
}
function approvalTokenOk(user, token) {
    const want = approvalToken(user);
    if (!want || typeof token !== 'string' || token.length !== want.length) return false;
    return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(token));
}
function escEmail(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function sendBrevoEmail(toEmail, subject, html, text, replyToEmail) {
    if (!BREVO_API_KEY || !BREVO_FROM_EMAIL) { console.error(`[EMAIL] BREVO_API_KEY / BREVO_FROM_EMAIL not set - not sent: ${subject}`); return false; }
    try {
        const res = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: { 'api-key': BREVO_API_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify(Object.assign({ sender: { email: BREVO_FROM_EMAIL, name: BREVO_FROM_NAME }, to: [{ email: toEmail }], subject, htmlContent: html, textContent: text }, replyToEmail ? { replyTo: { email: replyToEmail } } : {}))
        });
        if (!res.ok) {
            console.error(`[EMAIL] Brevo send failed (${res.status}) for "${subject}":`, await res.text().catch(() => ''));
            return false;
        }
        return true;
    } catch (err) {
        console.error('[EMAIL] Brevo send error:', err.message);
        return false;
    }
}

function emailShell(inner) {
    return `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111">${inner}</div>`;
}
function emailButton(url, label) {
    return `<p style="margin:24px 0"><a href="${escEmail(url)}" style="background:#1DB954;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:99px;display:inline-block">${escEmail(label)}</a></p>`;
}

async function sendOwnerSignupEmail(user, approveUrl) {
    if (!OWNER_EMAIL) { console.error(`[SIGNUP] OWNER_EMAIL is not set - no approval email for "${user.username}". Approve them from /master.`); return false; }
    const html = emailShell(`<h2 style="margin:0 0 12px">New Cuelistr account waiting</h2>
        <p style="margin:0 0 4px"><b>Username:</b> ${escEmail(user.username)}</p>
        <p style="margin:0 0 4px"><b>Email:</b> ${escEmail(user.email)}</p>
        ${approveUrl ? emailButton(approveUrl, 'Review and approve') : '<p>Open /master to approve or reject this account.</p>'}
        <p style="color:#666;font-size:13px">You can also approve or reject it from the Master page.</p>`);
    const text = `New Cuelistr account waiting.\n\nUsername: ${user.username}\nEmail: ${user.email}\n\n${approveUrl ? 'Review and approve: ' + approveUrl : 'Approve or reject it from /master.'}`;
    return sendBrevoEmail(OWNER_EMAIL, `New Cuelistr account waiting: ${user.username}`, html, text);
}

async function sendApprovedEmail(toEmail, username, accountUrl) {
    const html = emailShell(`<h2 style="margin:0 0 12px">You're approved</h2>
        <p>Hi ${escEmail(username)}, your Cuelistr account is ready. Log in to create your first event.</p>
        ${emailButton(accountUrl, 'Log in to Cuelistr')}`);
    const text = `Hi ${username}, your Cuelistr account is approved. Log in to create your first event: ${accountUrl}`;
    return sendBrevoEmail(toEmail, 'Your Cuelistr account is approved', html, text);
}

// Approves an account and emails the person at the address they signed up with.
async function approveAndNotify(username, req) {
    const result = await events.approveUser(username);
    if (result.error) return result;
    let emailed = false;
    if (!result.already) emailed = await sendApprovedEmail(result.user.email, result.user.username, `${siteOrigin(req)}/account`);
    return { success: true, username: result.user.username, email: result.user.email, already: !!result.already, emailed };
}

// Sessions are stateless now: deleting the account / changing its password already invalidates them.
function destroyAllAccountSessions(username) {}


// Branded HTML for the reset email. Table layout + inline styles only, because email clients ignore most CSS.
function buildResetEmailHtml(resetUrl) {
    const origin = (() => { try { return new URL(resetUrl).origin; } catch (e) { return ''; } })();
    const logo = origin ? `${origin}/assets/cuelistr-logo-email.png` : '';
    const font = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Reset your Cuelistr password</title></head>
<body style="margin:0;padding:0;background-color:#121212;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#121212" style="background-color:#121212;">
  <tr><td align="center" style="padding:40px 16px;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:480px;">
      <tr><td align="center" style="padding-bottom:24px;font-family:${font};">
        ${logo ? `<img src="${logo}" width="220" alt="Cuelistr" style="display:block;margin:0 auto;border:0;width:220px;max-width:100%;height:auto;">` : '<div style="font-size:26px;font-weight:800;color:#ffffff;">Cuelistr</div>'}
      </td></tr>
      <tr><td bgcolor="#181818" style="background-color:#181818;border:1px solid #282828;border-radius:16px;padding:36px 32px;font-family:${font};">
        <div style="font-size:22px;font-weight:700;color:#ffffff;margin:0 0 12px;">Reset your password</div>
        <div style="font-size:15px;line-height:1.6;color:#b3b3b3;margin:0 0 28px;">Someone asked to reset the password on your Cuelistr account. Tap the button to choose a new one. This link works for 30 minutes.</div>
        <table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center" style="margin:0 auto 28px;">
          <tr><td align="center" bgcolor="#1DB954" style="background-color:#1DB954;border-radius:50px;">
            <a href="${resetUrl}" style="display:inline-block;padding:14px 36px;font-family:${font};font-size:16px;font-weight:700;color:#000000;text-decoration:none;border-radius:50px;">Set a new password</a>
          </td></tr>
        </table>
        <div style="border-top:1px solid #282828;padding-top:20px;font-size:13px;line-height:1.6;color:#8a8a8a;">This link can only be used once.</div>
      </td></tr>
      <tr><td align="center" style="padding:24px 8px 0;font-family:${font};font-size:12px;line-height:1.6;color:#6a6a6a;">
        If this wasn't you, you can ignore this email. Your password hasn't changed.
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

async function sendPasswordResetEmail(toEmail, resetUrl) {
    if (!BREVO_API_KEY || !BREVO_FROM_EMAIL) {
        console.error(`[EMAIL] Missing env vars - reset email not sent. BREVO_API_KEY set: ${!!BREVO_API_KEY}, BREVO_FROM_EMAIL set: ${!!BREVO_FROM_EMAIL}`);
        return false;
    }
    try {
        const res = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                'api-key': BREVO_API_KEY,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            body: JSON.stringify({
                sender: { email: BREVO_FROM_EMAIL, name: BREVO_FROM_NAME },
                to: [{ email: toEmail }],
                subject: 'Reset your Cuelistr password',
                htmlContent: buildResetEmailHtml(resetUrl),
                textContent: `Someone requested a password reset for your Cuelistr account.\n\nSet a new password (expires in 30 minutes): ${resetUrl}\n\nIf this wasn't you, you can safely ignore this email - your password hasn't changed.`
            })
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            console.error(`[EMAIL] Brevo send failed (${res.status}) from ${BREVO_FROM_EMAIL}:`, text);
            return false;
        }
        console.log(`[EMAIL] Reset email accepted by Brevo for ${toEmail.replace(/^(.).*(@.*)$/, '$1***$2')}.`);
        return true;
    } catch (err) {
        console.error('[EMAIL] Brevo send error:', err.message);
        return false;
    }
}

// Optional master admin password (set as ADMIN_PASSWORD in Render's env vars).
// Lets you get into ANY event's admin page - and close it - without knowing
// that event's individual password. If it's not set, this feature is simply
// off and every event falls back to needing its own password, same as before.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

// A master login token is accepted anywhere the master password is.
app.use((req, res, next) => {
    const p = readToken(req.headers['x-admin-password'], 'mst');
    if (p && ADMIN_PASSWORD && p.pv === secretFingerprint(ADMIN_PASSWORD) && Date.now() - p.iat < ADMIN_SESSION_MAX_MS) {
        req.headers['x-admin-password'] = ADMIN_PASSWORD;
    }
    next();
});

// --- DJ Spotify Queue Relay ---
// Separate from the client-credentials token below (which only reads the public
// catalog for search) and separate from guests' own read-only PKCE login. This is
// a one-time Authorization Code login as the DJ's own Spotify account, which is
// the only kind of token Spotify accepts for POST /me/player/queue - adding to
// *your* actual playback queue requires the user-modify-playback-state scope,
// which can only be granted by that account logging in, not by an app-only token.
//
// Every event gets its own DJ connection/refresh token (stored on the event
// itself, see eventStore.js) - but Spotify's redirect URI has to be one fixed,
// exactly-registered URL, it can't vary per event. So the login flow's `state`
// param is what carries "which event is this for" through the round trip to
// the one shared callback route below.
//
// Required env vars:
//   SPOTIFY_REDIRECT_URI - e.g. https://your-app.onrender.com/admin/spotify-callback
//                           Must be registered exactly (including https and path)
//                           in your Spotify Developer Dashboard app settings.
const SPOTIFY_REDIRECT_URI = process.env.SPOTIFY_REDIRECT_URI;
// user-read-currently-playing is listed by Spotify as required for GET /me/player/queue. Accounts
// connected before it was added keep their old grant until they press Connect Spotify again.
const DJ_QUEUE_SCOPES = 'user-modify-playback-state user-read-playback-state user-read-currently-playing playlist-read-private playlist-modify-private';

// Exchanges an event's stored DJ refresh token for a fresh access token,
// caching it on the event until shortly before it expires. Returns null
// (rather than throwing) if DJ queueing isn't set up yet for this event, so
// callers can treat "not configured" and "temporarily failed" the same way:
// just skip queueing, never block a guest's request.
async function getDjAccessToken(event) {
    const sp = event.spotify;
    if (!sp.djRefreshToken) return null;
    if (sp.djAccessToken && Date.now() < sp.djAccessTokenExpiresAt - 30000) return sp.djAccessToken;
    try {
        const response = await fetch('https://accounts.spotify.com/api/token', {
            method: 'POST',
            headers: {
                'Authorization': 'Basic ' + Buffer.from(CLIENT_ID + ':' + CLIENT_SECRET).toString('base64'),
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(sp.djRefreshToken)
        });
        const data = await response.json();
        if (!data.access_token) {
            console.error(`[SPOTIFY QUEUE] Refresh failed for "${event.slug}":`, data.error_description || data.error);
            return null;
        }
        sp.djAccessToken = data.access_token;
        sp.djAccessTokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;
        // Spotify occasionally rotates the refresh token on use. Persisted state
        // means we just save the new one - no manual env var update needed.
        if (data.refresh_token && data.refresh_token !== sp.djRefreshToken) {
            sp.djRefreshToken = data.refresh_token;
        }
        events.scheduleSave(event.slug);
        return sp.djAccessToken;
    } catch (err) {
        console.error(`[SPOTIFY QUEUE] Token refresh error for "${event.slug}":`, err.message);
        return null;
    }
}

// =========================================================
// SPOTIFY PLAYBACK CONTROL
// Queueing tracks, switching playlists, player commands, now-playing sync helpers
// =========================================================

// Adds a track to the DJ's live Spotify playback queue. Fails silently (logged,
// not thrown) so a guest's request always succeeds locally even if the DJ's
// Spotify isn't open, isn't Premium, or hasn't been connected yet.
async function queueTrackOnSpotify(event, trackId) {
    const token = await getDjAccessToken(event);
    if (!token) return false;
    try {
        const uri = `spotify:track:${trackId}`;
        const res = await fetch(`https://api.spotify.com/v1/me/player/queue?uri=${encodeURIComponent(uri)}`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (res.status === 204 || res.status === 200) {
            console.log(`[SPOTIFY QUEUE] (${event.slug}) Added to live queue:`, trackId);
            return true;
        } else if (res.status === 404) {
            console.warn(`[SPOTIFY QUEUE] (${event.slug}) No active device - open Spotify and play something first.`);
        } else if (res.status === 403) {
            console.warn(`[SPOTIFY QUEUE] (${event.slug}) Forbidden - this usually means the account is not Spotify Premium.`);
        } else {
            const body = await res.text();
            console.error(`[SPOTIFY QUEUE] (${event.slug}) Unexpected response`, res.status, body);
        }
        return false;
    } catch (err) {
        console.error(`[SPOTIFY QUEUE] (${event.slug}) Request failed:`, err.message);
        return false;
    }
}

// Extracts a bare playlist ID from whatever format the DJ pastes in -
// a full open.spotify.com URL (with or without query params), a spotify:
// URI, or just the bare ID itself.
function extractSpotifyPlaylistId(input) {
    if (!input) return null;
    const str = input.trim();
    let match = str.match(/playlist[\/:]([a-zA-Z0-9]+)/);
    if (match) return match[1];
    if (/^[a-zA-Z0-9]+$/.test(str)) return str; // already a bare ID
    return null;
}

// Immediately switches Spotify's active playback to a new playlist. Unlike
// queueTrackOnSpotify (which adds one track ahead of whatever's already
// queued), this REPLACES the current context entirely - Spotify clears
// whatever it had lined up next from the old playlist and starts fresh
// from the new one. This is what "kill the old playlist's up-next and
// switch" actually requires; there's no way to just clear Spotify's
// auto-generated queue without starting new context playback.
async function switchDjPlaylist(event, playlistUri, opts = {}) {
    const token = await getDjAccessToken(event);
    if (!token) return { success: false, error: 'Admin Spotify account is not connected yet.' };

    // Scheduled switch to a "shuffle on switch" playlist: shuffle has to be on BEFORE the
    // playlist starts, otherwise it always opens on its first song. Normally already done
    // ahead of time (primeSchedulerShuffle); this covers the cases where it wasn't.
    if (opts.shuffle && schedulerShufflePrimed.get(event.slug) !== playlistUri) {
        await spotifyPlayerCommand(event, 'PUT', '/shuffle', '?state=true', { skipSync: true });
    }

    // A playlist with shuffle turned off has to switch it off, or it inherits shuffle from the one before.
    if (opts.shuffle === false) {
        await spotifyPlayerCommand(event, 'PUT', '/shuffle', '?state=false', { skipSync: true });
    }

    const playlistId = extractSpotifyPlaylistId(playlistUri);
    if (!playlistId) return { success: false, error: 'Could not parse a playlist ID from that link.' };

    try {
        const res = await fetch('https://api.spotify.com/v1/me/player/play', {
            method: 'PUT',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ context_uri: `spotify:playlist:${playlistId}` })
        });
        if (res.status === 204 || res.status === 200) {
            console.log(`[SPOTIFY QUEUE] (${event.slug}) Switched playlist to:`, playlistId);
            return { success: true };
        } else if (res.status === 404) {
            // "No active device" - Spotify has no player marked active right now (the app
            // was idle/backgrounded, or nothing has played for a while). The account may
            // still list devices it can start playback on, so pick one and target it
            // directly instead of giving up.
            try {
                const devRes = await fetch('https://api.spotify.com/v1/me/player/devices', {
                    headers: { 'Authorization': `Bearer ${token}` }
                });
                const devData = devRes.ok ? await devRes.json() : { devices: [] };
                const usable = (devData.devices || []).filter(d => d && d.id && !d.is_restricted);
                const target = usable.find(d => d.is_active) || usable[0];
                if (target) {
                    const retry = await fetch(`https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(target.id)}`, {
                        method: 'PUT',
                        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ context_uri: `spotify:playlist:${playlistId}` })
                    });
                    if (retry.status === 204 || retry.status === 200) {
                        console.log(`[SPOTIFY QUEUE] (${event.slug}) No active player - started playlist ${playlistId} on "${target.name}" instead.`);
                        return { success: true };
                    }
                    const rb = await retry.text();
                    console.error(`[SPOTIFY QUEUE] (${event.slug}) Retry on "${target.name}" failed`, retry.status, rb);
                    return { success: false, error: `Spotify has no active player and starting it on "${target.name}" failed (status ${retry.status}). Open Spotify on that device and press play once.` };
                }
                return { success: false, error: 'Spotify lists no devices for the linked account - open Spotify on the speaker/device and press play once, then it can be controlled.' };
            } catch (e) {
                console.error(`[SPOTIFY QUEUE] (${event.slug}) Device lookup failed:`, e.message);
            }
            return { success: false, error: 'No active device - open Spotify and play something first, then try switching again.' };
        } else if (res.status === 403) {
            return { success: false, error: 'Forbidden - this usually means the account is not Spotify Premium.' };
        } else {
            const body = await res.text();
            console.error(`[SPOTIFY QUEUE] (${event.slug}) Switch failed`, res.status, body);
            return { success: false, error: `Spotify rejected the switch (status ${res.status}).` };
        }
    } catch (err) {
        console.error(`[SPOTIFY QUEUE] (${event.slug}) Switch request failed:`, err.message);
        return { success: false, error: 'Request to Spotify failed.' };
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Shared by every transport-control route below (play/pause/next/previous/
// volume/shuffle/repeat) - same token lookup and same 404 (no active
// device)/403 (not Premium) handling switchDjPlaylist already uses, just
// generalized to any method/path/query on the /me/player resource instead
// of only the "start context playback" call.
async function spotifyPlayerCommand(event, method, playerPath, query = '', opts = {}) {
    const token = await getDjAccessToken(event);
    if (!token) return { success: false, error: 'Admin Spotify account is not connected yet.' };
    try {
        const res = await fetch(`https://api.spotify.com/v1/me/player${playerPath}${query}`, {
            method,
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (res.status === 204 || res.status === 200) {
            // Spotify accepting the command (204) doesn't mean GET /me/player
            // reflects it yet - Spotify Connect's own state propagation
            // commonly lags 0.5-1.5s behind the command being accepted,
            // regardless of how fast we ask. Re-syncing instantly just reads
            // the pre-command state back into our cache, which is worse than
            // not syncing at all - the admin UI shows the button flip, then
            // immediately shows it flip back, then has to wait for the next
            // 4s background tick to catch the real change. A short wait here
            // means the sync this request already does is actually current
            // by the time it lands, instead of a guaranteed-stale read.
            // skipSync: used by live volume fading, which sends many commands a
            // second and doesn't need to wait or re-read Spotify after each one.
            if (opts.skipSync) return { success: true };
            await sleep(500);
            await syncNowPlayingForEvent(event);
            return { success: true };
        }
        if (res.status === 404) return { success: false, error: 'No active device - open Spotify and play something first.' };
        if (res.status === 403) return { success: false, error: 'Forbidden - this usually means the account is not Spotify Premium.' };
        const body = await res.text();
        console.error(`[SPOTIFY PLAYER] (${event.slug}) ${method} ${playerPath} failed`, res.status, body);
        return { success: false, error: `Spotify rejected the request (status ${res.status}).` };
    } catch (err) {
        console.error(`[SPOTIFY PLAYER] (${event.slug}) ${method} ${playerPath} request failed:`, err.message);
        return { success: false, error: 'Request to Spotify failed.' };
    }
}

// --- Music Scheduler ---------------------------------------------------
// A day/time timetable (event.musicScheduler.rules) that drives playlist
// switches, volume, and requests-open/closed automatically, so a venue
// doesn't need someone flipping settings by hand throughout the day. This
// is meant to be the main way playback is driven once it's set up - the
// timetable is expected to usually cover the whole week. The admin's
// manually-set Fallback Playlist (systemConfigs.fallbackPlaylistUri) is
// just the safety net for whatever gaps remain, not the normal case.
//
// The tricky part is the playlist switch: switchDjPlaylist() above is
// immediate and will cut off whatever's currently playing. A schedule
// boundary firing mid-song should NEVER do that - not even by a couple of
// seconds. Instead, a due switch is held in schedulerRuntime.pendingSwitchUri
// until it's actually safe:
//   1. Any guest-requested songs still in the local queue play out first
//      (they always take priority over the schedule).
//   2. Once the guest queue is empty, we wait for the track that's
//      currently playing to actually finish, then switch.
//
// "Waiting for it to finish" used to be a one-shot timer sized to the
// track's predicted remaining duration (durationMs - progressMs). That's a
// PREDICTION of when the track ends, and predictions can be wrong: Spotify
// crossfade moves the real audible boundary earlier than the reported
// duration implies, and progressMs is only as fresh as the last poll, so
// the estimate drifts. Either one lets an entire extra track from the old
// playlist start - and the switch would then land in the middle of it.
//
// This is now reactive instead of predictive: we track the trackId that
// was playing when the switch became pending (schedulerBoundaryWatch,
// below) and only fire the switch once a poll observes the trackId has
// actually changed - i.e. Spotify itself has already moved past that
// track. There's no more guessing about *when* it'll end. The only
// remaining source of delay is polling latency itself (we only know a
// change happened once we next poll), which is why syncAllLoadedEvents
// polls an event with a pending switch every tick instead of every 4s -
// see SCHEDULER_FAST_POLL_MS below - to keep that gap as small as
// possible rather than up to a full normal poll interval late.

// =========================================================
// SCHEDULER TIME & RULE HELPERS
// Working out which schedule rule is active right now
// =========================================================

// HH:MM -> minutes since midnight. Returns null for anything malformed so
// callers can just skip a bad rule instead of crashing on it.
function parseHHMM(str) {
    if (typeof str !== 'string') return null;
    const m = str.match(/^([0-1]?[0-9]|2[0-3]):([0-5][0-9])$/);
    if (!m) return null;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

// The HH:MM values on every rule are wall-clock times in whatever timezone
// the DJ was in when they built the schedule (event.musicScheduler.timezone,
// sent by scheduler.html on every save) - NOT the server process's own
// timezone. A server on Render runs in UTC regardless of where any given
// event's venue is, so comparing "now" via now.getHours()/getDay() (the
// server's own local time) against those HH:MM values would check them
// against the wrong hours entirely for anyone outside UTC+0 - rules would
// just never fire at the times they were actually dragged onto the
// timeline. This resolves "now" inside the event's own saved zone instead,
// via Intl's IANA tz database rather than a fixed numeric offset (so DST
// transitions are handled automatically, same as they would be for a
// person actually standing at the venue).
function getEventLocalTime(event, now = new Date()) {
    const tz = event.musicScheduler?.timezone;
    if (!tz) {
        // No timezone on file yet - this is either a schedule saved before
        // this fix existed, or one that was never saved at all. Falling
        // back to the server's own local time keeps this from throwing,
        // but it's almost certainly wrong for the DJ's actual venue; the
        // scheduler.html banner tells them to re-save once to attach a
        // real zone.
        return { day: now.getDay(), minutes: now.getHours() * 60 + now.getMinutes() };
    }
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false
        }).formatToParts(now);
        const map = {};
        for (const p of parts) map[p.type] = p.value;
        const weekdayIndex = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[map.weekday];
        let hour = parseInt(map.hour, 10);
        if (hour === 24) hour = 0; // some locales render midnight as "24" with hour12:false
        return { day: weekdayIndex, minutes: hour * 60 + parseInt(map.minute, 10) };
    } catch (err) {
        console.error(`[SCHEDULER] (${event.slug}) Invalid saved timezone "${tz}", falling back to server local time:`, err.message);
        return { day: now.getDay(), minutes: now.getHours() * 60 + now.getMinutes() };
    }
}

// Finds whichever rule in `candidateRules` should be "on" right now, or null
// if none match. Supports overnight windows (e.g. 22:00-02:00) by checking
// the wrapped range separately from the normal same-day range. If two rules
// somehow overlap, the first match in array order wins - the Scheduler UI is
// expected to prevent admins from creating overlaps in the first place
// (within a lane - see findOverlappingRulePair's per-lane grouping).
function findActiveRuleAmong(candidateRules, event, now) {
    if (candidateRules.length === 0) return null;
    const { day, minutes } = getEventLocalTime(event, now);
    for (const rule of candidateRules) {
        const start = parseHHMM(rule.start);
        const end = parseHHMM(rule.end);
        if (start === null || end === null || !Array.isArray(rule.days) || rule.days.length === 0) continue;
        const overnight = end <= start;
        if (!overnight) {
            if (rule.days.includes(day) && minutes >= start && minutes < end) return rule;
        } else {
            // e.g. 22:00-02:00: "on" either from `start` to midnight on a
            // listed day, or from midnight to `end` on the day AFTER a
            // listed day (yesterday's window spilling into today).
            const yesterday = (day + 6) % 7;
            if (rule.days.includes(day) && minutes >= start) return rule;
            if (rule.days.includes(yesterday) && minutes < end) return rule;
        }
    }
    return null;
}

// Music-lane rules only (Cuelistr/Karaoke) - this is what actually drives
// playlist switching, volume, and requests-open/closed, so an Ambient
// Visuals block (laneType 'ambient') or a Music Videos block (laneType
// 'musicvideo') must never be returned here even though they live in the
// same `rules` array. Rules saved before laneType existed are music rules
// by definition (Ambient Visuals/Music Videos didn't exist yet).
function getActiveScheduleRule(event, now = new Date()) {
    const rules = (event.musicScheduler?.rules || []).filter(r => r.laneType !== 'ambient' && r.laneType !== 'musicvideo');
    return findActiveRuleAmong(rules, event, now);
}

// Ambient-lane rules only - parallel to getActiveScheduleRule above, used
// by whatever eventually renders the Ambient Visuals lane's output (a kiosk
// screen, a standalone display, etc.) rather than by the audio-switching
// logic. Can be "on" at the same time as a music rule - visuals and audio
// aren't mutually exclusive the way two music blocks are.
function getActiveAmbientRule(event, now = new Date()) {
    const rules = (event.musicScheduler?.rules || []).filter(r => r.laneType === 'ambient');
    return findActiveRuleAmong(rules, event, now);
}

// Music-Videos-lane rules only - parallel to getActiveAmbientRule above.
// Whatever eventually decides "should we even try to show a music video
// right now" should gate on this first, then apply its own per-track
// matching/confidence rules on top - this only answers the scheduling
// half of that question. Shares the screen with Ambient Visuals (see
// findOverlappingRuleAcrossLanes), so it can be "on" at the same time as
// a music rule AND at the same time as an ambient rule (the music video
// block decides when a video shows, the ambient block fills the gaps).
function getActiveMusicVideoRule(event, now = new Date()) {
    const rules = (event.musicScheduler?.rules || []).filter(r => r.laneType === 'musicvideo');
    return findActiveRuleAmong(rules, event, now);
}

// --- Music Videos matching (YouTube) --------------------------------------
// Deliberately strict, per explicit rule: a video is only ever offered if
// (1) it comes from a channel that IS one of the track's own artists -
// never a fan channel, compilation, reaction video, etc. - (2) its title
// actually names this song, not just any video of theirs with a similar
// runtime, and (3) it isn't a lyric video or an audio-only upload. There's
// no "good enough" tier below that; anything that fails any of them is
// treated exactly like no match at all, and the display falls back to
// Ambient Visuals.

// =========================================================
// MUSIC-VIDEO MATCHING RULES
// Channel / title matching used to pick official videos
// =========================================================

// Strips everything but letters/digits down to lowercase so "Ed Sheeran",
// "EdSheeranVEVO", and "ed-sheeran official" all normalize to something
// that can be reliably substring-matched against each other regardless of
// spacing, punctuation, or a VEVO/Official suffix glued onto the name.
function normalizeForMatch(str) {
    return (str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Checked against every credited artist (not just the first), since a
// channel belonging to any one of them - e.g. a featured artist uploading
// the same official video - is legitimate too.
//
// STRICT ON PURPOSE: exact official-channel naming only - "ArtistName",
// "ArtistNameVEVO", or (rarer) "VEVOArtistName" - never a loose substring.
// A substring check let through anything that merely MENTIONS the artist
// in its own channel name - "ArtistName Fan Page", "Best of ArtistName",
// "ArtistName Music Videos" all satisfied `.includes()` while being
// nobody's official channel. If a real official channel ever gets missed
// by this (an unusual naming pattern), that's a false negative - falls
// back to no video / Ambient Visuals, which is the safe direction to fail
// in for this feature. A false POSITIVE (a fan channel slipping through)
// is the actual failure mode this function exists to prevent.
function channelMatchesAnyArtist(channelTitle, artistNames) {
    const normalizedChannel = normalizeForMatch(channelTitle);
    if (!normalizedChannel) return false;
    return artistNames.some(name => {
        const normalizedName = normalizeForMatch(name);
        if (!normalizedName) return false;
        return normalizedChannel === normalizedName ||
               normalizedChannel === `${normalizedName}vevo` ||
               normalizedChannel === `vevo${normalizedName}`;
    });
}

// YouTube auto-generates a "<Artist Name> - Topic" channel, via Content ID,
// for essentially every commercially distributed track - a plain upload of
// the exact studio master with no video, which is exactly the ground-truth
// reference audio getReferenceAudioEnvelope needs. channelMatchesAnyArtist
// above is intentionally an EXACT match (see its own comment) and will never
// match "<Artist Name> - Topic", so without this, the reference search was
// blind to the single most universal, reliable audio source that exists for
// almost every song - which is why most tracks had no reference audio to
// verify against and fell back to an unverified guess. Kept as its own
// function rather than folded into channelMatchesAnyArtist: a Topic channel
// is always legitimate (auto-generated, never a fan upload) so it's safe to
// recognize here, but this is specifically for the reference-audio lookup,
// not for loosening the stricter check used to pick the actual VIDEO shown
// to guests.
function channelIsArtistTopicChannel(channelTitle, artistNames) {
    const normalizedChannel = normalizeForMatch(channelTitle);
    if (!normalizedChannel) return false;
    return artistNames.some(name => {
        const normalizedName = normalizeForMatch(name);
        return !!normalizedName && normalizedChannel === `${normalizedName}topic`;
    });
}

// \baudio\b (a word boundary, not a plain substring) so this never
// wrongly rejects a title that happens to contain "audio" as part of an
// unrelated word - it's still meant to catch "Official Audio", "(Audio)",
// "Audio Only", etc.
//
// Item 3: extended with the same word-boundary approach to also exclude
// live/concert recordings from VIDEO candidate selection - "live," "concert,"
// "in concert," "tour," "live at," "live performance," "unplugged," and
// "acoustic session" all describe real footage of a real performance, so
// this is a different problem from item 4's static-image check or item 5's
// content-moderation check: a live cut is legitimate, watchable content
// that's simply the wrong ARTIFACT for this feature, which drives the
// display in lockstep with Spotify's STUDIO audio - a live version's
// different tempo/arrangement/crowd noise will never actually stay in sync,
// no matter how good the offset detection is. Several of these patterns
// overlap (any "live at ..." title already matches the bare \blive\b
// pattern) - kept as separate entries anyway so the list reads as an
// explicit, auditable checklist rather than relying on one broad pattern
// to implicitly cover the rest.
// Deliberately NOT applied to getReferenceAudioEnvelope's search (the
// ground-truth audio lookup) - that path already avoids "video" heuristics
// like this one on purpose, for a different reason (see its own comment).
//
// TUNING NOTE: this is a title heuristic sitting in front of the real
// backstop - the audio cross-correlation step in findAudioVerifiedMusicVideo
// - so it can in principle wrongly exclude a legitimate official video that
// happens to be built from live-performance footage but is synced to
// studio audio underneath. The audio check is what should actually be
// trusted if that turns out to be a real problem in practice; if false
// rejections from this list become common, consider relaxing it from a
// hard exclusion to a "deprioritize, don't reject outright" signal (e.g.
// sort these candidates to the back of the queue instead of dropping them)
// rather than removing the check entirely. Not implemented now - noted
// here for whoever tunes this next.
const DISQUALIFYING_TITLE_PATTERNS = [
    /lyric/i,
    /\baudio\b/i,
    /\bvisuali[sz]er\b/i,
    /\blive\b/i,
    /\bconcert\b/i,
    /\bin concert\b/i,
    /\btour\b/i,
    /\blive at\b/i,
    /\blive performance\b/i,
    /\bunplugged\b/i,
    /\bacoustic session\b/i,
    // Item 6: not the artist's OWN official upload, even when it names the
    // right song and might otherwise pass the channel check - a fan could
    // title their upload plainly, or re-upload it to a channel whose name
    // happens to satisfy channelMatchesAnyArtist. Title-level backstop for
    // exactly the "fan video" / "alternate video" category this feature is
    // meant to exclude.
    /\bfan\s*-?\s*made\b/i,
    /\bfan\s*-?\s*video\b/i,
    /\bfan\s*-?\s*edit\b/i,
    /\bfan\s*-?\s*film\b/i,
    /\bunofficial\b/i,
    /\balternate\b/i,
    /\balternative version\b/i,
    /\btribute\b/i,
    /\bparody\b/i,
    /\breaction\b/i,
    /\bcover\b/i,
    /\bremix\b/i,
    /\bmashup\b/i,
    /\bkaraoke\b/i,
    /\binstrumental\b/i,
    /\bcompilation\b/i,
    /\bslowed\b/i,
    /\bsped ?up\b/i,
    /\bnightcore\b/i,
    /\b8-?bit\b/i,
    /\bfull album\b/i
];
function titleLooksDisqualified(title) {
    return DISQUALIFYING_TITLE_PATTERNS.some(re => re.test(title || ''));
}

// A video whose length differs from the song's by more than this almost
// certainly isn't a genuine candidate at all (wrong song, a compilation, a
// full alternate edit) - not worth the bandwidth of even downloading its
// audio to check further. This is DELIBERATELY loose: it's only a cheap
// pre-filter for "is this worth analyzing", not the thing that decides
// whether a video is actually in sync. That decision now belongs to the
// audio-verification step below (findAudioVerifiedMusicVideo), which
// listens to the actual audio instead of guessing from total runtime - a
// video can pass this duration check and still fail verification (a
// different edit that happens to be a similar length), and in principle a
// video could fail a tighter duration check yet still be a perfectly
// synced upload (a long spoken intro) - verification is what actually
// decides that now, this just avoids wasting a download on the obviously
// wrong ones.
const MUSIC_VIDEO_MAX_DURATION_DIFF_MS = 60000;

// "PT3M45S" / "PT1H2M3S" -> milliseconds (null if unparseable, e.g. live "P0D").
function parseIsoDurationMs(iso) {
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso || '');
    if (!m) return null;
    const ms = ((+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0)) * 1000;
    return ms > 0 ? Math.round(ms) : null;
}

// --- Item 9: minimize YouTube Data API quota usage --------------------------
// Default quota is 10,000 units/day per project. search.list costs 100
// units/call; playlistItems.list, channels.list and videos.list each cost
// only 1. Every new track used to cost at least 200 units (one search.list
// for the video candidate, one for the reference audio) before any actual
// matching happened - easily exhausted once a few events are running at
// once (this project has already hit 429 quotaExceeded in production). The
// functions below try a 1-unit path first - an artist's own channel
// uploads, once that channel is known - and only fall back to the 100-unit
// search.list when a channel can't be confidently identified or its
// uploads don't contain anything usable.

const YOUTUBE_DAILY_QUOTA_BUDGET = Number(process.env.YOUTUBE_DAILY_QUOTA_BUDGET) || 10000;
const YOUTUBE_QUOTA_SAFETY_MARGIN_UNITS = 300; // stop issuing search.list well before actually hitting the wall

let youtubeQuotaUsedToday = 0;
let youtubeQuotaDayKey = null;

// Resets at midnight Pacific, matching Google's own daily quota reset.
// Uses Intl's timezone handling rather than a manual UTC offset so DST is
// handled for free.
function youtubeQuotaDateKey() {
    return new Date().toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles' });
}

// =========================================================
// YOUTUBE API: QUOTA, SEARCH & CACHES
// Daily quota tracking, backoff, artist uploads, text search
// =========================================================

function youtubeQuotaRolloverIfNeeded() {
    const key = youtubeQuotaDateKey();
    if (key !== youtubeQuotaDayKey) {
        youtubeQuotaDayKey = key;
        youtubeQuotaUsedToday = 0;
    }
}

// Call BEFORE issuing a request of the given cost. Cheap (1-unit) calls are
// allowed right up to the real limit; only the expensive search.list calls
// respect the extra safety margin, since those are what actually drives
// exhaustion, and it's safe to just skip one (falling back to "couldn't
// verify this track right now") rather than degrade a 1-unit lookup that
// was already going to happen anyway.
function youtubeQuotaAvailable(units) {
    youtubeQuotaRolloverIfNeeded();
    const margin = units >= 100 ? YOUTUBE_QUOTA_SAFETY_MARGIN_UNITS : 0;
    return (youtubeQuotaUsedToday + units) <= (YOUTUBE_DAILY_QUOTA_BUDGET - margin);
}

// Counts every moment a YouTube lookup FAILED or was SKIPPED (quota budget out,
// HTTP error, network error, missing key). An empty result that follows any
// of these is "we couldn't ask", not "there's nothing there" - callers snapshot
// this before a lookup and compare after, and must never cache or persist a
// "no match" conclusion if it moved. (Being global, an unrelated failure in a
// concurrent lookup can also move it - that only errs toward "retry later",
// never toward wrongly caching a miss.)
let youtubeFailureCount = 0;
function youtubeNoteFailure(reason) {
    youtubeFailureCount++;
    console.warn(`[MUSIC VIDEO] YouTube lookup failed/skipped (${reason}) - result will not be cached as a miss.`);
}

function youtubeQuotaRecord(units, callType, detail) {
    youtubeQuotaRolloverIfNeeded();
    youtubeQuotaUsedToday += units;
    console.log(`[MUSIC VIDEO] YouTube API: ${callType} cost ${units} unit(s) (${youtubeQuotaUsedToday}/${YOUTUBE_DAILY_QUOTA_BUDGET} used today)${detail ? ' - ' + detail : ''}`);
}

// Wraps a single YouTube Data API fetch with capped exponential backoff on
// 429 specifically (quota/rate-limit responses). Previously a 429 just got
// logged and given up on immediately, re-triable by the very next poll,
// which did nothing but spend the retry hitting the same wall again. Any
// other failure (network error, 5xx, malformed response) still fails
// immediately, same as before - backoff only makes sense for "the server is
// telling me to wait", not general errors.
async function youtubeFetchWithBackoff(url, maxRetries = 2) {
    let attempt = 0;
    while (true) {
        const res = await fetch(url);
        if (res.status !== 429 || attempt >= maxRetries) return res;
        const waitMs = 500 * Math.pow(3, attempt); // 500ms, then 1500ms
        await new Promise(r => setTimeout(r, waitMs));
        attempt++;
    }
}

// videoIds -> Map<videoId, durationMs>. Pulled out of youtubeSearchVideos so
// both the search.list path and the new cheap artist-uploads path below can
// share this exact 1-unit lookup instead of each keeping their own copy.
async function youtubeFetchDurations(videoIds) {
    if (videoIds.length === 0) return new Map();
    if (!youtubeQuotaAvailable(1)) { youtubeNoteFailure('videos.list skipped, quota budget exhausted'); return new Map(); }
    try {
        const res = await youtubeFetchWithBackoff(`https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${videoIds.join(',')}&key=${YOUTUBE_API_KEY}`);
        youtubeQuotaRecord(1, 'videos.list', `${videoIds.length} video(s), duration lookup`);
        if (!res.ok) { youtubeNoteFailure(`videos.list returned ${res.status}`); return new Map(); }
        const data = await res.json();
        return new Map((data.items || []).map(i => [i.id, parseIsoDurationMs(i.contentDetails?.duration)]));
    } catch (e) {
        console.error('[MUSIC VIDEO] YouTube duration lookup failed:', e.message);
        youtubeNoteFailure('videos.list threw');
        return new Map();
    }
}


// One videos.list call (1 quota unit) that says whether a YouTube video can
// actually be PLAYED inside our embedded player. Cached 30 min per video.
// Returns { ok, embeddable, ... } or { ok:false, unknown:true } when it could
// not be checked (no key / quota / network) - unknown never blocks playback.
const youtubeCheckCache = new Map();
async function youtubeCheckVideo(id) {
    const hit = youtubeCheckCache.get(id);
    if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.result;
    let result;
    if (!YOUTUBE_API_KEY) result = { unknown: true, reason: 'YOUTUBE_API_KEY not set' };
    else if (!youtubeQuotaAvailable(1)) result = { unknown: true, reason: 'daily YouTube quota budget used up' };
    else {
        try {
            const r = await youtubeFetchWithBackoff(`https://www.googleapis.com/youtube/v3/videos?part=status,snippet,contentDetails&id=${encodeURIComponent(id)}&key=${YOUTUBE_API_KEY}`);
            youtubeQuotaRecord(1, 'videos.list', 'catalog video check');
            if (!r.ok) result = { unknown: true, reason: 'YouTube API returned ' + r.status };
            else {
                const item = ((await r.json()).items || [])[0];
                if (!item) result = { exists: false, embeddable: false, problem: 'This video does not exist, or it is private/deleted.' };
                else {
                    const st = item.status || {};
                    const blocked = (item.contentDetails && item.contentDetails.regionRestriction && item.contentDetails.regionRestriction.blocked) || [];
                    let problem = null;
                    if (st.embeddable === false) problem = 'The owner has disabled embedding, so it can never play on the display. Use a different upload of this video.';
                    else if (st.privacyStatus === 'private') problem = 'This video is private.';
                    else if (st.uploadStatus && st.uploadStatus !== 'processed') problem = 'YouTube has not finished processing this video.';
                    result = { exists: true, embeddable: st.embeddable !== false, privacyStatus: st.privacyStatus, title: item.snippet && item.snippet.title, channel: item.snippet && item.snippet.channelTitle,
                               durationMs: parseIsoDurationMs(item.contentDetails && item.contentDetails.duration), regionBlockedIn: blocked.length ? blocked : undefined, problem };
                }
            }
        } catch (e) { result = { unknown: true, reason: 'check failed: ' + e.message }; }
    }
    youtubeCheckCache.set(id, { at: result.unknown ? Date.now() - 29 * 60 * 1000 : Date.now(), result }); // unknown results are re-tried after ~1 min
    return result;
}

// artistNameNormalized -> uploads playlist ID, or null if none could be
// confidently identified. Deliberately permanent/in-memory only (not
// persisted like verifiedMusicVideoCache) - losing it on a restart just
// costs the next track by that artist one extra search.list call, a far
// smaller loss than losing real audio-verification work would be.
// artistChannelInFlight de-dupes concurrent lookups the same way
// verificationInFlight does for trackId in triggerMusicVideoVerification -
// several tracks by the same artist queued close together share one search
// instead of each starting their own.
const artistChannelCache = new Map();
const artistChannelInFlight = new Map();

// Cheap first guess at an artist's channel: many official artist/VEVO
// channels have a predictable handle (@artistname, @artistnameVEVO). This
// costs 1 unit per guess via channels.list?forHandle= - trying two guesses
// (2 units total) before ever reaching for the 100-unit search.list below
// is a strict improvement whenever it hits, and costs nothing extra when it
// doesn't (the search.list fallback still runs exactly as before). Verifies
// the returned channel's own title actually contains the artist name before
// trusting it - a handle guess resolving to some unrelated channel that
// happens to exist under that name is the one way this could go wrong, so
// it gets the same sanity check the search.list path already applies.
async function tryResolveChannelByHandle(artistName) {
    const slug = artistName.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!slug) return null;
    const key = normalizeForMatch(artistName);
    for (const handle of [slug, `${slug}vevo`]) {
        if (!youtubeQuotaAvailable(1)) { youtubeNoteFailure('channels.list skipped, quota budget exhausted'); return null; }
        try {
            const res = await youtubeFetchWithBackoff(`https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails&forHandle=${encodeURIComponent('@' + handle)}&key=${YOUTUBE_API_KEY}`);
            youtubeQuotaRecord(1, 'channels.list', `handle guess "@${handle}" for "${artistName}"`);
            if (res.ok) {
                const data = await res.json();
                const item = data.items?.[0];
                if (item && normalizeForMatch(item.snippet?.title || '').includes(key)) {
                    return item.contentDetails?.relatedPlaylists?.uploads || null;
                }
            } else {
                youtubeNoteFailure(`channels.list returned ${res.status}`);
            }
        } catch (e) {
            console.error(`[MUSIC VIDEO] Handle guess "@${handle}" failed for "${artistName}":`, e.message);
            youtubeNoteFailure('channels.list threw');
        }
    }
    return null;
}

// The reference-audio lookup and the video-candidate lookup for the SAME
// track both end up calling youtubeListArtistUploads for the same artist -
// without this, that's two playlistItems.list + two videos.list calls per
// track instead of one. Short TTL (not permanent, unlike artistChannelCache
// above) because an artist's actual uploads genuinely change over time; this
// is about collapsing near-simultaneous calls for the same track (and
// nearby calls for other tracks by the same artist), not caching a channel's
// contents indefinitely.
//
// artistUploadsListInFlight closes a real race the cache alone didn't:
// several DIFFERENT tracks by the same artist verified concurrently (e.g.
// a big backlog of queued tracks all triggering at once on server
// restart) each call this function before any of them finish, so each one
// sees an empty cache and fetches independently - four duplicate
// playlistItems.list calls for the same artist within a couple of seconds
// was observed in production logs. Same fix as artistChannelInFlight above,
// applied one level down: the first caller's in-flight promise is what
// every concurrent caller for that playlist ID awaits, not a fresh fetch.
const ARTIST_UPLOADS_LIST_TTL_MS = 6 * 60 * 60 * 1000;
const artistUploadsListCache = new Map(); // uploadsPlaylistId -> { videos, fetchedAt }
const artistUploadsListInFlight = new Map(); // uploadsPlaylistId -> Promise<videos>

// Pages through the channel's uploads (50 per page, 1 unit each, plus 1 unit
// for that page's durations) instead of only reading the newest page. Big
// artist channels have hundreds of videos, so the official video for an older
// single is nowhere near the first page - reading only page one made most
// songs look like they had no video. ~2 units per page, capped, and the whole
// list is then cached and shared by every track of that artist.
const ARTIST_UPLOADS_MAX_PAGES = 12; // up to ~600 videos, ~24 units worst case per artist
async function fetchArtistUploadsList(uploadsPlaylistId, artistName, maxResults) {
    const pageSize = Math.min(50, maxResults || 50);
    const all = [];
    let pageToken = '';
    try {
        for (let page = 0; page < ARTIST_UPLOADS_MAX_PAGES; page++) {
            if (!youtubeQuotaAvailable(1)) { youtubeNoteFailure('playlistItems.list skipped, quota budget exhausted'); break; }
            const res = await youtubeFetchWithBackoff(`https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=${pageSize}&playlistId=${uploadsPlaylistId}${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}&key=${YOUTUBE_API_KEY}`);
            youtubeQuotaRecord(1, 'playlistItems.list', `uploads for "${artistName}" (page ${page + 1})`);
            if (!res.ok) { youtubeNoteFailure(`playlistItems.list returned ${res.status}`); break; }
            const data = await res.json();
            const videos = (data.items || [])
                .map(item => ({
                    videoId: item.snippet?.resourceId?.videoId,
                    title: item.snippet?.title || '',
                    channelTitle: item.snippet?.channelTitle || '',
                    durationMs: null
                }))
                .filter(v => v.videoId);
            if (videos.length > 0) {
                const durations = await youtubeFetchDurations(videos.map(v => v.videoId));
                videos.forEach(v => { v.durationMs = durations.get(v.videoId) ?? null; });
                all.push(...videos);
            }
            pageToken = data.nextPageToken || '';
            if (!pageToken) break;
        }
    } catch (e) {
        console.error(`[MUSIC VIDEO] Artist-uploads lookup failed for "${artistName}":`, e.message);
        youtubeNoteFailure('playlistItems.list threw');
    }
    return all;
}

// The cheap path: list an artist's own uploads (1 unit) and let the
// existing downstream filtering (title/duration matching in
// getReferenceAudioEnvelope, disqualification rules in
// findAudioVerifiedMusicVideo) pick out whatever's usable from it - same
// shape of result as youtubeSearchVideos, so callers can fall back to that
// without a special case. Tries each artist name in order (a feat. credit
// after the primary artist, say) and stops at the first channel that
// actually has uploads to offer.
async function youtubeListArtistUploads(artistNames, maxResults = 50) { // maxResults = page size
    for (const artistName of artistNames) {
        const uploadsPlaylistId = await resolveArtistUploadsPlaylistId(artistName);
        if (!uploadsPlaylistId) continue;

        const cached = artistUploadsListCache.get(uploadsPlaylistId);
        if (cached && (Date.now() - cached.fetchedAt) < ARTIST_UPLOADS_LIST_TTL_MS) {
            if (cached.videos.length > 0) return cached.videos;
            continue;
        }

        let promise = artistUploadsListInFlight.get(uploadsPlaylistId);
        if (!promise) {
            const failuresBefore = youtubeFailureCount;
            promise = fetchArtistUploadsList(uploadsPlaylistId, artistName, maxResults).then(videos => {
                // A list fetched during a failure (quota out, HTTP error, or
                // durations missing) is incomplete - don't let it sit in the
                // cache for the TTL and keep every track by this artist
                // looking like it has no usable video.
                if (youtubeFailureCount === failuresBefore) {
                    artistUploadsListCache.set(uploadsPlaylistId, { videos, fetchedAt: Date.now() });
                }
                return videos;
            });
            artistUploadsListInFlight.set(uploadsPlaylistId, promise);
            promise.finally(() => artistUploadsListInFlight.delete(uploadsPlaylistId));
        }

        const videos = await promise;
        if (videos.length > 0) return videos;
    }
    return [];
}

async function resolveArtistUploadsPlaylistId(artistName) {
    const key = normalizeForMatch(artistName);
    if (!key) return null;
    if (artistChannelCache.has(key)) return artistChannelCache.get(key);
    if (artistChannelInFlight.has(key)) return artistChannelInFlight.get(key);

    const promise = (async () => {
        const failuresBefore = youtubeFailureCount;
        let uploadsPlaylistId = await tryResolveChannelByHandle(artistName);
        try {
            if (!uploadsPlaylistId && !youtubeQuotaAvailable(100)) youtubeNoteFailure('channel search.list skipped, quota budget exhausted');
            if (!uploadsPlaylistId && youtubeQuotaAvailable(100)) {
                const searchRes = await youtubeFetchWithBackoff(`https://www.googleapis.com/youtube/v3/search?part=snippet&type=channel&maxResults=3&q=${encodeURIComponent(artistName + ' official')}&key=${YOUTUBE_API_KEY}`);
                youtubeQuotaRecord(100, 'search.list', `channel lookup for "${artistName}"`);
                if (!searchRes.ok) youtubeNoteFailure(`channel search.list returned ${searchRes.status}`);
                if (searchRes.ok) {
                    const searchData = await searchRes.json();
                    const candidateId = (searchData.items || [])
                        .map(i => ({ channelId: i.id?.channelId, title: i.snippet?.channelTitle || '' }))
                        .find(c => c.channelId && normalizeForMatch(c.title).includes(key))?.channelId;
                    if (candidateId && youtubeQuotaAvailable(1)) {
                        const channelRes = await youtubeFetchWithBackoff(`https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id=${candidateId}&key=${YOUTUBE_API_KEY}`);
                        youtubeQuotaRecord(1, 'channels.list', `uploads playlist for "${artistName}"`);
                        if (channelRes.ok) {
                            const channelData = await channelRes.json();
                            uploadsPlaylistId = channelData.items?.[0]?.contentDetails?.relatedPlaylists?.uploads || null;
                        } else {
                            youtubeNoteFailure(`channels.list returned ${channelRes.status}`);
                        }
                    }
                }
            }
        } catch (e) {
            console.error(`[MUSIC VIDEO] Channel resolution failed for "${artistName}":`, e.message);
            youtubeNoteFailure('channel resolution threw');
        }
        // Cache the miss too, not just a hit - an artist with no confidently
        // identifiable channel shouldn't cost a fresh search.list on every
        // single track of theirs that ever gets requested.
        // ...but only a REAL miss. A miss recorded while the quota was out
        // (or a request failed) would otherwise stick for the life of the
        // process, long after the quota resets.
        if (uploadsPlaylistId || youtubeFailureCount === failuresBefore) {
            artistChannelCache.set(key, uploadsPlaylistId);
        }
        return uploadsPlaylistId;
    })();

    artistChannelInFlight.set(key, promise);
    try {
        return await promise;
    } finally {
        artistChannelInFlight.delete(key);
    }
}

// Tries the cheap artist-uploads path first, only spending a search.list
// call if that comes back empty (no identifiable channel, or that channel's
// uploads don't contain anything usable). This is what both call sites
// below should use instead of calling youtubeSearchVideos directly.
async function youtubeFindCandidates(artistNames, fallbackQuery, songTitle, songDurationMs, forReference = false, allowPaidSearch = true) {
    const cheap = await youtubeListArtistUploads(artistNames);
    if (cheap.length > 0) {
        // Only trust the cheap list if it holds something that could actually
        // pass the same rules applied later (song named in the title, not a
        // live/lyric/audio upload - unless this is the reference-audio lookup,
        // which WANTS an audio upload - and roughly the right length).
        // "Contains the song name" alone isn't enough: a live version
        // ("Love Again (Live From Mexico)") satisfied it while the real video
        // was elsewhere, so the paid search below never ran.
        const core = normalizeForMatch(coreSongTitle(songTitle));
        const maxDiff = forReference ? MUSIC_VIDEO_REFERENCE_MAX_DURATION_DIFF_MS : (MV_AUDIO_VERIFY_ENABLED ? MUSIC_VIDEO_MAX_DURATION_DIFF_MS : Math.max(MUSIC_VIDEO_DURATION_ONLY_MAX_DIFF_MS, MV_GUESS_INTRO_ENABLED ? MV_MAX_INTRO_GUESS_MS : 0));
        const usable = v => {
            if (!normalizeForMatch(v.title).includes(core)) return false;
            if (!forReference && titleLooksDisqualified(v.title)) return false;
            if (songDurationMs && typeof v.durationMs === 'number' && Math.abs(v.durationMs - songDurationMs) > maxDiff) return false;
            return true;
        };
        if (!core || cheap.some(usable)) return cheap;
    }
    if (!allowPaidSearch) return cheap;
    const searched = await youtubeSearchVideos(fallbackQuery);
    searched.fromSearch = true;
    return searched;
}

// Raw YouTube Data API v3 text search, restricted to embeddable videos.
// Returns [] on any failure (missing key, quota exhausted, network) rather
// than throwing - a YouTube outage should just mean "no music video for
// this track", never a broken poll for the display. This is the expensive
// fallback (100 units) - see youtubeFindCandidates above, which tries the
// cheap artist-uploads path first and only reaches this when that comes up
// empty.
async function youtubeSearchVideos(query, maxResults = 10) {
    if (!YOUTUBE_API_KEY) {
        console.error('[MUSIC VIDEO] YOUTUBE_API_KEY is not set - skipping search.');
        youtubeNoteFailure('YOUTUBE_API_KEY not set');
        return [];
    }
    if (!youtubeQuotaAvailable(100)) {
        console.warn(`[MUSIC VIDEO] Skipping search.list for "${query}" - daily YouTube quota budget exhausted, falling back to ambient visuals for this track.`);
        youtubeNoteFailure('search.list skipped, quota budget exhausted');
        return [];
    }
    try {
        const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=${maxResults}&q=${encodeURIComponent(query)}&key=${YOUTUBE_API_KEY}`;
        const res = await youtubeFetchWithBackoff(url);
        youtubeQuotaRecord(100, 'search.list', query);
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            console.error(`[MUSIC VIDEO] YouTube search returned ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
            youtubeNoteFailure(`search.list returned ${res.status}`);
            return [];
        }
        const data = await res.json();
        const videos = (data.items || [])
            .map(item => ({
                videoId: item.id?.videoId,
                title: item.snippet?.title || '',
                channelTitle: item.snippet?.channelTitle || '',
                durationMs: null
            }))
            .filter(v => v.videoId);
        // One cheap videos.list call (1 unit for all candidates together) to
        // get each video's real length. If it fails, durationMs stays null
        // and pickBestMusicVideo then refuses every candidate: a video whose
        // length can't be checked can't be trusted to be in sync.
        if (videos.length > 0) {
            const durations = await youtubeFetchDurations(videos.map(v => v.videoId));
            videos.forEach(v => { v.durationMs = durations.get(v.videoId) ?? null; });
        }
        return videos;
    } catch (e) {
        console.error('[MUSIC VIDEO] YouTube search failed:', e.message);
        youtubeNoteFailure('search.list threw');
        return [];
    }
}

// =========================================================
// VIDEO PICKING & VERIFICATION
// Best-video choice, audio matching, intro offsets, frame / safety checks
// =========================================================

// Strips everything from the first bracketed qualifier - "(feat. X)",
// "(Radio Edit)", "[Explicit]" - or the first " - " separator onward,
// whichever comes first, leaving just the song's own name to match
// against. Spotify decorates track titles with all sorts of suffixes
// after one of those two separators - "- Sped Up Version", "- Remix",
// "- Radio Edit", "- Live", "- feat. X", "(with X)" - that essentially
// never appear on the actual official video's title, so keeping them in
// the string being matched was rejecting plenty of genuinely correct
// videos, not just wrong ones. A bare hyphen with no surrounding spaces
// (as in "Anti-Hero") isn't a separator here and is left alone.
function coreSongTitle(title) {
    return (title || '')
        .split(/[\(\[]/)[0]
        .split(/\s-\s/)[0]
        .trim();
}

// Runs every strictness rule in one place, in order, against the search
// results for one track - the first candidate to pass all of them (and
// that hasn't already failed sync/playback for this exact track - see
// excludeVideoIds) is the one offered. No candidate passing means no
// match at all, not a fallback to a looser rule.
function pickBestMusicVideo(candidates, artistNames, excludeVideoIds, trackDurationMs, trackTitle) {
    if (!trackDurationMs) return null;
    // Without this, a candidate only had to come from the right channel,
    // not lyric/audio, and land within the duration window to be offered -
    // nothing ever actually confirmed it was a video FOR THIS SONG. An
    // artist with several tracks of similar length could have a totally
    // different one of their own videos picked and pass every check. This
    // is deliberately a substring match on the core title (not exact
    // equality) so "Official Video" suffixes, punctuation, and spelled-out
    // features don't sink an otherwise-correct match.
    const trackCore = normalizeForMatch(coreSongTitle(trackTitle));
    if (!trackCore) return null;
    const eligible = [];
    candidates.forEach((v, index) => {
        if (excludeVideoIds.has(v.videoId)) return;
        if (titleLooksDisqualified(v.title)) return;
        if (!channelMatchesAnyArtist(v.channelTitle, artistNames)) return;
        if (!normalizeForMatch(v.title).includes(trackCore)) return;
        if (typeof v.durationMs !== 'number') return; // length unknown -> can't verify sync
        const diff = Math.abs(v.durationMs - trackDurationMs);
        if (diff > MUSIC_VIDEO_MAX_DURATION_DIFF_MS) return;
        // Closest length wins (bucketed to 0.5s so YouTube's whole-second
        // rounding doesn't outrank search relevance); ties keep search order.
        eligible.push({ v, bucket: Math.round(diff / 500), index });
    });
    eligible.sort((a, b) => (a.bucket - b.bucket) || (a.index - b.index));
    return eligible.length ? eligible[0].v : null;
}

// --- Audio-verified matching ---------------------------------------------
// The old approach only checked total video length against the track's
// length, then guessed the intro offset by looking for literal silence at
// the front. Both were weak proxies for the thing that actually matters:
// is this video's audio the SAME RECORDING as the track, in step with it,
// start to finish? A video can be the right length while being a
// different edit throughout (a longer bridge, a shorter outro cancelling
// each other out) - no fixed offset fixes that, and it can have a
// perfectly real, non-silent cold open (dialogue, a sound effect, a drum
// count-in) that the silence detector simply never saw.
//
// This replaces both checks with one: pull a chunk of audio from a
// candidate video, pull a chunk of REFERENCE audio for the same track
// (a plain official-audio upload - see getReferenceAudioEnvelope), and
// directly compare them. That gives both a precise offset (however the
// intro is built, silent or not) AND a confidence score that tells us
// whether the video is really the same recording all the way through
// (see findAudioVerifiedMusicVideo below) - not just "the same length".

// How many seconds of audio to pull from the front of each track/video for
// comparison. Long enough to give the correlation something to lock onto
// even through a real intro; short enough to keep every download+decode
// bounded regardless of how long the actual song runs.
const MUSIC_VIDEO_AUDIO_WINDOW_SEC = 100;
// Coarse loudness samples per second. Deliberately low-resolution: this
// compares OVERALL ENERGY OVER TIME (like a rough amplitude envelope), not
// raw waveform, which is what makes it tolerant of two different YouTube
// encodes of the same recording (different loudness normalization, EQ,
// bitrate) - the actual waveforms differ, but the loudness contour over
// time doesn't.
const MUSIC_VIDEO_ENVELOPE_RATE_HZ = 50;
const MUSIC_VIDEO_PCM_SAMPLE_RATE = 4000; // decode rate fed into the envelope reducer, not the final resolution
const MUSIC_VIDEO_SAMPLES_PER_ENVELOPE_POINT = MUSIC_VIDEO_PCM_SAMPLE_RATE / MUSIC_VIDEO_ENVELOPE_RATE_HZ;
// How far off the front the true offset could plausibly be - generous
// enough for any real cold open, tight enough to keep the search cheap.
const MUSIC_VIDEO_MAX_OFFSET_SEARCH_SEC = 20;
// A genuine full-length match against a same-length window scores at or
// near 1.0 even across different encodes/loudness (tested up to ~1.0 on
// clean and re-encoded audio); a video that only matches for PART of the
// window (a different edit partway through) lands roughly mid-range
// (~0.4-0.5); unrelated audio scores near 0. 0.55 sits cleanly above the
// "partial match" band, so a video only has to clear it if the correlation
// found a genuine match across the WHOLE analyzed window, not just a
// portion of it.
const MUSIC_VIDEO_MATCH_ACCEPT_CONFIDENCE = 0.55;
// Reference audio (see getReferenceAudioEnvelope) is expected to be the
// exact studio master - its own runtime should match Spotify's reported
// duration almost exactly, unlike a "video" candidate which may
// legitimately run longer. A wide gap here means we found someone's cover,
// a remix, or the wrong song entirely - not something worth trusting as
// ground truth.
const MUSIC_VIDEO_REFERENCE_MAX_DURATION_DIFF_MS = 4000;
const MUSIC_VIDEO_MAX_CANDIDATES_TO_VERIFY = 5;
// Audio verification is now ON by default. It used to be opt-in
// (MV_AUDIO_VERIFY=1) because most songs had no reference audio to check
// against - channelMatchesAnyArtist only recognized an exact "ArtistName" or
// "ArtistNameVEVO" channel, so it was blind to YouTube's auto-generated
// "<Artist> - Topic" channels, which exist for nearly every commercially
// distributed track and are exactly the plain, no-video studio-master upload
// this needs as ground truth. With channelIsArtistTopicChannel now
// recognizing those, a real reference is findable for the large majority of
// songs, so there's no longer a good reason to skip verification and just
// assume introOffsetMs: 0 - that assumption was the direct cause of videos
// playing consistently ahead of or behind the audio (ahead for a trimmed
// edit missing the song's true start, behind for a video with a real front
// intro), forever, with nothing to ever correct it. Set MV_AUDIO_VERIFY=0 to
// go back to the old no-download shortcut if ytdl load/quota becomes a
// problem; there is no per-venue/admin toggle for this on purpose.
const MV_AUDIO_VERIFY_ENABLED = process.env.MV_AUDIO_VERIFY !== '0';
const MUSIC_VIDEO_DURATION_ONLY_MAX_DIFF_MS = Number(process.env.MV_MAX_DURATION_DIFF_MS) || 3000;
// An official video that runs LONGER than the song (cold open / intro) can't
// be offset-checked without downloading audio, so by default its extra length
// is assumed to be an intro: the video is offered right away with that offset
// (video position = song position + extra length). A background audio check
// then replaces the guess with the measured offset when it can (see
// mvMaybeUpgradeGuess). Set MV_GUESS_INTRO=0 to disable guessing; the cap is
// MV_MAX_INTRO_GUESS_MS (default 20s).
const MV_GUESS_INTRO_ENABLED = process.env.MV_GUESS_INTRO !== '0';
const MV_MAX_INTRO_GUESS_MS = Number(process.env.MV_MAX_INTRO_GUESS_MS) || 20000;
// Ceiling for even ATTEMPTING to measure where the song starts inside a
// longer video. Above this, a duration difference this large is more likely
// a different edit/mislabeled video than a plain intro, so it's left alone
// rather than downloading many minutes of audio to check.
const MV_MAX_INTRO_SEARCH_MS = Number(process.env.MV_MAX_INTRO_SEARCH_MS) || 6 * 60 * 1000;

// Finds the exact point a video's audio lines up with the (intro-free)
// reference audio, instead of assuming the whole extra length is an intro.
// Downloads only as much of the candidate as needed to reach past the
// expected song start, and searches a lag window sized to match - the old
// fixed 20s search could never find an intro longer than 20s no matter what
// called it.
async function measureIntroOffset(videoId, refEnvelope, expectedExtraMs) {
    const windowSec = Math.min(600, Math.ceil(expectedExtraMs / 1000) + MUSIC_VIDEO_AUDIO_WINDOW_SEC + 15); // full ref length as buffer, or the 80% overlap requirement in crossCorrelateEnvelopes always fails at the true lag
    const lagSec = Math.min(400, Math.ceil(expectedExtraMs / 1000) + 15);
    const envelope = await extractAudioEnvelope(videoId, windowSec);
    if (!envelope) return null;
    const { videoLeadMs, confidence } = crossCorrelateEnvelopes(refEnvelope, envelope, lagSec);
    if (confidence < MUSIC_VIDEO_MATCH_ACCEPT_CONFIDENCE || videoLeadMs < 0) return null;
    return { introOffsetMs: videoLeadMs, confidence };
}
const MUSIC_VIDEO_AUDIO_DOWNLOAD_TIMEOUT_MS = 20000;
// A small negative measured offset is just noise around a true ~0 (the
// video's content genuinely starts right at its own front) - the display
// already clamps the applied offset at 0 (see mvTargetSec), so nothing
// further to do there. A LARGE negative offset means something different:
// the video is missing content the reference has at ITS start (a trimmed
// intro) - the video's own 0:00 is actually already partway into the song.
// A positive-only "start further into the video" offset cannot fix that
// (there's no "start further into the song" equivalent on this side), so
// past this tolerance the candidate is rejected outright rather than
// clamped, same as any other confirmed non-match.
const MUSIC_VIDEO_NEGATIVE_OFFSET_NOISE_TOLERANCE_MS = 500;

// Downloads audioonly from a YouTube video and reduces it to a coarse
// loudness-over-time envelope. Resolves to null (never throws/rejects) on
// any failure - a broken download just means "can't verify this one",
// never a crash or a hung request; callers already treat null as "skip
// this candidate" or "couldn't confirm anything either way", per their own
// comments below.
function extractAudioEnvelope(videoId, maxDurationSec) {
    return withYtdlGate(() => extractAudioEnvelopeRaw(videoId, maxDurationSec));
}
function extractAudioEnvelopeRaw(videoId, maxDurationSec) {
    return new Promise((resolve) => {
        let audioStream;
        try {
            audioStream = ytdl(`https://www.youtube.com/watch?v=${videoId}`, {
                quality: 'lowestaudio',
                filter: 'audioonly',
                ...ytdlOpts
            });
        } catch (e) {
            console.error(`[MV-MATCH] Could not open audio stream for ${videoId}:`, e.message);
            return resolve(null);
        }

        let ff;
        try {
            ff = spawn(getFfmpegPath(), [
                '-i', 'pipe:0',
                '-t', String(maxDurationSec),
                '-ac', '1',
                '-ar', String(MUSIC_VIDEO_PCM_SAMPLE_RATE),
                '-f', 's16le',
                'pipe:1'
            ]);
        } catch (e) {
            console.error(`[MV-MATCH] Could not start ffmpeg for ${videoId}:`, e.message);
            return resolve(null);
        }

        const chunks = [];
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve(result);
        };

        const timeout = setTimeout(() => {
            try { ff.kill('SIGKILL'); } catch (e) { /* already gone */ }
            finish(null);
        }, MUSIC_VIDEO_AUDIO_DOWNLOAD_TIMEOUT_MS);

        ff.stdout.on('data', (chunk) => chunks.push(chunk));
        ff.stderr.on('data', () => {}); // ffmpeg's own progress chatter - not needed here
        ff.on('error', (e) => {
            console.error(`[MV-MATCH] ffmpeg error for ${videoId}:`, e.message);
            finish(null);
        });

        audioStream.on('error', (e) => {
            console.error(`[MV-MATCH] Audio stream error for ${videoId}:`, e.message);
            if (/429|too many requests|not a bot|sign in/i.test(String(e.message))) ytdlNoteThrottled();
            try { ff.kill('SIGKILL'); } catch (e2) { /* already gone */ }
            finish(null);
        });
        audioStream.pipe(ff.stdin);

        ff.on('close', () => {
            const buf = Buffer.concat(chunks);
            if (buf.length < MUSIC_VIDEO_PCM_SAMPLE_RATE * 2 * 3) return finish(null); // <3s decoded - not enough to compare
            const samples = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
            const envLen = Math.floor(samples.length / MUSIC_VIDEO_SAMPLES_PER_ENVELOPE_POINT);
            const envelope = new Float64Array(envLen);
            for (let i = 0; i < envLen; i++) {
                let sum = 0;
                const base = i * MUSIC_VIDEO_SAMPLES_PER_ENVELOPE_POINT;
                for (let j = 0; j < MUSIC_VIDEO_SAMPLES_PER_ENVELOPE_POINT; j++) {
                    sum += Math.abs(samples[base + j] / 32768);
                }
                envelope[i] = sum / MUSIC_VIDEO_SAMPLES_PER_ENVELOPE_POINT;
            }
            finish(envelope);
        });
    });
}

// Slides `probeEnvelope` against `refEnvelope` across every lag in the
// search window and returns the lag that maximizes their correlation,
// plus a confidence score (a true Pearson correlation coefficient, -1..1,
// of just the overlapping window at that lag).
//
// IMPORTANT: normalization is computed fresh from each lag's own
// overlapping slice, not from the whole envelope up front. Reusing a
// whole-signal z-score here let short, edge-of-search-range overlaps
// occasionally look like a "perfect" match purely by chance, since a small
// enough slice can agree by coincidence - requiring a large minimum
// overlap AND normalizing per-window is what makes the confidence score
// mean what it's supposed to mean.
function crossCorrelateEnvelopes(refEnvelope, probeEnvelope, maxLagSec, minOverlapFraction = 0.8) {
    const maxLagSamples = Math.round(maxLagSec * MUSIC_VIDEO_ENVELOPE_RATE_HZ);
    const minOverlapSamples = Math.floor(Math.min(refEnvelope.length, probeEnvelope.length) * minOverlapFraction);

    let bestLag = 0;
    let bestScore = -Infinity;

    for (let lag = -maxLagSamples; lag <= maxLagSamples; lag++) {
        const start = Math.max(0, lag);
        const end = Math.min(refEnvelope.length, probeEnvelope.length + lag);
        const overlapLen = end - start;
        if (overlapLen < minOverlapSamples) continue;

        let sumR = 0, sumP = 0;
        for (let i = start; i < end; i++) { sumR += refEnvelope[i]; sumP += probeEnvelope[i - lag]; }
        const meanR = sumR / overlapLen, meanP = sumP / overlapLen;
        let varR = 0, varP = 0, cov = 0;
        for (let i = start; i < end; i++) {
            const dr = refEnvelope[i] - meanR;
            const dp = probeEnvelope[i - lag] - meanP;
            varR += dr * dr; varP += dp * dp; cov += dr * dp;
        }
        const score = cov / (Math.sqrt(varR * varP) || 1e-9);
        if (score > bestScore) { bestScore = score; bestLag = lag; }
    }

    // bestLag > 0 means the PROBE (candidate video) needed to be shifted
    // backward to line up - i.e. it has that much extra lead-in content
    // the reference doesn't. videoLeadMs is the app's existing convention
    // (see mvTargetSec in visual-display.html): a POSITIVE number means
    // "the video needs to seek further ahead of the raw song position by
    // this much" - which is exactly -bestLag in this loop's own indexing
    // (probe[i - lag] means a positive lag shifts probe's timeline back).
    return {
        videoLeadMs: Math.round((-bestLag / MUSIC_VIDEO_ENVELOPE_RATE_HZ) * 1000),
        confidence: bestScore
    };
}

// --- Item 4: static "album cover" rejection, + Item 5: content-moderation
// gate - combined, because item 5 explicitly reuses item 4's sampled
// frames instead of sampling the video twice -----------------------------
// Some uploads billed as the "official video" are just a static image (the
// album cover, usually) with the whole song playing behind it - audio-
// verified genuinely real, since the audio itself is often the actual
// studio master, but not a real MUSIC VIDEO in any sense worth putting on a
// screen at an event. The audio cross-correlation above can't catch this -
// the audio is fine - so item 4 is a second, independent signal: motion.
// Separately, item 5 is a content-safety check: some sampled frame content
// simply shouldn't be shown, regardless of how well it syncs. Both checks
// need frames sampled evenly across the CANDIDATE'S ENTIRE RUNTIME (not
// just the front, unlike the audio check's MUSIC_VIDEO_AUDIO_WINDOW_SEC
// window - a static cover, or a brief inappropriate clip, tacked onto the
// front or back of an otherwise-fine video would sail past a front-loaded
// sample either way) - so rather than each running its own sampling pass,
// they share one: grabFramePairAt below grabs a single frame per timestamp
// and produces BOTH the small JPEG item 5's moderation check needs and the
// even-smaller downscaled grayscale buffer item 4's motion-diff needs, in
// one ffmpeg invocation per timestamp (two mapped outputs, not two seeks).

// How many frames to sample across the whole video. Low - this only needs
// to distinguish "basically nothing ever changes" from "this is a real
// video" (item 4), and to give item 5's moderation check reasonable
// coverage without exploding cost - not to produce a precise motion curve.
// Every extra sample is another ffmpeg process spawned per candidate.
const MUSIC_VIDEO_MOTION_SAMPLE_COUNT = 6;
// Per-frame grab timeout - one stuck/slow sample (a network hiccup on just
// that one ranged request) shouldn't hang the whole check; grabFramePairAt
// just resolves null for that sample instead, same convention as
// everything else in this feature.
const MUSIC_VIDEO_MOTION_FRAME_TIMEOUT_MS = 8000;
// The grayscale frame used for item 4's motion diff is downscaled hard -
// cheap to diff, and coarse enough that ordinary video-compression noise
// between two visually identical frames of a genuinely static image
// doesn't register as "motion".
const MUSIC_VIDEO_MOTION_FRAME_WIDTH = 32;
const MUSIC_VIDEO_MOTION_FRAME_HEIGHT = 18;
// The JPEG frame handed to item 5's moderation check needs to actually be
// legible to a classifier (or a human reviewing flagged content later),
// so it's kept much larger than the motion-diff frame - still small enough
// to keep bandwidth/API payload size down.
const MUSIC_VIDEO_MODERATION_FRAME_WIDTH = 160;
const MUSIC_VIDEO_MODERATION_FRAME_HEIGHT = 90;
// Average per-pixel grayscale difference (0-255 scale) between consecutive
// sampled frames, below which a candidate is treated as a static image.
// START CONSERVATIVE (per the implementation prompt) - this constant has
// not been empirically tuned against a real library of static-cover
// uploads yet, so treat it as a first guess: revisit once there's real
// data on where genuine static-image uploads land versus real videos that
// happen to have long, genuinely still moments (a slow ballad's static
// shot, a held closeup). A low, permissive threshold here only lets more
// through, so it's the safer direction to start from than a high one that
// might reject real videos.
const MUSIC_VIDEO_MOTION_MIN_AVG_DIFF = 4;

// Grabs ONE frame from a YouTube video at a given timestamp and produces
// both representations items 4 and 5 need from it, in a single ffmpeg
// invocation rather than seeking to the same timestamp twice: the JPEG
// (item 5's moderation input) comes out ffmpeg's normal stdout (fd 1), and
// the downscaled grayscale raw buffer (item 4's motion-diff input) comes
// out a second, explicitly mapped output on an extra pipe (fd 3) - Node's
// spawn() is given a 4th stdio slot to receive it. Seeks with `-ss` before
// `-i` against the video's own direct CDN URL (a ranged HTTP request, not
// a full download) rather than piping the whole stream through ytdl the
// way extractAudioEnvelope does - there's no reason to pull minutes of
// video just to grab one frame.
// Resolves to null (never throws/rejects) on any failure, same convention
// as extractAudioEnvelope - a failed sample just means "skip this sample
// point", not a crash.
function grabFramePairAt(videoUrl, timestampSec) {
    return new Promise((resolve) => {
        let ff;
        try {
            ff = spawn(getFfmpegPath(), [
                '-ss', String(Math.max(0, timestampSec)),
                '-i', videoUrl,
                '-map', '0:v:0', '-frames:v', '1',
                '-vf', `scale=${MUSIC_VIDEO_MODERATION_FRAME_WIDTH}:${MUSIC_VIDEO_MODERATION_FRAME_HEIGHT}`,
                '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
                '-map', '0:v:0', '-frames:v', '1',
                '-vf', `scale=${MUSIC_VIDEO_MOTION_FRAME_WIDTH}:${MUSIC_VIDEO_MOTION_FRAME_HEIGHT},format=gray`,
                '-f', 'rawvideo', 'pipe:3'
            ], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
        } catch (e) {
            console.error('[MV-MATCH] Could not start ffmpeg for frame grab:', e.message);
            return resolve(null);
        }

        const jpegChunks = [];
        const grayChunks = [];
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve(result);
        };

        const timeout = setTimeout(() => {
            try { ff.kill('SIGKILL'); } catch (e) { /* already gone */ }
            finish(null);
        }, MUSIC_VIDEO_MOTION_FRAME_TIMEOUT_MS);

        ff.stdout.on('data', (chunk) => jpegChunks.push(chunk));
        ff.stdio[3].on('data', (chunk) => grayChunks.push(chunk));
        ff.stderr.on('data', () => {}); // ffmpeg's own progress chatter - not needed here
        ff.on('error', (e) => {
            console.error('[MV-MATCH] ffmpeg error during frame grab:', e.message);
            finish(null);
        });
        ff.on('close', () => {
            const jpeg = Buffer.concat(jpegChunks);
            const grayBuf = Buffer.concat(grayChunks);
            const expectedGrayBytes = MUSIC_VIDEO_MOTION_FRAME_WIDTH * MUSIC_VIDEO_MOTION_FRAME_HEIGHT; // 1 byte/pixel, grayscale
            if (jpeg.length === 0 || grayBuf.length < expectedGrayBytes) return finish(null);
            finish({ jpeg, gray: grayBuf.subarray(0, expectedGrayBytes) });
        });
    });
}

// Pure helper for item 4: average per-pixel grayscale difference between
// each consecutive pair of already-sampled frames. Low means "looks
// static", high means "looks like a real video". Returns null if fewer
// than 2 frames came back (not enough to compare), which callers treat as
// "couldn't verify this signal" rather than a rejection.
function averageConsecutiveFrameDiff(grayFrames) {
    if (grayFrames.length < 2) return null;
    let totalDiff = 0;
    for (let i = 1; i < grayFrames.length; i++) {
        const a = grayFrames[i - 1], b = grayFrames[i];
        let diff = 0;
        for (let p = 0; p < a.length; p++) diff += Math.abs(a[p] - b[p]);
        totalDiff += diff / a.length;
    }
    return totalDiff / (grayFrames.length - 1);
}

// --- Item 5: content-moderation gate ---------------------------------------
// Self-hosted NSFWJS (MIT-licensed, TensorFlow.js) - classification runs
// fully locally on the frames item 4 already sampled, so there's no
// per-frame API call, no external network dependency at request time, and
// no per-call cost, matching the "$0 recurring cost" requirement.
//
// The model files are deliberately NOT fetched from nsfwjs's own hosted URL
// at runtime - see scripts/fetch-nsfw-model.js, which downloads them ONCE
// and the result gets committed into this repo under models/nsfw/. That
// script needs to be run manually (`node scripts/fetch-nsfw-model.js`)
// before this will do anything other than log a load failure and fall back
// to "not flagged" - see the README note added alongside it.
//
// REJECT-ONLY: this filter's only job is to catch what it can - a `false`
// here means "nothing was detected", NOT "this frame is confirmed safe",
// and it does not guarantee zero unsafe content ever reaches a screen. See
// item 8's family-mode allowlist for a second, human-reviewed layer for
// events that need a stronger guarantee than an automated classifier can
// give. Newly auto-approved matches (family mode off) should ideally be
// surfaced for a human to review AFTER THE FACT, not gated on that review
// before playing at all - there's no admin surface in this codebase for
// that review queue yet. That's a real feature in its own right, so this
// is left as a documentation/architecture note for whoever builds it next,
// not an implementation here.
const getTf = lazyRequire('@tensorflow/tfjs-node');
const getNsfwjs = lazyRequire('nsfwjs');
const tf = new Proxy({}, { get: (_t, prop) => getTf()[prop] });
const nsfwjs = new Proxy({}, { get: (_t, prop) => getNsfwjs()[prop] });

const NSFW_MODEL_PATH = process.env.NSFW_MODEL_PATH || path.join(__dirname, 'models', 'nsfw', 'model.json');
// Porn/Hentai are unambiguous rejections at a moderate confidence. "Sexy"
// (swimwear, suggestive-but-not-explicit) is judged separately and more
// permissively - plenty of entirely normal music videos would otherwise get
// flagged - and only rejected at high confidence. Both are conservative
// first guesses, same convention as MUSIC_VIDEO_MOTION_MIN_AVG_DIFF above:
// there's no real library of flagged/passed videos to tune against yet.
const NSFW_PORN_HENTAI_THRESHOLD = 0.6;
const NSFW_SEXY_THRESHOLD = 0.85;

// Loaded once, lazily, and reused for every frame check - loading the model
// from disk on every call would be needless repeated I/O and TF graph
// construction. A failed load is NOT cached as a permanent failure: the
// next call retries (covers a transient issue, or the model files being
// added after the process already started polling this function).
let nsfwModelPromise = null;
function getNsfwModel() {
    if (!nsfwModelPromise) {
        nsfwModelPromise = nsfwjs.load(`file://${NSFW_MODEL_PATH}`).catch(e => {
            console.error(`[MV-MATCH] Could not load NSFWJS model from ${NSFW_MODEL_PATH}:`, e.message);
            nsfwModelPromise = null;
            throw e;
        });
    }
    return nsfwModelPromise;
}

async function checkFrameSafety(frameBuffer) {
    let model;
    try {
        model = await getNsfwModel();
    } catch (e) {
        // Model missing/unloadable is not evidence about the frame - same
        // "a check that couldn't run is not a flag" convention used
        // everywhere else in this feature (see the catch in the caller).
        return { flagged: false };
    }
    let tensor;
    try {
        tensor = tf.node.decodeImage(frameBuffer, 3);
        const predictions = await model.classify(tensor);
        const scoreOf = name => (predictions.find(p => p.className === name) || {}).probability || 0;
        const flagged = scoreOf('Porn') >= NSFW_PORN_HENTAI_THRESHOLD
            || scoreOf('Hentai') >= NSFW_PORN_HENTAI_THRESHOLD
            || scoreOf('Sexy') >= NSFW_SEXY_THRESHOLD;
        return { flagged, predictions }; // predictions kept for future admin debugging/threshold tuning, not required by callers
    } catch (e) {
        console.error('[MV-MATCH] NSFWJS classification failed:', e.message);
        return { flagged: false };
    } finally {
        if (tensor) tensor.dispose();
    }
}

// Per-video (not per-track) cache of the combined item 4 + item 5 result -
// both are properties of the YOUTUBE VIDEO itself, same reasoning as
// referenceAudioEnvelopeCache below, and combined into one cache (rather
// than one each) because they now share a single frame-sampling pass - see
// the comment above grabFramePairAt. Runtime-only, like the other
// per-video caches on this page: rebuilt fresh on restart, which is fine
// for the motion score (a performance cache, not a safety-critical
// judgment) - the moderation half is reproduced fresh on every restart
// too, which is an intentional trade-off: a persisted moderation verdict
// that later turns out to be wrong (a classifier bug fixed upstream, a
// deliberately reconsidered case) would otherwise survive indefinitely
// with no way to invalidate it, whereas today it's naturally rechecked
// against whatever the provider currently returns after any restart.
// Value: undefined = not checked yet, or { motionScore: number|null,
// moderationFlagged: boolean }.
const frameVerificationCache = new Map();

function computeFrameVerification(videoId, durationMs) {
    return withYtdlGate(() => computeFrameVerificationRaw(videoId, durationMs));
}
async function computeFrameVerificationRaw(videoId, durationMs) {
    if (!durationMs || durationMs <= 0) return { motionScore: null, moderationFlagged: false };
    let info;
    try {
        info = await ytdl.getInfo(`https://www.youtube.com/watch?v=${videoId}`, ytdlOpts);
    } catch (e) {
        console.error(`[MV-MATCH] Could not fetch video info for frame checks on ${videoId}:`, e.message);
        if (/429|too many requests|not a bot|sign in/i.test(String(e.message))) ytdlNoteThrottled();
        return { motionScore: null, moderationFlagged: false, failed: true }; // couldn't RUN the check - not evidence about the video
    }
    // Only pixels matter here - grab the smallest video stream available
    // rather than spending bandwidth on a high-res one just to immediately
    // downscale everything pulled from it.
    const format = ytdl.chooseFormat(info.formats, { quality: 'lowest', filter: 'videoandaudio' })
        || ytdl.chooseFormat(info.formats, { quality: 'lowest', filter: 'video' });
    if (!format || !format.url) return { motionScore: null, moderationFlagged: false, failed: true };

    const durationSec = durationMs / 1000;
    const timestamps = [];
    for (let i = 0; i < MUSIC_VIDEO_MOTION_SAMPLE_COUNT; i++) {
        // Evenly spaced, offset half a slot in from both ends so a sample
        // doesn't land right on a black intro/outro frame that wouldn't be
        // representative of the video's actual content either way.
        timestamps.push(durationSec * (i + 0.5) / MUSIC_VIDEO_MOTION_SAMPLE_COUNT);
    }

    // The one shared sampling pass - see grabFramePairAt's comment for why
    // this replaces what would otherwise be two separate sampling passes
    // (one for item 4, one for item 5).
    // One at a time (was all at once): ten simultaneous ranged requests per
    // candidate is exactly the burst YouTube answers with 429.
    const frames = [];
    for (const t of timestamps) {
        const f = await grabFramePairAt(format.url, t);
        if (f) frames.push(f);
    }

    // Fewer than two frames means the sampling itself failed (ytdl/ffmpeg
    // errors, timeouts) - there's nothing to diff, and that says nothing
    // about whether the video is static.
    if (frames.length < 2) {
        console.error(`[MV-MATCH] Frame sampling produced ${frames.length} usable frame(s) for ${videoId} - treating the check as failed, not as a rejection.`);
        ytdlNoteThrottled(30000);
        return { motionScore: null, moderationFlagged: false, failed: true };
    }

    const motionScore = averageConsecutiveFrameDiff(frames.map(f => f.gray));

    // Item 5's moderation check, run across every sampled frame IN PARALLEL
    // (not sequentially, and not sequentially after the motion score above
    // either - Promise.all here, motion diffing already done synchronously
    // above it). Any single flagged frame rejects the candidate outright;
    // scores are never averaged the way the motion score is.
    let moderationFlagged = false;
    if (frames.length > 0) {
        const results = await Promise.all(frames.map(f => checkFrameSafety(f.jpeg).catch(e => {
            console.error(`[MV-MATCH] Moderation check failed for a frame of ${videoId}:`, e.message);
            return { flagged: false }; // a check that couldn't RUN is not evidence of anything - never treated as a flag
        })));
        moderationFlagged = results.some(r => r && r.flagged);
    }

    return { motionScore, moderationFlagged };
}

// Cached wrapper around computeFrameVerification - see frameVerificationCache
// above. The only call site today (findAudioVerifiedMusicVideo below) can
// call this freely per candidate without worrying about re-sampling the
// same video on a replay or a re-verification at a different event.
async function getFrameVerification(videoId, durationMs) {
    if (frameVerificationCache.has(videoId)) return frameVerificationCache.get(videoId);
    const result = await computeFrameVerification(videoId, durationMs);
    if (!result.failed) frameVerificationCache.set(videoId, result); // never cache a check that couldn't run
    return result;
}

// Per-track cache of "what's the ground-truth audio for this song", global
// across every event on the server (not per-event) - whether video X syncs
// with track Y is a fact about those two YouTube uploads, not about which
// venue happens to be playing it. Runtime-only like the rest of this
// feature's state (musicVideoRuntime, schedulerBoundaryWatch): rebuilt from
// scratch on a restart rather than persisted, which is fine here since
// it's just a performance/reliability cache, never the source of truth.
// Value is `undefined` (key absent) = not looked up yet, `null` = looked up
// and no usable reference audio exists for this track, or the envelope
// itself.
const referenceAudioEnvelopeCache = new Map();

// Per-track cache of the FINAL, audio-verified answer: which video (if any)
// actually syncs with this song, and at what offset. Separate from
// referenceAudioEnvelopeCache above (that one caches the ground-truth audio
// itself; this one caches the conclusion reached from it) and, like it,
// global across every event and never persisted - once any event on the
// server has verified a song, every other event that plays it (including
// a replay at the same event) gets the answer instantly with no re-search,
// no re-download, and no waiting on the placeholder-then-upgrade dance
// below. Value is `undefined` (key absent) = not resolved yet, `null` =
// resolved and confirmed no video syncs, or {videoId, introOffsetMs,
// confidence} for a confirmed match.
const verifiedMusicVideoCache = new Map();

// Converts the live Map to a plain object for JSON persistence (see item 2:
// loadMusicVideoCache/scheduleMusicVideoCacheSave in eventStore.js). Read
// fresh at write time by the debounce in eventStore, not snapshotted here -
// see that function's own comment for why.
// Persisted snapshots are stamped with a schema version. Snapshots written
// before the version existed (or by older code) may contain `null` entries
// that were really "the lookup failed" (quota out, ytdl blocked) recorded as
// "no video exists" - on load those are dropped once so the tracks get
// re-verified. Matches (non-null) are always kept.
const MV_CACHE_SCHEMA_KEY = '__schemaVersion';
const MV_CACHE_SCHEMA_VERSION = 9; // 4: earlier "no match" entries came from candidate lists truncated by the cheap-uploads path (first page only / live versions counted as a hit) - purge once
function musicVideoCacheSnapshot() {
    return { ...Object.fromEntries(verifiedMusicVideoCache), [MV_CACHE_SCHEMA_KEY]: MV_CACHE_SCHEMA_VERSION };
}

// --- Item 8: family-mode safety lists ---------------------------------------
// Independent of verifiedMusicVideoCache above, which only answers "is this
// genuinely the same recording" - a technical-match question. These answer
// "is this appropriate to show a family/school audience", a judgment
// verifiedMusicVideoCache was never meant to carry and that automated content
// moderation (item 5) can't fully guarantee on its own - see the Maroon 5
// "This Love" case: a correctly-matched, official, moderation-passing video
// that's still not appropriate for that audience. Both are global (not
// scoped to one event), since a track that's inappropriate at one school
// event is inappropriate everywhere, and a track a human has already vetted
// as family-safe shouldn't need re-vetting at every event either.
//
// musicVideoDenylist: a hard block, trackId only. Checked ahead of
// everything else - triggerMusicVideoVerification refuses to even start the
// verification pipeline for a denylisted track, and the display route below
// refuses to show one regardless of what verifiedMusicVideoCache says,
// covering the case where a track was verified and cached BEFORE it was
// added to the denylist.
// musicVideoAllowlist: the opposite direction, trackId -> the specific
// {videoId, introOffsetMs} a human has manually approved for family-mode
// playback. Only consulted when an event has an age limit set (maxVideoRating,
// see ensureVisualsConfigs) - with a limit on, an auto-matched track plays its
// video ONLY if it's here, regardless of what the automated pipeline concluded. This
// flips the default from "show unless automatically rejected" to "don't
// show unless a human already approved it", which is the actual point of
// family mode.
const musicVideoDenylist = new Set();
const musicVideoAllowlist = new Map();

function familyListsSnapshot() {
    return { denylist: [...musicVideoDenylist], allowlist: Object.fromEntries(musicVideoAllowlist) };
}

// Finds a plain-audio upload of the track itself (not the "official music
// video" - a topic-channel auto-upload, a lyric video, an "Official Audio"
// post) to use as ground truth for comparison. This deliberately does NOT
// reuse titleLooksDisqualified/the video-matching rules above - a lyric
// video or an audio-only upload is disqualified as a VIDEO candidate
// because there's nothing worth watching, but it's exactly what we want as
// a REFERENCE, since it's the most likely upload to be an untouched rip of
// the actual master rather than a re-cut video edit.
async function getReferenceAudioEnvelope(trackId, artistNames, title, durationMs, diag = {}, allowPaidSearch = true) {
    if (referenceAudioEnvelopeCache.has(trackId)) {
        const cached = referenceAudioEnvelopeCache.get(trackId);
        diag.referenceWhy = cached ? 'cached' : 'cached: no usable reference upload exists for this song';
        return cached;
    }
    let result = null;
    let lookupFailed = false;
    diag.referenceTried = [];
    const failuresBefore = youtubeFailureCount;
    try {
        const trackCore = normalizeForMatch(coreSongTitle(title));
        const pickEligible = list => list
            .filter(v => channelMatchesAnyArtist(v.channelTitle, artistNames) || channelIsArtistTopicChannel(v.channelTitle, artistNames))
            .filter(v => !trackCore || normalizeForMatch(v.title).includes(trackCore)) // same song, not just a similarly-timed one by the same artist
            .filter(v => typeof v.durationMs === 'number' && Math.abs(v.durationMs - durationMs) <= MUSIC_VIDEO_REFERENCE_MAX_DURATION_DIFF_MS)
            .sort((a, b) => Math.abs(a.durationMs - durationMs) - Math.abs(b.durationMs - durationMs));
        const query = `${artistNames.join(' ')} ${title} audio`;
        const candidates = await youtubeFindCandidates(artistNames, query, title, durationMs, true, allowPaidSearch);
        let eligible = pickEligible(candidates);
        diag.referenceEligibleFromArtistUploads = eligible.length;
        if (eligible.length === 0 && !candidates.fromSearch && allowPaidSearch) {
            // The artist's own channel has no upload of this song at the right
            // length - look wider (auto-generated "Topic" uploads, VEVO
            // audio, etc. still carry the artist's name in the channel title).
            const searched = await youtubeSearchVideos(query);
            eligible = pickEligible(searched);
            diag.referenceEligibleFromSearch = eligible.length;
        }
        // Try a few, not just the first - one broken download shouldn't
        // decide there is no reference.
        for (const ref of eligible.slice(0, 3)) {
            const env = await extractAudioEnvelope(ref.videoId, MUSIC_VIDEO_AUDIO_WINDOW_SEC);
            diag.referenceTried.push({ title: ref.title, channel: ref.channelTitle, downloaded: !!env });
            if (env) { result = env; break; }
        }
        if (!result && eligible.length > 0) lookupFailed = true; // download/decode failed - a broken ytdl isn't proof there's no reference
    } catch (e) {
        console.error(`[MV-MATCH] Reference audio lookup failed for "${title}":`, e.message);
        lookupFailed = true;
    }
    if (youtubeFailureCount !== failuresBefore) lookupFailed = true; // the YouTube search/lookups themselves failed
    diag.referenceWhy = result ? 'ok'
        : lookupFailed ? 'lookup or download failed (YouTube API error, or ytdl blocked) - will retry'
        : 'no upload with the song name, from the artist, within 4s of its length';
    // Only a genuine "no usable reference exists" is remembered. A failure
    // (quota out, ytdl blocked, network) used to be cached as null for the
    // life of the process, which silently disabled verification for this
    // track until a restart.
    if (!lookupFailed) referenceAudioEnvelopeCache.set(trackId, result);
    return result;
}

// Tries each candidate (best-ranked first, same ordering pickBestMusicVideo
// would use) against the real reference audio and accepts the first one
// that's genuinely a match across the whole analyzed window, offset and
// all. Returns:
//   - {videoId, introOffsetMs, confidence} - a verified match, use it
//   - null - reference audio exists and NONE of the candidates matched it;
//     we now know none of them are actually in sync, so don't show one
//   - undefined - couldn't get reference audio at all (none found, or the
//     download failed) - we simply don't know, so callers should leave
//     whatever they were already showing alone rather than tear it down
//     over an infrastructure hiccup.
async function findAudioVerifiedMusicVideo(candidates, artistNames, excludeVideoIds, trackDurationMs, trackTitle, trackId, diag = {}, opts = {}) {
    const trackCore = normalizeForMatch(coreSongTitle(trackTitle));
    if (!trackCore) return undefined;

    // Stepwise (instead of one chain) so `diag` can record how many
    // candidates each rule removed - surfaced as `detail` on /api/music-video
    // so "why no video for this song" can be answered without guessing.
    const notExcluded = candidates.filter(v => !excludeVideoIds.has(v.videoId));
    const notDisqualified = notExcluded.filter(v => !titleLooksDisqualified(v.title));
    const fromArtist = notDisqualified.filter(v => channelMatchesAnyArtist(v.channelTitle, artistNames));
    const namesSong = fromArtist.filter(v => normalizeForMatch(v.title).includes(trackCore));
    const rightLength = namesSong.filter(v => typeof v.durationMs === 'number' && Math.abs(v.durationMs - trackDurationMs) <= MUSIC_VIDEO_MAX_DURATION_DIFF_MS);
    const ranked = rightLength
        .sort((a, b) => Math.abs(a.durationMs - trackDurationMs) - Math.abs(b.durationMs - trackDurationMs))
        .slice(0, MUSIC_VIDEO_MAX_CANDIDATES_TO_VERIFY);
    diag.songCore = trackCore;
    diag.candidatesFound = candidates.length;
    diag.afterNotLiveLyricAudioTitle = notDisqualified.length;
    diag.afterChannelIsArtist = fromArtist.length;
    diag.afterTitleNamesSong = namesSong.length;
    diag.afterLengthWithin60s = rightLength.length;
    diag.sampleOfCandidates = candidates.slice(0, 6).map(v => `${v.title} [${v.channelTitle}] ${v.durationMs ? Math.round(v.durationMs / 1000) + 's' : 'no length'}`);
    diag.songDurationSec = Math.round(trackDurationMs / 1000);
    diag.candidatesNamingTheSong = fromArtist.filter(v => normalizeForMatch(v.title).includes(trackCore)).slice(0, 6)
        .map(v => `${v.title} [${v.channelTitle}] ${v.durationMs ? Math.round(v.durationMs / 1000) + 's' : 'no length'}`);
    diag.checked = [];

    if (!MV_AUDIO_VERIFY_ENABLED && !opts.forceAudio) {
        const artistInTitle = v => artistNames.some(n => { const k = normalizeForMatch(n); return k && normalizeForMatch(v.title).includes(k); });
        const officialish = notDisqualified
            .filter(v => channelMatchesAnyArtist(v.channelTitle, artistNames) || (artistInTitle(v) && /official\s+(music\s+)?video/i.test(v.title)))
            .filter(v => normalizeForMatch(v.title).includes(trackCore))
            .filter(v => typeof v.durationMs === 'number');
        const closeness = (a, b) => Math.abs(a.durationMs - trackDurationMs) - Math.abs(b.durationMs - trackDurationMs);
        const simple = officialish.filter(v => Math.abs(v.durationMs - trackDurationMs) <= MUSIC_VIDEO_DURATION_ONLY_MAX_DIFF_MS).sort(closeness);
        diag.method = 'simple: title/channel/length match, no audio download';
        diag.simpleMatches = simple.length;
        if (simple.length > 0) return { videoId: simple[0].videoId, introOffsetMs: 0, confidence: 0, guessed: true };
        // Longer than the song by a few seconds: almost certainly a cold open /
        // intro. Offer it with that offset now; it's refined in the background.
        if (MV_GUESS_INTRO_ENABLED) {
            const longer = officialish
                .filter(v => v.durationMs > trackDurationMs && (v.durationMs - trackDurationMs) <= MV_MAX_INTRO_SEARCH_MS)
                .sort(closeness);
            diag.longerCandidates = longer.length;
            if (longer.length > 0) {
                const best = longer[0];
                const extraMs = best.durationMs - trackDurationMs;
                // Try to find exactly where the song starts before assuming
                // anything - a plain intro, a mid-video edit, and a wrong
                // candidate all look the same from duration alone.
                if (Date.now() >= ytdlCooldownUntil) {
                    const ref = await getReferenceAudioEnvelope(trackId, artistNames, trackTitle, trackDurationMs, diag, opts.allowPaidSearch !== false);
                    if (ref) {
                        const measured = await measureIntroOffset(best.videoId, ref, extraMs);
                        diag.introMeasurement = { videoId: best.videoId, expectedExtraMs: extraMs, result: measured || 'no confident match in that window' };
                        if (measured) {
                            diag.method = 'measured: found where the song starts in the video';
                            return { videoId: best.videoId, introOffsetMs: measured.introOffsetMs, confidence: measured.confidence, verified: true };
                        }
                    }
                }
                if (extraMs <= MV_MAX_INTRO_GUESS_MS) {
                    diag.method = 'guessed: video is longer than the song, extra length assumed to be an intro (measured in the background once possible)';
                    return { videoId: best.videoId, introOffsetMs: extraMs, confidence: 0, guessed: true };
                }
                // A real match may still exist here - we just couldn't measure
                // it yet (throttled, no reference audio) or it's too long to
                // guess blindly. Not a rejection, so don't cache it as "no
                // video" - the next play of this song will try again.
                diag.method = `intro (~${Math.round(extraMs / 1000)}s) too long to guess safely, and could not be measured yet`;
                return undefined;
            }
        }
        return null; // (the caller refuses to cache this if any YouTube lookup failed)
    }

    if (ranked.length === 0) return null; // nothing even worth trying - same as "confirmed no match" (the caller refuses to cache this if the candidate lookup itself failed)

    // Set whenever a candidate couldn't be CHECKED (download failed, frame
    // sampling failed) as opposed to being checked and found wanting. If no
    // candidate matches and this is set, the honest answer is "unknown", not
    // "no match" - see the return at the bottom.
    let sawTransientFailure = false;

    const refEnvelope = await getReferenceAudioEnvelope(trackId, artistNames, trackTitle, trackDurationMs, diag, opts.allowPaidSearch !== false);
    diag.referenceAudioFound = !!refEnvelope;
    if (!refEnvelope) {
        // No reference audio to compare against (most songs have no
        // recognized reference upload, or that lookup/download failed).
        // This USED to mean offering the best-guess candidate with
        // introOffsetMs: 0 as a final, permanently-trusted result, on the
        // theory that the display's own live drift correction would keep it
        // in sync. That reasoning was wrong: the drift loop only holds a
        // video to whatever target it's given - if the target itself
        // (introOffsetMs) is wrong, the loop converges precisely to the
        // wrong point and stays there, which is exactly why videos were
        // playing consistently ahead of or behind the audio with no
        // correction ever fixing it. So this is now offered as a GUESS
        // (guessed: true, below) that goes through the same
        // never-shown-to-a-guest-until-measured gate as any other guess,
        // rather than being trusted outright. Still requires that it isn't a
        // static image / flagged frame when those checks can run.
        if (ranked[0]) {
            try { await withYtdlGate(() => ytdl.getInfo(`https://www.youtube.com/watch?v=${ranked[0].videoId}`, ytdlOpts)); diag.ytdlProbe = 'ok'; }
            catch (e) { diag.ytdlProbe = 'FAILED: ' + String(e.message).slice(0, 200); }
        }
        const tight = ranked.filter(v => Math.abs(v.durationMs - trackDurationMs) <= MUSIC_VIDEO_DURATION_ONLY_MAX_DIFF_MS);
        diag.durationOnlyCandidates = tight.length;
        for (const c of tight) {
            const fv = await getFrameVerification(c.videoId, c.durationMs);
            diag.checked.push({ title: c.title, method: 'duration-only', frameCheckFailed: !!fv.failed, motionScore: fv.motionScore, moderationFlagged: fv.moderationFlagged });
            if (!fv.failed && (fv.moderationFlagged || fv.motionScore === null || fv.motionScore < MUSIC_VIDEO_MOTION_MIN_AVG_DIFF)) continue;
            diag.method = 'duration-only (no reference audio) - guessed, pending background verification';
            return { videoId: c.videoId, introOffsetMs: 0, confidence: 0, guessed: true };
        }
        return undefined; // nothing usable yet - stay agnostic, retry later
    }

    for (const candidate of ranked) {
        // Items 4 & 5: the combined motion + moderation check runs alongside
        // the audio download/decode for this same candidate, not after it -
        // independent checks on the same video, none waiting on another.
        const [candidateEnvelope, frameVerification] = await Promise.all([
            extractAudioEnvelope(candidate.videoId, MUSIC_VIDEO_AUDIO_WINDOW_SEC),
            getFrameVerification(candidate.videoId, candidate.durationMs)
        ]);
        const row = { title: candidate.title, audioDownloaded: !!candidateEnvelope, frameCheckFailed: !!frameVerification.failed, motionScore: frameVerification.motionScore, moderationFlagged: frameVerification.moderationFlagged };
        diag.checked.push(row);
        if (!candidateEnvelope) { sawTransientFailure = true; continue; } // this one failed to download - try the next, not a rejection
        if (frameVerification.failed) { sawTransientFailure = true; continue; } // frame checks couldn't run - not a rejection either
        const { motionScore, moderationFlagged } = frameVerification;
        // Item 5 first and unconditionally - a moderation flag rejects the
        // candidate outright regardless of anything else, audio match
        // included. Item 4 next: no usable frames, or it looks static.
        if (moderationFlagged) continue;
        if (motionScore === null || motionScore < MUSIC_VIDEO_MOTION_MIN_AVG_DIFF) continue;
        const { videoLeadMs, confidence } = crossCorrelateEnvelopes(refEnvelope, candidateEnvelope, MUSIC_VIDEO_MAX_OFFSET_SEARCH_SEC);
        row.audioConfidence = Math.round(confidence * 1000) / 1000;
        row.videoLeadMs = videoLeadMs;
        if (confidence < MUSIC_VIDEO_MATCH_ACCEPT_CONFIDENCE) continue;
        if (videoLeadMs < -MUSIC_VIDEO_NEGATIVE_OFFSET_NOISE_TOLERANCE_MS) continue; // trimmed-intro case - see constant comment above, no offset can fix this
        return { videoId: candidate.videoId, introOffsetMs: Math.max(0, videoLeadMs), confidence };
    }
    // Every candidate that could be checked was checked against real audio
    // and none matched -> a confirmed miss. But if some couldn't be checked
    // at all (ytdl blocked, network, timeouts), we don't actually know:
    // return undefined so nothing gets cached and it's retried later.
    return sawTransientFailure ? undefined : null;
}

// --- Item 1: eager (queue-time) verification --------------------------------
// Previously findAudioVerifiedMusicVideo only ran once a track was flagged
// isNewTrack inside /api/music-video - i.e. after the song had already
// started playing, with no guaranteed lead time to finish the check before
// the audience needed an answer. This runs the exact same pipeline the
// moment a track ID is known to be coming up - added to this app's own
// guest-request queue, or spotted in Spotify's own /me/player/queue - so
// verification gets as much of a head start as the queue is deep, instead
// of racing the song itself.
//
// Deliberately idempotent per trackId: verifiedMusicVideoCache.has() and
// verificationInFlight together make every call after the first one for a
// given track a no-op, so every call site (the request routes, the
// upcoming-queue diff, and the /api/music-video fallback below) can call
// this freely - on every poll, for every track still sitting in a queue -
// without worrying about re-triggering work or racing itself.
const verificationInFlight = new Set();
// Why the last verification of each track ended the way it did (filter
// counts, per-candidate audio/motion results). In-memory only; shown as
// `detail` by /api/music-video.
const verificationDiagCache = new Map();

// Caps how many verification pipelines run at once. Without this, a big
// backlog hitting all at once (e.g. an existing 15-track queue seen right
// after a server restart) fires that many simultaneous ytdl audio
// downloads AND that many simultaneous YouTube Data API calls in the same
// instant - exactly the traffic pattern YouTube's own bot-detection looks
// for ("Sign in to confirm you're not a bot" errors were observed in
// production immediately following a burst like this), and it front-loads
// a big chunk of the daily quota budget into one moment instead of
// spreading it out. Extra triggers beyond the cap just wait their turn in
// a plain FIFO queue - correctness is unaffected (verificationInFlight
// above already guarantees no duplicate work per track), this only paces
// how many run at the same instant.
const MV_VERIFICATION_MAX_CONCURRENT = 3;
let mvVerificationActiveCount = 0;
const mvVerificationQueue = [];

function mvVerificationRunNext() {
    if (mvVerificationActiveCount >= MV_VERIFICATION_MAX_CONCURRENT) return;
    const job = mvVerificationQueue.shift();
    if (!job) return;
    mvVerificationActiveCount++;
    job().finally(() => {
        mvVerificationActiveCount--;
        mvVerificationRunNext();
    });
}

function mvVerificationSchedule(job) {
    mvVerificationQueue.push(job);
    mvVerificationRunNext();
}

// Retry pacing for verifications that couldn't reach a conclusion (quota out,
// ytdl blocked, network trouble). Nothing is cached in that case, so without
// pacing every 3-second display poll would re-run the whole pipeline. Backs
// off per track: 45s, 90s, 3min ... capped at 30min. Cleared on success.
const MV_VERIFICATION_RETRY_BASE_MS = 45000;
const MV_VERIFICATION_RETRY_MAX_MS = 30 * 60 * 1000;
const verificationRetryState = new Map(); // trackId -> { attempts, notBefore }
function mvVerificationNoteInconclusive(trackId) {
    const prev = verificationRetryState.get(trackId);
    const attempts = (prev ? prev.attempts : 0) + 1;
    const delay = Math.min(MV_VERIFICATION_RETRY_MAX_MS, MV_VERIFICATION_RETRY_BASE_MS * Math.pow(2, attempts - 1));
    verificationRetryState.set(trackId, { attempts, notBefore: Date.now() + delay });
}

// A video offered with a GUESSED intro offset needs a real audio-measured
// offset before it's ever eligible to play for guests (see the /api/music-video
// route below). This schedules that measurement in the background and, on
// success, replaces the guess with the measured offset.
//
// mvUpgradeAttempted is now "a genuine measurement attempt actually ran to
// completion for this trackId" - set only once getReferenceAudioEnvelope AND
// measureIntroOffset have both actually resolved, regardless of whether a
// confident match came back. An infrastructure-level bail-out (no reference
// audio yet, ytdl cooldown, quota exhausted, a network/download error) is NOT
// a completed attempt, so it must not set this - otherwise a transient hiccup
// would permanently strand the guess for the rest of the process's lifetime.
// Those bail-outs instead back off and retry via mvUpgradeRetryState, same
// {attempts, notBefore} pattern verificationRetryState uses for the main
// verification path above. mvUpgradeInFlight (mirroring verificationInFlight)
// stops repeated polls of a still-guessed track from queueing duplicate
// upgrade jobs while one is already scheduled/running.
const mvUpgradeAttempted = new Set();
const mvUpgradeInFlight = new Set();
const mvUpgradeRetryState = new Map(); // trackId -> { attempts, notBefore }
function mvUpgradeNoteInconclusive(trackId) {
    const prev = mvUpgradeRetryState.get(trackId);
    const attempts = (prev ? prev.attempts : 0) + 1;
    const delay = Math.min(MV_VERIFICATION_RETRY_MAX_MS, MV_VERIFICATION_RETRY_BASE_MS * Math.pow(2, attempts - 1));
    mvUpgradeRetryState.set(trackId, { attempts, notBefore: Date.now() + delay });
}
function mvMaybeUpgradeGuess(trackId, artistNamesRaw, title, durationMs) {
    const cur = verifiedMusicVideoCache.get(trackId);
    if (!cur || !cur.guessed || mvUpgradeAttempted.has(trackId) || mvUpgradeInFlight.has(trackId)) return;
    if (Date.now() < ytdlCooldownUntil || !youtubeQuotaAvailable(1)) return; // not a completed attempt either way - just try again next call, nothing to note
    const retry = mvUpgradeRetryState.get(trackId);
    if (retry && Date.now() < retry.notBefore) return; // last attempt was inconclusive - wait out the backoff
    mvUpgradeInFlight.add(trackId);
    const artistNames = (artistNamesRaw || '').split(',').map(x => x.trim()).filter(Boolean);
    mvVerificationSchedule(async () => {
        try {
            const ref = await getReferenceAudioEnvelope(trackId, artistNames, title, durationMs, {}, false); // no paid search - background/best-effort
            if (!ref) { mvUpgradeNoteInconclusive(trackId); return; } // no reference audio yet - infrastructure bail-out, not a completed attempt
            const measured = await measureIntroOffset(cur.videoId, ref, cur.introOffsetMs); // cur.introOffsetMs is the earlier guess - i.e. the expected extra length
            // A genuine measurement attempt just ran to completion - whether or
            // not it found a confident match, there's nothing left to retry.
            mvUpgradeAttempted.add(trackId);
            mvUpgradeRetryState.delete(trackId);
            const now = verifiedMusicVideoCache.get(trackId);
            if (measured && now && now.guessed && now.videoId === cur.videoId) {
                verifiedMusicVideoCache.set(trackId, { videoId: cur.videoId, introOffsetMs: measured.introOffsetMs, confidence: measured.confidence, verified: true });
                events.scheduleMusicVideoCacheSave(musicVideoCacheSnapshot);
                console.log(`[MV-MATCH] "${title}": guessed offset (${cur.introOffsetMs}ms) replaced by measured offset ${measured.introOffsetMs}ms.`);
            }
        } catch (e) {
            console.error(`[MV-MATCH] Offset refinement failed for "${title}":`, e.message);
            mvUpgradeNoteInconclusive(trackId); // download/network error mid-attempt - infrastructure bail-out, not a completed attempt
        } finally {
            mvUpgradeInFlight.delete(trackId);
        }
    });
}

function triggerMusicVideoVerification(trackId, artistNamesRaw, title, durationMs, excludeVideoIds = new Set()) {
    if (!MV_AUTO_MATCH) return; // catalog-only mode: no ytdl / ffmpeg / TensorFlow work at all
    if (!trackId || !title || !durationMs) return;
    if (musicVideoDenylist.has(trackId)) return; // item 8 - a denylisted track never enters the pipeline, full stop
    if (verifiedMusicVideoCache.has(trackId)) return; // already resolved (a match, or confirmed no-match)
    if (verificationInFlight.has(trackId)) return; // a run for this track is already in progress
    const retry = verificationRetryState.get(trackId);
    if (retry && Date.now() < retry.notBefore) return; // last attempt was inconclusive - wait out the backoff
    verificationInFlight.add(trackId);

    const artistNames = (artistNamesRaw || '').split(',').map(s => s.trim()).filter(Boolean);
    mvVerificationSchedule(async () => {
        try {
            const failuresBefore = youtubeFailureCount;
            const candidates = await youtubeFindCandidates(artistNames, `${artistNames.join(' ')} ${title} official music video`, title, durationMs);
            const diag = {};
            const result = await findAudioVerifiedMusicVideo(candidates, artistNames, excludeVideoIds, durationMs, title, trackId, diag);
            verificationDiagCache.set(trackId, diag);
            if (verificationDiagCache.size > 500) verificationDiagCache.delete(verificationDiagCache.keys().next().value);
            if (result === undefined) { // couldn't verify either way (no reference audio, downloads failed) - don't cache, retry after backoff
                mvVerificationNoteInconclusive(trackId);
                return;
            }
            if (result === null && youtubeFailureCount !== failuresBefore) {
                // "No match" reached only because YouTube lookups failed or were
                // skipped (quota budget out, HTTP errors) - an empty candidate
                // list is not evidence that no video exists. Caching this used to
                // permanently (and persistently) mark the track as having no video.
                console.warn(`[MV-MATCH] "${title}": no match, but YouTube lookups failed during this run - not caching, will retry.`);
                mvVerificationNoteInconclusive(trackId);
                return;
            }
            verificationRetryState.delete(trackId);
            verifiedMusicVideoCache.set(trackId, result);
            events.scheduleMusicVideoCacheSave(musicVideoCacheSnapshot); // item 2: debounced Redis persist
            if (result && result.guessed) mvMaybeUpgradeGuess(trackId, artistNamesRaw, title, durationMs);
        } catch (e) {
            console.error(`[MV-MATCH] Eager verification failed for "${title}":`, e.message);
            mvVerificationNoteInconclusive(trackId);
        } finally {
            verificationInFlight.delete(trackId);
        }
    });
}

// Per-event runtime state for the feature above - none of this is
// persisted (events.scheduleSave is never called for it), so it's rebuilt
// fresh on every process restart, same as schedulerRuntime.
// Admin -> Settings -> Content overrides (Mute Visuals, Mute All, Show Queue,
// Music Videos, Subtitles, Video Offset). Lazily created so events saved
// before this feature existed pick up the defaults instead of crashing on
// undefined.
// 0 = no extra venue offset: the master catalog start time is applied exactly as set (see the SYNC RULE).
const MUSIC_VIDEO_OFFSET_DEFAULT_MS = 0;
// How long the song title/artist popup stays up at the start and end of each
// music video, in seconds. Set in Admin -> Settings -> Content -> Music Videos.
const MUSIC_VIDEO_INFO_SECONDS_DEFAULT = 30;
const MUSIC_VIDEO_INFO_SECONDS_MIN = 5;
const MUSIC_VIDEO_INFO_SECONDS_MAX = 120;
// Lyric looks the display knows how to draw (names must match visuals.html's .lyr-style-* CSS).
const MUSIC_VIDEO_LYRICS_STYLES = ['classic', 'karaoke', 'subtitle', 'bold', 'soft', 'neon', 'outline', 'gradient', 'reveal', 'lowerthird', 'centre'];
const MUSIC_VIDEO_LYRICS_STYLE_DEFAULT = 'classic';
const MUSIC_VIDEO_OFFSET_MIN_MS = -5000;
const MUSIC_VIDEO_OFFSET_MAX_MS = 5000;
// What the catalog needs from an event's settings for a lookup.
function catalogLookupOpts(vcfg) {
    return { maxRating: vcfg.maxVideoRating || '', preferVisualizers: !!vcfg.preferVisualizersEnabled };
}
// Human-readable limit for diagnostics ("13+", "G", or "none").
function ratingLimitLabel(vcfg) { return VIDEO_RATING_LABELS[vcfg.maxVideoRating] || 'none'; }
// =========================================================
// VISUALS SETTINGS (PER EVENT)
// Default visuals config and change signature
// =========================================================

function ensureVisualsConfigs(event) {
    if (!event.visualsConfigs || typeof event.visualsConfigs !== 'object') event.visualsConfigs = {};
    const v = event.visualsConfigs;
    // Age limit for music videos: '' = no limit, else the highest rating allowed ('g' | '13' | '16' | '18').
    // This replaced the Family mode on/off switch. An event saved with Family mode ON keeps its behaviour:
    // it becomes "G only", which is what Family mode allowed (rows marked Suggestive = NO).
    if (v.maxVideoRating !== '' && !VIDEO_RATINGS.includes(v.maxVideoRating)) v.maxVideoRating = v.familyModeEnabled === true ? 'g' : '';
    delete v.familyModeEnabled;
    // Volume to put back when Mute All is switched off (null = nothing to restore).
    // undefined is kept as-is so a Mute All saved by the old pause-based version can be told apart.
    if (v.muteAllPrevVolume !== undefined && !(Number.isInteger(v.muteAllPrevVolume) && v.muteAllPrevVolume >= 0 && v.muteAllPrevVolume <= 100)) v.muteAllPrevVolume = null;
    for (const key of ['muteVisuals', 'muteAll', 'showQueue', 'musicVideosEnabled', 'musicVideoSubtitlesEnabled', 'pausedByMuteAll', 'preferVisualizersEnabled', 'showClockEnabled', 'showVenueCodeEnabled', 'showLogoEnabled', 'showCustom']) {
        if (typeof v[key] !== 'boolean') v[key] = false;
    }
    // Manager -> Display Controls -> Show Custom: layout of the simple custom slide
    // (text, logos, venue QR, time, image). Percent-based boxes so it fills any screen.
    // Validated on write by sanitizeCustomSlide().
    if (!v.customSlide || typeof v.customSlide !== 'object' || !Array.isArray(v.customSlide.layers)) {
        v.customSlide = { layers: [] };
    }
    // How far ahead (positive) or behind (negative) of the raw Spotify
    // position the ENTIRE video stream should target - moves where the
    // whole video is at once, not a one-off nudge. See mvTargetSec() in
    // visual-display.html, which is the only place this is applied.
    if (typeof v.musicVideoOffsetMs !== 'number' || !Number.isFinite(v.musicVideoOffsetMs)) {
        v.musicVideoOffsetMs = MUSIC_VIDEO_OFFSET_DEFAULT_MS;
    }
    if (typeof v.musicVideoInfoSeconds !== 'number' || !Number.isFinite(v.musicVideoInfoSeconds)) {
        v.musicVideoInfoSeconds = MUSIC_VIDEO_INFO_SECONDS_DEFAULT;
    }
    // Look of the on-screen lyrics that replace YouTube's own subtitles (see visuals.html).
    if (!MUSIC_VIDEO_LYRICS_STYLES.includes(v.musicVideoLyricsStyle)) v.musicVideoLyricsStyle = MUSIC_VIDEO_LYRICS_STYLE_DEFAULT;
    return v;
}

// Short fingerprint of every visuals setting that can change what the screens show (everything except the custom
// slide layout and the pausedByMuteAll / muteAllPrevVolume runtime values). Sent with each /api/music-video reply so a display can tell
// that "something about the visuals changed" and re-sync its video from scratch (see mvNotePollForResync in
// visuals.html).
function visualsConfigSig(vcfg) {
    const o = {};
    for (const k of Object.keys(vcfg).sort()) {
        if (k === 'customSlide' || k === 'pausedByMuteAll' || k === 'muteAllPrevVolume') continue;
        o[k] = vcfg[k];
    }
    return crypto.createHash('md5').update(JSON.stringify(o)).digest('hex').slice(0, 12);
}

function ensureMusicVideoRuntime(event) {
    // Guard against a Set that got flattened to {} by JSON.stringify on a
    // Redis save (Sets don't survive round-tripping through JSON) - treat
    // that the same as "doesn't exist yet" instead of trusting it blindly.
    if (!event.musicVideoRuntime || !(event.musicVideoRuntime.blacklist instanceof Set)) {
        event.musicVideoRuntime = {
            cache: { trackId: null, searchedTrackId: null, matched: false, videoId: null },
            blacklist: new Set(), // "trackId|videoId" pairs that already failed sync/playback once
            cycleCount: 0,
            lastActiveRuleId: undefined
        };
    }
    return event.musicVideoRuntime;
}

// Whether the block active right now on the Music Scheduler is a Karaoke
// block, so the search route can lock guest/kiosk results down to karaoke
// versions only for the duration of that slot. Only enabled schedules count -
// a disabled scheduler shouldn't silently restrict search just because a
// karaoke rule is still sitting in its (currently inert) timetable.
function musicSchedulerActiveIsKaraoke(event, now = new Date()) {
    if (!event.musicScheduler?.enabled) return false;
    const activeRule = getActiveScheduleRule(event, now);
    if (!activeRule) return false;
    const playlist = (event.musicScheduler.playlists || []).find(p => p.id === activeRule.playlistId);
    return !!playlist && playlist.type === 'karaoke';
}

// =========================================================
// SCHEDULED PLAYLIST SWITCHING
// Fires playlist changes at schedule boundaries
// =========================================================

// Is this playlist already what Spotify is playing? Uses Spotify's own reported
// context when we have it - "the last playlist we switched to" can be stale (the
// DJ changed it in Spotify, a switch was cut off, the server restarted), and when
// it was stale the scheduler wrongly decided there was nothing to switch.
function playlistIsAlreadyPlaying(event, uri) {
    const wantId = extractSpotifyPlaylistId(uri);
    const np = event.cachedNowPlaying || {};
    if (np.isPlaying && np.contextUri && wantId) {
        return np.contextUri === `spotify:playlist:${wantId}`;
    }
    return uri === event.systemConfigs.lastSwitchedPlaylist;
}

// Per-slug "which trackId are we waiting to finish" state for the reactive
// boundary check. Deliberately kept out of the event object - it's pure
// runtime bookkeeping, not something that needs to survive a restart (the
// next tick just re-observes whatever's currently playing and starts
// waiting on that instead).
const schedulerBoundaryWatch = new Map();

// True while a guest request is still waiting to play.
function guestRequestsPending(event) {
    return event.activeQueue.length > 0;
}
// Per-slug { inFlight, retryAt } for the playlist switch call. Kept in memory only (not on the event,
// which is saved to Redis) so a restart can never leave a switch stuck as "in flight".
const schedulerSwitchState = new Map();
// How close to the end of the playing song the scheduled playlist switch happens.
// Spotify takes roughly half a second to act on the switch command, so firing
// ~1.2s before the end means the new playlist starts right as the song finishes,
// with at most a second of the last song's tail lost and no next song from the
// old playlist ever starting. Raise it if the old playlist's next song still
// sneaks in; lower it if the last song is being cut too early.
const SCHEDULER_SWITCH_LEAD_MS = 1200;
// How often the dedicated end-of-song watcher (schedulerEdgeWatch below) checks.
const SCHEDULER_EDGE_CHECK_MS = 200;
// A progress reading older than this isn't trusted for the end-of-song estimate.
const SCHEDULER_MAX_PROGRESS_AGE_MS = 15000;

// --- Crossfade handling -------------------------------------------------
// With Spotify's crossfade on, Spotify starts the NEXT song a few seconds (up to 12)
// before the current one really ends, and the API immediately reports that next song as
// "now playing". Treating that report as "the song is over" cut the playlist over at the
// START of the crossfade. Instead, when the reported track changes while the previous
// track still had time left on it, we remember when the previous track really ends
// (schedulerCrossfadeHold) and hold the switch until then - so the handoff lands at the
// true end of the song, the same way it does with crossfade off.
const SCHEDULER_CROSSFADE_MAX_MS = 13000; // Spotify's longest crossfade is 12s
// Extra lead used only while waiting out a crossfade. The old song's end, as worked out from
// Spotify's progress readings, landed about 4s late in practice, so the switch fires this much
// earlier than the normal lead. Raise it if the handoff is still late, lower it if it's early.
const SCHEDULER_CROSSFADE_EXTRA_LEAD_MS = 4000;
const schedulerCrossfadeHold = new Map(); // slug -> { newTrackId, endAt (epoch ms the old song really ends) }

// Called on every now-playing poll, BEFORE the cache is overwritten, with the previous
// reading and the new one. Records a hold only when the track changed while the old one
// still had (up to SCHEDULER_CROSSFADE_MAX_MS of) time left, i.e. a crossfade - not a
// skip (far more time left) and not a plain end-of-song change (no time left).
function noteTrackChangeForCrossfade(slug, prev, newTrackId, newCapturedAt) {
    if (!prev || !prev.trackId || !newTrackId || prev.trackId === newTrackId) return;
    if (!prev.isPlaying || !prev.durationMs || typeof prev.progressMs !== 'number' || !prev.progressCapturedAt
        || newCapturedAt - prev.progressCapturedAt > SCHEDULER_MAX_PROGRESS_AGE_MS) {
        schedulerCrossfadeHold.delete(slug);
        return;
    }
    const prevEndAt = prev.progressCapturedAt - prev.progressMs + prev.durationMs;
    const earlyByMs = prevEndAt - newCapturedAt;
    if (earlyByMs > 0 && earlyByMs <= SCHEDULER_CROSSFADE_MAX_MS) {
        schedulerCrossfadeHold.set(slug, { newTrackId, endAt: prevEndAt });
    } else {
        schedulerCrossfadeHold.delete(slug);
    }
}

// Milliseconds until the song that is fading OUT really ends, or null when no crossfade
// is in progress (the normal case, or the crossfade is over).
function getCrossfadeHoldRemainingMs(event, now) {
    const h = schedulerCrossfadeHold.get(event.slug);
    if (!h) return null;
    const np = event.cachedNowPlaying;
    const remaining = h.endAt - now;
    if (!np || np.trackId !== h.newTrackId || remaining < -1000) {
        schedulerCrossfadeHold.delete(event.slug);
        return null;
    }
    return remaining;
}

function clearSchedulerBoundaryWatch(slug) {
    schedulerBoundaryWatch.delete(slug);
}

// slug -> playlist uri whose "shuffle on switch" has already been applied to Spotify, so the
// shuffle call happens once, ahead of the switch, instead of delaying the switch itself.
const schedulerShufflePrimed = new Map();
const schedulerShuffleInFlight = new Set();
// Turns Spotify's shuffle on while the last song(s) of the old playlist are still playing, so the
// new playlist starts on a random song the moment the switch fires. Runs at most once per pending
// switch; a failure just leaves it for switchDjPlaylist to retry at switch time.
async function primeSchedulerShuffle(event) {
    const rt = event.schedulerRuntime;
    const uri = rt.pendingSwitchUri;
    if (!uri || !rt.pendingSwitchShuffle) return;
    if (schedulerShufflePrimed.get(event.slug) === uri || schedulerShuffleInFlight.has(event.slug)) return;
    schedulerShuffleInFlight.add(event.slug);
    try {
        const r = await spotifyPlayerCommand(event, 'PUT', '/shuffle', '?state=true', { skipSync: true });
        if (r.success) schedulerShufflePrimed.set(event.slug, uri);
    } catch (e) { /* retried at switch time */ }
    finally { schedulerShuffleInFlight.delete(event.slug); }
}

// Drops any switch the scheduler currently has queued up, without touching
// what's actually playing right now. Needed anywhere something else can
// make the scheduler's queued plan stale or unwanted:
//   - an admin manually switches the playlist themselves (that pick should
//     win outright, not get silently overwritten once the current song
//     ends and the old queued switch fires)
//   - the timetable itself gets edited/saved, which can delete or change
//     the very rule a switch was queued for
function cancelPendingSchedulerSwitch(event) {
    clearSchedulerBoundaryWatch(event.slug);
    event.schedulerRuntime.pendingSwitchUri = null;
    event.schedulerRuntime.pendingSwitchLabel = null;
    event.schedulerRuntime.pendingSwitchShuffle = false;
    schedulerShufflePrimed.delete(event.slug);
}

// Actually performs the held-pending playlist switch, if one is still due
// and still safe (re-checked here rather than trusting the state from when
// the timer was set, in case something changed - e.g. a new guest request
// landed - in the meantime).
async function fireScheduledSwitch(event) {
    const rt0 = event.schedulerRuntime;
    const uri = rt0.pendingSwitchUri;
    if (!uri) return;
    if (guestRequestsPending(event)) return; // a guest request beat us to it - wait again
    // Only one switch attempt at a time (the fast watcher and the normal tick can both reach here),
    // and after a failed attempt wait a couple of seconds so Spotify isn't hammered.
    const sw = schedulerSwitchState.get(event.slug) || { inFlight: false, retryAt: 0 };
    schedulerSwitchState.set(event.slug, sw);
    if (sw.inFlight || Date.now() < sw.retryAt) return;
    sw.inFlight = true;
    let result;
    try {
        result = await switchDjPlaylist(event, uri, { shuffle: !!rt0.pendingSwitchShuffle });
    } finally {
        sw.inFlight = false;
    }
    sw.failed = !result.success;
    if (!result.success) sw.retryAt = Date.now() + 2000;
    if (result.success) {
        event.systemConfigs.lastSwitchedPlaylist = uri;
        event.schedulerRuntime.switchedAt = Date.now();
        event.schedulerRuntime.pendingSwitchUri = null;
        event.schedulerRuntime.pendingSwitchLabel = null;
        event.schedulerRuntime.pendingSwitchShuffle = false;
        schedulerShufflePrimed.delete(event.slug);
        clearSchedulerBoundaryWatch(event.slug);
        schedulerCrossfadeHold.delete(event.slug);
        events.scheduleSave(event.slug);
        console.log(`[SCHEDULER] (${event.slug}) Seamless playlist switch complete.`);
    }
    // On failure (e.g. no active device), pendingSwitchUri is deliberately
    // left set - the next tick will just try the whole flow again.
    if (!result.success) {
        const rt = event.schedulerRuntime;
        if (Date.now() - (rt._lastFailLogAt || 0) > 15000) {
            rt._lastFailLogAt = Date.now();
            console.log(`[SCHEDULER] (${event.slug}) Playlist switch failed, will retry: ${result.error}`);
        }
    }
}

// Dedicated end-of-song watcher. The normal scheduler tick runs behind the
// now-playing sync (several Spotify calls), so it can fire a second or two late
// or skip right over the switch window - and then the old playlist's next song
// starts. This runs on its own short timer and uses only cached progress (no
// network), so a pending switch fires within a fraction of a second of the
// song reaching SCHEDULER_SWITCH_LEAD_MS from its end.
function schedulerEdgeWatch() {
    try {
        const now = Date.now();
        for (const event of events.getLoadedEvents()) {
            const rt = event.schedulerRuntime;
            if (!rt || !rt.pendingSwitchUri) continue;
            const sw = schedulerSwitchState.get(event.slug);
            if (sw && (sw.inFlight || now < sw.retryAt)) continue;
            if (!event.musicScheduler?.enabled || isBasicMode(event)) continue;
            if (guestRequestsPending(event)) continue; // guest requests play first
            const np = event.cachedNowPlaying;
            if (!np || !np.isPlaying || !np.trackId || !np.durationMs) continue;
            if (typeof np.progressMs !== 'number' || !np.progressCapturedAt) continue;
            let remainingMs;
            const crossfadeRemaining = getCrossfadeHoldRemainingMs(event, now);
            if (crossfadeRemaining !== null) {
                // Crossfading into the next song: count down to the OLD song's real end.
                remainingMs = crossfadeRemaining - SCHEDULER_CROSSFADE_EXTRA_LEAD_MS;
            } else {
                const age = now - np.progressCapturedAt;
                if (age > SCHEDULER_MAX_PROGRESS_AGE_MS) continue; // stale reading - the next poll refreshes it
                remainingMs = np.durationMs - (np.progressMs + age);
            }
            if (remainingMs <= SCHEDULER_SWITCH_LEAD_MS) {
                clearSchedulerBoundaryWatch(event.slug);
                fireScheduledSwitch(event).catch(err => console.error(`[SCHEDULER] (${event.slug}) Edge switch failed:`, err.message));
            }
        }
    } catch (e) { /* keep watching */ }
}
setInterval(schedulerEdgeWatch, SCHEDULER_EDGE_CHECK_MS);

// Called once per event on every sync tick (see syncAllLoadedEvents).
// Cheap when the scheduler is off or nothing's changed: one array scan plus
// a couple of comparisons.
async function tickMusicScheduler(event) {
    if (!event.musicScheduler?.enabled) return;

    const currentRule = getActiveScheduleRule(event);
    const currentRuleId = currentRule ? currentRule.id : null;

    if (currentRuleId !== event.schedulerRuntime.activeRuleId) {
        event.schedulerRuntime.activeRuleId = currentRuleId;

        if (currentRule) {
            // Volume and requests-open/closed aren't disruptive to listen
            // to, so those apply the moment the boundary is crossed - only
            // the playlist content itself needs to wait for a clean handoff.
            if (typeof currentRule.volume === 'number') {
                spotifyPlayerCommand(event, 'PUT', '/volume', `?volume_percent=${currentRule.volume}`).catch(() => {});
            }
            if (typeof currentRule.requestsAllowed === 'boolean') {
                event.systemConfigs.requestsAllowed = currentRule.requestsAllowed;
            }
            const playlist = (event.musicScheduler.playlists || []).find(p => p.id === currentRule.playlistId);
            if (!playlist || !playlist.uri) {
                console.log(`[SCHEDULER] (${event.slug}) \"${currentRule.id}\" is active but its playlist could not be found in the schedule's playlist list.`);
            }
            if (playlist && playlist.uri && playlistIsAlreadyPlaying(event, playlist.uri)) {
                console.log(`[SCHEDULER] (${event.slug}) \"${currentRule.id}\" now active - \"${playlist.label}\" is already the playlist playing, nothing to switch.`);
            } else if (playlist && playlist.uri) {
                event.schedulerRuntime.pendingSwitchUri = playlist.uri;
                event.schedulerRuntime.pendingSwitchLabel = playlist.label;
                event.schedulerRuntime.pendingSwitchShuffle = playlist.shuffleOff !== true;
                schedulerShufflePrimed.delete(event.slug);
                console.log(`[SCHEDULER] (${event.slug}) "${currentRule.id}" now active - queued handoff to "${playlist.label}".`);
            }
        } else {
            // We just walked off the end of a scheduled block into a gap
            // the timetable doesn't cover. The scheduler is meant to be the
            // main driver of playback, so a gap should be the rare/edge
            // case, not silently left running whatever the last block was -
            // seamlessly hand back to the admin's own Fallback Playlist,
            // the same way a rule boundary would hand off to a new one.
            const fallbackUri = event.systemConfigs.fallbackPlaylistUri;
            if (fallbackUri && !playlistIsAlreadyPlaying(event, fallbackUri)) {
                event.schedulerRuntime.pendingSwitchUri = fallbackUri;
                event.schedulerRuntime.pendingSwitchLabel = 'Fallback Playlist';
                event.schedulerRuntime.pendingSwitchShuffle = true;
                schedulerShufflePrimed.delete(event.slug);
                console.log(`[SCHEDULER] (${event.slug}) No rule covers this time - queued handoff back to the Fallback Playlist.`);
            }
        }
        events.scheduleSave(event.slug);
    }

    if (!event.schedulerRuntime.pendingSwitchUri) {
        clearSchedulerBoundaryWatch(event.slug);
        return;
    }

    // A guest request is still playing out (or staged next) - hold off and
    // re-check on the next tick. Don't leave a stale watch armed from a
    // previous check while we're in this holding pattern - once the queue
    // clears we need to re-observe whatever's playing THEN, not compare
    // against a track that was current before the guest request cut in.
    if (guestRequestsPending(event)) {
        clearSchedulerBoundaryWatch(event.slug);
        const rt = event.schedulerRuntime;
        if (Date.now() - (rt._lastHoldLogAt || 0) > 30000) {
            rt._lastHoldLogAt = Date.now();
            console.log(`[SCHEDULER] (${event.slug}) Switch to \"${rt.pendingSwitchLabel}\" is waiting for ${event.activeQueue.length} guest-requested song(s) to finish first.`);
        }
        return;
    }

    // Get shuffle switched on ahead of the handoff (no-op unless this playlist has it set).
    primeSchedulerShuffle(event).catch(() => {});

    // Every 30s while a switch is pending and nothing is holding it, say what the scheduler
    // is seeing - so a switch that never happens can be traced from the logs.
    {
        const rt = event.schedulerRuntime;
        if (Date.now() - (rt._lastWaitLogAt || 0) > 30000) {
            rt._lastWaitLogAt = Date.now();
            const np = event.cachedNowPlaying || {};
            console.log(`[SCHEDULER] (${event.slug}) Switch to \"${rt.pendingSwitchLabel}\" is pending - playing: ${np.isPlaying ? 'yes' : 'no'}, track: ${np.trackId || 'none'}, playlist now: ${np.contextUri || 'unknown'}, time left in song: ${np.durationMs && typeof np.progressMs === 'number' && np.progressCapturedAt ? Math.round((np.durationMs - (np.progressMs + (Date.now() - np.progressCapturedAt))) / 1000) + 's' : 'unknown'}.`);
        }
    }

    // Nothing playing at all (e.g. paused, or no device) - nothing to wait
    // for, switch right away.
    if (!event.cachedNowPlaying.isPlaying || !event.cachedNowPlaying.trackId) {
        clearSchedulerBoundaryWatch(event.slug);
        await fireScheduledSwitch(event);
        return;
    }

    // Something's genuinely playing (the old playlist's own continuation,
    // since the guest queue is confirmed empty above). We never predict
    // when it'll end - we only switch once a poll has actually OBSERVED the
    // boundary: the trackId changing away from whatever was playing when we
    // started watching. First tick after the switch becomes pending (or
    // after a guest request finishes ahead of it), there's nothing to
    // compare against yet, so just record what's currently playing and wait
    // for the next poll.
    // Crossfade in progress: Spotify has already started the next song and reports it as
    // current, but the song fading out hasn't really ended yet. Wait for its real end
    // instead of treating the early track change as the boundary.
    const crossfadeRemaining = getCrossfadeHoldRemainingMs(event, Date.now());
    if (crossfadeRemaining !== null) {
        if (crossfadeRemaining - SCHEDULER_CROSSFADE_EXTRA_LEAD_MS <= SCHEDULER_SWITCH_LEAD_MS) {
            clearSchedulerBoundaryWatch(event.slug);
            await fireScheduledSwitch(event);
        }
        return;
    }
    const watchedTrackId = schedulerBoundaryWatch.get(event.slug);
    const currentTrackId = event.cachedNowPlaying.trackId;
    // Switch when the current song is "almost over": estimate the time left from
    // the last poll (progress + time since that poll) and hand off once it's within
    // SCHEDULER_SWITCH_LEAD_MS. The pending switch is polled every second, so this
    // lands right at the end of the song instead of a song later. The trackId-change
    // check below stays as the backstop if the estimate is ever wrong (no duration,
    // a skip, crossfade etc.).
    {
        const np = event.cachedNowPlaying;
        if (np.durationMs && typeof np.progressMs === 'number' && np.progressCapturedAt && Date.now() - np.progressCapturedAt <= SCHEDULER_MAX_PROGRESS_AGE_MS) {
            const remainingMs = np.durationMs - (np.progressMs + (Date.now() - np.progressCapturedAt));
            if (remainingMs <= SCHEDULER_SWITCH_LEAD_MS) {
                clearSchedulerBoundaryWatch(event.slug);
                await fireScheduledSwitch(event);
                return;
            }
        }
    }
    if (watchedTrackId === undefined) {
        schedulerBoundaryWatch.set(event.slug, currentTrackId);
        return;
    }
    if (currentTrackId === watchedTrackId) {
        // Same track still playing - keep waiting, re-check next tick.
        return;
    }
    // The track actually changed since we started watching - the old
    // playlist's track is genuinely done (crossfade or not), so this is the
    // real boundary. Switch now, immediately, before this new track plays
    // any further.
    clearSchedulerBoundaryWatch(event.slug);
    await fireScheduledSwitch(event);
}

// Turns one rule into the day-segments it actually occupies, unrolling an
// overnight window (e.g. Fri 22:00-02:00) into two pieces - Friday
// 22:00-24:00, and Saturday 00:00-02:00 - so overlap checking never has to
// special-case the wraparound itself; it just compares plain same-day
// ranges.
function ruleToDaySegments(rule) {
    const start = parseHHMM(rule.start);
    const end = parseHHMM(rule.end);
    const overnight = end <= start;
    const segments = [];
    for (const day of rule.days) {
        if (!overnight) {
            segments.push({ day, start, end });
        } else {
            segments.push({ day, start, end: 1440 });
            segments.push({ day: (day + 1) % 7, start: 0, end });
        }
    }
    return segments;
}

// Finds the first pair of rules *within the given list* that share any
// overlapping time on any day, or null if that list is clean. O(n^2) in
// rule count, which is fine - safeRules is capped at 200.
function findOverlappingRulePair(rules) {
    const withSegments = rules.map(r => ({ rule: r, segments: ruleToDaySegments(r) }));
    for (let i = 0; i < withSegments.length; i++) {
        for (let j = i + 1; j < withSegments.length; j++) {
            for (const segA of withSegments[i].segments) {
                for (const segB of withSegments[j].segments) {
                    if (segA.day === segB.day && segA.start < segB.end && segB.start < segA.end) {
                        return [withSegments[i].rule, withSegments[j].rule];
                    }
                }
            }
        }
    }
    return null;
}

// Cuelistr and Karaoke share one physical output (the venue's speakers), so
// they're checked as a single "music" group - two music blocks can never
// overlap regardless of which of those two lanes either one is in (mirrors
// the existing "share the lane's blocks as solid" behavior). Ambient Visuals
// blocks and Music Videos blocks are each checked only against their own
// kind: two Ambient blocks can't overlap, and neither can two Music Videos
// blocks, but an Ambient block and a Music Videos block are MEANT to overlap
// - the Music Videos block sets how often a video shows (e.g. 2 videos then
// 1 visual) and the Ambient block provides the visuals for the gaps.
function findOverlappingRuleAcrossLanes(rules) {
    const musicRules = rules.filter(r => r.laneType !== 'ambient' && r.laneType !== 'musicvideo');
    const ambientRules = rules.filter(r => r.laneType === 'ambient');
    const musicVideoRules = rules.filter(r => r.laneType === 'musicvideo');
    return findOverlappingRulePair(musicRules) || findOverlappingRulePair(ambientRules) || findOverlappingRulePair(musicVideoRules);
}

// Manual queue position, independent of vote count - see the admin reorder
// route below. New tracks always land at the end of the DJ's manual order;
// dragging in the admin UI is what actually moves them from there.
function nextQueueOrder(event) {
    return event.activeQueue.reduce((max, t) => Math.max(max, t.order || 0), 0) + 1;
}

// =========================================================
// QUEUE, BLOCKLIST & COOLDOWN HELPERS
// Genres, venue distance, blocked voters / artists / tracks, repeat cooldown, queue shapes
// =========================================================

function isQueueFull(event) {
    return event.systemConfigs.queueCapEnabled && event.activeQueue.length >= event.systemConfigs.maxQueueLength;
}

// Curated genre buckets mapped to the keywords Spotify actually uses in an
// artist's `genres` array (which is a long tail of very specific micro-genres,
// e.g. "chicago rap" - matching by substring against a curated list is far
// more usable for a DJ than trying to expose Spotify's raw genre taxonomy.
// Shared across every event - this is fixed reference data, not per-event config.
const GENRE_CATEGORIES = {
    pop: ['pop'],
    hiphop: ['hip hop', 'rap', 'trap'],
    rock: ['rock', 'metal', 'punk', 'grunge'],
    rnb: ['r&b', 'soul', 'funk'],
    country: ['country'],
    electronic: ['edm', 'house', 'techno', 'electro', 'dance', 'dubstep', 'trance', 'drum and bass'],
    latin: ['latin', 'reggaeton', 'salsa', 'bachata', 'cumbia'],
    indie: ['indie', 'alternative'],
    jazz: ['jazz', 'blues'],
    classical: ['classical', 'orchestra', 'opera'],
    reggae: ['reggae', 'dancehall', 'ska'],
    kpop: ['k-pop', 'korean pop'],
    afrobeats: ['afrobeat', 'afro pop', 'afrobeats']
};

// Display labels for the categories above - mirrors GENRE_OPTIONS in
// admin.html (keep both in sync if a category is ever added/renamed). Used
// by the Blocked tab's combined search so a DJ can find "Hip-Hop/Rap" by
// typing "hip", not just the internal key.
const GENRE_LABELS = {
    pop: 'Pop',
    hiphop: 'Hip-Hop/Rap',
    rock: 'Rock/Metal',
    rnb: 'R&B/Soul',
    country: 'Country',
    electronic: 'Electronic/Dance',
    latin: 'Latin',
    indie: 'Indie/Alt',
    jazz: 'Jazz/Blues',
    classical: 'Classical',
    reggae: 'Reggae',
    kpop: 'K-Pop',
    afrobeats: 'Afrobeats'
};

// Batch-fetches genres for a list of artist IDs. Track objects from Spotify's
// search endpoint don't include genre info directly - only the artist objects
// do - so genre filtering costs one extra API call per search (only made when
// a genre filter is actually active). Uses the shared app-level catalog token
// below, not any event's DJ token - reading public genre data isn't event-specific.
async function getArtistGenres(artistIds) {
    const map = new Map();
    if (!artistIds || artistIds.length === 0) return map;
    if (!spotifyAccessToken) await getSpotifyToken();
    try {
        const res = await fetch(`https://api.spotify.com/v1/artists?ids=${artistIds.slice(0, 50).join(',')}`, {
            headers: { 'Authorization': `Bearer ${spotifyAccessToken}` }
        });
        const data = await res.json();
        (data.artists || []).forEach(a => { if (a && a.id) map.set(a.id, a.genres || []); });
    } catch (err) {
        console.error("[SPOTIFY] Artist genre lookup failed:", err.message);
    }
    return map;
}

// Shared app-level catalog token (client-credentials grant) - used for search
// and genre lookups across ALL events. Not tied to any DJ's account, so there's
// nothing per-event about it.
let spotifyAccessToken = "";

// ---- Spotify rate-limit backoff (shared by search and the background poller) ----
// Every event and every guest shares ONE Spotify app quota. When Spotify answers
// 429 it says how long to wait (Retry-After); the old code ignored that and kept
// polling every few seconds, which keeps the throttle going. Now every Spotify
// caller backs off together until the window Spotify asked for has passed.
let spotifyBackoffUntil = 0;
function spotifyInBackoff() { return Date.now() < spotifyBackoffUntil; }
function spotifyNoteRateLimited(res) {
    const ra = Number(res && res.headers && res.headers.get ? res.headers.get('retry-after') : NaN);
    const secs = Number.isFinite(ra) && ra > 0 ? ra : 30;
    const until = Date.now() + Math.min(Math.max(secs * 1000, 5000), 30 * 60 * 1000); // 5s .. 30min
    if (until > spotifyBackoffUntil) {
        spotifyBackoffUntil = until;
        console.error(`[SPOTIFY] Rate limited (retry-after ${Number.isFinite(ra) ? ra + 's' : 'not given'}) - pausing all Spotify calls for ${Math.round((until - Date.now()) / 1000)}s.`);
    }
}

// Guest search cache + de-duplication. Each search used to cost 3 Spotify requests
// every time, even for the same song 2 seconds later. Results are cached by query
// (the per-event filters are applied afterwards, so one cached copy serves every event).
const SPOTIFY_SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SPOTIFY_SEARCH_STALE_OK_MS = 6 * 60 * 60 * 1000; // during a backoff, even old results beat an error
const SPOTIFY_SEARCH_CACHE_MAX = 500;
const spotifySearchCache = new Map();    // query -> { items, at }
const spotifySearchInFlight = new Map(); // query -> Promise<items>
async function spotifySearchItems(query, pageSize, total) {
    const key = query.trim().toLowerCase() + '|' + total;
    const hit = spotifySearchCache.get(key);
    const now = Date.now();
    if (hit && now - hit.at < SPOTIFY_SEARCH_CACHE_TTL_MS) return hit.items;
    if (spotifyInBackoff()) {
        if (hit && now - hit.at < SPOTIFY_SEARCH_STALE_OK_MS) return hit.items;
        const e = new Error('Spotify is rate limiting this app'); e.spotifyBusy = true; throw e;
    }
    if (spotifySearchInFlight.has(key)) return spotifySearchInFlight.get(key);
    const p = (async () => {
        if (!spotifyAccessToken) await getSpotifyToken();
        const offsets = [];
        for (let offset = 0; offset < total; offset += pageSize) offsets.push(offset);
        const doFetch = () => Promise.all(offsets.map(offset =>
            fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=${pageSize}&offset=${offset}`, {
                headers: { 'Authorization': `Bearer ${spotifyAccessToken}` }
            })
        ));
        let responses = await doFetch();
        if (responses.some(r => r.status === 401)) { await getSpotifyToken(); responses = await doFetch(); } // expired token only
        const limited = responses.find(r => r.status === 429);
        if (limited) {
            spotifyNoteRateLimited(limited);
            if (hit && Date.now() - hit.at < SPOTIFY_SEARCH_STALE_OK_MS) return hit.items;
            const e = new Error('Spotify is rate limiting this app'); e.spotifyBusy = true; throw e;
        }
        const failed = responses.find(r => !r.ok);
        if (failed) {
            const errBody = await failed.json().catch(() => ({}));
            console.error('[SEARCH] Spotify rejected the request:', failed.status, JSON.stringify(errBody));
            if (hit && Date.now() - hit.at < SPOTIFY_SEARCH_STALE_OK_MS) return hit.items;
            const e = new Error('Spotify search failed (' + failed.status + ')'); e.spotifyFailed = true; throw e;
        }
        const pages = await Promise.all(responses.map(r => r.json()));
        const items = pages.flatMap(page => page.tracks?.items || []).slice(0, total);
        if (spotifySearchCache.size >= SPOTIFY_SEARCH_CACHE_MAX) spotifySearchCache.delete(spotifySearchCache.keys().next().value);
        spotifySearchCache.set(key, { items, at: Date.now() });
        return items;
    })();
    spotifySearchInFlight.set(key, p);
    try { return await p; } finally { spotifySearchInFlight.delete(key); }
}

// --- Abuse/spam control ---
const MIN_VOTE_INTERVAL_MS = 400;
const MIN_REQUEST_INTERVAL_MS = 1500;

// A song that just left the active queue (played OR dropped) can't be
// requested again until this many OTHER songs have also departed in
// between. Unlike the per-voter rate limits above, this is global and
// per-song - it doesn't matter who's asking or how long it's been in
// minutes, only how many other songs have come and gone. Applies for the
// rest of the event, with no override - see isSongOnCooldown below.
const SONG_REQUEST_GAP = 20;
// The most the repeat gap can be set to (Spotify's queue only shows about 20 songs ahead anyway).
const SONG_REQUEST_GAP_MAX = 20;

// How close a guest's device has to be to the event's pinned venue location
// to be allowed to actually add a song - browsing/viewing the queue is never
// gated, only the request itself. Loose enough to allow for GPS drift and a
// venue that spans a building/parking lot, tight enough that someone across
// town can't request. Events created without a venue pin (venueLatitude/
// venueLongitude are both null - see new-event.html's optional map picker)
// have nothing to check distance against, so they're never gated by this.
// This is only the fallback default now - each event can override it via
// systemConfigs.locationRadiusMeters on the admin's Location settings tab.
const REQUEST_RADIUS_METERS = 300;

function haversineMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = deg => deg * Math.PI / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// True if this voterId has been blocked by the DJ (see the admin
// block-voter/unblock-voter routes). Checked at the top of both the
// request and vote handlers - a blocked guest can still browse the queue,
// just not add to it or vote on it.
function isVoterBlocked(event, voterId) {
    return !!(event.blockedVoters && event.blockedVoters[voterId]);
}

// True if this specific artist has been blocked (Blocked tab). Matched
// against a track's primary artist, both in search results and at
// request time - defensive `event.blockedArtists &&` guards events created
// before this field existed.
function isArtistBlocked(event, artistId) {
    return !!(artistId && event.blockedArtists && event.blockedArtists[artistId]);
}

// True if this specific track has been blocked (Blocked tab), independent
// of any artist-level block.
function isTrackBlocked(event, trackId) {
    return !!(event.blockedTracks && event.blockedTracks[trackId]);
}

function getOrCreateVoterCreditState(event, voterId, maxCredits) {
    let state = event.voterCreditState[voterId];
    if (!state) {
        state = { available: maxCredits, lastRefill: Date.now() };
        event.voterCreditState[voterId] = state;
    }
    return state;
}

function refillVoterCredits(state, maxCredits, countdownLength) {
    const now = Date.now();
    const cycleMs = Math.max(1, countdownLength) * 1000;
    const elapsed = now - state.lastRefill;
    const cycles = Math.floor(elapsed / cycleMs);
    if (cycles > 0) {
        state.available = Math.min(maxCredits, state.available + cycles);
        state.lastRefill += cycles * cycleMs;
    }
    if (state.available > maxCredits) state.available = maxCredits;
}

function markRequestLogStatus(event, trackId, newStatus) {
    event.requestLog.forEach(entry => {
        if (entry.trackId === trackId && entry.status === 'queued') {
            entry.status = newStatus;
            entry.resolvedAt = Date.now();
        }
    });
}

function logDepartedTrack(event, track, outcome) {
    // Tick the gap counter and stamp this track's id with the count it left
    // on, regardless of outcome - a drop counts the same as a play for
    // spacing purposes. See SONG_REQUEST_GAP.
    event.songDepartureCounter = (event.songDepartureCounter || 0) + 1;
    if (!event.songLastDeparture) event.songLastDeparture = {};
    event.songLastDeparture[track.id] = event.songDepartureCounter;

    event.queueHistoryLog.push({
        id: track.id,
        title: track.title,
        artist: track.artist,
        artwork: track.artwork,
        // "system-generated" is an internal marker (see /api/request) for a
        // duplicate request re-upvoting an existing queue entry, not a real guest.
        ups: (track.upvoters || []).filter(v => v !== 'system-generated' && v !== 'forced-admin-boost').length,
        downs: (track.downvoters || []).length,
        requesters: track.requesters || [],
        outcome, // 'played' | 'dropped'
        timestamp: Date.now()
    });
    // Keep this from growing forever across a long-running event.
    if (event.queueHistoryLog.length > 3000) event.queueHistoryLog = event.queueHistoryLog.slice(-3000);
}

// True if this track departed the queue too recently (fewer than
// SONG_REQUEST_GAP other departures ago) to be requested again. A track
// that has never departed (or never existed) is never on cooldown.
function getSongRepeatGap(event) {               // set per event in Manager -> Music -> Repeat gap
    const n = event && event.systemConfigs ? event.systemConfigs.songRepeatGap : undefined;
    // Capped at SONG_REQUEST_GAP_MAX - a value saved before the cap (up to 500) is treated as the max.
    if (!Number.isInteger(n) || n < 0) return SONG_REQUEST_GAP;
    return Math.min(n, SONG_REQUEST_GAP_MAX);
}
// The repeat gap covers EVERYTHING that plays, not just guest requests: a song
// is also blocked if it is the song playing now, one of the last `gap` songs
// that played (requests AND songs Spotify played from its playlist - both are
// in playedHistory), or one of the next `gap` songs in Spotify's queue.
// A song already waiting in the request queue is exempt: it shows up in
// Spotify's queue once it's staged there, and asking for it again is just
// an upvote, not a repeat.
// The same song often has several Spotify IDs (the single, the album, a
// deluxe/remaster/compilation release), so an ID match alone lets a song through
// that is really the one that just played. Songs are therefore also matched on
// title + primary artist, ignoring "(feat. ...)", "[Live]" and " - Remastered"
// style suffixes.
function songMatchKey(title, artist) {
    const tt = String(title || '').toLowerCase()
        .replace(/\s[-\u2013\u2014]\s.*$/, '')
        .replace(/[\(\[].*?[\)\]]/g, '')
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9\u00c0-\uffff]+/g, ' ')
        .trim();
    const aa = primaryArtistKey(artist);
    return tt && aa ? tt + '|' + aa : '';
}
// Returns why a song is inside the play window ('playing' | 'played' | 'upcoming'), or null.
function getSongPlayWindowReason(event, trackId, title, artist) {
    const gap = getSongRepeatGap(event);
    if (gap === 0) return null;
    if ((event.activeQueue || []).some(t => t.id === trackId)) return null;
    const key = songMatchKey(title, artist);
    const same = (id, t2, a2) => (!!id && id === trackId) || (!!key && songMatchKey(t2, a2) === key);
    const np = event.cachedNowPlaying || {};
    if (same(np.trackId, np.title, np.artist)) return 'playing';
    if ((event.playedHistory || []).slice(0, gap).some(h => same(h.id, h.title, h.artist))) return 'played';
    if ((np.upcoming || []).slice(0, gap).some(u => same(u.id, u.title, u.artist))) return 'upcoming';
    return null;
}
function isSongInPlayWindow(event, trackId, title, artist) {
    return getSongPlayWindowReason(event, trackId, title, artist) !== null;
}
// Returns null if the song can be requested, otherwise the toast text explaining why not.
function getSongCooldownMessage(event, trackId, title, artist) {
    const gap = getSongRepeatGap(event);
    if (gap === 0) return null;
    const lastDeparture = event.songLastDeparture && event.songLastDeparture[trackId];
    if (lastDeparture !== undefined && (event.songDepartureCounter - lastDeparture) < gap) {
        return `That song was played in the last ${gap} songs.`;
    }
    const reason = getSongPlayWindowReason(event, trackId, title, artist);
    if (reason === 'playing') return 'That song is playing right now.';
    if (reason === 'played') return `That song was played in the last ${gap} songs.`;
    if (reason === 'upcoming') return `That song is already coming up in the next ${gap} songs.`;
    return null;
}
function isSongOnCooldown(event, trackId, title, artist) {
    return getSongCooldownMessage(event, trackId, title, artist) !== null;
}

// Per-artist spacing: no more than artistMaxSongs songs by the same (primary)
// artist inside a window of artistWindow songs. The window covers the last
// artistWindow songs that left the queue plus everything currently queued.
// Either setting at 0 turns the rule off. Set in Manager -> Music.
function getArtistSpacing(event) {
    const c = (event && event.systemConfigs) || {};
    const max = Number.isInteger(c.artistMaxSongs) && c.artistMaxSongs >= 0 && c.artistMaxSongs <= 100 ? c.artistMaxSongs : 0;
    const win = Number.isInteger(c.artistWindow) && c.artistWindow >= 0 && c.artistWindow <= 500 ? c.artistWindow : 0;
    return { max, win };
}
function primaryArtistKey(artistStr) {
    return String(artistStr || '').split(', ')[0].trim().toLowerCase();
}
// Returns null if the artist is fine, otherwise the toast text explaining why not.
function getArtistSpacingMessage(event, artistStr) {
    const { max, win } = getArtistSpacing(event);
    if (max === 0 || win === 0) return null;
    const key = primaryArtistKey(artistStr);
    if (!key) return null;
    let played = 0;     // already played (or playing now) or waiting in the request queue
    let upcoming = 0;   // lined up in Spotify's queue
    const np = event.cachedNowPlaying || {};
    const history = event.playedHistory || [];
    const queue = event.activeQueue || [];

    // The last `win` songs that actually played - guest requests AND songs
    // Spotify played from its own playlist (both are in playedHistory).
    for (const h of history.slice(0, win)) {
        if (primaryArtistKey(h.artist) === key) played++;
    }
    // The song playing right now, if it isn't in the history yet (playback just started or is paused).
    if (np.trackId && (!history[0] || history[0].id !== np.trackId)
        && !queue.some(q => q.id === np.trackId)
        && primaryArtistKey(np.artist) === key) played++;
    // Requests waiting in the queue.
    for (const q of queue) if (primaryArtistKey(q.artist) === key) played++;
    // The next `win` songs in Spotify's queue (a waiting request staged there is already counted above).
    const queuedIds = new Set(queue.map(q => q.id));
    for (const u of (np.upcoming || []).slice(0, win)) {
        if (queuedIds.has(u.id)) continue;
        if (primaryArtistKey(u.artist) === key) upcoming++;
    }
    if (played + upcoming < max) return null;
    if (played === 0) return `That artist is already coming up in the next ${win} songs.`;
    return `That artist was played in the last ${win} songs.`;
}
function isArtistOverSpacing(event, artistStr) {
    return getArtistSpacingMessage(event, artistStr) !== null;
}

// Used only where user-supplied data (eventName) gets interpolated directly
// into a server-rendered HTML response, rather than returned as JSON for the
// client to render (where the client's own escapeHtml already handles it).
function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatDuration(ms) {
    const minutes = Math.floor(ms / 60000);
    const seconds = ((ms % 60000) / 1000).toFixed(0);
    return `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
}

// Detects extended/club/dub/DJ-style mixes by the descriptor Spotify usually
// puts in the track title, e.g. "Song Name - Extended Mix" or "(Club Mix)".
// Deliberately does NOT flag "radio edit"/"radio mix"/"radio version" or plain
// titles with no descriptor at all - those are exactly what should stay
// available when this filter is on.
const EXTENDED_MIX_PATTERN = /\b(extended|club|dub|instrumental|maxi[\s-]?mix|12["']?\s*mix|full[\s-]?length|uncut|dj\s*mix|extended\s*version|extended\s*edit)\b/i;
function isExtendedOrClubMix(trackName) {
    if (!trackName) return false;
    return EXTENDED_MIX_PATTERN.test(trackName);
}

// Remixes and re-worked versions, by the descriptor in the title ("- Remix", "(Club Remix)", "Sped Up",
// "Slowed + Reverb", "Nightcore", "Bootleg", "Mashup"). Plain "edit" is NOT matched, so Radio Edits are safe.
const REMIX_PATTERN = /\b(remix(ed)?|rmx|bootleg|mash[\s-]?up|sped[\s-]?up|slowed|nightcore|rework(ed)?)\b/i;
function isRemixVersion(trackName) {
    return !!trackName && REMIX_PATTERN.test(trackName);
}
// Live recordings, by the descriptor ("- Live", "(Live at Wembley)", "Live From ...", "Live Version").
// A bare word "Live" inside a normal title ("Live Forever") is not matched.
const LIVE_PATTERN = /([\(\[\-–—]\s*live\b)|(\blive\s+(at|from|in|on|version|session|recording|performance|acoustic|lounge)\b)|(\bunplugged\b)/i;
function isLiveVersion(trackName) {
    return !!trackName && LIVE_PATTERN.test(trackName);
}

// Flags karaoke/backing-track versions by the descriptor Spotify's karaoke
// catalog (Karaoke Universe, Sing Karaoke, etc.) puts in the title or album,
// e.g. "Song Name - Karaoke Version" or an album called "Karaoke Hits". Used
// to lock guest/kiosk search down to karaoke-only results while a Karaoke
// block is active on the Music Scheduler (see musicSchedulerActiveIsKaraoke).
const KARAOKE_PATTERN = /\bkaraoke\b/i;
function isKaraokeVersion(trackName, albumName) {
    return KARAOKE_PATTERN.test(trackName || '') || KARAOKE_PATTERN.test(albumName || '');
}

async function getSpotifyToken() {
    if (!CLIENT_ID || !CLIENT_SECRET) {
        console.error("[SPOTIFY] Missing credentials in environment.");
        return;
    }
    try {
        const response = await fetch('https://accounts.spotify.com/api/token', {
            method: 'POST',
            headers: {
                'Authorization': 'Basic ' + Buffer.from(CLIENT_ID + ':' + CLIENT_SECRET).toString('base64'),
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: 'grant_type=client_credentials'
        });
        const data = await response.json();
        if (data.access_token) {
            spotifyAccessToken = data.access_token;
            console.log("[SPOTIFY] Master token refreshed.");
        }
    } catch (err) {
        console.error("[SPOTIFY] Auth error:", err.message);
    }
}
setInterval(getSpotifyToken, 1000 * 60 * 50);

// Public queue shape: NEVER includes "requesters" - keeps requester identity DJ-only.
function buildSortedQueue(event) {
    return event.activeQueue.map(t => ({
        id: t.id,
        title: t.title,
        artist: t.artist,
        artwork: t.artwork,
        explicit: t.explicit,
        year: t.year || null,
        duration: t.duration,
        ups: t.upvoters?.length || 0,
        downs: t.downvoters?.length || 0,
        upvoters: t.upvoters || [],
        downvoters: t.downvoters || []
    })).sort((a, b) => (b.ups - b.downs) - (a.ups - a.downs));
}

// What guests and the kiosk receive: the public queue plus whether THIS voter has upvoted each
// song (drives the green thumb), without the list of voter ids (those are cookie identities).
function publicQueueForVoter(event, voterId) {
    return buildSortedQueue(event).map(({ upvoters, downvoters, ...rest }) => ({
        ...rest,
        upvoted: !!voterId && (upvoters || []).includes(voterId)
    }));
}

// Admin queue shape: includes "requesters" so the DJ dashboard can show who added each song.
// Adds hasVideo to each admin queue row: true when the curated catalog has a
// playable video for the song. Auto-matched videos are deliberately ignored.
// Catalog lookups are in-memory once loaded.
async function annotateQueueVideo(event, queue) {
    const vcfg = ensureVisualsConfigs(event);
    return Promise.all(queue.map(async t => {
        let has = false;
        try {
            if (musicVideoDenylist.has(t.id)) { has = false; }
            else {
                const r = await videoCatalog.lookup({ trackId: t.id, title: t.title, artist: t.artist }, catalogLookupOpts(vcfg));
                has = r.status === 'hit' && (videoRatingAllowed(r.row, vcfg.maxVideoRating) || musicVideoAllowlist.has(t.id)); // curated catalog only - auto-matched videos don't count
            }
        } catch (e) { has = false; }
        return { ...t, hasVideo: has };
    }));
}

function buildSortedQueueForAdmin(event) {
    return event.activeQueue.map(t => ({
        id: t.id,
        title: t.title,
        artist: t.artist,
        artwork: t.artwork,
        explicit: t.explicit,
        year: t.year || null,
        duration: t.duration,
        ups: t.upvoters?.length || 0,
        downs: t.downvoters?.length || 0,
        upvoters: t.upvoters || [],
        downvoters: t.downvoters || [],
        requesters: t.requesters || [],
        order: t.order || 0
        // Sorted by the DJ's own manual order (see the admin reorder route),
        // NOT by votes - votes are shown as a signal, but the admin's Live
        // Queue is drag-reordered directly rather than vote-ranked. The
        // guest-facing queue (buildSortedQueue above) is unaffected and
        // still sorts by net votes.
    })).sort((a, b) => (a.order || 0) - (b.order || 0));
}

// Every request goes into Spotify's playback queue as soon as it is in the live queue.
// track.spotifyAt records when it was sent, so it is never sent twice. Sends run one at a time per
// event so Spotify receives them in order; a failed send (no active device etc) is retried by the
// next request, track change or poll.
// Spotify has no way to reorder or remove queued songs, so a removed one is noted in
// event.spotifySkips and skipped when it comes on (see syncNowPlayingForEvent).
const spotifyPushChains = new Map();
const spotifyPushTriedAt = new Map();
const SPOTIFY_SKIP_TTL_MS = 3 * 60 * 60 * 1000;

function pushQueueToSpotify(event) {
    const run = async () => {
        if (isBasicMode(event) || !event.systemConfigs.spotifyAutoQueueEnabled) return 'disabled';
        spotifyPushTriedAt.set(event.slug, Date.now());
        if (event.pushedNextTrackId) {   // sent by the previous version of this server
            const old = event.activeQueue.find(t => t.id === event.pushedNextTrackId);
            if (old) old.spotifyAt = old.spotifyAt || Date.now();
            event.pushedNextTrackId = null;
        }
        let sent = 0;
        for (const { id } of buildSortedQueueForAdmin(event)) {
            const track = event.activeQueue.find(t => t.id === id);
            if (!track || track.spotifyAt) continue;
            if (event.spotifySkips && event.spotifySkips[id]) {   // removed, then requested again: the first copy is still there
                delete event.spotifySkips[id];
                track.spotifyAt = Date.now();
                continue;
            }
            track.spotifyAt = Date.now();   // claimed before the await
            if (!(await queueTrackOnSpotify(event, id))) {
                delete track.spotifyAt;
                return 'failed';
            }
            sent++;
            events.scheduleSave(event.slug);
        }
        if (sent) syncNowPlayingForEvent(event).catch(() => {});   // screens show it straight away
        return sent ? 'queued' : 'empty';
    };
    const next = (spotifyPushChains.get(event.slug) || Promise.resolve()).then(run).catch(err => {
        console.error(`[SPOTIFY QUEUE] (${event.slug}) Failed to queue:`, err.message);
        return 'failed';
    });
    spotifyPushChains.set(event.slug, next);
    return next;
}

// Call when a request is taken out of the live queue without being played.
function skipWhenItPlays(event, track) {
    if (!track.spotifyAt && event.pushedNextTrackId !== track.id) return;
    if (!event.spotifySkips) event.spotifySkips = {};
    event.spotifySkips[track.id] = Date.now();
}

// playedHistory holds BOTH live requests (source 'request') and songs Spotify
// played on its own, e.g. from the fallback playlist or scheduler (source
// 'spotify'). Capped so a long-running event can't grow it forever.
const PLAYED_HISTORY_MAX = 500;
function trimPlayedHistory(event) {
    if (event.playedHistory.length > PLAYED_HISTORY_MAX) event.playedHistory.length = PLAYED_HISTORY_MAX;
}

// Logs a track Spotify started playing that did NOT come from the live queue.
// Skips it if the same track was just logged (e.g. the DJ already pressed
// "Played" on a request, so it is no longer in the queue when Spotify starts it).
function logSpotifyPlayedTrack(event, item) {
    if (!item || !item.id) return;
    const now = Date.now();
    const recentlyLogged = event.playedHistory.slice(0, 3).some(h =>
        h.id === item.id && (!h.playedAt || now - h.playedAt < 10 * 60 * 1000)
    );
    if (recentlyLogged) return;
    event.playedHistory.unshift({
        id: item.id,
        title: item.name,
        artist: (item.artists || []).map(a => a.name).join(', ') || 'Unknown Artist',
        artwork: item.album?.images?.[0]?.url || 'https://picsum.photos/48',
        explicit: !!item.explicit,
        year: parseInt((item.album?.release_date || '').slice(0, 4), 10) || null,
        duration: formatDuration(item.duration_ms || 0),
        requesters: [],
        source: 'spotify',
        playedAt: now
    });
    trimPlayedHistory(event);
}

// Which queued request is Spotify now playing? Spotify can play the same song under a different
// track id from the one that was added (regional "relinking"), so fall back to title + main artist.
function findQueueIndexForPlaying(queue, item) {
    const ids = [item.id, item.linked_from?.id];
    const byId = queue.findIndex(t => ids.includes(t.id));
    if (byId !== -1) return byId;
    const norm = v => String(v || '').trim().toLowerCase();
    const title = norm(item.name);
    const artist = norm(item.artists?.[0]?.name);
    if (!title || !artist) return -1;
    return queue.findIndex(t => norm(t.title) === title && (norm(t.artist) === artist || norm(t.artist).startsWith(artist + ',')));
}

// Shared by the admin "Played" button and the auto-sync poller below - moves a
// track out of the live local queue into playedHistory/stats. trackIndex must
// already be a valid index into activeQueue.
function markTrackPlayedByIndex(event, trackIndex) {
    const [track] = event.activeQueue.splice(trackIndex, 1);
    markRequestLogStatus(event, track.id, 'played');
    event.playedHistory.unshift({
        id: track.id,
        title: track.title,
        artist: track.artist,
        artwork: track.artwork,
        explicit: track.explicit,
        year: track.year || null,
        duration: track.duration,
        requesters: track.requesters || [],
        source: 'request',
        playedAt: Date.now()
    });
    trimPlayedHistory(event);
    logDepartedTrack(event, track, 'played');
    // Fire-and-forget: whoever called markTrackPlayedByIndex (the admin
    // action route, or syncNowPlayingForEvent below) doesn't need to wait on
    // Spotify before finishing its own response/poll tick.
    pushQueueToSpotify(event);
    return track;
}

// ============================================================
// Global (non-event) routes: creating events, and the one fixed
// Spotify OAuth callback URL every event's login flow shares.
// ============================================================

// The person picks a slug + admin password here; this is the only route that
// doesn't require an existing event to already exist.
// Guests no longer type or get given a custom URL - they find events
// through the venue list/map - so the slug is now purely an internal
// identifier, generated from the event name instead of chosen by the
// organizer. Falls back to "event" if the name has no usable characters
// (e.g. an emoji-only name), and appends a short random suffix on a
// collision instead of failing the whole request.
function slugifyEventName(str) {
    return (typeof str === 'string' ? str : '')
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9\s-]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 30); // leaves room for the "-xxxxxx" suffix below, under the 40-char slug cap
}

// Creating an event now requires a logged-in account (see requireAccountAuth
// above) - anyone-can-create is gone. The account's username is stamped
// onto the event as ownerUsername, which is what lets that account's
// current password double as an admin credential later (requireAdminAuth
// below) and what makes the event show up in "My Events".
app.post('/api/events', createEventLimiter, requireAccountAuth, async (req, res) => {
    const gs = await getSettings();
    if (!gs.allowEventCreation) return res.status(403).json({ error: 'Creating new events is paused right now. Please try again later.' });
    if (gs.maxEventsPerAccount > 0) {
        try {
            const owned = events.getUserEventSlugs ? await events.getUserEventSlugs(req.accountUsername) : await events.getUserOwnedEventsSummary(req.accountUsername);
            if (Array.isArray(owned) && owned.length >= gs.maxEventsPerAccount) return res.status(403).json({ error: `Each account can have up to ${gs.maxEventsPerAccount} event${gs.maxEventsPerAccount === 1 ? '' : 's'}.` });
        } catch (e) { /* if the count can't be read, don't block creation */ }
    }
    const { eventName, adminPassword, latitude, longitude, venueName, templateConfig } = req.body || {};
    // A venue location is now required at creation time - a client-side
    // check enforces this in new-event.html, but that's bypassable via a
    // direct API call, so it's re-checked here too.
    if (typeof latitude !== 'number' || typeof longitude !== 'number') {
        return res.status(400).json({ error: 'A venue location is required to create an event.' });
    }
    const venue = { latitude, longitude, venueName };

    const base = slugifyEventName(eventName) || 'event';
    let result;
    for (let attempt = 0; attempt < 5; attempt++) {
        const candidateSlug = attempt === 0 ? base : `${base}-${crypto.randomBytes(3).toString('hex')}`;
        result = await events.createEvent(candidateSlug, eventName, adminPassword, venue, templateConfig, req.accountUsername);
        if (!result.error || result.error !== 'That event URL is already taken.') break;
    }
    if (result.error) return res.status(400).json({ error: result.error });
    try {
        const created = await events.getEvent(result.event.slug);
        if (created && created.systemConfigs && created.systemConfigs.siteMode !== gs.defaultSiteMode) { created.systemConfigs.siteMode = gs.defaultSiteMode; events.scheduleSave(created.slug); }
    } catch (e) { /* default access is best-effort */ }
    res.json({ success: true, slug: result.event.slug });
});

// The account store returns a plain { error } object for both "that's
// invalid" (400) and "Redis is unreachable" (503) cases - this tells them
// apart by message so a transient DB outage isn't reported the same way as
// a bad username, without threading a status code through every store
// function. `fallback` is the status for anything that isn't the DB error.
function statusForAccountError(message, fallback) {
    return message && message.startsWith('Could not reach the database') ? 503 : fallback;
}

// ============================================================
// Accounts: signup / login / logout / session / My Events
// ============================================================

app.post('/api/account/signup', accountAuthLimiter, async (req, res) => {
    if (!(await getSettings()).allowSignups) return res.status(403).json({ error: 'New sign-ups are paused right now. Please try again later.' });
    const { username, email, password } = req.body || {};
    const result = await events.createUser(username, email, password);
    if (result.error) return res.status(statusForAccountError(result.error, 400)).json({ error: result.error });
    // New accounts wait for the owner's approval, so no login session is started here.
    const created = await events.getUser(result.user.username);
    const tokenForLink = created ? approvalToken(created) : null;
    const approveUrl = tokenForLink ? `${siteOrigin(req)}/approve?u=${encodeURIComponent(result.user.username)}&t=${tokenForLink}` : null;
    if ((await getSettings()).emailOnNewAccount) sendOwnerSignupEmail(result.user, approveUrl).catch(err => console.error('[SIGNUP] Owner email error:', err.message));
    res.json({ success: true, pending: true, username: result.user.username });
});

app.post('/api/account/login', accountAuthLimiter, async (req, res) => {
    const { username, password, stayLoggedIn } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string') {
        return res.status(400).json({ error: 'Username and password are required.' });
    }
    const stay = stayLoggedIn !== false; // older cached pages don't send it: treat as ticked
    const user = await events.verifyUserCredentials(username, password);
    if (!user) return res.status(401).json({ error: 'Incorrect username or password.' });
    if (user.approved === false) {
        return res.status(403).json({ error: 'Your account is waiting for approval. We\u2019ll email you as soon as it\u2019s ready.', pending: true });
    }
    const token = await createAccountSession(user.username, stay);
    if (!token) return res.status(503).json({ error: 'Could not start your session. Try again.' });
    setSessionCookie(res, token, stay);
    res.json({ success: true, username: user.username });
});

app.post('/api/account/logout', (req, res) => {
    destroySessionFromCookie(req);
    res.clearCookie(ACCOUNT_COOKIE, { path: '/' });
    res.json({ success: true });
});

// Lightweight "am I logged in" check - used by new-event.html and
// admin.html on load to decide whether to show the account bar or the
// login/signup screen. Always 200; loggedIn:false is not an error.
app.get('/api/account/me', async (req, res) => {
    let username = null;
    try { username = await getSessionUsername(req, res); } catch (e) { /* treat as logged out */ }
    res.json({ loggedIn: !!username, username: username || null });
});

app.get('/api/account/my-events', requireAccountAuth, async (req, res) => {
    const list = await events.getUserOwnedEventsSummary(req.accountUsername);
    res.json({ events: list });
});

// Always responds the same way regardless of whether the email is
// registered, so this can't be used to enumerate accounts by email.
app.post('/api/account/forgot-password', forgotPasswordLimiter, async (req, res) => {
    const { email } = req.body || {};
    const generic = { success: true, message: 'If that email is registered, a reset link has been sent.' };
    if (!events.isValidEmail(email)) { console.log('[EMAIL] Forgot-password: invalid email format, nothing sent.'); return res.json(generic); }
    const user = await events.getUserByEmail(email);
    if (!user) console.log('[EMAIL] Forgot-password: no account found for that email, nothing sent.');
    if (user) {
        const token = await events.createPasswordResetToken(user.username);
        if (token) {
            const origin = siteOrigin(req);
            const resetUrl = `${origin}/reset?u=${encodeURIComponent(user.username)}&t=${encodeURIComponent(token)}`;
            sendPasswordResetEmail(user.email, resetUrl).catch(err => console.error('[EMAIL] Unexpected send error:', err.message));
        } else {
            console.error(`[EMAIL] Forgot-password: could not create a reset token for "${user.username}" (database write failed), nothing sent.`);
        }
        // If token creation failed (DB hiccup), we still return the generic
        // response below rather than surfacing that - same reasoning as the
        // no-such-email case, so this endpoint never confirms which emails exist.
    }
    res.json(generic);
});

// ============================================================
// Global settings + master inbox (stored in Redis, edited from /master)
// ============================================================
const SETTINGS_KEY = 'cuelistr:global-settings';
const SETTINGS_DEFAULTS = { allowSignups: true, allowEventCreation: true, maxEventsPerAccount: 0, defaultSiteMode: 'basic', emailOnNewAccount: true, emailOnSupport: true };
let settingsCache = null, settingsCacheAt = 0;
function cleanSettings(raw) {
    const o = Object.assign({}, SETTINGS_DEFAULTS), r = raw && typeof raw === 'object' ? raw : {};
    for (const k of ['allowSignups', 'allowEventCreation', 'emailOnNewAccount', 'emailOnSupport']) if (typeof r[k] === 'boolean') o[k] = r[k];
    const max = parseInt(r.maxEventsPerAccount, 10);
    if (Number.isInteger(max) && max >= 0 && max <= 1000) o.maxEventsPerAccount = max;
    if (r.defaultSiteMode === 'basic' || r.defaultSiteMode === 'full') o.defaultSiteMode = r.defaultSiteMode;
    return o;
}
async function getSettings() {
    if (settingsCache && Date.now() - settingsCacheAt < 30000) return settingsCache;
    try {
        const raw = await events.redis(['GET', SETTINGS_KEY]);
        settingsCache = cleanSettings(raw ? JSON.parse(raw) : {});
    } catch (e) { settingsCache = settingsCache || cleanSettings({}); }
    settingsCacheAt = Date.now();
    return settingsCache;
}
async function saveSettings(patch) {
    const next = cleanSettings(Object.assign({}, await getSettings(), patch));
    await events.redis(['SET', SETTINGS_KEY, JSON.stringify(next)]);
    settingsCache = next; settingsCacheAt = Date.now();
    return next;
}

const INBOX_KEY = 'cuelistr:inbox';
let inboxChain = Promise.resolve();
function inboxLock(fn) { const p = inboxChain.then(fn); inboxChain = p.catch(() => {}); return p; }
async function inboxRead() {
    const raw = await events.redis(['GET', INBOX_KEY]);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
}
async function inboxWrite(list) { await events.redis(['SET', INBOX_KEY, JSON.stringify(list.slice(0, 300))]); }
function inboxAdd(item) {
    return inboxLock(async () => {
        const list = await inboxRead();
        const entry = Object.assign({ id: crypto.randomBytes(8).toString('hex'), status: 'new', createdAt: Date.now(), replies: [] }, item);
        list.unshift(entry);
        await inboxWrite(list);
        return entry;
    }).catch(err => { console.error('[INBOX] Could not store message:', err.message); return null; });
}

// Support form (the /help page, opened from the admin and manager sidebars). Goes to OWNER_EMAIL -
// the same inbox that gets the "new account waiting" emails - with Reply-To set to the sender.
const SUPPORT_TOPICS = { question: 'Question', problem: 'Something isn\u2019t working', spotify: 'Spotify / playback', account: 'Account or login', feature: 'Feature request', other: 'Other' };
app.post('/api/support', supportLimiter, async (req, res) => {
    const b = req.body || {};
    if (typeof b.website === 'string' && b.website.trim()) return res.json({ success: true }); // honeypot: bots fill hidden fields
    const oneLine = (v, max) => String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
    const name = oneLine(b.name, 80);
    const email = oneLine(b.email, 200);
    const subject = oneLine(b.subject, 120);
    const topic = Object.prototype.hasOwnProperty.call(SUPPORT_TOPICS, b.topic) ? b.topic : 'other';
    const message = String(b.message == null ? '' : b.message).replace(/\r\n/g, '\n').trim().slice(0, 4000);
    const slugRaw = oneLine(b.eventSlug, 60);
    const eventSlug = /^[A-Za-z0-9_-]+$/.test(slugRaw) ? slugRaw : '';
    const source = ['admin', 'manager'].includes(b.source) ? b.source : 'help page';
    if (!events.isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email address so we can reply.' });
    if (!subject) return res.status(400).json({ error: 'Add a short subject.' });
    if (message.length < 10) return res.status(400).json({ error: 'Tell us a little more about what you need.' });
    let account = null;
    try { account = await getSessionUsername(req, res); } catch (e) { /* not logged in */ }
    const topicLabel = SUPPORT_TOPICS[topic];
    const stored = await inboxAdd({ type: 'support', from: { name, email }, subject, message, topic: topicLabel, eventSlug, account: account || '', source });
    let sent = false;
    if (OWNER_EMAIL && (await getSettings()).emailOnSupport) {
        const rows = [['From', name ? `${name} <${email}>` : email], ['Topic', topicLabel], ['Account', account || 'not logged in'], ['Event', eventSlug || 'none given'], ['Sent from', source]];
        const html = emailShell(`<h2 style="margin:0 0 12px">Cuelistr support message</h2>
        ${rows.map(([k, v]) => `<p style="margin:0 0 4px"><b>${escEmail(k)}:</b> ${escEmail(v)}</p>`).join('')}
        <p style="margin:16px 0 4px"><b>${escEmail(subject)}</b></p>
        <div style="white-space:pre-wrap;background:#f4f4f4;border-radius:8px;padding:12px 14px;line-height:1.5">${escEmail(message).replace(/\n/g, '<br>')}</div>
        <p style="color:#666;font-size:13px">Reply to this email to answer ${escEmail(name || email)} directly.</p>`);
        const text = `Cuelistr support message\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${subject}\n\n${message}`;
        sent = await sendBrevoEmail(OWNER_EMAIL, `Cuelistr support (${topicLabel}): ${subject}`, html, text, email);
    }
    if (!stored && !sent) return res.status(502).json({ error: 'Could not send your message right now. Please try again in a few minutes.' });
    res.json({ success: true });
});

// ---- Support threads: the link in a reply email opens this page so the answer lands in the master Messages stream ----
const threadReadLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Please try again later.' } });
function threadView(it) {
    const rest = (it.replies || []).map(r => ({ who: 'owner', at: r.at, text: r.text }))
        .concat((it.followups || []).map(r => ({ who: 'user', at: r.at, text: r.text })))
        .sort((a, b) => a.at - b.at);
    const msgs = [{ who: 'user', at: it.createdAt, text: it.message || '' }].concat(rest);
    return { subject: it.subject || '', messages: msgs, resolved: it.status === 'resolved' };
}
async function inboxByToken(token) {
    if (!/^[a-f0-9]{48}$/.test(String(token || ''))) return null;
    const list = await inboxRead();
    return list.find(x => x.token === token) || null;
}
app.get('/api/support/thread/:token', threadReadLimiter, async (req, res) => {
    try { const it = await inboxByToken(req.params.token); if (!it) return res.status(404).json({ error: 'This conversation was not found.' }); res.json(threadView(it)); }
    catch (e) { res.status(500).json({ error: 'Could not load this conversation.' }); }
});
app.post('/api/support/thread/:token/reply', supportLimiter, async (req, res) => {
    const text = String((req.body && req.body.text) || '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
    if (text.length < 2) return res.status(400).json({ error: 'Write a message first.' });
    try {
        if (!(await inboxByToken(req.params.token))) return res.status(404).json({ error: 'This conversation was not found.' });
        const item = await inboxLock(async () => {
            const list = await inboxRead(); const x = list.find(y => y.token === req.params.token);
            if (!x) return null;
            x.followups = (x.followups || []).concat([{ at: Date.now(), text }]).slice(-50);
            x.status = 'new';   // shows up as unread again, even if it was resolved
            await inboxWrite(list); return x;
        });
        if (!item) return res.status(404).json({ error: 'This conversation was not found.' });
        if (OWNER_EMAIL && (await getSettings()).emailOnSupport) {
            const who = (item.from && (item.from.name || item.from.email)) || 'Someone';
            const html = emailShell(`<h2 style="margin:0 0 12px">New reply on a support message</h2><p style="margin:0 0 4px"><b>From:</b> ${escEmail(who)}</p><p style="margin:0 0 12px"><b>Subject:</b> ${escEmail(item.subject || '')}</p><div style="white-space:pre-wrap;background:#f4f4f4;border-radius:8px;padding:12px 14px;line-height:1.5">${escEmail(text).replace(/\n/g, '<br>')}</div>${emailButton(siteOrigin(req) + '/master', 'Open Messages')}`);
            sendBrevoEmail(OWNER_EMAIL, `Cuelistr support: new reply from ${who}`, html, `${who} replied to "${item.subject || ''}":\n\n${text}`).catch(() => {});
        }
        res.json(threadView(item));
    } catch (e) { res.status(500).json({ error: 'Could not send your message right now.' }); }
});
const THREAD_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Your message to Cuelistr</title>
<style>*{box-sizing:border-box}body{margin:0;background:#121212;color:#fff;font:16px/1.5 -apple-system,Segoe UI,Arial,sans-serif}main{max-width:620px;margin:0 auto;padding:24px 16px 48px}h1{font-size:1.25rem;margin:0 0 4px}.sub{color:#9a9a9a;font-size:.85rem;margin-bottom:20px}.b{padding:12px 14px;border-radius:12px;margin:0 0 10px;white-space:pre-wrap;overflow-wrap:anywhere;background:#202020}.b small{display:block;color:#9a9a9a;margin-bottom:4px;font-size:.78rem}.b.o{background:#1b241e;border-left:3px solid #1DB954}textarea{width:100%;height:120px;resize:none;background:#202020;border:1px solid #333;border-radius:10px;color:#fff;padding:12px;font:inherit;outline:none}textarea:focus{border-color:#666}button{margin-top:10px;height:44px;padding:0 22px;border:0;border-radius:99px;background:#1DB954;color:#000;font:inherit;font-weight:700;cursor:pointer}button:disabled{opacity:.5}#m{margin-top:10px;font-size:.9rem;color:#9a9a9a}</style></head>
<body><main><h1 id="t">Your message to Cuelistr</h1><div class="sub">Reply below and it goes straight to the Cuelistr team.</div><div id="th"></div><textarea id="x" placeholder="Write your reply" maxlength="4000"></textarea><button id="s">Send reply</button><div id="m"></div></main>
<script>
var tok=location.pathname.split('/').pop(),th=document.getElementById('th'),m=document.getElementById('m');
function show(d){document.getElementById('t').textContent=d.subject||'Your message to Cuelistr';th.innerHTML='';d.messages.forEach(function(e){var b=document.createElement('div');b.className='b'+(e.who==='owner'?' o':'');var s=document.createElement('small');s.textContent=(e.who==='owner'?'Cuelistr':'You')+' \\u00b7 '+new Date(e.at).toLocaleString();b.appendChild(s);b.appendChild(document.createTextNode(e.text));th.appendChild(b)})}
fetch('/api/support/thread/'+tok).then(function(r){return r.json().then(function(d){if(!r.ok)throw d;show(d)})}).catch(function(e){m.textContent=(e&&e.error)||'Could not load this conversation.';document.getElementById('x').style.display='none';document.getElementById('s').style.display='none'});
document.getElementById('s').onclick=function(){var x=document.getElementById('x'),b=this,t=x.value.trim();if(t.length<2){x.focus();return}b.disabled=true;m.textContent='';
fetch('/api/support/thread/'+tok+'/reply',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:t})}).then(function(r){return r.json().then(function(d){if(!r.ok)throw d;x.value='';show(d);m.textContent='Sent. We will reply by email.'})}).catch(function(e){m.textContent=(e&&e.error)||'Could not send right now.'}).then(function(){b.disabled=false})};
</script></body></html>`;
app.get('/support/thread/:token', (req, res) => { res.set('Cache-Control', 'no-store'); res.type('html').send(THREAD_PAGE); });

// Reports about an event (e.g. from a guest page). Stored in the master inbox only.
app.post('/api/report', supportLimiter, async (req, res) => {
    const b = req.body || {};
    if (typeof b.website === 'string' && b.website.trim()) return res.json({ success: true });
    const oneLine = (v, max) => String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
    const slugRaw = oneLine(b.eventSlug, 60);
    const eventSlug = /^[A-Za-z0-9_-]+$/.test(slugRaw) ? slugRaw : '';
    const reason = oneLine(b.reason, 120) || 'Report';
    const message = String(b.message == null ? '' : b.message).replace(/\r\n/g, '\n').trim().slice(0, 2000);
    const email = oneLine(b.email, 200);
    if (!eventSlug) return res.status(400).json({ error: 'Missing event.' });
    const stored = await inboxAdd({ type: 'report', from: { name: '', email: events.isValidEmail(email) ? email : '' }, subject: reason, message, topic: 'Report', eventSlug, account: '', source: 'guest page' });
    if (!stored) return res.status(502).json({ error: 'Could not send your report right now.' });
    res.json({ success: true });
});

app.post('/api/account/reset-password', accountAuthLimiter, async (req, res) => {
    const { username, token, newPassword } = req.body || {};
    if (typeof username !== 'string' || typeof token !== 'string') {
        return res.status(400).json({ error: 'Invalid or expired reset link.' });
    }
    if (!newPassword || newPassword.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }
    const valid = await events.verifyAndConsumeResetToken(username, token);
    if (!valid) return res.status(400).json({ error: 'That reset link is invalid or has expired. Request a new one.' });
    const result = await events.setUserPassword(username, newPassword);
    if (result.error) return res.status(statusForAccountError(result.error, 400)).json({ error: result.error });
    res.json({ success: true });
});

// Change password from the dashboard: needs the current password as well as the session.
app.post('/api/account/change-password', accountAuthLimiter, requireAccountAuth, async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
        return res.status(400).json({ error: 'Current and new password are required.' });
    }
    if (newPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    const ok = await events.verifyUserCredentials(req.accountUsername, currentPassword);
    if (!ok) return res.status(401).json({ error: 'Your current password is incorrect.' });
    const result = await events.setUserPassword(req.accountUsername, newPassword);
    if (result.error) return res.status(statusForAccountError(result.error, 400)).json({ error: result.error });
    // Older sessions (other devices) stop working now; this browser gets a fresh one.
    const stay = sessionStaysSignedIn(req);
    const freshToken = await createAccountSession(req.accountUsername, stay);
    if (freshToken) setSessionCookie(res, freshToken, stay);
    res.json({ success: true });
});


// Opens from the approval page's button. The token is an HMAC only the owner's email has.
app.post('/api/account/approve', accountAuthLimiter, async (req, res) => {
    const { username, token } = req.body || {};
    const user = events.isValidUsername(username) ? await events.getUser(username) : null;
    if (!user || !approvalTokenOk(user, token)) return res.status(400).json({ error: 'This approval link is not valid.' });
    const result = await approveAndNotify(user.username, req);
    if (result.error) return res.status(statusForAccountError(result.error, 400)).json({ error: result.error });
    res.json({ success: true, emailed: result.emailed, already: result.already });
});

// Permanently deletes the logged-in account AND every event it owns. Needs the password.
app.post('/api/account/delete', accountAuthLimiter, requireAccountAuth, async (req, res) => {
    const { password } = req.body || {};
    if (typeof password !== 'string' || !password) return res.status(400).json({ error: 'Enter your password to confirm.' });
    const ok = await events.verifyUserCredentials(req.accountUsername, password);
    if (!ok) return res.status(401).json({ error: 'That password is incorrect.' });
    const result = await events.deleteUserAndEvents(req.accountUsername);
    if (result.error) return res.status(statusForAccountError(result.error, 500)).json({ error: result.error });
    destroyAllAccountSessions(req.accountUsername);
    res.clearCookie(ACCOUNT_COOKIE, { path: '/' });
    res.json({ success: true, deletedEvents: result.deleted });
});

// Public (no auth) - powers the guest-facing "Change Venue" screen (Venue
// List + Map tabs). Only ever returns what a guest is allowed to see (see
// getActiveEventsSummary in eventStore.js) - never admin credentials, tokens,
// or queue/request data for events the guest hasn't selected.
app.get('/api/venues', async (req, res) => {
    res.json({ venues: await events.getActiveEventsSummary() });
});

// Named ":candidateSlug" (not ":slug") deliberately - it must NOT trigger the
// app.param('slug', ...) loader below, since the whole point of this route is
// checking a slug that doesn't have an event yet. Sharing the param name would
// make every available-but-unclaimed slug 404 before this handler even ran.
app.get('/api/events/:candidateSlug/available', async (req, res) => {
    const slug = req.params.candidateSlug.trim().toLowerCase();
    if (!events.isValidSlug(slug)) return res.json({ available: false, reason: 'invalid' });
    const exists = !!(await events.getEvent(slug));
    res.json({ available: !exists });
});

// One-time login: DJ's browser is sent here (full-page navigation, so no
// custom header is possible) carrying the ticket obtained above instead of
// the password itself. The redirect_uri Spotify sends the browser back to is
// fixed and shared by every event (see comment above SPOTIFY_REDIRECT_URI) -
// the `state` param is what lets the shared callback route below know which
// event this login belongs to.
app.get('/e/:slug/admin/spotify-login', (req, res) => {
    const event = req.event;
    const ticket = event.spotify.loginTicket;
    const provided = typeof req.query.ticket === 'string' ? req.query.ticket : '';
    const valid = ticket && provided && ticket.value === provided && Date.now() < ticket.expiresAt;
    event.spotify.loginTicket = null; // single-use, valid or not
    events.scheduleSave(event.slug);
    if (!valid) {
        return res.status(401).send('This login link expired or was already used - go back to the admin dashboard and click "Connect Spotify" again.');
    }
    if (!SPOTIFY_REDIRECT_URI) {
        return res.status(500).send('SPOTIFY_REDIRECT_URI is not set in your environment variables. Set it to this app\'s URL + /admin/spotify-callback, add that exact URL to your Spotify Developer Dashboard app\'s Redirect URIs, then try again.');
    }
    const state = `${event.slug}:${crypto.randomUUID()}`;
    event.spotify.pendingLoginState = state;
    events.scheduleSave(event.slug);
    const params = new URLSearchParams({
        response_type: 'code',
        client_id: CLIENT_ID,
        scope: DJ_QUEUE_SCOPES,
        redirect_uri: SPOTIFY_REDIRECT_URI,
        state
    });
    res.redirect(`https://accounts.spotify.com/authorize?${params.toString()}`);
});

// Fixed, single callback URL shared by every event - must exactly match what's
// registered in the Spotify Developer Dashboard, so it can't itself contain a
// slug. Figures out which event a login belongs to from the `state` param.
app.get('/admin/spotify-callback', async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.status(400).send(`Spotify login failed: ${error}`);
    const slug = typeof state === 'string' ? state.split(':')[0] : null;
    const event = slug ? await events.getEvent(slug) : null;
    if (!event || !state || state !== event.spotify.pendingLoginState) {
        return res.status(400).send('State mismatch - please restart the login from that event\'s admin dashboard.');
    }
    event.spotify.pendingLoginState = null;

    try {
        const response = await fetch('https://accounts.spotify.com/api/token', {
            method: 'POST',
            headers: {
                'Authorization': 'Basic ' + Buffer.from(CLIENT_ID + ':' + CLIENT_SECRET).toString('base64'),
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                code,
                redirect_uri: SPOTIFY_REDIRECT_URI
            }).toString()
        });
        const data = await response.json();
        if (!data.refresh_token) {
            return res.status(500).send('Spotify did not return a refresh token: ' + (data.error_description || JSON.stringify(data)));
        }
        event.spotify.djRefreshToken = data.refresh_token;
        event.spotify.djAccessToken = data.access_token;
        event.spotify.djAccessTokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;
        events.scheduleSave(event.slug);

        const displayName = escapeHtml(event.systemConfigs.eventName || event.slug);
        res.send(`
            <html><body style="font-family: sans-serif; max-width: 640px; margin: 60px auto; line-height: 1.5;">
                <h2>Spotify connected</h2>
                <p>Auto-queueing is now active for <strong>${displayName}</strong>, and this connection is saved - it'll still be there after a server restart.</p>
                <p><a href="/e/${encodeURIComponent(event.slug)}/admin">Back to the admin dashboard</a></p>
            </body></html>
        `);
    } catch (err) {
        res.status(500).send('Token exchange failed: ' + err.message);
    }
});

// ============================================================
// Event-scoped routes: everything under /e/:slug/*
// ============================================================

app.param('slug', async (req, res, next, slug) => {
    try {
        // A slug that can't be a real event never needs a Redis lookup - this keeps
        // bots/scanners hitting random /e/... URLs from using up Upstash commands.
        if (!events.isValidSlug(slug)) {
            return res.status(404).send('Event not found. Double check the link, or create a new one at /account.');
        }
        const event = await events.getEvent(slug);
        if (!event) return res.status(404).send('Event not found. Double check the link, or create a new one at /account.');
        req.event = event;
        // Someone is actually looking at this event (guest, kiosk, admin or visuals page).
        // The background Spotify poller uses this to poll quickly only when it matters.
        const prevViewerAt = eventLastViewerAt.get(slug) || 0;
        eventLastViewerAt.set(slug, Date.now());
        if (Date.now() - prevViewerAt > VIEWER_ACTIVE_MS) nowPlayingLastSyncedAt.delete(slug); // first viewer after idle: refresh now-playing on the next tick
        next();
    } catch (err) {
        next(err);
    }
});


// =====================================================================
// Basic / Full site mode
// =====================================================================
// 'basic': guests can only search and request; the DJ can see the queue and
// play it. Everything else (kiosk, visuals, scheduler, blocklists, stats,
// filters, music videos...) is refused HERE, server-side, so it can't be
// reached by hand-typing a URL. 'full' is the normal site. Saved settings
// aren't erased when switching to Basic - they're just not reachable, and
// come straight back on switching to Full.
function isBasicMode(event) { return !!(event && event.systemConfigs && event.systemConfigs.siteMode === 'basic'); }

// Paths (relative to /e/:slug) still available in Basic mode.
const BASIC_ALLOWED_PUBLIC = /^\/(?:$|data$|api\/(?:public-config|site-config|search|request|set-username|verify-code|show-code)$)/;
const BASIC_ALLOWED_ADMIN = /^\/(?:session|session-end|data|config|toggle|toggle-explicit|toggle-location-lock|location-radius|action|reorder|listing-visibility)$/;
const BASIC_ALLOWED_PAGES = /^\/(?:(?:admin|manager))?\/?$/;

function basicBlockedPage(res) {
    res.status(403).type('html').send('<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not available</title><style>body{background:#121212;color:#fff;font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;text-align:center}p{color:#a7a7a7;max-width:360px;line-height:1.5}</style></head><body><div><h2>Not available in Basic mode</h2><p>This page is turned off while the event is in Basic mode. The DJ can switch to Full mode from Admin, Settings.</p></div></body></html>');
}

app.use('/e/:slug', async (req, res, next) => {
    try {
        const event = req.event || await events.getEvent(req.params.slug);
        if (!event) return next(); // unknown slug - app.param answers 404
        if (!isBasicMode(event)) return next();
        const p = req.path;
        if (p.startsWith('/api/admin/')) {
            if (BASIC_ALLOWED_ADMIN.test(p.slice('/api/admin'.length))) return next();
            return res.status(403).json({ error: 'Not available in Basic mode.', basicMode: true });
        }
        if (p.startsWith('/api/')) {
            if (BASIC_ALLOWED_PUBLIC.test(p)) return next();
            return res.status(403).json({ error: 'Not available in Basic mode.', basicMode: true });
        }
        if (p === '/data' || p === '/') return next();
        if (BASIC_ALLOWED_PAGES.test(p)) return next(); // '/', '/admin' and '/manager'
        return basicBlockedPage(res); // kiosk, visuals, admin/scheduler, kiosk-data...
    } catch (err) { next(err); }
});

// Public: mode, so every page can pick its layout before
// (or as) it paints. No secrets in here.
app.get('/e/:slug/api/site-config', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ siteMode: isBasicMode(req.event) ? 'basic' : 'full' });
});

app.get('/e/:slug', voterIdentityMiddleware, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('/e/:slug/admin/scheduler', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'scheduler.html'));
});
app.get('/e/:slug/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});
// Portrait phone version of the admin page. Same password/session as /admin
// (the lock screen and /api/admin/* auth live in the page + requireAdminAuth).
app.get('/e/:slug/manager', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'manager.html'));
});
app.get('/e/:slug/kiosk', voterIdentityMiddleware, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'kiosk.html'));
});
// Signage screen (Ambient Visuals slideshow, falling back to an "up next"
// board) - unauthenticated like the kiosk page, since this is meant to run
// unattended on a TV/tablet at the venue rather than be logged into.
app.get('/e/:slug/visuals', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'visuals.html'));
});

// =========================================================
// ADMIN & MASTER AUTH
// Checks for event admin pages and the master password
// =========================================================

// Constant-time compare against the master password. Hashing both sides
// first (instead of comparing the raw strings/buffers directly) means a
// length mismatch can't short-circuit the comparison and leak timing info,
// and it lets us bail out cleanly when ADMIN_PASSWORD isn't set at all.
function verifyMasterPassword(provided) {
    if (!ADMIN_PASSWORD || typeof provided !== 'string') return false;
    const a = crypto.createHash('sha256').update(provided).digest();
    const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
    return crypto.timingSafeEqual(a, b);
}

// Real, server-side admin auth - gates every /e/:slug/api/admin/* route below.
// Accepts any of three passwords: the master password, this event's own
// password, or - if the event has an owning account - that account's
// CURRENT password (checked live against the account record each time, not
// a snapshot taken at event-creation time, so changing your account
// password later doesn't lock you out of events you made before the
// change). Any one of the three is enough to manage (and close) the event.
// Admin login tokens: after a correct password the browser is handed a random
// token (see POST /api/admin/session below) and uses that instead of resending -
// or ever storing - the password. This is what lets admin/scheduler survive a
// page reload. The 30-minute inactivity lock is enforced in the browser (polling
// requests would keep a server-side idle timer alive forever); the server adds a
// hard cap and forgets every token on restart.
const ADMIN_SESSION_MAX_MS = 90 * 24 * 60 * 60 * 1000;
// Baked into each token, so changing a password signs out the devices that used the old one.
const secretFingerprint = (v) => crypto.createHash('sha256').update(String(v || '')).digest('hex').slice(0, 16);
// Stateless like account sessions (see "Signed session tokens"): a token is just
// { slug, issuedAt } signed with the session secret, so restarts/deploys don't invalidate it.
function createAdminToken(slug, passwordHash) {
    return signToken({ k: 'adm', s: slug, pv: secretFingerprint(passwordHash), iat: Date.now(), n: crypto.randomBytes(8).toString('hex') });
}
function adminTokenValid(token, slug, passwordHash) {
    const p = readToken(token, 'adm');
    return !!p && p.s === slug && p.pv === secretFingerprint(passwordHash) && Date.now() - p.iat < ADMIN_SESSION_MAX_MS;
}

async function requireAdminAuth(req, res, next) {
    const token = req.headers['x-admin-token'];
    if (token) {
        if (adminTokenValid(token, req.event.slug, req.event.adminPasswordHash)) return next();
        return res.status(401).json({ error: 'Session expired.', sessionExpired: true });
    }
    // Logged in (account cookie) as the account that owns this event: no event password needed.
    // This is what lets the slugless /manager hand out a session after you pick an event.
    const acctUser = await getSessionUsername(req, res);
    if (acctUser && req.event.ownerUsername && String(acctUser).toLowerCase() === String(req.event.ownerUsername).toLowerCase()) {
        return next();
    }
    const provided = req.headers['x-admin-password'];
    if (verifyMasterPassword(provided)) {
        return next();
    }
    if (await events.verifyPassword(provided, req.event.adminPasswordHash)) {
        return next();
    }
    if (req.event.ownerUsername && await events.verifyUserPassword(req.event.ownerUsername, provided)) {
        return next();
    }
    return res.status(401).json({ error: 'Unauthorized.' });
}
app.use('/e/:slug/api/admin', adminAuthLimiter, requireAdminAuth);

// Exchange a correct password (checked by requireAdminAuth above) for a login token.
app.post('/e/:slug/api/admin/session', (req, res) => {
    if (req.headers['x-admin-token']) return res.status(400).json({ error: 'Log in with the password to start a session.' });
    res.json({ token: createAdminToken(req.event.slug, req.event.adminPasswordHash) });
});
app.post('/e/:slug/api/admin/session-end', (req, res) => {
    // Stateless tokens can't be revoked server-side; the browser just discards its copy.
    res.json({ success: true });
});

// Master-only, not scoped to any one event: lists every event that exists
// (slug, name, venue, created date) so a DJ who's lost track of an event's
// slug or forgotten its individual password can find it and close it
// without hunting through old links. There's no :slug on this route for the
// usual requireAdminAuth/adminAuthLimiter pairing to attach to (those are
// registered on '/e/:slug/api/admin' specifically), so this checks the
// master password directly and gets its own rate limiter on the same terms.
const masterAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    skip: (req) => verifyMasterPassword(req.headers['x-admin-password']), // correct master password is never throttled
    message: { error: 'Too many failed attempts. Try again later.' }
});

app.post('/api/master/session', masterAuthLimiter, (req, res) => {
    if (!verifyMasterPassword(req.headers['x-admin-password'])) return res.status(401).json({ error: 'Unauthorized.' });
    res.json({ token: signToken({ k: 'mst', pv: secretFingerprint(ADMIN_PASSWORD), iat: Date.now() }) });
});

// --- Public-route rate limiting ---
// Search/request/vote/kiosk-request were previously ungated by anything but
// per-voter throttling (MIN_REQUEST_INTERVAL_MS/MIN_VOTE_INTERVAL_MS), which
// is keyed on the crowddj_vid cookie - a scripted client that just never
// sends that cookie gets treated as a brand-new voter (fresh credits, no
// rate-limit history) on every request, bypassing that throttling entirely.
// Each of those calls can also hit Spotify's API (search/track lookup),
// and every event shares one spotifyAccessToken - so an unthrottled flood
// against one event's public URL can burn through Spotify's rate limit and
// break search/requests for every other event on the server too. Keyed by
// IP + slug so one noisy event can't eat another event's allowance, and
// vice versa a flood against many events from one IP still gets capped.
// NOTE ON THE KEY: guests at the same venue are very often on the same WiFi,
// which commonly means they share one public IP via NAT - so this can't be
// keyed tightly per-person the way adminAuthLimiter is. These limits are set
// high enough to absorb a whole room of legitimate simultaneous guests on
// one shared IP while still capping a scripted flood; if you regularly run
// bigger venues (100+ phones on one WiFi) and see false-positive 429s in
// the logs, raise these further rather than tighten them.
const publicActionLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 600,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${req.params.slug}`,
    message: { error: 'Too many requests from this network - slow down and try again in a moment.' }
});

// Looser limiter for cheap, read-only polling endpoints (queue/now-playing
// state, served straight from the in-memory cache) - these are hit every
// few seconds by every connected guest/kiosk/admin tab during normal use,
// so this exists mainly to cap a scripted client hammering them, not to
// throttle real usage. Same shared-IP caveat as above, hence the high ceiling.
const publicReadLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 6000,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${req.params.slug}`,
    message: { error: 'Too many requests from this network - slow down and try again in a moment.' }
});
// =========================================================
// MASTER CONSOLE ROUTES
// Master-only: list events, reset passwords
// =========================================================

app.get('/api/master/events', masterAuthLimiter, async (req, res) => {
    if (!verifyMasterPassword(req.headers['x-admin-password'])) {
        return res.status(401).json({ error: 'Unauthorized.' });
    }
    try {
        const list = await events.getAllEventsForMaster();
        res.json({ events: list, totals: list.totals });
    } catch (err) {
        res.status(500).json({ error: 'Could not load events.' });
    }
});

app.post('/api/master/events/:slug/site-mode', masterAuthLimiter, async (req, res) => {
    if (!verifyMasterPassword(req.headers['x-admin-password'])) {
        return res.status(401).json({ error: 'Unauthorized.' });
    }
    const { mode } = req.body || {};
    if (mode !== 'basic' && mode !== 'full') return res.status(400).json({ error: 'mode must be "basic" or "full".' });
    const event = await events.getEvent(req.params.slug);
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    event.systemConfigs.siteMode = mode;
    events.scheduleSave(event.slug);
    res.json({ success: true, siteMode: mode });
});

// Generates a brand new admin password for an event the master password
// holder is helping recover access to - everything else about the event
// (queue, history, Spotify connection, settings) is left untouched. The new
// password is returned once in the response; it's never stored in plain
// text or logged, only its hash (see resetEventPassword in eventStore.js).
app.post('/api/master/events/:slug/reset-password', masterAuthLimiter, async (req, res) => {
    if (!verifyMasterPassword(req.headers['x-admin-password'])) {
        return res.status(401).json({ error: 'Unauthorized.' });
    }
    const result = await events.resetEventPassword(req.params.slug);
    if (result.error) return res.status(404).json({ error: result.error });
    res.json({ success: true, newPassword: result.newPassword });
});

// Master-panel-only: resets an account's password the same way
// Accounts waiting for approval (shown at the top of /master).
app.get('/api/master/users/pending', masterAuthLimiter, async (req, res) => {
    if (!verifyMasterPassword(req.headers['x-admin-password'])) return res.status(401).json({ error: 'Unauthorized.' });
    res.json({ users: await events.listPendingUsers() });
});
app.post('/api/master/users/:username/approve', masterAuthLimiter, async (req, res) => {
    if (!verifyMasterPassword(req.headers['x-admin-password'])) return res.status(401).json({ error: 'Unauthorized.' });
    const result = await approveAndNotify(req.params.username, req);
    if (result.error) return res.status(statusForAccountError(result.error, 404)).json({ error: result.error });
    res.json({ success: true, emailed: result.emailed, email: result.email });
});
app.post('/api/master/users/:username/reject', masterAuthLimiter, async (req, res) => {
    if (!verifyMasterPassword(req.headers['x-admin-password'])) return res.status(401).json({ error: 'Unauthorized.' });
    const result = await events.rejectPendingUser(req.params.username);
    if (result.error) return res.status(statusForAccountError(result.error, 404)).json({ error: result.error });
    res.json({ success: true });
});

// reset-password above resets an event's - generates a fresh one, returns
// it once so it can be handed to the account holder out of band. Covers the
// "forgot password, and email isn't set up / didn't arrive" case without
// needing Brevo at all.
app.post('/api/master/users/:username/reset-password', masterAuthLimiter, async (req, res) => {
    if (!verifyMasterPassword(req.headers['x-admin-password'])) {
        return res.status(401).json({ error: 'Unauthorized.' });
    }
    const result = await events.resetUserPasswordByMaster(req.params.username);
    if (result.error) return res.status(statusForAccountError(result.error, 404)).json({ error: result.error });
    res.json({ success: true, newPassword: result.newPassword });
});

// --- Master: curated music-video catalog (Videos tab on /master) -----------
// Server-wide, so it sits behind the master password only. Its failed-auth
// limiter counts only 401s: a validation error (400) from a typo in a cell must
// never lock the person editing out.
const catalogAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => res.statusCode !== 401,
    skip: (req) => verifyMasterPassword(req.headers['x-admin-password']), // correct master password is never throttled
    message: { error: 'Too many failed attempts. Try again later.' }
});
function requireMaster(req, res, next) {
    if (!verifyMasterPassword(req.headers['x-admin-password'])) return res.status(401).json({ error: 'Unauthorized.' });
    next();
}
const catalogApi = express.Router();
app.use('/api/master/catalog', catalogAuthLimiter, requireMaster, catalogApi);

// ---- Master inbox (support messages, reports) ----
const inboxApi = express.Router();
app.use('/api/master/inbox', catalogAuthLimiter, requireMaster, inboxApi);
inboxApi.get('/', async (req, res) => {
    try { res.json({ items: await inboxRead() }); } catch (e) { res.status(500).json({ error: 'Could not load messages.' }); }
});
inboxApi.post('/:id/status', async (req, res) => {
    const status = req.body && req.body.status;
    if (!['new', 'read', 'resolved'].includes(status)) return res.status(400).json({ error: 'Bad status.' });
    try {
        const item = await inboxLock(async () => {
            const list = await inboxRead(); const it = list.find(x => x.id === req.params.id);
            if (!it) return null;
            it.status = status; await inboxWrite(list); return it;
        });
        if (!item) return res.status(404).json({ error: 'Message not found.' });
        res.json({ success: true, item });
    } catch (e) { res.status(500).json({ error: 'Could not update the message.' }); }
});
inboxApi.post('/:id/reply', async (req, res) => {
    const text = String((req.body && req.body.text) || '').trim().slice(0, 4000);
    if (text.length < 2) return res.status(400).json({ error: 'Write a reply first.' });
    try {
        // Every thread gets a private link, so the person's answer comes back into the Messages stream.
        const found = await inboxLock(async () => {
            const list = await inboxRead(); const it = list.find(x => x.id === req.params.id);
            if (!it) return null;
            if (!it.token) { it.token = crypto.randomBytes(24).toString('hex'); await inboxWrite(list); }
            return { to: it.from && it.from.email, subject: it.subject, token: it.token };
        });
        if (!found) return res.status(404).json({ error: 'Message not found.' });
        if (!found.to) return res.status(400).json({ error: 'This message has no email address to reply to.' });
        const link = `${siteOrigin(req)}/support/thread/${found.token}`;
        const subject = 'Re: ' + (found.subject || 'Your message to Cuelistr');
        const html = emailShell(`<div style="white-space:pre-wrap;line-height:1.5">${escEmail(text).replace(/\n/g, '<br>')}</div>${emailButton(link, 'Reply to this message')}<p style="color:#666;font-size:13px">In reply to: ${escEmail(found.subject || '')}</p>`);
        const sent = await sendBrevoEmail(found.to, subject, html, `${text}\n\nReply here: ${link}`, OWNER_EMAIL || undefined);
        if (!sent) return res.status(502).json({ error: 'The email could not be sent right now.' });
        const item = await inboxLock(async () => {
            const cur = await inboxRead(); const x = cur.find(y => y.id === req.params.id);
            if (!x) return null;
            x.replies = (x.replies || []).concat([{ at: Date.now(), text }]); if (x.status === 'new') x.status = 'read';
            await inboxWrite(cur); return x;
        });
        res.json({ success: true, item });
    } catch (e) { res.status(500).json({ error: 'Could not send the reply.' }); }
});
inboxApi.delete('/:id', async (req, res) => {
    try {
        await inboxLock(async () => { const list = await inboxRead(); await inboxWrite(list.filter(x => x.id !== req.params.id)); });
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'Could not delete the message.' }); }
});

// ---- Global settings ----
const settingsApi = express.Router();
app.use('/api/master/settings', catalogAuthLimiter, requireMaster, settingsApi);
settingsApi.get('/', async (req, res) => { res.json({ settings: await getSettings(), emailConfigured: !!(BREVO_API_KEY && BREVO_FROM_EMAIL), ownerEmailSet: !!OWNER_EMAIL }); });
settingsApi.post('/', async (req, res) => {
    try { res.json({ settings: await saveSettings(req.body || {}) }); } catch (e) { res.status(500).json({ error: 'Could not save settings.' }); }
});

// ---- Email an event's host from the master panel ----
app.post('/api/master/events/:slug/contact-host', catalogAuthLimiter, requireMaster, async (req, res) => {
    const subject = String((req.body && req.body.subject) || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
    const message = String((req.body && req.body.message) || '').trim().slice(0, 4000);
    if (!subject) return res.status(400).json({ error: 'Add a subject.' });
    if (message.length < 2) return res.status(400).json({ error: 'Write a message first.' });
    const event = await events.getEvent(req.params.slug);
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    const host = event.ownerUsername ? await events.getUser(event.ownerUsername) : null;
    if (!host || !host.email) return res.status(400).json({ error: 'This event has no host account with an email address.' });
    const html = emailShell(`<p style="margin:0 0 12px">Hi ${escEmail(host.username)},</p><div style="white-space:pre-wrap;line-height:1.5">${escEmail(message).replace(/\n/g, '<br>')}</div><p style="color:#666;font-size:13px;margin-top:20px">About your event: ${escEmail((event.systemConfigs && event.systemConfigs.eventName) || event.slug)}</p>`);
    const sent = await sendBrevoEmail(host.email, subject, html, message, OWNER_EMAIL || undefined);
    if (!sent) return res.status(502).json({ error: 'The email could not be sent right now.' });
    res.json({ success: true });
});

catalogApi.get('/rows', async (req, res) => {
    try {
        res.json({ rows: await videoCatalog.list(), autoMatchEnabled: MV_AUTO_MATCH });
    } catch (e) {
        res.status(500).json({ error: 'Could not load the catalog: ' + e.message });
    }
});

// Create/update one row. Body = any of: id, song, artist, spotifyId, youtubeId
// (links are accepted and reduced to IDs), startMs (number or "m:ss.s"),
// enabled (ON/OFF), rating (G / 13+ / 16+ / 18+; the old nsfw YES/NO is still read), isrc, notes. `restore:true` + id re-creates a deleted row (undo).
catalogApi.post('/row', async (req, res) => {
    try {
        const result = await videoCatalog.upsert(req.body || {});
        if (result.errors) return res.status(400).json({ errors: result.errors });
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: 'Could not save: ' + e.message });
    }
});

catalogApi.post('/rows/bulk', async (req, res) => {
    const rows = req.body && req.body.rows;
    if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: 'rows must be a non-empty array.' });
    if (rows.length > 500) return res.status(400).json({ error: 'Send at most 500 rows per request.' });
    try {
        res.json(await videoCatalog.upsertMany(rows));
    } catch (e) {
        res.status(500).json({ error: 'Could not save: ' + e.message });
    }
});

catalogApi.delete('/row/:id', async (req, res) => {
    try {
        res.json({ success: true, ...(await videoCatalog.remove(req.params.id)) });
    } catch (e) {
        res.status(500).json({ error: 'Could not delete: ' + e.message });
    }
});

// --- Master: curated Spotify playlists (Playlists + Karaoke tabs on /master) ---
// Server-wide, like the video catalog: the master pastes a Spotify playlist
// link once and it shows up under "Curated Playlists" in every event's
// scheduler (read via GET /e/:slug/api/admin/curated-playlists below). One
// Redis hash, field = row id, value = JSON.
//   row = { id, label, uri: 'spotify:playlist:<id>', type: 'crowddj'|'karaoke',
//           description, image (Spotify cover URL), createdAt, updatedAt }
const CURATED_PLAYLISTS_KEY = 'curated-playlists:rows';
const CURATED_PLAYLISTS_MAX = 200;

// =========================================================
// CURATED PLAYLISTS CATALOGUE
// Master edits the list; DJs read it
// =========================================================

async function curatedPlaylistsList() {
    const flat = await events.redis(['HGETALL', CURATED_PLAYLISTS_KEY]);
    const rows = [];
    const take = (v) => { try { const r = JSON.parse(v); if (r && r.id && r.uri) rows.push(r); } catch (e) { /* skip a corrupt row */ } };
    if (Array.isArray(flat)) { for (let i = 0; i + 1 < flat.length; i += 2) take(flat[i + 1]); }
    else if (flat && typeof flat === 'object') { Object.values(flat).forEach(take); }
    rows.sort((a, b) => String(a.label || '').localeCompare(String(b.label || ''), undefined, { sensitivity: 'base' }));
    return rows;
}

// Spotify playlist IDs are always 22 base-62 characters - stricter than
// extractSpotifyPlaylistId (which accepts any bare alphanumeric string).
function parseCuratedPlaylistId(input) {
    const id = extractSpotifyPlaylistId(String(input == null ? '' : input));
    return id && /^[A-Za-z0-9]{22}$/.test(id) ? id : null;
}

// Best effort: Spotify's public oEmbed endpoint returns a playlist's title
// and cover image with no login, so the master can paste just a link.
// Private or odd playlists can fail; the caller then asks for a typed name
// instead. The cover (thumbnail_url) is what the scheduler's Curated
// Playlists list shows as each playlist's icon.
async function spotifyPlaylistMeta(id) {
    try {
        const url = 'https://open.spotify.com/oembed?url=' + encodeURIComponent('https://open.spotify.com/playlist/' + id);
        const r = await fetch(url, { timeout: 5000 });
        if (!r.ok) return { title: '', image: '' };
        const d = await r.json();
        return {
            title: typeof d.title === 'string' ? d.title.trim().slice(0, 60) : '',
            image: typeof d.thumbnail_url === 'string' && /^https:\/\//.test(d.thumbnail_url) ? d.thumbnail_url.slice(0, 500) : ''
        };
    } catch (e) { return { title: '', image: '' }; }
}

// Rows saved before covers were stored have no image. The scheduler's list
// route fills them in on first read (and saves the result, so it is a
// one-off). A failed lookup is not retried for 30 minutes.
const curatedImageRetryAt = new Map(); // row id -> timestamp it may be tried again
async function backfillCuratedImages(rows) {
    const todo = rows.filter(r => !r.image && !(curatedImageRetryAt.get(r.id) > Date.now())).slice(0, 12);
    await Promise.all(todo.map(async (r) => {
        const sid = parseCuratedPlaylistId(r.uri);
        const meta = sid ? await spotifyPlaylistMeta(sid) : { image: '' };
        if (!meta.image) { curatedImageRetryAt.set(r.id, Date.now() + 30 * 60 * 1000); return; }
        r.image = meta.image;
        try { await events.redis(['HSET', CURATED_PLAYLISTS_KEY, r.id, JSON.stringify(r)]); } catch (e) { /* still served this time */ }
    }));
}

const curatedPlaylistsApi = express.Router();
app.use('/api/master/curated-playlists', catalogAuthLimiter, requireMaster, curatedPlaylistsApi);

curatedPlaylistsApi.get('/', async (req, res) => {
    try { res.json({ playlists: await curatedPlaylistsList() }); }
    catch (e) { res.status(500).json({ error: 'Could not load curated playlists: ' + e.message }); }
});

// Create (no id) or update (id). Body: { id?, uri, label?, type, description? }.
curatedPlaylistsApi.post('/', async (req, res) => {
    try {
        const body = req.body || {};
        const all = await curatedPlaylistsList();
        const existing = body.id ? all.find(r => r.id === String(body.id)) : null;
        if (body.id && !existing) return res.status(404).json({ error: 'That playlist no longer exists.' });

        const type = (body.type === 'karaoke' || body.type === 'crowddj') ? body.type : (existing ? existing.type : null);
        if (!type) return res.status(400).json({ error: 'Pick Playlists or Karaoke.' });

        let uri = existing ? existing.uri : '';
        if (!existing || (typeof body.uri === 'string' && body.uri.trim())) {
            const spotifyId = parseCuratedPlaylistId(body.uri);
            if (!spotifyId) return res.status(400).json({ error: "That doesn't look like a Spotify playlist link. Paste the full link from Spotify's Share menu." });
            if (all.some(r => r.type === type && r.id !== (existing && existing.id) && parseCuratedPlaylistId(r.uri) === spotifyId)) {
                return res.status(400).json({ error: 'That playlist is already in this list.' });
            }
            uri = 'spotify:playlist:' + spotifyId;
        }
        if (!existing && all.length >= CURATED_PLAYLISTS_MAX) return res.status(400).json({ error: `Limit of ${CURATED_PLAYLISTS_MAX} curated playlists reached.` });

        let label = typeof body.label === 'string' ? body.label.trim().slice(0, 60) : (existing ? existing.label : '');
        // Cover icon: refetched whenever the playlist link changes, or if it was never stored.
        const uriChanged = !existing || existing.uri !== uri;
        const meta = (!label || uriChanged || !existing.image) ? await spotifyPlaylistMeta(parseCuratedPlaylistId(uri)) : { title: '', image: '' };
        if (!label) label = meta.title;
        const image = meta.image || (existing && !uriChanged ? (existing.image || '') : '');
        if (!label) return res.status(400).json({ error: "Couldn't read the playlist's name from Spotify - type a name in." });

        const description = typeof body.description === 'string' ? body.description.trim().slice(0, 120) : (existing ? (existing.description || '') : '');
        const now = Date.now();
        const row = {
            id: existing ? existing.id : crypto.randomBytes(6).toString('hex'),
            label, uri, type, description, image,
            createdAt: existing ? (existing.createdAt || now) : now,
            updatedAt: now
        };
        await events.redis(['HSET', CURATED_PLAYLISTS_KEY, row.id, JSON.stringify(row)]);
        res.json({ success: true, playlist: row, created: !existing });
    } catch (e) {
        res.status(500).json({ error: 'Could not save: ' + e.message });
    }
});

curatedPlaylistsApi.delete('/:id', async (req, res) => {
    try {
        const n = await events.redis(['HDEL', CURATED_PLAYLISTS_KEY, String(req.params.id)]);
        res.json({ success: true, removed: Number(n) > 0 });
    } catch (e) {
        res.status(500).json({ error: 'Could not delete: ' + e.message });
    }
});

// What each event's scheduler reads. Behind the normal per-event admin auth
// (the /e/:slug/api/admin gate registered earlier).
// Scheduler "Make one block": combines several curated playlists into one shuffled playlist in the
// host's own Spotify account. The same selection reuses (and refreshes) the same playlist.
const MIX_MAX_SOURCES = 10;
const MIX_MAX_TRACKS = 1000;
const mixLocks = new Set();
app.post('/e/:slug/api/admin/mix-playlist', async (req, res) => {
    const event = req.event;
    const ids = [...new Set(Array.isArray(req.body && req.body.curatedIds) ? req.body.curatedIds.map(String) : [])];
    if (ids.length < 2 || ids.length > MIX_MAX_SOURCES) return res.status(400).json({ error: `Pick between 2 and ${MIX_MAX_SOURCES} playlists.` });
    if (mixLocks.has(event.slug)) return res.status(429).json({ error: 'A mix is already being made.' });
    mixLocks.add(event.slug);
    try {
        const all = await curatedPlaylistsList();
        const sources = ids.map(id => all.find(r => r.id === id)).filter(Boolean)
            .sort((a, b) => String(a.label).localeCompare(String(b.label)));
        if (sources.length !== ids.length) throw new Error('One of those playlists no longer exists. Reload the page.');
        const token = await getDjAccessToken(event);
        if (!token) throw new Error('Connect Spotify first.');
        const call = async (url, method = 'GET', body) => {
            const r = await fetch(url.startsWith('http') ? url : 'https://api.spotify.com/v1' + url, {
                method,
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: body ? JSON.stringify(body) : undefined
            });
            if (!r.ok) {
                const err = new Error(r.status === 401 || r.status === 403 ? 'Press Connect Spotify again to allow playlists.'
                    : r.status === 429 ? 'Spotify is busy. Try again in a minute.' : `Spotify error ${r.status}.`);
                err.status = r.status;
                throw err;
            }
            return r.json().catch(() => ({}));
        };

        const uris = new Set();
        const skipped = [];
        for (const source of sources) {
            let url = `/playlists/${parseCuratedPlaylistId(source.uri)}/items?limit=50`;
            let read = 0;
            try {
                while (url && read < 2000) {
                    const page = await call(url);
                    for (const entry of page.items || []) {
                        const t = entry && (entry.item || entry.track);
                        read++;
                        if (!t || t.type !== 'track' || !/^[A-Za-z0-9]{22}$/.test(t.id || '')) continue;
                        if (event.blockedTracks && event.blockedTracks[t.id]) continue;
                        if ((t.artists || []).some(a => event.blockedArtists && event.blockedArtists[a.id])) continue;
                        if (t.explicit && event.systemConfigs.explicitBlockActive) continue;
                        uris.add('spotify:track:' + t.id);
                    }
                    url = page.next;
                }
            } catch (err) {
                if (err.status !== 403 && err.status !== 404) throw err;
                skipped.push(source.label); // this account isn't allowed to read that one
            }
        }
        if (skipped.length === sources.length) throw new Error("Spotify wouldn't let this account read those playlists. Check they're public, or press Connect Spotify again.");
        if (!uris.size) throw new Error('No playable songs were found in those playlists.');

        const tracks = [...uris];
        for (let i = tracks.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
        }
        tracks.length = Math.min(tracks.length, MIX_MAX_TRACKS);

        let name = 'Cuelistr Mix: ' + sources.filter(s => !skipped.includes(s.label)).map(s => s.label).join(' + ');
        if (name.length > 100) name = name.slice(0, 91) + ' ' + crypto.createHash('sha1').update(ids.slice().sort().join()).digest('hex').slice(0, 8);
        let found = null, next = '/me/playlists?limit=50';
        while (next && !found) {
            const page = await call(next);
            found = (page.items || []).find(p => p && p.name === name);
            next = page.next;
        }
        if (!found) found = await call('/me/playlists', 'POST', { name, public: false });
        await call(`/playlists/${found.id}/items`, 'PUT', { uris: tracks.slice(0, 100) });
        for (let i = 100; i < tracks.length; i += 100) await call(`/playlists/${found.id}/items`, 'POST', { uris: tracks.slice(i, i + 100) });
        playlistStatsCache.delete(event.slug + ':' + found.id);
        if (!event.mixSources) event.mixSources = {};
        event.mixSources[found.id] = sources.filter(s => !skipped.includes(s.label)).map(s => s.label);
        events.scheduleSave(event.slug);
        res.json({ success: true, uri: 'spotify:playlist:' + found.id, count: tracks.length, skipped });
    } catch (err) {
        res.status(400).json({ error: err.message });
    } finally {
        mixLocks.delete(event.slug);
    }
});

// Scheduler: song count and total length of each playlist, read with the host's Spotify account.
const playlistStatsCache = new Map(); // "slug:playlistId" -> { at, count, durationMs, more }
const PLAYLIST_STATS_TTL_MS = 10 * 60 * 1000;
async function readPlaylistStats(id, token) {
    let url = `https://api.spotify.com/v1/playlists/${id}/items?limit=50`, count = 0, durationMs = 0, waited = 0;
    for (let page = 0; url && page < 40; page++) {
        const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        if (r.status === 429 && waited < 3) { // Spotify says slow down: wait, then ask for the same page again
            waited++; page--;
            await new Promise(done => setTimeout(done, Math.min(parseInt(r.headers.get('retry-after'), 10) || 2, 5) * 1000));
            continue;
        }
        if (!r.ok) return null; // unreadable or still busy: show nothing rather than a wrong number
        const data = await r.json();
        for (const entry of data.items || []) {
            const t = entry && (entry.item || entry.track);
            if (t) { count++; durationMs += t.duration_ms || 0; }
        }
        url = data.next;
    }
    return { at: Date.now(), count, durationMs, more: !!url };
}
app.get('/e/:slug/api/admin/playlist-stats', async (req, res) => {
    const ids = [...new Set(String(req.query.ids || '').split(','))].filter(id => /^[A-Za-z0-9]{22}$/.test(id)).slice(0, 100);
    const out = {};
    try {
        const token = await getDjAccessToken(req.event);
        if (!token) return res.json({ stats: out });
        let next = 0;
        const worker = async () => { // several playlists at once
            while (next < ids.length) {
                const id = ids[next++], key = req.event.slug + ':' + id;
                let hit = playlistStatsCache.get(key);
                if (!hit || Date.now() - hit.at > PLAYLIST_STATS_TTL_MS) {
                    try { hit = await readPlaylistStats(id, token); } catch (e) { hit = null; }
                    if (!hit) continue;
                    playlistStatsCache.set(key, hit);
                }
                out[id] = { count: hit.count, durationMs: hit.durationMs, more: hit.more };
            }
        };
        await Promise.all(Array.from({ length: 5 }, worker));
        res.json({ stats: out });
    } catch (err) { res.json({ stats: out }); }
});

app.get('/e/:slug/api/admin/curated-playlists', async (req, res) => {
    try {
        const rows = await curatedPlaylistsList();
        await backfillCuratedImages(rows);
        res.json({ playlists: rows.map(r => ({ id: r.id, label: r.label, uri: r.uri, type: r.type, description: r.description || '', image: r.image || '' })) });
    } catch (e) {
        res.status(500).json({ error: 'Could not load curated playlists.' });
    }
});

// --- Master: curated visuals (Visuals tab on /master) ---------------------
// Server-wide, like curated playlists: the master uploads a poster/visual once
// and it shows up under "Curated Visuals" in every event's scheduler (read via
// GET /e/:slug/api/admin/curated-visuals below). One Redis hash, field = row id.
//   row = { id, label, url (Cloudinary), description,
//           qr: null | { x, y, w, h }, createdAt, updatedAt }
// `qr` is the white placeholder square on a poster, as fractions of the image
// (x, w of its width; y, h of its height) so it survives any resize. The
// scheduler stamps the event's own QR code into that square when a venue picks
// the visual. A visual with qr:null is just added as-is.
// The image bytes go straight from the browser to Cloudinary (see
// isCloudinaryUrl) - this server only ever stores the URL and the box.
const CURATED_VISUALS_KEY = 'curated-visuals:rows';
const CURATED_VISUALS_MAX = 200;
// Folders only organise the Visuals tab on /master. Each visual stores an optional
// folderId; the scheduler's list is unaffected.
const CURATED_FOLDERS_KEY = 'curated-visuals:folders';
const CURATED_FOLDERS_MAX = 50;

async function curatedFoldersList() {
    const flat = await events.redis(['HGETALL', CURATED_FOLDERS_KEY]);
    const rows = [];
    const take = (v) => { try { const r = JSON.parse(v); if (r && r.id && r.name) rows.push(r); } catch (e) { /* skip a corrupt row */ } };
    if (Array.isArray(flat)) { for (let i = 0; i + 1 < flat.length; i += 2) take(flat[i + 1]); }
    else if (flat && typeof flat === 'object') { Object.values(flat).forEach(take); }
    rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return rows;
}

// =========================================================
// CURATED VISUALS CATALOGUE
// Master edits the list; DJs read it
// =========================================================

async function curatedVisualsList() {
    const flat = await events.redis(['HGETALL', CURATED_VISUALS_KEY]);
    const rows = [];
    const take = (v) => { try { const r = JSON.parse(v); if (r && r.id && r.url) rows.push(r); } catch (e) { /* skip a corrupt row */ } };
    if (Array.isArray(flat)) { for (let i = 0; i + 1 < flat.length; i += 2) take(flat[i + 1]); }
    else if (flat && typeof flat === 'object') { Object.values(flat).forEach(take); }
    rows.sort((a, b) => String(a.label || '').localeCompare(String(b.label || ''), undefined, { sensitivity: 'base' }));
    return rows;
}

// Returns a clean { x, y, w, h } or null. Anything that isn't a sensible box
// inside the image is treated as "no QR slot".
function cleanCuratedQr(q) {
    if (!q || typeof q !== 'object') return null;
    const x = Number(q.x), y = Number(q.y), w = Number(q.w), h = Number(q.h);
    if (![x, y, w, h].every(Number.isFinite)) return null;
    if (x < 0 || y < 0 || w < 0.02 || h < 0.02 || w > 1 || h > 1) return null;
    if (x + w > 1.001 || y + h > 1.001) return null;
    const r = (n) => Math.round(n * 1e6) / 1e6;
    return { x: r(x), y: r(y), w: r(w), h: r(h) };
}

const curatedVisualsApi = express.Router();
app.use('/api/master/curated-visuals', catalogAuthLimiter, requireMaster, curatedVisualsApi);

curatedVisualsApi.get('/', async (req, res) => {
    try { res.json({ visuals: await curatedVisualsList(), folders: await curatedFoldersList() }); }
    catch (e) { res.status(500).json({ error: 'Could not load curated visuals: ' + e.message }); }
});

// Create (no id) or update (id). Body: { id?, url (create only), label?, description?, qr? }.
// On update, `qr` is only touched when the key is present (null clears it).
curatedVisualsApi.post('/', async (req, res) => {
    try {
        const body = req.body || {};
        const all = await curatedVisualsList();
        const existing = body.id ? all.find(r => r.id === String(body.id)) : null;
        if (body.id && !existing) return res.status(404).json({ error: 'That visual no longer exists.' });

        let url = existing ? existing.url : '';
        if (!existing) {
            if (!isCloudinaryUrl(body.url)) return res.status(400).json({ error: 'That upload URL is not recognized.' });
            if (all.length >= CURATED_VISUALS_MAX) return res.status(400).json({ error: `Limit of ${CURATED_VISUALS_MAX} curated visuals reached.` });
            url = body.url;
        }

        let label = typeof body.label === 'string' ? body.label.trim().slice(0, 60) : (existing ? existing.label : '');
        if (!label) label = existing ? existing.label : 'Untitled visual';
        const description = typeof body.description === 'string' ? body.description.trim().slice(0, 120) : (existing ? (existing.description || '') : '');
        // 'video' or 'photo'. Set when created; videos never carry a QR square.
        const type = existing ? (existing.type === 'video' ? 'video' : 'photo') : (body.type === 'video' ? 'video' : 'photo');
        const qr = type === 'video' ? null : (Object.prototype.hasOwnProperty.call(body, 'qr') ? cleanCuratedQr(body.qr) : (existing ? (existing.qr || null) : null));

        // Folder (master organising only). Key absent = unchanged; null/'' = Unfiled.
        let folderId = existing ? (existing.folderId || null) : null;
        if (Object.prototype.hasOwnProperty.call(body, 'folderId')) {
            if (body.folderId === null || body.folderId === '') folderId = null;
            else {
                const fid = String(body.folderId);
                if (!(await curatedFoldersList()).some(f => f.id === fid)) return res.status(404).json({ error: 'That folder no longer exists.' });
                folderId = fid;
            }
        }

        const now = Date.now();
        const row = {
            id: existing ? existing.id : crypto.randomBytes(6).toString('hex'),
            label, url, description, qr, type, folderId,
            createdAt: existing ? (existing.createdAt || now) : now,
            updatedAt: now
        };
        await events.redis(['HSET', CURATED_VISUALS_KEY, row.id, JSON.stringify(row)]);
        res.json({ success: true, visual: row, created: !existing });
    } catch (e) {
        res.status(500).json({ error: 'Could not save: ' + e.message });
    }
});

// Create (no id) or rename (id) a folder. Body: { id?, name }.
curatedVisualsApi.post('/folders', async (req, res) => {
    try {
        const body = req.body || {};
        const name = typeof body.name === 'string' ? body.name.trim().slice(0, 40) : '';
        if (!name) return res.status(400).json({ error: 'Give the folder a name.' });
        const all = await curatedFoldersList();
        const existing = body.id ? all.find(f => f.id === String(body.id)) : null;
        if (body.id && !existing) return res.status(404).json({ error: 'That folder no longer exists.' });
        if (!existing && all.length >= CURATED_FOLDERS_MAX) return res.status(400).json({ error: `Limit of ${CURATED_FOLDERS_MAX} folders reached.` });
        if (all.some(f => (!existing || f.id !== existing.id) && f.name.toLowerCase() === name.toLowerCase())) {
            return res.status(400).json({ error: 'A folder with that name already exists.' });
        }
        const row = { id: existing ? existing.id : crypto.randomBytes(4).toString('hex'), name, createdAt: existing ? (existing.createdAt || Date.now()) : Date.now() };
        await events.redis(['HSET', CURATED_FOLDERS_KEY, row.id, JSON.stringify(row)]);
        res.json({ success: true, folder: row, created: !existing });
    } catch (e) {
        res.status(500).json({ error: 'Could not save folder: ' + e.message });
    }
});

// Delete a folder; its visuals go back to Unfiled (they are never deleted).
curatedVisualsApi.delete('/folders/:id', async (req, res) => {
    try {
        const id = String(req.params.id);
        const rows = await curatedVisualsList();
        for (const r of rows) {
            if (r.folderId === id) { r.folderId = null; await events.redis(['HSET', CURATED_VISUALS_KEY, r.id, JSON.stringify(r)]); }
        }
        await events.redis(['HDEL', CURATED_FOLDERS_KEY, id]);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: 'Could not delete folder: ' + e.message });
    }
});

curatedVisualsApi.delete('/:id', async (req, res) => {
    try {
        const n = await events.redis(['HDEL', CURATED_VISUALS_KEY, String(req.params.id)]);
        res.json({ success: true, removed: Number(n) > 0 });
    } catch (e) {
        res.status(500).json({ error: 'Could not delete: ' + e.message });
    }
});

// What each event's scheduler reads. Behind the normal per-event admin auth.
app.get('/e/:slug/api/admin/curated-visuals', async (req, res) => {
    try {
        const rows = await curatedVisualsList();
        res.json({ visuals: rows.map(r => ({
            id: r.id, label: r.label, url: r.url, description: r.description || '',
            qr: r.qr || null, type: r.type === 'video' ? 'video' : 'photo', updatedAt: r.updatedAt || 0
        })) });
    } catch (e) {
        res.status(500).json({ error: 'Could not load curated visuals.' });
    }
});

// Is this YouTube video playable in the embedded player? (used by the grid)
catalogApi.get('/check-video', async (req, res) => {
    const id = String(req.query.id || '');
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return res.status(400).json({ error: 'Not a YouTube video ID.' });
    res.json(await youtubeCheckVideo(id));
});

// "Now Playing" helper: what a chosen event is playing right now.
catalogApi.get('/now-playing', async (req, res) => {
    // The catalog itself is global. This only picks which event to READ the
    // currently playing song from: a specific slug, or "any" = whichever loaded
    // event is playing something right now.
    const slug = String(req.query.slug || 'any');
    let ev = null;
    if (slug === 'any') {
        const loaded = events.getLoadedEvents().filter(e => e.cachedNowPlaying && e.cachedNowPlaying.trackId);
        ev = loaded.find(e => e.cachedNowPlaying.isPlaying) || loaded[0] || null;
        if (!ev) return res.status(404).json({ error: 'No event is playing anything right now.' });
    } else {
        if (!events.isValidSlug(slug)) return res.status(400).json({ error: 'Pick an event.' });
        ev = await events.getEvent(slug);
        if (!ev) return res.status(404).json({ error: 'Event not found.' });
    }
    const np = ev.cachedNowPlaying;
    if (!np || !np.trackId) return res.status(404).json({ error: 'Nothing is playing on that event right now.' });
    res.json({ trackId: np.trackId, isrc: np.isrc || null, title: np.title, artist: np.artist, isPlaying: !!np.isPlaying, durationMs: np.durationMs || 0, eventSlug: ev.slug });
});

// Spotify search using the server's own app credentials.
catalogApi.get('/spotify-search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ tracks: [] });
    try {
        if (!spotifyAccessToken) await getSpotifyToken();
        const call = () => fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=8`, {
            headers: { Authorization: `Bearer ${spotifyAccessToken}` }
        });
        let r = await call();
        if (r.status === 401) { await getSpotifyToken(); r = await call(); }
        if (!r.ok) return res.status(502).json({ error: `Spotify search failed (${r.status}).` });
        const data = await r.json();
        res.json({
            tracks: (data.tracks?.items || []).map(t => ({
                id: t.id,
                name: t.name,
                artist: (t.artists || []).map(a => a.name).join(', '),
                album: t.album?.name || '',
                isrc: t.external_ids?.isrc || null,
                durationMs: t.duration_ms || 0
            }))
        });
    } catch (e) {
        res.status(502).json({ error: 'Spotify search failed: ' + e.message });
    }
});

// OPTIONAL, manual only: one YouTube search.list (100 quota units) for one row.
// Never called automatically.
// "Add to Queue" button on the master video catalog table. Puts the row's song
// into one event's live queue exactly like a request that skipped the gates
// (same code as the admin page's Add a Song box). The catalog itself is global,
// so the master picks the event in the toolbar dropdown; "any" = whichever loaded
// event is playing something right now.
// Which Spotify track? The row's Spotify ID if it has one, otherwise its ISRC,
// otherwise a Spotify search on title + artist (first hit). The response says
// which was used so the master can sanity-check a search match.
function catalogTrackIdFrom(input) {
    const s = String(input == null ? '' : input).trim();
    if (/^[A-Za-z0-9]{22}$/.test(s)) return s;
    const m = s.match(/open\.spotify\.com\/(?:intl-[a-z]+\/)?track\/([A-Za-z0-9]{22})/i) || s.match(/^spotify:track:([A-Za-z0-9]{22})$/i);
    return m ? m[1] : '';
}
async function spotifyFirstTrackId(q) {
    if (!spotifyAccessToken) await getSpotifyToken();
    const call = () => fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=1`, {
        headers: { Authorization: `Bearer ${spotifyAccessToken}` }
    });
    let r = await call();
    if (r.status === 401) { await getSpotifyToken(); r = await call(); }
    if (!r.ok) return '';
    const d = await r.json();
    return (d.tracks && d.tracks.items && d.tracks.items[0] && d.tracks.items[0].id) || '';
}
catalogApi.post('/add-to-queue', async (req, res) => {
    try {
        const body = req.body || {};
        const slug = String(body.slug || 'any');
        let ev = null;
        if (slug === 'any') {
            const loaded = events.getLoadedEvents().filter(e => e.cachedNowPlaying && e.cachedNowPlaying.trackId);
            ev = loaded.find(e => e.cachedNowPlaying.isPlaying) || loaded[0] || null;
            if (!ev) return res.status(404).json({ error: 'No event is playing right now. Pick an event in the dropdown next to "Add now playing".' });
        } else {
            if (!events.isValidSlug(slug)) return res.status(400).json({ error: 'Pick an event in the dropdown next to "Add now playing".' });
            ev = await events.getEvent(slug);
            if (!ev) return res.status(404).json({ error: 'Event not found.' });
        }

        let trackId = catalogTrackIdFrom(body.spotifyId);
        let matchedBy = 'spotify id';
        if (!trackId) {
            const isrc = String(body.isrc || '').toUpperCase().replace(/[\s-]/g, '');
            const clean = v => String(v || '').replace(/["]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
            const song = clean(body.song);
            const artist = clean(String(body.artist || '').split(',')[0]);
            if (/^[A-Z0-9]{12}$/.test(isrc)) { trackId = await spotifyFirstTrackId('isrc:' + isrc); matchedBy = 'isrc'; }
            if (!trackId && song) {
                trackId = await spotifyFirstTrackId(artist ? `track:"${song}" artist:"${artist}"` : `track:"${song}"`);
                if (!trackId) trackId = await spotifyFirstTrackId(`${song} ${artist}`.trim());
                matchedBy = 'spotify search';
            }
            if (!trackId) return res.status(404).json({ error: "Couldn't find that song on Spotify. Use the search button to fill in its Spotify link, then try again." });
        }

        const result = await addTrackToEventQueue(ev, trackId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json({ success: true, eventSlug: ev.slug, eventName: ev.systemConfigs.eventName || ev.slug, track: result.track, matchedBy });
    } catch (e) {
        res.status(500).json({ error: 'Could not add to the queue: ' + e.message });
    }
});

catalogApi.post('/suggest', async (req, res) => {
    const { artist, song, durationMs } = req.body || {};
    if (!song) return res.status(400).json({ error: 'The row needs a Song first.' });
    if (!YOUTUBE_API_KEY) return res.status(400).json({ error: 'YOUTUBE_API_KEY is not set on the server.' });
    if (!youtubeQuotaAvailable(100)) return res.status(429).json({ error: 'Daily YouTube quota budget is used up.', quotaUsedToday: youtubeQuotaUsedToday, quotaBudget: YOUTUBE_DAILY_QUOTA_BUDGET });
    const failuresBefore = youtubeFailureCount;
    const results = await youtubeSearchVideos(`${artist || ''} ${song} official music video`.trim(), 8);
    if (youtubeFailureCount !== failuresBefore) return res.status(502).json({ error: 'YouTube search failed - see server logs.', quotaUsedToday: youtubeQuotaUsedToday, quotaBudget: YOUTUBE_DAILY_QUOTA_BUDGET });
    const target = Number(durationMs) || 0;
    const candidates = results.map(v => ({
        videoId: v.videoId, title: v.title, channel: v.channelTitle, durationMs: v.durationMs,
        durationDiffMs: (target && typeof v.durationMs === 'number') ? v.durationMs - target : null
    })).sort((a, b) => Math.abs(a.durationDiffMs ?? 1e9) - Math.abs(b.durationDiffMs ?? 1e9));
    res.json({ candidates, quotaUsedToday: youtubeQuotaUsedToday, quotaBudget: YOUTUBE_DAILY_QUOTA_BUDGET });
});

// Serves the master dashboard itself. The page is just a static shell behind
// its own password lock (same pattern as admin.html) - nothing here is
// served without the correct master password, so there's no auth need on
// this particular route.
app.get('/master', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'master.html'));
});

// Mints a short-lived, single-use ticket that stands in for the admin
// password on the full-page redirect used by /e/:slug/admin/spotify-login
// below. Protected by the requireAdminAuth middleware just registered above,
// so this still requires the real password - it just avoids ever putting
// that password itself in a URL, where it would land in server/proxy access
// logs and the browser's own history.
app.post('/e/:slug/api/admin/spotify-login-ticket', (req, res) => {
    const event = req.event;
    const ticket = crypto.randomUUID();
    event.spotify.loginTicket = { value: ticket, expiresAt: Date.now() + 60 * 1000 };
    events.scheduleSave(event.slug);
    res.json({ ticket });
});

// Permanently closes/deletes this event. Protected by requireAdminAuth like
// everything else under /api/admin - there's no undo, so the client makes
// the person confirm before calling this.
app.delete('/e/:slug/api/admin', async (req, res) => {
    try {
        await events.deleteEvent(req.event.slug);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: 'Could not delete the event. Try again.' });
    }
});

// =========================================================
// GUEST: CONFIG & SEARCH
// =========================================================

// The guest page's "Connect Spotify" button needs the Client ID (not the secret) to run
// its own PKCE login. Client IDs aren't sensitive - this is safe to expose publicly.
// Shared across events - it identifies your app, not any one event.
app.get('/e/:slug/api/public-config', (req, res) => {
    res.json({ spotifyClientId: CLIENT_ID });
});

// SEARCH ROUTE - Now strictly blocked if DJ turns off requests
app.get('/e/:slug/api/search', publicActionLimiter, async (req, res) => {
    const event = req.event;
    if (!event.systemConfigs.requestsAllowed || isQueueFull(event)) {
        return res.json({ tracks: [] });
    }

    const query = req.query.q;
    if (!query) return res.json({ tracks: [] });
    if (!spotifyAccessToken) await getSpotifyToken();

    // While a Karaoke block is active on the Music Scheduler, guests/kiosk
    // should only be able to find and request karaoke versions - appending
    // "karaoke" steers Spotify's own search toward that catalog, and the
    // isKaraokeVersion() filter below drops anything that slipped through
    // without actually being one.
    const karaokeMode = musicSchedulerActiveIsKaraoke(event);
    const spotifyQuery = karaokeMode ? `${query} karaoke` : query;

    try {
        // Spotify's Feb 2026 API changes capped a single search request's `limit`
        // at 10 (down from 50). To still return a longer result list (25, i.e.
        // 2.5x the old default of 10), page through with `offset` across 3
        // parallel requests instead of one bigger one.
        const PAGE_SIZE = 10;
        const TOTAL_RESULTS = 25;
        // Cached, de-duplicated and rate-limit aware (see spotifySearchItems).
        let trackItems;
        try {
            trackItems = await spotifySearchItems(spotifyQuery, PAGE_SIZE, TOTAL_RESULTS);
        } catch (e) {
            if (e.spotifyBusy) return res.status(502).json({ error: "Search is busy for a moment - try again in a few seconds." });
            if (e.spotifyFailed) return res.status(502).json({ error: "Spotify search temporarily unavailable." });
            throw e;
        }

        let tracks = trackItems.map(track => {
            const releaseYear = parseInt((track.album?.release_date || '').slice(0, 4), 10) || null;
            return {
                id: track.id,
                name: track.name,
                artist: track.artists.map(a => a.name).join(', '),
                artwork: track.album?.images[0]?.url || 'https://picsum.photos/48',
                explicit: track.explicit || false,
                duration: formatDuration(track.duration_ms),
                year: releaseYear,
                _releaseYear: releaseYear,
                _primaryArtistId: track.artists?.[0]?.id || null,
                _albumName: track.album?.name || ''
            };
        });

        if (karaokeMode) {
            tracks = tracks.filter(track => isKaraokeVersion(track.name, track._albumName));
        }

        if (event.systemConfigs.explicitBlockActive) {
            tracks = tracks.filter(track => !track.explicit);
        }

        if (event.systemConfigs.radioEditsOnly) {
            tracks = tracks.filter(track => !isExtendedOrClubMix(track.name));
        }

        if (event.systemConfigs.remixBlockActive) {
            tracks = tracks.filter(track => !isRemixVersion(track.name));
        }

        if (event.systemConfigs.liveBlockActive) {
            tracks = tracks.filter(track => !isLiveVersion(track.name));
        }

        // Blocked tab: drop anything the DJ has specifically blocked, by
        // track or by its primary artist, before it ever reaches a guest.
        tracks = tracks.filter(track => !isTrackBlocked(event, track.id) && !isArtistBlocked(event, track._primaryArtistId));

        // Songs/artists inside the repeat gap or artist spacing window are NOT hidden from search -
        // the guest can still see and tap Add, and the request endpoint answers with a toast
        // explaining why it was refused.

        if (event.systemConfigs.decadeFilter && event.systemConfigs.decadeFilter.length > 0) {
            tracks = tracks.filter(track => {
                if (!track._releaseYear) return false;
                const decade = Math.floor(track._releaseYear / 10) * 10;
                return event.systemConfigs.decadeFilter.includes(decade);
            });
        }

        if (event.systemConfigs.genreFilter && event.systemConfigs.genreFilter.length > 0 && tracks.length > 0) {
            const artistIds = [...new Set(tracks.map(t => t._primaryArtistId).filter(Boolean))];
            const genresByArtist = await getArtistGenres(artistIds);
            // genreFilter is a block-list here (the genres the admin picked
            // as ones they DON'T want played), not an allow-list - so a
            // track is kept unless its artist matches one of the blocked
            // keywords.
            const blockedKeywords = event.systemConfigs.genreFilter.flatMap(key => GENRE_CATEGORIES[key] || []);
            tracks = tracks.filter(track => {
                const artistGenres = genresByArtist.get(track._primaryArtistId) || [];
                return !artistGenres.some(g => blockedKeywords.some(keyword => g.includes(keyword)));
            });
        }

        tracks = tracks.map(({ _releaseYear, _primaryArtistId, _albumName, ...publicFields }) => publicFields);

        res.json({ tracks });
    } catch (err) {
        console.error('[SEARCH] Failed:', err.message);
        res.status(500).json({ error: "Search feature unavailable" });
    }
});

// =====================================================================
// Rotating 6-digit venue code
// =====================================================================
// A guest whose phone isn't recognised as being inside the venue perimeter
// (too far away, or location blocked/unavailable) can still request songs by
// typing the code that is currently shown at the venue. The code is derived
// from an HMAC of (event slug + time window), so nothing is stored and every
// event has its own sequence. It rotates every VENUE_CODE_PERIOD_MS; the
// previous window is also accepted so a code read just before a rotation
// still works. Set VENUE_CODE_SECRET in the environment so the codes are
// derived from a stable secret (without it a fallback secret is used).
const VENUE_CODE_PERIOD_MS = 2 * 60 * 1000;
const VENUE_VERIFY_TTL_MS = 3 * 60 * 60 * 1000;   // how long a correct code keeps a guest "at the venue"
const CODE_DISPLAY_DEFAULT_SECONDS = 45;          // default for how long "Display Code" keeps the code on the venue screen
function codeDisplayMs(event) {                   // set per event in Admin -> Settings -> Location
    const n = parseInt(event.systemConfigs && event.systemConfigs.codeDisplaySeconds, 10);
    return (Number.isInteger(n) && n >= 5 && n <= 300 ? n : CODE_DISPLAY_DEFAULT_SECONDS) * 1000;
}
const CODE_DISPLAY_COOLDOWN_MS = 20 * 1000;       // gap before it can be shown again, so it can't be pinned on screen
const VENUE_CODE_MAX_FAILS = 5;
const VENUE_CODE_LOCK_MS = 5 * 60 * 1000;
const VENUE_CODE_KEY = crypto.createHash('sha256')
    .update('venue-code|' + (process.env.VENUE_CODE_SECRET || ADMIN_PASSWORD || CLIENT_SECRET || crypto.randomBytes(32).toString('hex')))
    .digest();

function venueCodeForWindow(slug, windowIndex) {
    const h = crypto.createHmac('sha256', VENUE_CODE_KEY).update(`${slug}:${windowIndex}`).digest();
    return String(h.readUInt32BE(0) % 1000000).padStart(6, '0');
}
function getCurrentVenueCode(slug) {
    const w = Math.floor(Date.now() / VENUE_CODE_PERIOD_MS);
    return { code: venueCodeForWindow(slug, w), expiresAt: (w + 1) * VENUE_CODE_PERIOD_MS };
}
function isValidVenueCode(slug, provided) {
    if (typeof provided !== 'string' || !/^\d{6}$/.test(provided)) return false;
    const w = Math.floor(Date.now() / VENUE_CODE_PERIOD_MS);
    const a = Buffer.from(provided);
    return [w, w - 1].some(i => crypto.timingSafeEqual(a, Buffer.from(venueCodeForWindow(slug, i))));
}
// Screen key: lets the venue's own display pages (opened from the admin
// dashboard) read the code while "Display Code" is active. Anyone without it
// - including a remote guest who just pressed the button - gets nothing.
function venueScreenKey(slug) {
    return crypto.createHmac('sha256', VENUE_CODE_KEY).update(`screen:${slug}`).digest('hex').slice(0, 32);
}
function isValidScreenKey(slug, provided) {
    if (typeof provided !== 'string' || provided.length !== 32) return false;
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(venueScreenKey(slug)));
}

const venueVerified = new Map();      // `${slug}:${voterId}` -> expiresAt
const venueCodeFails = new Map();     // `${slug}:${voterId}` -> { count, lockedUntil, lastAt }
const codeDisplayState = new Map();   // slug -> { until, cooldownUntil }
const codeDisplayVoterLast = new Map();
function isVenueVerified(slug, voterId) {
    const exp = venueVerified.get(`${slug}:${voterId}`);
    if (!exp) return false;
    if (Date.now() > exp) { venueVerified.delete(`${slug}:${voterId}`); return false; }
    return true;
}
setInterval(() => {
    const now = Date.now();
    for (const [k, exp] of venueVerified) if (now > exp) venueVerified.delete(k);
    for (const [k, v] of venueCodeFails) if (now > v.lockedUntil && now - (v.lastAt || 0) > VENUE_CODE_LOCK_MS) venueCodeFails.delete(k);
    for (const [k, t] of codeDisplayVoterLast) if (now - t > 60000) codeDisplayVoterLast.delete(k);
}, 60 * 1000).unref();

// Wrong guesses are what matter here, so only failures count against the IP
// limit (generous, because a whole room can share one WiFi IP); each guest
// also has their own 5-strikes lockout below.
const venueCodeIpLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${req.params.slug}`,
    message: { error: 'Too many wrong codes from this network. Try again in a few minutes.' }
});

app.post('/e/:slug/api/verify-code', venueCodeIpLimiter, publicActionLimiter, voterIdentityMiddleware, (req, res) => {
    const event = req.event;
    const voterId = req.serverVoterId;
    if (isVoterBlocked(event, voterId)) return res.status(403).json({ error: "You've been blocked from requesting songs at this event." });
    const key = `${event.slug}:${voterId}`;
    const fails = venueCodeFails.get(key) || { count: 0, lockedUntil: 0, lastAt: 0 };
    if (Date.now() < fails.lockedUntil) {
        const mins = Math.ceil((fails.lockedUntil - Date.now()) / 60000);
        return res.status(429).json({ error: `Too many wrong codes. Try again in ${mins} minute${mins === 1 ? '' : 's'}.` });
    }
    const code = typeof req.body.code === 'string' ? req.body.code.replace(/\s/g, '') : '';
    if (isValidVenueCode(event.slug, code)) {
        venueVerified.set(key, Date.now() + VENUE_VERIFY_TTL_MS);
        venueCodeFails.delete(key);
        return res.json({ success: true });
    }
    fails.count += 1;
    fails.lastAt = Date.now();
    if (fails.count >= VENUE_CODE_MAX_FAILS) { fails.lockedUntil = Date.now() + VENUE_CODE_LOCK_MS; fails.count = 0; }
    venueCodeFails.set(key, fails);
    res.status(400).json({ error: 'That code is not right, or it has expired. Check the screen for the current code.' });
});

// "Display Code" button: asks the venue screens (visuals / kiosk) to show the
// current code for a short while.
app.post('/e/:slug/api/show-code', publicActionLimiter, voterIdentityMiddleware, (req, res) => {
    const event = req.event;
    const voterId = req.serverVoterId;
    if (isVoterBlocked(event, voterId)) return res.status(403).json({ error: "You've been blocked from requesting songs at this event." });
    const now = Date.now();
    const vKey = `${event.slug}:${voterId}`;
    if (now - (codeDisplayVoterLast.get(vKey) || 0) < 5000) return res.status(429).json({ error: 'Please wait a moment.' });
    codeDisplayVoterLast.set(vKey, now);
    const st = codeDisplayState.get(event.slug) || { until: 0, cooldownUntil: 0 };
    if (now < st.until) return res.json({ success: true, seconds: Math.ceil((st.until - now) / 1000) });
    if (now < st.cooldownUntil) return res.status(429).json({ error: `The code was just shown. Try again in ${Math.ceil((st.cooldownUntil - now) / 1000)}s.` });
    const showMs = codeDisplayMs(event);
    st.until = now + showMs;
    st.cooldownUntil = st.until + CODE_DISPLAY_COOLDOWN_MS;
    codeDisplayState.set(event.slug, st);
    res.json({ success: true, seconds: Math.ceil(showMs / 1000) });
});

// Polled by the venue's own screens. Only returns the code to a caller that
// holds the screen key, and only while a Display Code request is active.
app.get('/e/:slug/api/venue-code-display', publicReadLimiter, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const slug = req.event.slug;
    const st = codeDisplayState.get(slug);
    if (!isValidScreenKey(slug, req.query.screen)) return res.json({ show: false });
    // Admin -> Settings -> Screen Controls -> Show Venue Code keeps the code on screen all the time;
    // otherwise it only appears while a guest's "Display Code" request is active.
    const pinned = !!ensureVisualsConfigs(req.event).showVenueCodeEnabled;
    const guestActive = !!(st && Date.now() < st.until);
    if (!pinned && !guestActive) return res.json({ show: false });
    res.json({ show: true, code: getCurrentVenueCode(slug).code, pinned, secondsLeft: guestActive ? Math.ceil((st.until - Date.now()) / 1000) : null });
});

// =========================================================
// GUEST: SONG REQUESTS
// =========================================================

// Which config (system vs kiosk) applies used to be decided by an `isKiosk`
// flag the CLIENT sent in the request body - trivially spoofable by anyone
// on the regular guest page, letting them borrow the kiosk's (often more
// permissive) requestsAllowed/maxCredits/countdownLength, or keep requesting
// after the DJ paused the main page while the kiosk toggle was still on.
// Now it's determined purely by which route the request came in on, so a
// guest can't opt themselves into kiosk rules from the guest page, and vice
// versa. buildRequestHandler(isKiosk) is shared by both routes below since
// the actual request-processing logic is otherwise identical.
function buildRequestHandler(isKiosk) {
    return async (req, res) => {
        const event = req.event;
        const { track, username } = req.body;
        const modeConfig = isKiosk ? event.kioskConfigs : event.systemConfigs;

        if (!modeConfig.requestsAllowed) return res.status(403).json({ error: "Submissions closed." });
        if (isQueueFull(event)) return res.status(403).json({ error: `Queue is full (max ${event.systemConfigs.maxQueueLength} songs) - wait for it to drain.` });
        if (!track || !track.id) return res.status(400).json({ error: "Missing track ID." });
        const voterId = req.serverVoterId;

        // A kiosk is a fixed device with a hardcoded identity (android_kiosk) -
        // there's no per-guest name to collect there. Every other guest must
        // have entered a name client-side before this route is ever reachable;
        // this is the server-side backstop for that requirement (the client
        // check alone is trivially bypassable via a direct API call).
        const requesterNameRaw = typeof username === 'string' ? username.trim() : '';
        if (!isKiosk && requesterNameRaw === '') {
            return res.status(400).json({ error: "A name is required to request a song." });
        }

        if (isVoterBlocked(event, voterId)) {
            return res.status(403).json({ error: "You've been blocked from requesting songs at this event." });
        }

        // Kiosk requests skip this - a kiosk is a fixed device physically at
        // the venue by definition. Only the guest's own phone (isKiosk ===
        // false) needs to prove it's actually near the pinned venue location,
        // and only if the organizer actually pinned one at creation AND
        // hasn't switched off Location Lock (defaults to on - see
        // systemConfigs.locationLockEnabled).
        if (!isKiosk && event.systemConfigs.locationLockEnabled !== false && typeof event.venueLatitude === 'number' && typeof event.venueLongitude === 'number' && !isVenueVerified(event.slug, voterId)) {
            const lat = parseFloat(req.body.lat);
            const lng = parseFloat(req.body.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
                return res.status(403).json({ error: "Location needed to request a song here, or enter the venue code.", locationRequired: true, codeRequired: true });
            }
            const distanceMeters = haversineMeters(lat, lng, event.venueLatitude, event.venueLongitude);
            const radiusMeters = event.systemConfigs.locationRadiusMeters || REQUEST_RADIUS_METERS;
            if (distanceMeters > radiusMeters) {
                return res.status(403).json({
                    error: `You're too far from the venue to request a song here (${Math.round(distanceMeters / 1000 * 10) / 10}km away).`,
                    locationTooFar: true,
                    codeRequired: true,
                    distanceMeters: Math.round(distanceMeters)
                });
            }
        }

        const lastRequestAt = event.voterLastRequestAt[voterId] || 0;
        if (Date.now() - lastRequestAt < MIN_REQUEST_INTERVAL_MS) {
            return res.status(429).json({ error: "Please slow down." });
        }
        event.voterLastRequestAt[voterId] = Date.now();

        if (!/^[A-Za-z0-9]{22}$/.test(track.id)) {
            return res.status(400).json({ error: "Invalid track ID." });
        }

        let verifiedTrack;
        let releaseYear = null;
        let primaryArtistId = null;
        try {
            if (!spotifyAccessToken) await getSpotifyToken();
            const lookupRes = await fetch(`https://api.spotify.com/v1/tracks/${encodeURIComponent(track.id)}`, {
                headers: { 'Authorization': `Bearer ${spotifyAccessToken}` }
            });
            if (!lookupRes.ok) return res.status(400).json({ error: "Track not found on Spotify." });
            const t = await lookupRes.json();
            if (!t || !t.id) return res.status(400).json({ error: "Track not found on Spotify." });
            verifiedTrack = {
                id: t.id,
                name: t.name,
                artist: (t.artists || []).map(a => a.name).join(', ') || 'Unknown Artist',
                artwork: t.album?.images?.[0]?.url || 'https://picsum.photos/48',
                explicit: t.explicit || false,
                duration: formatDuration(t.duration_ms || 0),
                durationMs: t.duration_ms || 0 // raw ms, for the music-video eager verification trigger below - `duration` above is already formatted for display
            };
            releaseYear = parseInt((t.album?.release_date || '').slice(0, 4), 10) || null;
            verifiedTrack.year = releaseYear;
            primaryArtistId = t.artists?.[0]?.id || null;
        } catch (err) {
            return res.status(500).json({ error: "Could not verify track with Spotify." });
        }

        const songCooldownMsg = getSongCooldownMessage(event, verifiedTrack.id, verifiedTrack.name, verifiedTrack.artist);
        if (songCooldownMsg) {
            return res.status(403).json({ error: songCooldownMsg });
        }

        // Existing queue entries are re-upvotes, not new songs, so they skip
        // the per-artist spacing rule.
        const artistSpacingMsg = !event.activeQueue.some(t => t.id === verifiedTrack.id) ? getArtistSpacingMessage(event, verifiedTrack.artist) : null;
        if (artistSpacingMsg) {
            return res.status(403).json({ error: artistSpacingMsg });
        }

        // Blocked tab: same track/artist block guest search already filters
        // out, re-checked here since a request can arrive with a track ID
        // the guest already had cached before it was blocked.
        if (isTrackBlocked(event, verifiedTrack.id) || isArtistBlocked(event, primaryArtistId)) {
            return res.status(403).json({ error: "That song isn't available at this event." });
        }

        if (event.systemConfigs.explicitBlockActive && verifiedTrack.explicit) {
            return res.status(403).json({ error: "Explicit content is currently restricted by the admin." });
        }

        if (event.systemConfigs.radioEditsOnly && isExtendedOrClubMix(verifiedTrack.name)) {
            return res.status(403).json({ error: "Only radio edits are currently allowed - try searching for the standard version." });
        }

        if (event.systemConfigs.remixBlockActive && isRemixVersion(verifiedTrack.name)) {
            return res.status(403).json({ error: "Remixes aren't allowed at this event - try the original version." });
        }

        if (event.systemConfigs.liveBlockActive && isLiveVersion(verifiedTrack.name)) {
            return res.status(403).json({ error: "Live versions aren't allowed at this event - try the studio version." });
        }

        if (event.systemConfigs.decadeFilter && event.systemConfigs.decadeFilter.length > 0) {
            const decade = releaseYear ? Math.floor(releaseYear / 10) * 10 : null;
            if (decade === null || !event.systemConfigs.decadeFilter.includes(decade)) {
                return res.status(403).json({ error: "That song's decade isn't part of tonight's theme." });
            }
        }
        if (event.systemConfigs.genreFilter && event.systemConfigs.genreFilter.length > 0) {
            const genresByArtist = await getArtistGenres(primaryArtistId ? [primaryArtistId] : []);
            const artistGenres = genresByArtist.get(primaryArtistId) || [];
            // Block-list, same as the search-time check above.
            const blockedKeywords = event.systemConfigs.genreFilter.flatMap(key => GENRE_CATEGORIES[key] || []);
            const isBlocked = artistGenres.some(g => blockedKeywords.some(keyword => g.includes(keyword)));
            if (isBlocked) {
                return res.status(403).json({ error: "That song's genre has been blocked for tonight." });
            }
        }

        const creditState = getOrCreateVoterCreditState(event, voterId, modeConfig.maxCredits);
        refillVoterCredits(creditState, modeConfig.maxCredits, modeConfig.countdownLength);
        if (creditState.available <= 0) {
            return res.status(429).json({ error: "You are out of credits! Wait for the regeneration cycle." });
        }
        creditState.available -= 1;

        // Kiosk still falls back to 'Anonymous' if somehow blank (its identity
        // is always fixed to android_kiosk client-side, so this is just a
        // defensive default) - every other guest already had to pass the
        // non-empty check above, so requesterNameRaw is guaranteed non-blank here.
        const requesterName = requesterNameRaw !== '' ? requesterNameRaw.slice(0, 30) : 'Anonymous';

        // Blocked tab guest directory - records/refreshes this voter's last-used
        // name so the admin can find and block them by name later. Defensive
        // check guards events created before voterNames existed.
        if (!event.voterNames) event.voterNames = {};
        event.voterNames[voterId] = { label: requesterName, lastSeenAt: Date.now() };

        const trackId = verifiedTrack.id;

        const requestRecord = {
            trackId,
            title: verifiedTrack.name,
            artist: verifiedTrack.artist,
            artwork: verifiedTrack.artwork,
            explicit: verifiedTrack.explicit,
            year: verifiedTrack.year || null,
            duration: verifiedTrack.duration,
            durationMs: verifiedTrack.durationMs || 0
        };

        // Approval mode: the request waits in the Pending list (admin and
        // manager) and isn't queued, logged or shown anywhere else until the
        // DJ accepts it. See enqueueApprovedRequest.
        if (event.systemConfigs.approvalMode) {
            const pending = ensurePendingRequests(event);
            const who = { name: requesterName, voterId, requestedAt: Date.now() };
            const dup = pending.find(p => p.trackId === trackId);
            if (dup) {
                dup.requesters.push(who);
            } else {
                if (pending.length >= 200) {
                    creditState.available = Math.min(creditState.available + 1, modeConfig.maxCredits);
                    return res.status(429).json({ error: "Too many requests are waiting for approval right now - try again in a bit." });
                }
                pending.push({ id: crypto.randomUUID(), ...requestRecord, requesters: [who], requestedAt: who.requestedAt });
            }
            events.scheduleSave(event.slug);
            return res.json({ success: true, pending: true });
        }

        enqueueApprovedRequest(event, { ...requestRecord, requesters: [{ name: requesterName, voterId, requestedAt: Date.now() }] });

        events.scheduleSave(event.slug);
        res.json({ success: true });
    };
}

// =====================================================================
// Approval mode: requests wait in event.pendingRequests until the DJ accepts
// or rejects them (Pending tab in admin and manager). Nothing about a pending
// request appears in the queue, request log, stats or guest views.
// =====================================================================
function ensurePendingRequests(event) {
    if (!Array.isArray(event.pendingRequests)) event.pendingRequests = [];
    return event.pendingRequests;
}

// Puts a request into the live queue (or upvotes the copy already there),
// kicks off video verification and logs it. Shared by normal requests and
// accepted pending ones. `p.requesters` is [{ name, voterId, requestedAt }].
function enqueueApprovedRequest(event, p) {
    let spotifyPush = Promise.resolve('already-in-queue');
    const names = p.requesters.map(r => r.name);
    const existingTrack = event.activeQueue.find(t => t.id === p.trackId);
    if (existingTrack) {
        if (!existingTrack.upvoters.includes('system-generated')) {
            existingTrack.upvoters.push('system-generated');
        }
        if (!existingTrack.requesters) existingTrack.requesters = [];
        existingTrack.requesters.push(...names);
    } else {
        event.activeQueue.push({
            id: p.trackId,
            title: p.title,
            artist: p.artist,
            artwork: p.artwork,
            explicit: p.explicit,
            year: p.year || null,
            duration: p.duration,
            upvoters: [],
            downvoters: [],
            requesters: names,
            order: nextQueueOrder(event)
        });
        spotifyPush = pushQueueToSpotify(event);
    }

    // This track is now sitting in a queue - start music-video verification now.
    triggerMusicVideoVerification(p.trackId, p.artist, p.title, p.durationMs);

    for (const r of p.requesters) {
        event.requestLog.push({
            trackId: p.trackId,
            title: p.title,
            artist: p.artist,
            artwork: p.artwork,
            explicit: p.explicit,
            voterId: r.voterId,
            username: r.name,
            status: 'queued',
            requestedAt: r.requestedAt || Date.now()
        });
    }
    if (event.requestLog.length > 2000) event.requestLog = event.requestLog.slice(-2000);
    return spotifyPush;   // resolves to 'queued' | 'already-staged' | 'already-in-queue' | 'disabled' | 'empty' | 'failed' (never rejects)
}

// After accepting, refresh the cached Spotify "up next" right away so the DJ screens show the new
// song without waiting for the next 4s poll.
function refreshSpotifyAfterAccept(event, statuses) {
    if (statuses.includes('queued')) syncNowPlayingForEvent(event).catch(() => {});
    return statuses.includes('failed') ? 'failed' : (statuses.includes('queued') ? 'queued' : (statuses[0] || 'none'));
}

app.post('/e/:slug/api/admin/toggle-approval-mode', (req, res) => {
    const { enabled } = req.body;
    if (typeof enabled === 'boolean') req.event.systemConfigs.approvalMode = enabled;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/pending/accept-all', async (req, res) => {
    const event = req.event;
    const list = ensurePendingRequests(event).splice(0);
    const statuses = await Promise.all(list.map(p => enqueueApprovedRequest(event, p)));
    events.scheduleSave(event.slug);
    res.json({ success: true, accepted: list.length, spotify: refreshSpotifyAfterAccept(event, statuses) });
});

app.post('/e/:slug/api/admin/pending/:id/accept', async (req, res) => {
    const event = req.event;
    const list = ensurePendingRequests(event);
    const i = list.findIndex(p => p.id === req.params.id);
    if (i < 0) return res.status(404).json({ error: 'That request was already handled.' });
    const [p] = list.splice(i, 1);
    const status = await enqueueApprovedRequest(event, p);
    events.scheduleSave(event.slug);
    res.json({ success: true, spotify: refreshSpotifyAfterAccept(event, [status]) });
});

app.post('/e/:slug/api/admin/pending/:id/reject', (req, res) => {
    const event = req.event;
    const list = ensurePendingRequests(event);
    const i = list.findIndex(p => p.id === req.params.id);
    if (i < 0) return res.status(404).json({ error: 'That request was already handled.' });
    const [p] = list.splice(i, 1);
    // A rejected request gives the guest their credit back.
    const max = parseInt(event.systemConfigs.maxCredits, 10) || 3;
    for (const r of p.requesters) {
        const cs = getOrCreateVoterCreditState(event, r.voterId, max);
        cs.available = Math.min(cs.available + 1, max);
    }
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/request', publicActionLimiter, voterIdentityMiddleware, buildRequestHandler(false));
app.post('/e/:slug/api/kiosk-request', publicActionLimiter, voterIdentityMiddleware, buildRequestHandler(true));

// =========================================================
// GUEST: USERNAME, VOTES & LIVE DATA
// Also the kiosk data feed and "my requests"
// =========================================================

// Registers/refreshes this voter's name in the Blocked tab's guest directory
// as soon as they set or change it - not just the first time a request goes
// through. Lets the admin see (and block) every guest who's logged in, even
// ones who never actually requested a song.
app.post('/e/:slug/api/set-username', publicActionLimiter, voterIdentityMiddleware, (req, res) => {
    const event = req.event;
    const voterId = req.serverVoterId;
    const name = typeof req.body.username === 'string' ? req.body.username.trim().slice(0, 30) : '';
    if (name === '') return res.status(400).json({ error: 'A name is required.' });
    if (!event.voterNames) event.voterNames = {};
    event.voterNames[voterId] = { label: name, lastSeenAt: Date.now() };
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/vote', publicActionLimiter, voterIdentityMiddleware, (req, res) => {
    const event = req.event;
    const { id, type } = req.body;
    const voterId = req.serverVoterId;

    if (isVoterBlocked(event, voterId)) {
        return res.status(403).json({ error: "You've been blocked from voting at this event." });
    }

    const lastVoteAt = event.voterLastVoteAt[voterId] || 0;
    if (Date.now() - lastVoteAt < MIN_VOTE_INTERVAL_MS) {
        return res.status(429).json({ error: "Please slow down." });
    }
    event.voterLastVoteAt[voterId] = Date.now();

    const track = event.activeQueue.find(t => t.id === id);
    if (!track) return res.status(404).json({ error: "Track missing from live pool." });

    if (!track.upvoters) track.upvoters = [];
    if (!track.downvoters) track.downvoters = [];

    const clearUp = () => { track.upvoters = track.upvoters.filter(v => v !== voterId); };

    // Downvoting has been removed - guests can only upvote (or take back
    // their own upvote by pressing it again). This only ever affects the
    // vote tally/highlight shown to guests (song.ups, the green thumbs-up
    // for whoever voted) - it does NOT touch the track's real queue
    // position (`order`), which stays purely a manual/admin-driven thing.
    // track.downvoters/downs is left in place purely so any votes cast
    // under the old system still display correctly; nothing can add to it
    // anymore.
    if (type === 'up') {
        if (track.upvoters.includes(voterId)) {
            clearUp();
        } else {
            track.upvoters.push(voterId);
        }
    }

    events.scheduleSave(event.slug);
    res.json({ success: true });
});

app.get('/e/:slug/data', publicReadLimiter, voterIdentityMiddleware, (req, res) => {
    const event = req.event;
    res.json({
        maxCredits: event.systemConfigs.maxCredits,
        countdownLength: event.systemConfigs.countdownLength,
        requestsAllowed: event.systemConfigs.requestsAllowed,
        explicitBlockActive: event.systemConfigs.explicitBlockActive,
        radioEditsOnly: event.systemConfigs.radioEditsOnly,
        eventName: event.systemConfigs.eventName || '',
        venueName: event.venueName || '',
        // Only sent when Location Lock is on - this is what drives the
        // client-side geofence watch/"too far" messaging, so turning the
        // lock off (systemConfigs.locationLockEnabled === false) hides the
        // pin entirely rather than just disabling the server-side check,
        // keeping the guest UI in sync with the actual rule in effect.
        venueLatitude: event.systemConfigs.locationLockEnabled !== false ? event.venueLatitude : null,
        venueLongitude: event.systemConfigs.locationLockEnabled !== false ? event.venueLongitude : null,
        venueRadiusMeters: event.systemConfigs.locationRadiusMeters || REQUEST_RADIUS_METERS,
        queueCapEnabled: event.systemConfigs.queueCapEnabled,
        maxQueueLength: event.systemConfigs.maxQueueLength,
        queueFull: isQueueFull(event),
        siteMode: isBasicMode(event) ? 'basic' : 'full',
        genreFilter: event.systemConfigs.genreFilter || [],
        decadeFilter: event.systemConfigs.decadeFilter || [],
        spotifyConnectEnabled: event.systemConfigs.guestSpotifyConnectEnabled,
        queue: publicQueueForVoter(event, req.serverVoterId),
        history: event.playedHistory.filter(h => h.source !== 'spotify'),
        // This guest's own block status (Blocked tab) - lets the guest page
        // grey out the search bar for just this one browser/device, instead
        // of only finding out when a request/vote gets rejected.
        blocked: isVoterBlocked(event, req.serverVoterId),
        // True once this guest has typed a valid venue code (see verify-code).
        venueVerified: isVenueVerified(event.slug, req.serverVoterId)
    });
});

app.get('/e/:slug/kiosk-data', publicReadLimiter, voterIdentityMiddleware, (req, res) => {
    const event = req.event;
    res.json({
        maxCredits: event.kioskConfigs.maxCredits,
        countdownLength: event.kioskConfigs.countdownLength,
        requestsAllowed: event.kioskConfigs.requestsAllowed,
        explicitBlockActive: event.systemConfigs.explicitBlockActive,
        radioEditsOnly: event.systemConfigs.radioEditsOnly,
        eventName: event.systemConfigs.eventName || '',
        venueName: event.venueName || '',
        queueCapEnabled: event.systemConfigs.queueCapEnabled,
        maxQueueLength: event.systemConfigs.maxQueueLength,
        queueFull: isQueueFull(event),
        genreFilter: event.systemConfigs.genreFilter || [],
        decadeFilter: event.systemConfigs.decadeFilter || [],
        spotifyConnectEnabled: event.kioskConfigs.spotifyConnectEnabled,
        displayOnlyMode: event.kioskConfigs.displayOnlyMode,
        alwaysOn: !!event.kioskConfigs.alwaysOn,
        queue: publicQueueForVoter(event, req.serverVoterId),
        history: event.playedHistory.filter(h => h.source !== 'spotify'),
        blocked: isVoterBlocked(event, req.serverVoterId)
    });
});

// =========================================================
// ADMIN: DASHBOARD DATA & STATS
// =========================================================

app.get('/e/:slug/api/admin/data', async (req, res) => {
    const event = req.event;
    const vc = getCurrentVenueCode(event.slug);
    const cd = codeDisplayState.get(event.slug);
    res.json({
        venueCode: { code: vc.code, expiresAt: vc.expiresAt, periodMs: VENUE_CODE_PERIOD_MS, guestAskedForDisplay: !!(cd && Date.now() < cd.until) },
        screenKey: venueScreenKey(event.slug),
        codeDisplaySeconds: Math.round(codeDisplayMs(event) / 1000),
        siteMode: isBasicMode(event) ? 'basic' : 'full',
        listingVisibility: event.systemConfigs.listingVisibility === 'link' ? 'link' : 'public',
        maxCredits: event.systemConfigs.maxCredits,
        countdownLength: event.systemConfigs.countdownLength,
        requestsAllowed: event.systemConfigs.requestsAllowed,
        explicitBlockActive: event.systemConfigs.explicitBlockActive,
        radioEditsOnly: event.systemConfigs.radioEditsOnly,
        eventName: event.systemConfigs.eventName || '',
        venueName: event.venueName || '',
        queueCapEnabled: event.systemConfigs.queueCapEnabled,
        maxQueueLength: event.systemConfigs.maxQueueLength,
        queueFull: isQueueFull(event),
        genreFilter: event.systemConfigs.genreFilter || [],
        decadeFilter: event.systemConfigs.decadeFilter || [],
        remixBlockActive: !!event.systemConfigs.remixBlockActive,
        liveBlockActive: !!event.systemConfigs.liveBlockActive,
        songRepeatGap: getSongRepeatGap(event),
        artistMaxSongs: getArtistSpacing(event).max,
        artistWindow: getArtistSpacing(event).win,
        guestSpotifyConnectEnabled: event.systemConfigs.guestSpotifyConnectEnabled,
        spotifyAutoQueueEnabled: event.systemConfigs.spotifyAutoQueueEnabled,
        locationLockEnabled: event.systemConfigs.locationLockEnabled !== false,
        locationRadiusMeters: event.systemConfigs.locationRadiusMeters || REQUEST_RADIUS_METERS,
        djSpotifyQueueConnected: !!event.spotify.djRefreshToken,
        lastSwitchedPlaylist: event.systemConfigs.lastSwitchedPlaylist || '',
        fallbackPlaylistUri: event.systemConfigs.fallbackPlaylistUri || '',
        kiosk: event.kioskConfigs,
        visuals: ensureVisualsConfigs(event),
        queue: await annotateQueueVideo(event, buildSortedQueueForAdmin(event)),
        approvalMode: !!event.systemConfigs.approvalMode,
        pending: ensurePendingRequests(event).map(p => ({
            id: p.id, trackId: p.trackId, title: p.title, artist: p.artist, artwork: p.artwork,
            explicit: p.explicit, year: p.year || null, duration: p.duration,
            requesters: p.requesters.map(r => r.name), requestedAt: p.requestedAt
        })),
        history: event.playedHistory,
        blockedVoters: Object.entries(event.blockedVoters || {}).map(([voterId, info]) => ({
            voterId,
            label: info.label,
            blockedAt: info.blockedAt
        })).sort((a, b) => b.blockedAt - a.blockedAt),
        blockedArtists: Object.entries(event.blockedArtists || {}).map(([artistId, info]) => ({
            artistId,
            name: info.name,
            blockedAt: info.blockedAt
        })).sort((a, b) => b.blockedAt - a.blockedAt),
        blockedTracks: Object.entries(event.blockedTracks || {}).map(([trackId, info]) => ({
            trackId,
            name: info.name,
            artist: info.artist,
            blockedAt: info.blockedAt
        })).sort((a, b) => b.blockedAt - a.blockedAt),
        // Every guest who's set a name - whether or not they've actually
        // requested a song - most-recently-seen first. Powers the Blocked
        // tab's "Guests" section. `blocked` lets the UI show the right
        // button (Block vs already-blocked) without a second lookup against
        // blockedVoters.
        guests: Object.entries(event.voterNames || {}).map(([voterId, info]) => ({
            voterId,
            label: info.label,
            lastSeenAt: info.lastSeenAt,
            blocked: !!(event.blockedVoters && event.blockedVoters[voterId])
        })).sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    });
});

app.get('/e/:slug/api/admin/stats', (req, res) => {
    const event = req.event;
    const allRequests = [];
    event.queueHistoryLog.forEach(entry => {
        const names = entry.requesters.length > 0 ? entry.requesters : ['Anonymous'];
        names.forEach(name => {
            allRequests.push({
                title: entry.title,
                artist: entry.artist,
                artwork: entry.artwork,
                username: name,
                outcome: entry.outcome,
                timestamp: entry.timestamp
            });
        });
    });
    allRequests.sort((a, b) => b.timestamp - a.timestamp);

    const usernameCounts = new Map();
    allRequests.forEach(r => {
        usernameCounts.set(r.username, (usernameCounts.get(r.username) || 0) + 1);
    });
    const topRequesters = [...usernameCounts.entries()]
        .map(([username, count]) => ({ username, count }))
        .sort((a, b) => b.count - a.count);

    const totals = {
        played: event.queueHistoryLog.filter(e => e.outcome === 'played').length,
        dropped: event.queueHistoryLog.filter(e => e.outcome === 'dropped').length,
        stillQueued: event.activeQueue.length
    };

    const topLiked = [...event.queueHistoryLog]
        .filter(e => e.ups > 0)
        .sort((a, b) => b.ups - a.ups)
        .slice(0, 5)
        .map(e => ({ title: e.title, artist: e.artist, artwork: e.artwork, count: e.ups }));

    const topDisliked = [...event.queueHistoryLog]
        .filter(e => e.downs > 0)
        .sort((a, b) => b.downs - a.downs)
        .slice(0, 5)
        .map(e => ({ title: e.title, artist: e.artist, artwork: e.artwork, count: e.downs }));

    // Individual, per-request entries (not aggregated like allRequests above)
    // carrying voterId - this is what the admin "Recent Requests" list uses
    // to offer a Block button next to a specific guest. Excludes tracks the
    // DJ added manually (voterId 'admin-added') since there's no guest there
    // to block. Capped at 50 - this is a moderation tool, not a full log.
    const recentRequests = [...event.requestLog]
        .filter(r => r.voterId !== 'admin-added')
        .sort((a, b) => b.requestedAt - a.requestedAt)
        .slice(0, 50)
        .map(r => ({
            voterId: r.voterId,
            username: r.username || 'Anonymous',
            title: r.title,
            artist: r.artist,
            artwork: r.artwork,
            requestedAt: r.requestedAt,
            blocked: !!(event.blockedVoters && event.blockedVoters[r.voterId])
        }));

    res.json({ allRequests, topRequesters, totals, topLiked, topDisliked, recentRequests });
});

app.get('/e/:slug/api/my-requests', publicReadLimiter, voterIdentityMiddleware, (req, res) => {
    const event = req.event;
    const voterId = req.serverVoterId;

    const mine = event.requestLog
        .filter(entry => entry.voterId === voterId)
        .sort((a, b) => b.requestedAt - a.requestedAt)
        .slice(0, 25)
        .map(entry => ({
            trackId: entry.trackId,
            title: entry.title,
            artist: entry.artist,
            artwork: entry.artwork,
            explicit: entry.explicit,
            status: entry.status,
            requestedAt: entry.requestedAt
        }));

    res.json({ requests: mine });
});

// =========================================================
// ADMIN: SETTINGS & SPOTIFY CONNECTION
// =========================================================

app.post('/e/:slug/api/admin/config', (req, res) => {
    const event = req.event;
    const { maxCredits, countdownLength, eventName, venueName, maxQueueLength, genreFilter, decadeFilter, songRepeatGap, artistMaxSongs, artistWindow } = req.body;
    if (maxCredits !== undefined) event.systemConfigs.maxCredits = parseInt(maxCredits) || event.systemConfigs.maxCredits;
    if (countdownLength !== undefined) event.systemConfigs.countdownLength = parseInt(countdownLength) || event.systemConfigs.countdownLength;
    if (typeof eventName === 'string') event.systemConfigs.eventName = eventName.trim().slice(0, 60);
    // Venue name is separate from the event name - e.g. eventName "Sarah's
    // 30th Birthday" but venueName "The Blind Pig, Ann Arbor". Same 120-char
    // cap as the one set at creation time from the new-event map picker.
    if (typeof venueName === 'string') event.venueName = venueName.trim().slice(0, 120);
    if (maxQueueLength !== undefined) {
        const parsed = parseInt(maxQueueLength);
        if (parsed > 0) event.systemConfigs.maxQueueLength = parsed;
    }
    if (songRepeatGap !== undefined) {
        const gap = parseInt(songRepeatGap, 10);
        if (Number.isInteger(gap) && gap >= 0 && gap <= SONG_REQUEST_GAP_MAX) event.systemConfigs.songRepeatGap = gap;
    }
    if (artistMaxSongs !== undefined) {
        const n = parseInt(artistMaxSongs, 10);
        if (Number.isInteger(n) && n >= 0 && n <= 100) event.systemConfigs.artistMaxSongs = n;
    }
    if (artistWindow !== undefined) {
        const n = parseInt(artistWindow, 10);
        if (Number.isInteger(n) && n >= 0 && n <= 500) event.systemConfigs.artistWindow = n;
    }
    if (Array.isArray(genreFilter)) {
        event.systemConfigs.genreFilter = genreFilter.filter(key => Object.prototype.hasOwnProperty.call(GENRE_CATEGORIES, key));
    }
    if (Array.isArray(decadeFilter)) {
        event.systemConfigs.decadeFilter = decadeFilter.map(y => parseInt(y)).filter(y => Number.isInteger(y));
    }
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/toggle-queue-cap', (req, res) => {
    const { enabled } = req.body;
    if (typeof enabled === 'boolean') req.event.systemConfigs.queueCapEnabled = enabled;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

// Disconnects the DJ's own Spotify account from this event - clears the
// stored tokens so djSpotifyQueueConnected goes back to false and auto-queue
// stops relaying. Doesn't touch guestSpotifyConnectEnabled (guests' own
// optional Spotify connect) or anything about the queue/history.
app.post('/e/:slug/api/admin/spotify-disconnect', (req, res) => {
    const event = req.event;
    event.spotify.djRefreshToken = null;
    event.spotify.djAccessToken = null;
    event.spotify.djAccessTokenExpiresAt = 0;
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/toggle-guest-spotify', (req, res) => {
    const { enabled } = req.body;
    if (typeof enabled === 'boolean') req.event.systemConfigs.guestSpotifyConnectEnabled = enabled;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/toggle-spotify-auto-queue', (req, res) => {
    const { enabled } = req.body;
    if (typeof enabled === 'boolean') req.event.systemConfigs.spotifyAutoQueueEnabled = enabled;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

// The admin's manual Fallback Playlist "Switch Now" action. This is an
// explicit human decision, so it wins outright over the scheduler: it
// cancels any switch the scheduler currently has queued up (rather than
// letting that queued switch silently fire and undo this pick once the
// current song ends), and it updates fallbackPlaylistUri - the baseline
// the scheduler hands back to during a timetable gap - not just
// lastSwitchedPlaylist.
app.post('/e/:slug/api/admin/switch-playlist', async (req, res) => {
    const event = req.event;
    const { playlistUrl } = req.body;
    if (!playlistUrl) return res.status(400).json({ error: 'Missing playlistUrl.' });
    cancelPendingSchedulerSwitch(event);
    const result = await switchDjPlaylist(event, playlistUrl);
    if (result.success) {
        event.systemConfigs.lastSwitchedPlaylist = playlistUrl.trim();
        event.systemConfigs.fallbackPlaylistUri = playlistUrl.trim();
    }
    events.scheduleSave(event.slug);
    res.status(result.success ? 200 : 400).json(result);
});

// =========================================================
// ADMIN: MUSIC SCHEDULER & AMBIENT MEDIA
// Schedule rules, visuals blocks, uploaded media
// =========================================================

// --- Music Scheduler --------------------------------------------------
// Returns everything the Scheduler page needs to render itself: the saved
// playlist palette, the timetable rules, whether the whole thing is turned
// on, and (for a small status readout) whatever switch is currently pending.
app.get('/e/:slug/api/admin/scheduler', (req, res) => {
    const event = req.event;
    res.json({
        enabled: !!event.musicScheduler.enabled,
        playlists: event.musicScheduler.playlists,
        rules: event.musicScheduler.rules,
        timezone: event.musicScheduler.timezone || null,
        activeRuleId: event.schedulerRuntime.activeRuleId,
        pendingSwitchLabel: event.schedulerRuntime.pendingSwitchLabel,
        // The Ambient Visuals media library - not runtime state like the
        // fields above, but the scheduler page needs it up front to render
        // the palette and resolve each ambient block's items to actual
        // files, so it rides along with this same GET rather than a
        // separate round-trip.
        ambientMedia: event.ambientMedia
    });
});

// ---------- Ambient item validation ----------
// Mirrors the whitelist scheduler.html applies when importing a visuals
// file (see VISUALS_FIELDS/importSanitizeItem there), but trusted
// server-side: an ambient rule's "items" ride along on every Save Schedule
// and get rendered straight onto a venue screen, so they're re-checked
// here rather than trusted from the client. Anything that doesn't hold up
// is dropped, same as everywhere else in this handler.
const AMBIENT_ITEM_TYPES = ['photo', 'video', 'queue', 'clock', 'ad', 'customVisual'];
const AMBIENT_LAYER_TYPES = ['text', 'photo', 'video', 'clock', 'queue', 'nowplaying', 'qr', 'countdown', 'shape', 'lyrics'];
const AMBIENT_HEX = /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/;
const AMBIENT_FIELDS = {
    numbers: {
        x: [0, 100], y: [0, 100], width: [1, 100], height: [1, 100], opacity: [0, 100],
        rotation: [-360, 360], fontSize: [4, 400], bgOpacity: [0, 100], maxItems: [1, 10],
        borderRadius: [0, 100], borderWidth: [0, 50], thickness: [1, 100], tintOpacity: [0, 100],
        angle: [0, 360], dimOpacity: [0, 100],
        adjBrightness: [0, 200], adjContrast: [0, 200], adjSaturation: [0, 200], adjBlur: [0, 40],
        shadowBlur: [0, 100], shadowDistance: [0, 60], letterSpacing: [-10, 60], lineHeight: [60, 300]
    },
    bools: ['flipH', 'flipV', 'lockAspect', 'bold', 'italic', 'outline', 'bgEnabled', 'showDate',
            'showSeconds', 'showArtwork', 'tintEnabled', 'dimEnabled', 'lyricsCaps', 'lyricsGlow',
            'shadowEnabled', 'textCaps'],
    colors: ['color', 'outlineColor', 'bgColor', 'borderColor', 'tintColor', 'color1', 'color2', 'dimColor', 'shadowColor'],
    enums: {
        align: ['left', 'center', 'right'],
        fit: ['cover', 'contain'],
        format: ['12h', '24h'],
        shapeType: ['rectangle', 'circle', 'line'],
        fontFamily: ['inherit', 'Khula', 'Poppins', 'Montserrat', 'Oswald', 'Bebas Neue', 'Anton', 'Playfair Display', 'Roboto Slab', 'Pacifico', 'Lobster', 'Space Mono'],
        lyricsLayout: ['single', 'context', 'upnext', 'karaoke'],
        lyricsAnim: ['none', 'fade', 'rise', 'pop']
    },
    strings: { text: 500, title: 60, label: 60 }
};

function pickAmbientFields(src) {
    const out = {};
    for (const [k, [lo, hi]] of Object.entries(AMBIENT_FIELDS.numbers)) {
        if (typeof src[k] === 'number' && Number.isFinite(src[k])) out[k] = Math.max(lo, Math.min(hi, src[k]));
    }
    for (const k of AMBIENT_FIELDS.bools) if (typeof src[k] === 'boolean') out[k] = src[k];
    for (const k of AMBIENT_FIELDS.colors) if (typeof src[k] === 'string' && AMBIENT_HEX.test(src[k])) out[k] = src[k];
    for (const [k, allowed] of Object.entries(AMBIENT_FIELDS.enums)) {
        if (allowed.includes(src[k])) out[k] = src[k];
    }
    for (const [k, max] of Object.entries(AMBIENT_FIELDS.strings)) {
        if (typeof src[k] === 'string') out[k] = src[k].slice(0, max);
    }
    if (typeof src.targetDateTime === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(src.targetDateTime)) {
        out.targetDateTime = src.targetDateTime;
    }
    return out;
}

function sanitizeAmbientBackground(raw, ambientMediaIds) {
    const black = { type: 'color', color: '#000000', fit: 'cover' };
    if (!raw || typeof raw !== 'object') return black;
    const f = pickAmbientFields(raw);
    if (raw.type === 'gradient') {
        return { type: 'gradient', color1: f.color1 || '#1DB954', color2: f.color2 || '#121212', angle: f.angle != null ? f.angle : 135 };
    }
    if ((raw.type === 'photo' || raw.type === 'video') && typeof raw.mediaId === 'string' && ambientMediaIds.has(raw.mediaId)) {
        const bg = { type: raw.type, mediaId: raw.mediaId, fit: f.fit || 'cover' };
        for (const k of ['adjBrightness', 'adjContrast', 'adjSaturation', 'adjBlur']) if (f[k] != null) bg[k] = f[k];
        if (f.dimEnabled) {
            bg.dimEnabled = true;
            bg.dimColor = f.dimColor || '#000000';
            bg.dimOpacity = f.dimOpacity != null ? f.dimOpacity : 40;
        }
        return bg;
    }
    return { type: 'color', color: f.color || '#000000', fit: 'cover' };
}

function sanitizeAmbientLayer(raw, ambientMediaIds) {
    if (!raw || typeof raw !== 'object' || !AMBIENT_LAYER_TYPES.includes(raw.type)) return null;
    const layer = { id: crypto.randomUUID(), type: raw.type, ...pickAmbientFields(raw) };
    for (const [k, d] of [['x', 30], ['y', 40], ['width', 30], ['height', 20], ['opacity', 100], ['rotation', 0]]) {
        if (typeof layer[k] !== 'number') layer[k] = d;
    }
    layer.x = Math.max(0, Math.min(100 - layer.width, layer.x));
    layer.y = Math.max(0, Math.min(100 - layer.height, layer.y));
    if (raw.type === 'photo' || raw.type === 'video') {
        if (typeof raw.mediaId !== 'string' || !ambientMediaIds.has(raw.mediaId)) return null;
        layer.mediaId = raw.mediaId;
    }
    return layer;
}

// How an item comes onto the screen (set from the Transition buttons between
// entries in the scheduler's Visual Sequence). Stored on the item that is
// coming IN. An item without one fades in over 1.2s, as it always has.
const AMBIENT_TRANSITION_TYPES = ['cut', 'fade', 'fadeblack', 'slide'];

// Display options for a photo/video item: fit, focus point, slow zoom, colour adjustments and an
// optional caption. Only values that differ from the defaults are kept.
const AMBIENT_FX_POSITIONS = ['center', 'top', 'bottom', 'left', 'right'];
const AMBIENT_FX_MOTIONS = ['zoomIn', 'zoomOut'];
function sanitizeMediaFx(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    if (raw.fit === 'contain') out.fit = 'contain';
    if (AMBIENT_FX_POSITIONS.includes(raw.position) && raw.position !== 'center') out.position = raw.position;
    if (AMBIENT_FX_MOTIONS.includes(raw.motion)) out.motion = raw.motion;
    for (const [k, lo, hi] of [['brightness', 50, 150], ['contrast', 50, 150], ['saturation', 0, 200]]) {
        if (typeof raw[k] === 'number' && Number.isFinite(raw[k])) {
            const v = Math.round(Math.max(lo, Math.min(hi, raw[k])));
            if (v !== 100) out[k] = v;
        }
    }
    for (const k of ['captionTitle', 'captionSubtitle']) {
        if (typeof raw[k] === 'string' && raw[k].trim()) out[k] = raw[k].trim().slice(0, 80);
    }
    return out;
}

// Validates one item in an ambient block's sequence - the same shape
// scheduler.html keeps in modalAmbientItems. Returns null for anything
// that doesn't hold up (unknown type, deleted/missing media, an empty
// ad or customVisual), same as a dropped rule elsewhere in this file.
function sanitizeAmbientItem(raw, ambientMediaIds) {
    if (!raw || typeof raw !== 'object' || !AMBIENT_ITEM_TYPES.includes(raw.type)) return null;
    const fallbackDur = (raw.type === 'photo' || raw.type === 'video' || raw.type === 'ad') ? 8 : 10;
    const durationSec = Number.isInteger(raw.durationSec) && raw.durationSec >= 1 && raw.durationSec <= 120 ? raw.durationSec : fallbackDur;
    const item = { id: typeof raw.id === 'string' && raw.id ? raw.id : crypto.randomUUID(), type: raw.type, durationSec };
    // Custom name given in the editor (a Custom Visual keeps its name in customLabel below)
    if (raw.type !== 'customVisual' && typeof raw.name === 'string' && raw.name.trim()) item.name = raw.name.trim().slice(0, 60);
    if (raw.transition && typeof raw.transition === 'object' && AMBIENT_TRANSITION_TYPES.includes(raw.transition.type)) {
        const ms = Number(raw.transition.durationMs);
        item.transition = { type: raw.transition.type, durationMs: Number.isFinite(ms) ? Math.max(100, Math.min(5000, Math.round(ms))) : 1200 };
    }

    if (raw.type === 'photo' || raw.type === 'video') {
        if (typeof raw.mediaId !== 'string' || !ambientMediaIds.has(raw.mediaId)) return null;
        item.mediaId = raw.mediaId;
        Object.assign(item, sanitizeMediaFx(raw));
    } else if (raw.type === 'ad') {
        item.adText = typeof raw.adText === 'string' ? raw.adText.trim().slice(0, 200) : '';
        const qr = typeof raw.adQrUrl === 'string' ? raw.adQrUrl.trim().slice(0, 500) : '';
        item.adQrUrl = /^https?:\/\//i.test(qr) ? qr : '';
        if (!item.adText && !item.adQrUrl) return null;
    } else if (raw.type === 'customVisual') {
        item.customLabel = typeof raw.customLabel === 'string' ? raw.customLabel.trim().slice(0, 60) : '';
        item.background = sanitizeAmbientBackground(raw.background, ambientMediaIds);
        item.layers = (Array.isArray(raw.layers) ? raw.layers : [])
            .slice(0, 40)
            .map(l => sanitizeAmbientLayer(l, ambientMediaIds))
            .filter(Boolean);
    }
    return item;
}

// Drops (or cleans up) references to a removed media library file from an
// ambient block's items - used by the ambient-media DELETE route below.
function stripMediaFromAmbientItems(items, mediaId) {
    return (Array.isArray(items) ? items : [])
        .map(it => {
            if (!it || typeof it !== 'object') return null;
            if ((it.type === 'photo' || it.type === 'video') && it.mediaId === mediaId) return null;
            if (it.type === 'customVisual') {
                const bg = it.background;
                const background = (bg && (bg.type === 'photo' || bg.type === 'video') && bg.mediaId === mediaId)
                    ? { type: 'color', color: '#000000', fit: 'cover' }
                    : bg;
                const layers = (Array.isArray(it.layers) ? it.layers : [])
                    .filter(l => !((l.type === 'photo' || l.type === 'video') && l.mediaId === mediaId));
                return { ...it, background, layers };
            }
            return it;
        })
        .filter(Boolean);
}

// Full replace of playlists+rules+enabled, validated here rather than
// trusted from the client - this is the one place a bad time string or a
// junk playlist URI would otherwise get silently saved and then break the
// tick loop later. Anything that doesn't validate is dropped rather than
// rejecting the whole save, so one bad row doesn't block the rest.
app.post('/e/:slug/api/admin/scheduler', (req, res) => {
    const event = req.event;
    const { enabled, playlists, rules, timezone } = req.body || {};

    // Validated by actually trying to construct a formatter with it rather
    // than matching against a fixed list - that list changes over time
    // (IANA zones get added/renamed), and this way anything the runtime's
    // own tz database recognizes is accepted. An invalid/missing value
    // just means the schedule keeps whatever timezone it already had
    // (falling back to server-local time in tickMusicScheduler if it never
    // had one), rather than failing the whole save over it.
    let safeTimezone = event.musicScheduler.timezone || null;
    if (typeof timezone === 'string' && timezone) {
        try {
            new Intl.DateTimeFormat('en-US', { timeZone: timezone });
            safeTimezone = timezone;
        } catch (e) {
            console.error(`[SCHEDULER] (${event.slug}) Rejected invalid timezone "${timezone}":`, e.message);
        }
    }

    const safePlaylists = Array.isArray(playlists) ? playlists.map(p => {
        if (!p || typeof p !== 'object') return null;
        const label = typeof p.label === 'string' ? p.label.trim().slice(0, 60) : '';
        const uriRaw = typeof p.uri === 'string' ? p.uri.trim() : '';
        const id = extractSpotifyPlaylistId(uriRaw);
        if (!label || !id) return null;
        const type = p.type === 'karaoke' ? 'karaoke' : 'crowddj';
        return { id: typeof p.id === 'string' && p.id ? p.id : crypto.randomUUID(), label, uri: uriRaw, type, shuffleOff: p.shuffleOff === true };
    }).filter(Boolean).slice(0, 50) : event.musicScheduler.playlists;

    const validDays = new Set([0, 1, 2, 3, 4, 5, 6]);
    const playlistIds = new Set(safePlaylists.map(p => p.id));
    const ambientMediaIds = new Set((event.ambientMedia || []).map(m => m.id));
    const safeRules = Array.isArray(rules) ? rules.map(r => {
        if (!r || typeof r !== 'object') return null;
        if (parseHHMM(r.start) === null || parseHHMM(r.end) === null) return null;
        const days = Array.isArray(r.days) ? [...new Set(r.days.map(d => parseInt(d, 10)).filter(d => validDays.has(d)))] : [];
        if (days.length === 0) return null;
        const id = typeof r.id === 'string' && r.id ? r.id : crypto.randomUUID();
        // Optional admin-chosen label shown on the block instead of the
        // auto-generated one (playlist label / first ambient filename) -
        // see blockTitleFor in scheduler.html. Blank/whitespace-only names
        // are dropped entirely rather than saved as '', so the fallback
        // title logic there keeps working for unnamed blocks.
        const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 60) : null;

        if (r.laneType === 'ambient') {
            // Preserves the admin's chosen order (that order is exactly the
            // sequence the display side plays back), dropping any item that
            // doesn't hold up - e.g. it points at a file removed from the
            // library after this block was built. See sanitizeAmbientItem.
            const items = Array.isArray(r.items)
                ? r.items.slice(0, 60).map(it => sanitizeAmbientItem(it, ambientMediaIds)).filter(Boolean)
                : [];
            if (items.length === 0) return null; // a block with nothing to show isn't a valid block
            return { id, laneType: 'ambient', days, start: r.start, end: r.end, items, ...(name ? { name } : {}) };
        }

        if (r.laneType === 'musicvideo') {
            // videosInARow/visualsAfter describe the repeating pattern the
            // display should cycle through while this block is active:
            // show a real music video for this many songs in a row, then
            // fall back to Ambient Visuals for that many songs, then
            // repeat. Clamped to sane bounds rather than left unbounded -
            // this only controls a display loop, not anything safety
            // critical, so the bounds are generous.
            const videosInARow = Number.isInteger(r.videosInARow) && r.videosInARow >= 1 && r.videosInARow <= 20
                ? r.videosInARow : 2;
            const visualsAfter = Number.isInteger(r.visualsAfter) && r.visualsAfter >= 0 && r.visualsAfter <= 20
                ? r.visualsAfter : 1;
            return { id, laneType: 'musicvideo', days, start: r.start, end: r.end, videosInARow, visualsAfter, ...(name ? { name } : {}) };
        }

        if (!playlistIds.has(r.playlistId)) return null;
        const volume = Number.isInteger(r.volume) && r.volume >= 0 && r.volume <= 100 ? r.volume : null;
        const requestsAllowed = typeof r.requestsAllowed === 'boolean' ? r.requestsAllowed : null;
        return {
            id,
            playlistId: r.playlistId,
            days,
            start: r.start,
            end: r.end,
            volume,
            requestsAllowed,
            ...(name ? { name } : {})
        };
    }).filter(Boolean).slice(0, 200) : event.musicScheduler.rules;

    // Overlaps are rejected outright rather than silently resolved by
    // first-match-wins - two blocks fighting over the same slot almost
    // always means a dragging mistake, and resolving it silently would
    // just hide that from the admin instead of letting them fix it. Ambient
    // blocks only conflict with other ambient blocks, never with music
    // blocks - see findOverlappingRuleAcrossLanes.
    const conflict = findOverlappingRuleAcrossLanes(safeRules);
    if (conflict) {
        return res.status(400).json({
            error: 'Two scheduled blocks overlap - fix the conflict before saving.',
            conflictingRuleIds: [conflict[0].id, conflict[1].id]
        });
    }

    event.musicScheduler.enabled = !!enabled;
    event.musicScheduler.playlists = safePlaylists;
    event.musicScheduler.rules = safeRules;
    event.musicScheduler.timezone = safeTimezone;
    // Force the next tick to re-evaluate from scratch rather than trusting
    // whatever rule used to be "active" under the old timetable. Also drop
    // any switch that was already queued up under the OLD timetable - the
    // rule (or even the whole schedule) it was queued for may no longer
    // exist, so let the next tick decide fresh instead of letting a stale
    // switch fire on data that's just been replaced.
    event.schedulerRuntime.activeRuleId = null;
    cancelPendingSchedulerSwitch(event);
    events.scheduleSave(event.slug);
    res.json({ success: true, playlists: safePlaylists, rules: safeRules, timezone: safeTimezone });
});

// --- Ambient Visuals media library ---------------------------------------
// The browser uploads the actual file bytes straight to Cloudinary using an
// unsigned upload preset (never touches this server at all - keeps large
// photo/video payloads off a free-tier Node process entirely). Once that
// upload finishes, the browser calls this route with just the resulting
// metadata so it can be attached to the event and reused across blocks.
// This route deliberately never sees or handles file bytes itself.
//
// Only Cloudinary URLs are accepted (not arbitrary URLs) - this metadata
// ends up rendered as <img>/<video> src on whatever eventually displays the
// Ambient Visuals lane, so accepting any URL here would turn this into an
// open way to store/serve arbitrary attacker-hosted content under this
// event. res.cloudinary.com is Cloudinary's own delivery domain.
function isCloudinaryUrl(url) {
    if (typeof url !== 'string') return false;
    try {
        const u = new URL(url);
        return u.protocol === 'https:' && /(^|\.)res\.cloudinary\.com$/.test(u.hostname);
    } catch (e) {
        return false;
    }
}

app.post('/e/:slug/api/admin/ambient-media', (req, res) => {
    const event = req.event;
    const { url, filename, type, curatedId, curatedStamp } = req.body || {};
    if (!isCloudinaryUrl(url)) {
        return res.status(400).json({ error: 'That upload URL is not recognized.' });
    }
    if (type !== 'photo' && type !== 'video') {
        return res.status(400).json({ error: 'Media type must be "photo" or "video".' });
    }
    if (!Array.isArray(event.ambientMedia)) event.ambientMedia = [];
    if (event.ambientMedia.length >= 300) {
        return res.status(400).json({ error: 'This event already has 300 ambient files - delete some before adding more.' });
    }
    const safeFilename = typeof filename === 'string' && filename.trim()
        ? filename.trim().slice(0, 120)
        : (type === 'video' ? 'Untitled video' : 'Untitled photo');
    const item = { id: crypto.randomUUID(), url, filename: safeFilename, type, createdAt: Date.now() };
    // A copy made from a Curated Visual (poster with this event's QR stamped
    // in) remembers where it came from, so picking the same one again reuses
    // it instead of uploading a duplicate. curatedStamp changes when the
    // curated visual or the event's QR link changes, which marks it stale.
    if (typeof curatedId === 'string' && /^[a-f0-9]{12}$/.test(curatedId)) {
        item.curatedId = curatedId;
        item.curatedStamp = typeof curatedStamp === 'string' ? curatedStamp.slice(0, 200) : '';
    }
    event.ambientMedia.push(item);
    events.scheduleSave(event.slug);
    res.json({ success: true, item });
});

// Media this account already uploaded to its other events, so the scheduler can reuse a
// file instead of uploading it again. Files already in this event's own library are left out.
app.get('/e/:slug/api/admin/my-media', async (req, res) => {
    try {
        const event = req.event;
        if (!event.ownerUsername) return res.json({ media: [] });
        const all = await events.getUserAmbientMedia(event.ownerUsername, event.slug);
        const have = new Set((event.ambientMedia || []).map(m => m.url));
        res.json({ media: all.filter(m => !have.has(m.url)).slice(0, 600) });
    } catch (e) {
        res.status(500).json({ error: 'Could not load your uploaded media.' });
    }
});

// Removes a file from the library and strips it out of every block that
// referenced it, rather than leaving a dangling id sitting in a block's items -
// the next schedule save would drop it anyway (see sanitizeAmbientItem in
// POST /api/admin/scheduler), but doing it here too means a block doesn't
// silently lose a file only the next time someone happens to hit Save.
// The asset itself is left alone in Cloudinary (deleting it there requires
// the account's signed API secret, which this server never holds) - it just
// stops being referenced by this event.
app.delete('/e/:slug/api/admin/ambient-media/:mediaId', (req, res) => {
    const event = req.event;
    const { mediaId } = req.params;
    if (!Array.isArray(event.ambientMedia)) event.ambientMedia = [];
    const before = event.ambientMedia.length;
    event.ambientMedia = event.ambientMedia.filter(m => m.id !== mediaId);
    if (event.ambientMedia.length === before) {
        return res.status(404).json({ error: 'That file was not found in this event\'s library.' });
    }
    const rules = event.musicScheduler?.rules || [];
    for (const rule of rules) {
        if (rule.laneType === 'ambient') {
            rule.items = stripMediaFromAmbientItems(rule.items, mediaId);
        }
    }
    // A block that's had every one of its items removed this way is no
    // longer valid (see the "items.length === 0 -> drop the rule" check
    // in POST /api/admin/scheduler) - drop it here too instead of leaving
    // an empty, unreachable block sitting in the timetable until the next
    // save happens to clean it up.
    event.musicScheduler.rules = rules.filter(r => r.laneType !== 'ambient' || (r.items && r.items.length > 0));
    events.scheduleSave(event.slug);
    res.json({ success: true, ambientMedia: event.ambientMedia, rules: event.musicScheduler.rules });
});

// =========================================================
// ADMIN: PLAYBACK CONTROLS
// Play, pause, skip, volume, shuffle, repeat, seek
// =========================================================

// --- DJ transport controls ---
// All of these ride on the same user-modify-playback-state scope already
// granted by the existing "Connect Spotify" flow (see DJ_QUEUE_SCOPES above)
// - no new auth, no new Spotify app review, just routes that were never
// wired up to that scope's other endpoints.
app.post('/e/:slug/api/admin/playback/play', async (req, res) => {
    const result = await spotifyPlayerCommand(req.event, 'PUT', '/play');
    res.status(result.success ? 200 : 400).json(result);
});

app.post('/e/:slug/api/admin/playback/pause', async (req, res) => {
    const result = await spotifyPlayerCommand(req.event, 'PUT', '/pause');
    res.status(result.success ? 200 : 400).json(result);
});

app.post('/e/:slug/api/admin/playback/next', async (req, res) => {
    const result = await spotifyPlayerCommand(req.event, 'POST', '/next');
    res.status(result.success ? 200 : 400).json(result);
});

app.post('/e/:slug/api/admin/playback/previous', async (req, res) => {
    const result = await spotifyPlayerCommand(req.event, 'POST', '/previous');
    res.status(result.success ? 200 : 400).json(result);
});

app.post('/e/:slug/api/admin/playback/volume', async (req, res) => {
    const vol = parseInt(req.body.volumePercent);
    if (!Number.isInteger(vol) || vol < 0 || vol > 100) {
        return res.status(400).json({ error: 'volumePercent must be an integer 0-100.' });
    }
    // live: true = sent continuously while a volume slider is being dragged.
    // Skip the wait + Spotify re-read (that would make fading laggy) and
    // update the cached volume directly instead.
    const live = req.body.live === true;
    const result = await spotifyPlayerCommand(req.event, 'PUT', '/volume', `?volume_percent=${vol}`, { skipSync: live });
    if (live && result.success && req.event.cachedNowPlaying) req.event.cachedNowPlaying.volumePercent = vol;
    res.status(result.success ? 200 : 400).json(result);
});

app.post('/e/:slug/api/admin/playback/shuffle', async (req, res) => {
    if (typeof req.body.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true/false.' });
    const result = await spotifyPlayerCommand(req.event, 'PUT', '/shuffle', `?state=${req.body.enabled}`);
    res.status(result.success ? 200 : 400).json(result);
});

app.post('/e/:slug/api/admin/playback/repeat', async (req, res) => {
    const mode = req.body.mode;
    if (!['track', 'context', 'off'].includes(mode)) return res.status(400).json({ error: 'mode must be track, context, or off.' });
    const result = await spotifyPlayerCommand(req.event, 'PUT', '/repeat', `?state=${mode}`);
    res.status(result.success ? 200 : 400).json(result);
});

// Seeking needs the caller to know roughly where they clicked - client sends
// the target position, we just relay it. Spotify clamps out-of-range values
// itself rather than erroring, so no bounds-checking needed here.
// Manager's "Play next" button: adds the song to Spotify's own queue.
app.post('/e/:slug/api/admin/playback/play-next', async (req, res) => {
    const trackId = req.body && req.body.trackId;
    if (typeof trackId !== 'string' || !/^[A-Za-z0-9]{22}$/.test(trackId)) {
        return res.status(400).json({ success: false, error: 'Invalid track ID.' });
    }
    const queued = req.event.activeQueue.find(t => t.id === trackId);
    if (queued && queued.spotifyAt) return res.status(409).json({ success: false, error: 'That song is already in Spotify’s queue.' });
    const ok = await queueTrackOnSpotify(req.event, trackId);
    if (ok && queued) { queued.spotifyAt = Date.now(); events.scheduleSave(req.event.slug); }
    res.status(ok ? 200 : 400).json(ok ? { success: true } : { success: false, error: 'Spotify would not queue that song.' });
});

// Adds a song to the admin's own "My Cuelistr Tracks" playlist, creating it the first time.
const MY_PLAYLIST_NAME = 'My Cuelistr Tracks';
const myPlaylistLocks = new Map();   // one add at a time per event, so two taps can't create two playlists
app.post('/e/:slug/api/admin/playlist-add', async (req, res) => {
    const trackId = req.body && req.body.trackId;
    if (typeof trackId !== 'string' || !/^[A-Za-z0-9]{22}$/.test(trackId)) return res.status(400).json({ error: 'Invalid track ID.' });
    const slug = req.event.slug;
    const job = (myPlaylistLocks.get(slug) || Promise.resolve()).then(async () => {
        const token = await getDjAccessToken(req.event);
        if (!token) throw new Error('Connect Spotify first.');
        const call = async (url, body) => {
            const r = await fetch(url.startsWith('http') ? url : 'https://api.spotify.com/v1' + url, {
                method: body ? 'POST' : 'GET',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: body ? JSON.stringify(body) : undefined
            });
            if (r.status === 401 || r.status === 403) throw new Error('Press Connect Spotify again to allow playlists.');
            if (!r.ok) throw new Error('Spotify error ' + r.status + '.');
            return r.json();
        };
        let found = null, next = '/me/playlists?limit=50';
        while (next && !found) {
            const page = await call(next);
            found = (page.items || []).find(p => p && p.name === MY_PLAYLIST_NAME);
            next = page.next;
        }
        if (!found) found = await call('/me/playlists', { name: MY_PLAYLIST_NAME, public: false });
        else if (req.body.force !== true) {
            // Already in there? Ask before adding a second copy.
            let items = `/playlists/${found.id}/items?limit=50`;
            while (items) {
                const page = await call(items);
                if ((page.items || []).some(i => { const t = i && (i.item || i.track); return t && (t.id === trackId || (t.linked_from && t.linked_from.id === trackId)); })) return 'duplicate';
                items = page.next;
            }
        }
        await call(`/playlists/${found.id}/items`, { uris: ['spotify:track:' + trackId] });
    });
    myPlaylistLocks.set(slug, job.catch(() => {}));
    try { res.json((await job) === 'duplicate' ? { success: false, duplicate: true } : { success: true }); }
    catch (err) { res.status(400).json({ error: err.message }); }
});

// Extra details for a song's drop-down: length, release date and what the visuals screen has for it.
app.get('/e/:slug/api/admin/track-info', async (req, res) => {
    const id = String(req.query.id || '');
    if (!/^[A-Za-z0-9]{22}$/.test(id)) return res.status(400).json({ error: 'Invalid track ID.' });
    try {
        let token = await getDjAccessToken(req.event).catch(() => null);
        if (!token) { if (!spotifyAccessToken) await getSpotifyToken(); token = spotifyAccessToken; }
        const r = await fetch(`https://api.spotify.com/v1/tracks/${id}`, { headers: { Authorization: `Bearer ${token}` } });
        if (!r.ok) return res.status(502).json({ error: `Spotify error ${r.status}.` });
        const t = await r.json();
        let media = 'Audio only';
        if (!musicVideoDenylist.has(id)) {
            const vcfg = ensureVisualsConfigs(req.event);
            const hit = await videoCatalog.lookup({ trackId: id, isrc: t.external_ids?.isrc, title: t.name, artist: (t.artists || []).map(a => a.name).join(', ') }, catalogLookupOpts(vcfg));
            if (hit.status === 'hit' && (videoRatingAllowed(hit.row, vcfg.maxVideoRating) || musicVideoAllowlist.has(id))) {
                media = { visualizer: 'Visualizer', lyric: 'Lyric video', audio: 'Audio only' }[hit.row.kind] || 'Music video';
            } else if (hit.status === 'miss' && MV_AUTO_MATCH) media = 'Not in catalogue';
        }
        res.json({ durationMs: t.duration_ms || 0, releaseDate: t.album?.release_date || '', media });
    } catch (err) { res.status(502).json({ error: 'Could not load the song details.' }); }
});

app.post('/e/:slug/api/admin/playback/seek', async (req, res) => {
    const positionMs = parseInt(req.body.positionMs);
    if (!Number.isInteger(positionMs) || positionMs < 0) return res.status(400).json({ error: 'positionMs must be a non-negative integer.' });
    const result = await spotifyPlayerCommand(req.event, 'PUT', '/seek', `?position_ms=${positionMs}`);
    res.status(result.success ? 200 : 400).json(result);
});

// Jumps straight to one track from the live "up next" list (the manager page's Play Now button).
//
// A requested song is NOT part of the playlist, and asking Spotify to play it "inside" the
// playlist (context_uri + offset) restarts the playlist from the top. So instead the song goes
// into Spotify's own queue and we skip forward to it: the playlist keeps its place and carries
// on afterwards. Only a song well down the playlist's own up-next list is started by offset,
// which avoids audibly skipping through everything in between.
const PLAY_NOW_MAX_SKIPS = 5;
const jumpingEvents = new Set();   // slugs mid-skip: the sync must not count songs we pass as "played"

app.post('/e/:slug/api/admin/playback/play-track', async (req, res) => {
    const trackId = req.body && req.body.trackId;
    if (typeof trackId !== 'string' || !/^[A-Za-z0-9]{22}$/.test(trackId)) {
        return res.status(400).json({ success: false, error: 'Invalid track ID.' });
    }
    const event = req.event;
    const token = await getDjAccessToken(event);
    if (!token) return res.status(400).json({ success: false, error: 'Admin Spotify account is not connected yet.' });
    if (jumpingEvents.has(event.slug)) return res.status(409).json({ success: false, error: 'Already changing song - try again in a moment.' });

    const auth = { 'Authorization': `Bearer ${token}` };
    const play = body => fetch('https://api.spotify.com/v1/me/player/play', {
        method: 'PUT',
        headers: body ? { ...auth, 'Content-Type': 'application/json' } : auth,
        body: body ? JSON.stringify(body) : undefined
    });
    const ok = r => r.status === 204 || r.status === 200;
    const fail = status => {
        if (status === 404) return res.status(400).json({ success: false, error: 'No active device - open Spotify and play something first.' });
        if (status === 403) return res.status(400).json({ success: false, error: 'Forbidden - this usually means the account is not Spotify Premium.' });
        console.error(`[SPOTIFY PLAYER] (${event.slug}) play-track failed`, status);
        return res.status(400).json({ success: false, error: `Spotify rejected the request (status ${status}).` });
    };
    // How many songs sit ahead of this one in Spotify's up-next: -1 if it isn't there, null if it can't be read.
    let aheadIds = [];   // what Spotify has queued in front of it (these get skipped past)
    const placeInSpotifyQueue = async () => {
        const r = await fetch('https://api.spotify.com/v1/me/player/queue', { headers: auth });
        if (r.status !== 200) return null;
        const data = await r.json();
        const list = data.queue || [];
        const i = list.findIndex(t => t && (t.id === trackId || t.linked_from?.id === trackId));
        aheadIds = list.slice(0, Math.max(0, i)).map(t => t.id);
        return i;
    };
    const done = async () => {
        // The chosen request is playing now, so take it off the waiting list here. Spotify can take a
        // second to report the change, and until then it would look unplayed and be queued again.
        const i = event.activeQueue.findIndex(t => t.id === trackId);
        if (i !== -1) {
            markTrackPlayedByIndex(event, i);   // also stages the following request
            events.scheduleSave(event.slug);
        }
        await sleep(500);
        await syncNowPlayingForEvent(event);
        return res.json({ success: true });
    };

    jumpingEvents.add(event.slug);
    try {
        const stateRes = await fetch('https://api.spotify.com/v1/me/player', { headers: auth });
        const state = stateRes.status === 200 ? await stateRes.json() : null;

        // Nothing loaded in the player, so there is no playlist position to keep.
        if (!state || !state.item) {
            const r = await play({ uris: [trackId].map(id => `spotify:track:${id}`) });
            if (!ok(r)) return fail(r.status);
            jumpingEvents.delete(event.slug);
            return await done();
        }

        const isRequest = event.activeQueue.some(t => t.id === trackId);
        // Requests already sent to Spotify, in the order they went.
        const sentOrder = event.activeQueue.filter(t => t.spotifyAt).sort((a, b) => a.spotifyAt - b.spotifyAt).map(t => t.id);
        const alreadySent = sentOrder.includes(trackId);
        // A request that hasn't been sent yet is added first, even if the same song also
        // appears further down the playlist.
        let ahead = (isRequest && !alreadySent) ? -1 : await placeInSpotifyQueue();

        const ctx = state.context;
        if (!isRequest && ahead >= PLAY_NOW_MAX_SKIPS && ctx && (ctx.type === 'playlist' || ctx.type === 'album')) {
            const r = await play({ context_uri: ctx.uri, offset: { uri: `spotify:track:${trackId}` } });
            if (!ok(r)) return fail(r.status);
            jumpingEvents.delete(event.slug);
            return await done();
        }

        // Already sent: it may just not show in Spotify's up-next yet. Wait rather than add a second copy.
        if (alreadySent) {
            for (let i = 0; i < 3 && ahead === -1; i++) {
                await sleep(500);
                ahead = await placeInSpotifyQueue();
            }
            if (ahead === null || ahead === -1) {
                ahead = sentOrder.indexOf(trackId);
                aheadIds = sentOrder.slice(0, ahead);
            }
        }

        if (ahead === -1 || ahead === null) {
            if (!(await queueTrackOnSpotify(event, trackId))) {
                return res.status(400).json({ success: false, error: 'Spotify would not queue that song. Check it is playing on your device.' });
            }
            ahead = -1;
            for (let i = 0; i < 3 && ahead === -1; i++) {
                await sleep(500);
                ahead = await placeInSpotifyQueue();
            }
            // Up-next couldn't be read: all we know of ahead of it are the requests already sent.
            if (ahead === -1 || ahead === null) { ahead = sentOrder.length; aheadIds = sentOrder; }
        }

        for (let i = 0; i <= ahead; i++) {
            const r = await fetch('https://api.spotify.com/v1/me/player/next', { method: 'POST', headers: auth });
            if (!ok(r)) return fail(r.status);
            await sleep(400);
        }
        if (!state.is_playing) await play();   // was paused: make sure the chosen song starts

        // Requests we skipped past are no longer in Spotify's queue, so send them again.
        for (const id of aheadIds) {
            const passed = event.activeQueue.find(t => t.id === id && id !== trackId);
            if (passed) delete passed.spotifyAt;
            if (event.spotifySkips) delete event.spotifySkips[id];
        }
        jumpingEvents.delete(event.slug);
        await done();
        pushQueueToSpotify(event);
    } catch (err) {
        console.error(`[SPOTIFY PLAYER] (${event.slug}) play-track request failed:`, err.message);
        if (!res.headersSent) res.status(400).json({ success: false, error: 'Request to Spotify failed.' });
    } finally {
        jumpingEvents.delete(event.slug);
    }
});

// =========================================================
// ADMIN: SITE TOGGLES & KIOSK SETTINGS
// Basic/Full mode, content filters, location lock, kiosk
// =========================================================

app.post('/e/:slug/api/admin/listing-visibility', (req, res) => {
    const { visibility } = req.body || {};
    if (visibility !== 'public' && visibility !== 'link') return res.status(400).json({ error: 'visibility must be "public" or "link".' });
    req.event.systemConfigs.listingVisibility = visibility;
    events.scheduleSave(req.event.slug);
    res.json({ success: true, listingVisibility: visibility });
});

app.post('/e/:slug/api/admin/toggle', (req, res) => {
    const { allow } = req.body;
    if (typeof allow === 'boolean') req.event.systemConfigs.requestsAllowed = allow;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/toggle-explicit', (req, res) => {
    const { blockExplicit } = req.body;
    if (typeof blockExplicit === 'boolean') req.event.systemConfigs.explicitBlockActive = blockExplicit;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/toggle-remixes', (req, res) => {
    const { blockRemixes } = req.body;
    if (typeof blockRemixes === 'boolean') req.event.systemConfigs.remixBlockActive = blockRemixes;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/toggle-live-versions', (req, res) => {
    const { blockLive } = req.body;
    if (typeof blockLive === 'boolean') req.event.systemConfigs.liveBlockActive = blockLive;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/toggle-radio-edits', (req, res) => {
    const { radioEditsOnly } = req.body;
    if (typeof radioEditsOnly === 'boolean') req.event.systemConfigs.radioEditsOnly = radioEditsOnly;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/toggle-location-lock', (req, res) => {
    const { enabled } = req.body;
    if (typeof enabled === 'boolean') req.event.systemConfigs.locationLockEnabled = enabled;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

// Lets an admin loosen/tighten the check-in radius per event instead of
// every event being stuck with the hardcoded REQUEST_RADIUS_METERS default.
// Clamped to a sane range - under 10m is unusable given normal GPS drift,
// and over 5km stops meaning anything as a "you're at the venue" check.
app.post('/e/:slug/api/admin/location-radius', (req, res) => {
    const meters = parseInt(req.body.meters, 10);
    if (!Number.isInteger(meters) || meters < 10 || meters > 5000) {
        return res.status(400).json({ error: 'Distance must be between 10 and 5000 meters.' });
    }
    req.event.systemConfigs.locationRadiusMeters = meters;
    events.scheduleSave(req.event.slug);
    res.json({ success: true, locationRadiusMeters: meters });
});

// How long the venue code stays on the venue screen after a guest taps Display Code.
app.post('/e/:slug/api/admin/code-display-seconds', (req, res) => {
    const seconds = parseInt(req.body.seconds, 10);
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > 300) {
        return res.status(400).json({ error: 'Time must be between 5 and 300 seconds.' });
    }
    req.event.systemConfigs.codeDisplaySeconds = seconds;
    events.scheduleSave(req.event.slug);
    res.json({ success: true, codeDisplaySeconds: seconds });
});

app.post('/e/:slug/api/admin/kiosk/toggle', (req, res) => {
    const { allow } = req.body;
    if (typeof allow === 'boolean') req.event.kioskConfigs.requestsAllowed = allow;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/kiosk/toggle-spotify', (req, res) => {
    const { enabled } = req.body;
    if (typeof enabled === 'boolean') req.event.kioskConfigs.spotifyConnectEnabled = enabled;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/kiosk/toggle-display-only', (req, res) => {
    const { enabled } = req.body;
    if (typeof enabled === 'boolean') req.event.kioskConfigs.displayOnlyMode = enabled;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/kiosk/toggle-always-on', (req, res) => {
    const { enabled } = req.body;
    if (typeof enabled === 'boolean') req.event.kioskConfigs.alwaysOn = enabled;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

// =========================================================
// ADMIN: VISUALS SCREEN SETTINGS
// Toggles, custom slide, family mode lists, music-video options
// =========================================================

// ---- Admin -> Settings -> Content toggles ----
function makeVisualsToggleRoute(key) {
    return (req, res) => {
        const { enabled } = req.body || {};
        if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false.' });
        ensureVisualsConfigs(req.event)[key] = enabled;
        events.scheduleSave(req.event.slug);
        res.json({ success: true });
    };
}
app.post('/e/:slug/api/admin/visuals/toggle-mute', makeVisualsToggleRoute('muteVisuals'));
app.post('/e/:slug/api/admin/visuals/toggle-show-queue', makeVisualsToggleRoute('showQueue'));
app.post('/e/:slug/api/admin/visuals/toggle-music-videos', makeVisualsToggleRoute('musicVideosEnabled'));
app.post('/e/:slug/api/admin/visuals/toggle-music-video-subtitles', makeVisualsToggleRoute('musicVideoSubtitlesEnabled'));
// Karaoke Mode: the display goes black and shows full-screen synced lyrics for the current song (see /api/karaoke).
app.post('/e/:slug/api/admin/visuals/toggle-karaoke-mode', makeVisualsToggleRoute('karaokeModeEnabled'));
// Age limit for music videos: the highest rating this event will show ('' = no limit).
app.post('/e/:slug/api/admin/visuals/max-video-rating', (req, res) => {
    const raw = String((req.body || {}).rating == null ? '' : (req.body || {}).rating).trim().toLowerCase().replace(/\+$/, '');
    const rating = raw === 'none' || raw === 'off' || raw === 'any' ? '' : raw;
    if (rating !== '' && !VIDEO_RATINGS.includes(rating)) return res.status(400).json({ error: 'rating must be one of: none, ' + VIDEO_RATINGS.join(', ') });
    ensureVisualsConfigs(req.event).maxVideoRating = rating;
    events.scheduleSave(req.event.slug);
    res.json({ success: true, rating });
});
// Old Family mode switch (older open tabs): ON = G only, OFF = no limit.
app.post('/e/:slug/api/admin/visuals/toggle-family-mode', (req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false.' });
    ensureVisualsConfigs(req.event).maxVideoRating = enabled ? 'g' : '';
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});
app.post('/e/:slug/api/admin/visuals/toggle-prefer-visualizers', makeVisualsToggleRoute('preferVisualizersEnabled'));
app.post('/e/:slug/api/admin/visuals/toggle-show-clock', makeVisualsToggleRoute('showClockEnabled'));
app.post('/e/:slug/api/admin/visuals/toggle-show-venue-code', makeVisualsToggleRoute('showVenueCodeEnabled'));
app.post('/e/:slug/api/admin/visuals/toggle-show-logo', makeVisualsToggleRoute('showLogoEnabled'));
app.post('/e/:slug/api/admin/visuals/toggle-show-custom', makeVisualsToggleRoute('showCustom'));

// ---- Show Custom slide layout ----
// One layer per feature type. Array order is the stacking order (last = on top).
const CUSTOM_SLIDE_TYPES = ['image', 'text', 'cuelistrLogo', 'customLogo', 'qr', 'time'];
function sanitizeCustomSlide(raw) {
    const layers = [];
    const seen = new Set();
    const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v)) ? Math.max(lo, Math.min(hi, v)) : d;
    const hex = c => (typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c)) ? c : '#ffffff';
    for (const l of (raw && Array.isArray(raw.layers) ? raw.layers : [])) {
        if (!l || typeof l !== 'object' || !CUSTOM_SLIDE_TYPES.includes(l.type) || seen.has(l.type)) continue;
        seen.add(l.type);
        const w = num(l.w, 4, 100, 30);
        const h = num(l.h, 4, 100, 20);
        const out = { type: l.type, x: num(l.x, 0, 100 - w, 35), y: num(l.y, 0, 100 - h, 40), w, h };
        if (l.type === 'text') {
            out.text = typeof l.text === 'string' ? l.text.slice(0, 200) : '';
            out.color = hex(l.color);
            out.size = num(l.size, 2, 40, 8);
        } else if (l.type === 'time') {
            out.color = hex(l.color);
        } else if (l.type === 'customLogo' || l.type === 'image') {
            // Cloudinary URLs only, same rule as the ambient media library.
            out.src = isCloudinaryUrl(l.src) ? l.src : '';
        }
        layers.push(out);
    }
    return { layers };
}
app.post('/e/:slug/api/admin/visuals/custom-slide', (req, res) => {
    const vcfg = ensureVisualsConfigs(req.event);
    vcfg.customSlide = sanitizeCustomSlide(req.body);
    events.scheduleSave(req.event.slug);
    res.json({ success: true, customSlide: vcfg.customSlide });
});

// Item 8: family-mode safety lists. Deliberately global (see the comment on
// musicVideoDenylist/musicVideoAllowlist above) - reachable from any event's
// admin panel, same as the rest of /e/:slug/api/admin, but the effect isn't
// scoped to that one event. GET returns both lists so the admin UI can show
// what's already there; the POST/DELETE pairs add or remove a single track.
app.get('/e/:slug/api/admin/visuals/family-lists', (req, res) => {
    res.json({
        denylist: [...musicVideoDenylist],
        allowlist: Object.fromEntries(musicVideoAllowlist)
    });
});

app.post('/e/:slug/api/admin/visuals/family-denylist', (req, res) => {
    const { trackId } = req.body || {};
    if (!trackId || typeof trackId !== 'string') return res.status(400).json({ error: 'trackId is required.' });
    musicVideoDenylist.add(trackId);
    // A track being denylisted always wins over a stale allow entry - remove
    // it there too rather than leaving both lists disagreeing about the same
    // track, which the display route above would otherwise have to arbitrate.
    musicVideoAllowlist.delete(trackId);
    events.scheduleFamilyListsSave(familyListsSnapshot);
    res.json({ success: true, denylist: [...musicVideoDenylist] });
});

app.delete('/e/:slug/api/admin/visuals/family-denylist/:trackId', (req, res) => {
    musicVideoDenylist.delete(req.params.trackId);
    events.scheduleFamilyListsSave(familyListsSnapshot);
    res.json({ success: true, denylist: [...musicVideoDenylist] });
});

// Approving a track for family mode requires the specific {videoId,
// introOffsetMs} that's actually going to play, not just the trackId - a
// human reviewing this is expected to be looking at verifiedMusicVideoCache's
// existing entry for the track (or a candidate they've watched themselves)
// and approving THAT specific video, not just green-lighting the trackId in
// the abstract for whatever the pipeline finds later.
app.post('/e/:slug/api/admin/visuals/family-allowlist', (req, res) => {
    const { trackId, videoId, introOffsetMs } = req.body || {};
    if (!trackId || typeof trackId !== 'string') return res.status(400).json({ error: 'trackId is required.' });
    if (!videoId || typeof videoId !== 'string') return res.status(400).json({ error: 'videoId is required.' });
    if (musicVideoDenylist.has(trackId)) return res.status(400).json({ error: 'This track is denylisted; remove it from the denylist first.' });
    musicVideoAllowlist.set(trackId, {
        videoId,
        introOffsetMs: Number.isFinite(Number(introOffsetMs)) ? Number(introOffsetMs) : 0,
        approvedAt: Date.now()
    });
    events.scheduleFamilyListsSave(familyListsSnapshot);
    res.json({ success: true, allowlist: Object.fromEntries(musicVideoAllowlist) });
});

app.delete('/e/:slug/api/admin/visuals/family-allowlist/:trackId', (req, res) => {
    musicVideoAllowlist.delete(req.params.trackId);
    events.scheduleFamilyListsSave(familyListsSnapshot);
    res.json({ success: true, allowlist: Object.fromEntries(musicVideoAllowlist) });
});

// How far ahead/behind of the raw Spotify position the whole video stream
// targets - see MUSIC_VIDEO_OFFSET_MIN_MS/MAX_MS. Positive moves the video
// earlier (use when the video looks late against the audio); negative
// moves it later.
app.post('/e/:slug/api/admin/visuals/music-video-offset', (req, res) => {
    const { offsetMs } = req.body || {};
    const parsed = Number(offsetMs);
    if (!Number.isFinite(parsed)) return res.status(400).json({ error: 'offsetMs must be a number.' });
    const clamped = Math.max(MUSIC_VIDEO_OFFSET_MIN_MS, Math.min(MUSIC_VIDEO_OFFSET_MAX_MS, Math.round(parsed)));
    ensureVisualsConfigs(req.event).musicVideoOffsetMs = clamped;
    events.scheduleSave(req.event.slug);
    res.json({ success: true, offsetMs: clamped });
});

// Look of the on-screen lyrics (see MUSIC_VIDEO_LYRICS_STYLES).
app.post('/e/:slug/api/admin/visuals/music-video-lyrics-style', (req, res) => {
    const style = String((req.body || {}).style || '').toLowerCase();
    if (!MUSIC_VIDEO_LYRICS_STYLES.includes(style)) return res.status(400).json({ error: 'style must be one of: ' + MUSIC_VIDEO_LYRICS_STYLES.join(', ') });
    ensureVisualsConfigs(req.event).musicVideoLyricsStyle = style;
    events.scheduleSave(req.event.slug);
    res.json({ success: true, style });
});

// How many seconds the song info popup shows at each end of a music video.
app.post('/e/:slug/api/admin/visuals/music-video-info-seconds', (req, res) => {
    const parsed = Number((req.body || {}).seconds);
    if (!Number.isFinite(parsed)) return res.status(400).json({ error: 'seconds must be a number.' });
    const clamped = Math.max(MUSIC_VIDEO_INFO_SECONDS_MIN, Math.min(MUSIC_VIDEO_INFO_SECONDS_MAX, Math.round(parsed)));
    ensureVisualsConfigs(req.event).musicVideoInfoSeconds = clamped;
    events.scheduleSave(req.event.slug);
    res.json({ success: true, seconds: clamped });
});

// Item 6 (manual admin fallback): lets an admin directly correct a cached
// match's introOffsetMs without going through family mode - covers the rare
// case where verification never found a usable reference audio (an obscure
// track, or one with no plain-audio upload to compare against) and the
// video is stuck at a zero offset that's visibly wrong once you can
// actually see it playing. Requires videoId as well as trackId, not just
// trackId - guards against a race where the cached match changed (a
// re-search found a different video) between when the admin looked at the
// screen and when they clicked Save. Marking it WITHOUT `guessed: true`
// (see the shape below) is what keeps mvMaybeUpgradeGuess from silently
// clobbering a human's correction with a background "improved" guess later.
app.post('/e/:slug/api/admin/visuals/manual-offset', (req, res) => {
    const { trackId, videoId, introOffsetMs } = req.body || {};
    if (!trackId || typeof trackId !== 'string') return res.status(400).json({ error: 'trackId is required.' });
    if (!videoId || typeof videoId !== 'string') return res.status(400).json({ error: 'videoId is required.' });
    const parsed = Number(introOffsetMs);
    if (!Number.isFinite(parsed)) return res.status(400).json({ error: 'introOffsetMs must be a number.' });
    const clamped = Math.max(MUSIC_VIDEO_OFFSET_MIN_MS, Math.min(MUSIC_VIDEO_OFFSET_MAX_MS, Math.round(parsed)));
    const current = verifiedMusicVideoCache.get(trackId);
    if (!current || !current.videoId) return res.status(400).json({ error: 'This track has no cached video match to adjust yet.' });
    if (current.videoId !== videoId) return res.status(409).json({ error: 'The cached match for this track changed since you loaded this page - refresh and try again.' });
    verifiedMusicVideoCache.set(trackId, { videoId: current.videoId, introOffsetMs: clamped, confidence: current.confidence, verified: true, manualOverride: true });
    events.scheduleMusicVideoCacheSave(musicVideoCacheSnapshot);
    res.json({ success: true, introOffsetMs: clamped });
});

// Step-by-step diagnosis of the music-video pipeline for the song playing
// right now. Needs the admin password header, e.g.:
//   curl -H "x-admin-password: YOURPASSWORD" "https://HOST/e/SLUG/api/admin/visuals/music-video-debug?run=1"
// Without ?run=1 it only reports state (instant). With ?run=1 it actually runs
// the pipeline (YouTube lookup, ytdl probe, audio download, frame check,
// correlation) and reports exactly which step fails - can take up to a minute.
app.get('/e/:slug/api/admin/visuals/music-video-debug', async (req, res) => {
    const event = req.event;
    const vcfg = ensureVisualsConfigs(event);
    const np = event.cachedNowPlaying || {};
    const runtime = ensureMusicVideoRuntime(event);
    let nulls = 0, matches = 0;
    for (const v of verifiedMusicVideoCache.values()) { if (v === null) nulls++; else matches++; }
    const out = {
        env: { youtubeApiKeySet: !!YOUTUBE_API_KEY, ffmpegPath: ffmpegPath || null, quotaUsedToday: youtubeQuotaUsedToday, quotaBudget: YOUTUBE_DAILY_QUOTA_BUDGET },
        gates: { musicVideosEnabled: vcfg.musicVideosEnabled, muteVisuals: vcfg.muteVisuals, muteAll: vcfg.muteAll, showQueue: vcfg.showQueue, maxVideoRating: ratingLimitLabel(vcfg), schedulerEnabled: !!event.musicScheduler?.enabled },
        nowPlaying: { trackId: np.trackId || null, title: np.title || null, artist: np.artist || null, durationMs: np.durationMs || null, isPlaying: !!np.isPlaying },
        cache: {
            verifiedMatches: matches, verifiedNoMatch: nulls,
            thisTrack: np.trackId ? (verifiedMusicVideoCache.has(np.trackId) ? verifiedMusicVideoCache.get(np.trackId) : 'not verified yet') : null,
            denylisted: np.trackId ? musicVideoDenylist.has(np.trackId) : null,
limitAllowlisted: np.trackId ? musicVideoAllowlist.has(np.trackId) : null,
            retryState: np.trackId ? (verificationRetryState.get(np.trackId) || null) : null,
            inFlight: np.trackId ? verificationInFlight.has(np.trackId) : null,
            eventRuntimeCache: runtime.cache
        },
        verificationQueue: { active: mvVerificationActiveCount, waiting: mvVerificationQueue.length, inFlightTotal: verificationInFlight.size }
    };
    try {
        out.catalog = {
            autoMatchEnabled: MV_AUTO_MATCH,
            ...(await videoCatalog.stats()),
            thisTrack: np.trackId ? await videoCatalog.lookup({ trackId: np.trackId, isrc: np.isrc, title: np.title, artist: np.artist }, catalogLookupOpts(vcfg)) : null
        };
    } catch (e) {
        out.catalog = { autoMatchEnabled: MV_AUTO_MATCH, error: e.message };
    }
    if (req.query.run !== '1') return res.json(out);
    if (!np.trackId || !np.title || !np.artist || !np.durationMs) { out.run = [{ step: 'abort', why: 'no complete now-playing info to test with' }]; return res.json(out); }

    const steps = [];
    out.run = steps;
    try {
        const artistNames = np.artist.split(',').map(x => x.trim()).filter(Boolean);
        const failuresBefore = youtubeFailureCount;
        const candidates = await youtubeFindCandidates(artistNames, `${artistNames.join(' ')} ${np.title} official music video`, np.title, np.durationMs);
        steps.push({ step: '1_youtube_candidates', count: candidates.length, youtubeFailuresDuringLookup: youtubeFailureCount - failuresBefore,
            sample: candidates.slice(0, 8).map(v => ({ title: v.title, channel: v.channelTitle, durationMs: v.durationMs, id: v.videoId })) });

        const core = normalizeForMatch(coreSongTitle(np.title));
        const f1 = candidates.filter(v => !titleLooksDisqualified(v.title));
        const f2 = f1.filter(v => channelMatchesAnyArtist(v.channelTitle, artistNames));
        const f3 = f2.filter(v => normalizeForMatch(v.title).includes(core));
        const f4 = f3.filter(v => typeof v.durationMs === 'number' && Math.abs(v.durationMs - np.durationMs) <= MUSIC_VIDEO_MAX_DURATION_DIFF_MS);
        steps.push({ step: '2_filters', songCore: core, songDurationMs: np.durationMs, start: candidates.length,
            afterNotLiveLyricAudioTitle: f1.length, afterChannelIsTheArtist: f2.length, afterTitleContainsSong: f3.length, afterDurationWithin60s: f4.length });

        const probeId = (f4[0] || candidates[0] || {}).videoId;
        if (!probeId) { steps.push({ step: 'stop', why: 'no candidate to test further' }); return res.json(out); }

        try {
            const t0 = Date.now();
            const info = await ytdl.getInfo(`https://www.youtube.com/watch?v=${probeId}`, ytdlOpts);
            steps.push({ step: '3_ytdl_getInfo', ok: true, ms: Date.now() - t0, formats: (info.formats || []).length });
        } catch (e) {
            steps.push({ step: '3_ytdl_getInfo', ok: false, error: e.message, hint: 'ytdl cannot read YouTube from this server (bot-check / outdated library). Every audio + frame check depends on this.' });
            return res.json(out);
        }

        const t1 = Date.now();
        const ref = await getReferenceAudioEnvelope(np.trackId, artistNames, np.title, np.durationMs);
        steps.push({ step: '4_reference_audio', ok: !!ref, points: ref ? ref.length : 0, ms: Date.now() - t1,
            hint: ref ? undefined : 'no reference upload found (artist "audio" upload within 4s of song length) or its download failed - videos cannot be verified without it' });
        if (!ref) return res.json(out);

        const perCandidate = [];
        for (const c of f4.slice(0, 3)) {
            const row = { id: c.videoId, title: c.title };
            const env = await extractAudioEnvelope(c.videoId, MUSIC_VIDEO_AUDIO_WINDOW_SEC);
            row.audioDownloaded = !!env;
            const fv = await computeFrameVerification(c.videoId, c.durationMs);
            row.frames = { failed: !!fv.failed, motionScore: fv.motionScore, minRequired: MUSIC_VIDEO_MOTION_MIN_AVG_DIFF, moderationFlagged: fv.moderationFlagged };
            if (env) {
                const { videoLeadMs, confidence } = crossCorrelateEnvelopes(ref, env, MUSIC_VIDEO_MAX_OFFSET_SEARCH_SEC);
                row.audioMatch = { confidence: Math.round(confidence * 1000) / 1000, needed: MUSIC_VIDEO_MATCH_ACCEPT_CONFIDENCE, videoLeadMs };
            }
            perCandidate.push(row);
        }
        steps.push({ step: '5_candidates_checked', results: perCandidate });
    } catch (e) {
        steps.push({ step: 'error', error: e.message });
    }
    res.json(out);
});

// Clears music-video verification state so tracks get re-verified. By default
// only cached "no match" entries are dropped (matches are kept); send
// {"all": true} to drop matches too. Also clears the in-memory caches that can
// hold a stale failure (reference audio, frame checks, artist lookups) and
// the retry backoff, and makes this event's current song re-check right away.
app.post('/e/:slug/api/admin/visuals/music-video-cache/clear', (req, res) => {
    const all = !!(req.body && req.body.all === true);
    let removed = 0;
    for (const [trackId, result] of [...verifiedMusicVideoCache.entries()]) {
        if (all || result === null) { verifiedMusicVideoCache.delete(trackId); removed++; }
    }
    referenceAudioEnvelopeCache.clear();
    frameVerificationCache.clear();
    artistUploadsListCache.clear();
    for (const [k, v] of [...artistChannelCache.entries()]) { if (v === null) artistChannelCache.delete(k); }
    verificationRetryState.clear();
    const runtime = ensureMusicVideoRuntime(req.event);
    runtime.cache = { trackId: runtime.cache && runtime.cache.trackId || null, searchedTrackId: null, matched: false, videoId: null, introOffsetMs: 0 };
    events.scheduleMusicVideoCacheSave(musicVideoCacheSnapshot);
    res.json({ success: true, removed, remaining: verifiedMusicVideoCache.size });
});

// Mute All = Mute Visuals + set Spotify's volume to 0%. The song keeps playing
// (it is NOT paused), so the music is just silent and the track stays in time.
// Switching it back off puts the volume back to what it was before. The old
// volume is remembered in muteAllPrevVolume while pausedByMuteAll is true (that
// flag now means "Mute All is the thing that turned the volume down").
app.post('/e/:slug/api/admin/visuals/toggle-mute-all', async (req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false.' });
    const event = req.event;
    const v = ensureVisualsConfigs(event);
    const wasOn = v.muteAll;
    v.muteAll = enabled;
    let playbackOk = null;
    try {
        if (enabled && !wasOn) {
            // Read the current volume so it can be restored later. Use the cache,
            // and fall back to a fresh read if the cache doesn't know it yet.
            let prev = event.cachedNowPlaying && event.cachedNowPlaying.volumePercent;
            if (typeof prev !== 'number') {
                await syncNowPlayingForEvent(event);
                prev = event.cachedNowPlaying && event.cachedNowPlaying.volumePercent;
            }
            const result = await spotifyPlayerCommand(event, 'PUT', '/volume', '?volume_percent=0', { skipSync: true });
            playbackOk = !!(result && result.success);
            if (playbackOk) {
                v.pausedByMuteAll = true;
                v.muteAllPrevVolume = (typeof prev === 'number' && prev > 0) ? prev : null;
                if (event.cachedNowPlaying) event.cachedNowPlaying.volumePercent = 0;
            } else {
                v.pausedByMuteAll = false;
                v.muteAllPrevVolume = null;
            }
        } else if (!enabled && wasOn) {
            if (v.pausedByMuteAll) {
                if (typeof v.muteAllPrevVolume === 'number') {
                    // Only put the volume back if it is still at 0 - if the DJ already
                    // turned it up themselves while muted, leave their choice alone.
                    const cur = event.cachedNowPlaying && event.cachedNowPlaying.volumePercent;
                    if (cur === 0 || typeof cur !== 'number') {
                        const result = await spotifyPlayerCommand(event, 'PUT', '/volume', `?volume_percent=${v.muteAllPrevVolume}`, { skipSync: true });
                        playbackOk = !!(result && result.success);
                        if (playbackOk && event.cachedNowPlaying) event.cachedNowPlaying.volumePercent = v.muteAllPrevVolume;
                    } else {
                        playbackOk = true;
                    }
                } else if (typeof v.muteAllPrevVolume !== 'number' && v.muteAllPrevVolume === undefined) {
                    // Saved by the old version of Mute All, which paused playback
                    // instead of lowering the volume - resume it, as that version did.
                    const result = await spotifyPlayerCommand(event, 'PUT', '/play');
                    playbackOk = !!(result && result.success);
                } else {
                    // Volume was already 0 (or unknown) before muting - nothing to restore.
                    playbackOk = true;
                }
            }
            v.pausedByMuteAll = false;
            v.muteAllPrevVolume = null;
        }
    } catch (err) {
        console.error('[VISUALS] Mute All playback command failed:', err.message);
        playbackOk = false;
    }
    events.scheduleSave(event.slug);
    res.json({ success: true, playbackOk });
});

app.post('/e/:slug/api/admin/kiosk/config', (req, res) => {
    const { maxCredits, countdownLength } = req.body;
    const kc = req.event.kioskConfigs;
    if (maxCredits !== undefined) kc.maxCredits = parseInt(maxCredits) || kc.maxCredits;
    if (countdownLength !== undefined) kc.countdownLength = parseInt(countdownLength) || kc.countdownLength;
    events.scheduleSave(req.event.slug);
    res.json({ success: true });
});

// =========================================================
// ADMIN: BLOCKLISTS
// =========================================================

// Blocks a specific guest (by voterId, from a row in the admin Stats
// "Recent Requests" list) from requesting or voting for the rest of this
// event. `label` is just the name they were requesting under at the time -
// stored purely so the "Blocked Guests" list in admin.html is legible,
// never used for matching.
app.post('/e/:slug/api/admin/block-voter', (req, res) => {
    const event = req.event;
    const { voterId, label } = req.body;
    if (typeof voterId !== 'string' || !voterId) return res.status(400).json({ error: 'Missing voterId.' });
    event.blockedVoters[voterId] = {
        label: typeof label === 'string' && label.trim() ? label.trim().slice(0, 30) : 'Guest',
        blockedAt: Date.now()
    };
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/unblock-voter', (req, res) => {
    const event = req.event;
    const { voterId } = req.body;
    if (typeof voterId === 'string') delete event.blockedVoters[voterId];
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

// --- Blocked tab: artists, tracks, genres ---
// Same shape as block-voter/unblock-voter above - store just enough (name,
// timestamp) to render the "Currently Blocked" list without a Spotify
// round-trip, and let isArtistBlocked/isTrackBlocked do the real work at
// search and request time.
app.post('/e/:slug/api/admin/block-artist', async (req, res) => {
    const event = req.event;
    let { artistId, name } = req.body;
    // The queue only knows the song, so look its main artist up.
    if (!artistId && /^[A-Za-z0-9]{22}$/.test(req.body.trackId || '')) {
        try {
            const token = await getDjAccessToken(event);
            const r = await fetch(`https://api.spotify.com/v1/tracks/${req.body.trackId}`, { headers: { Authorization: `Bearer ${token}` } });
            const artist = r.ok ? ((await r.json()).artists || [])[0] : null;
            if (artist) { artistId = artist.id; name = artist.name; }
        } catch (err) { /* reported below */ }
    }
    if (typeof artistId !== 'string' || !artistId) return res.status(400).json({ error: 'Missing artistId.' });
    if (!event.blockedArtists) event.blockedArtists = {};
    event.blockedArtists[artistId] = {
        name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : 'Unknown Artist',
        blockedAt: Date.now()
    };
    events.scheduleSave(event.slug);
    res.json({ success: true, name: event.blockedArtists[artistId].name });
});

app.post('/e/:slug/api/admin/unblock-artist', (req, res) => {
    const event = req.event;
    const { artistId } = req.body;
    if (typeof artistId === 'string' && event.blockedArtists) delete event.blockedArtists[artistId];
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/block-track', (req, res) => {
    const event = req.event;
    const { trackId, name, artist } = req.body;
    if (typeof trackId !== 'string' || !trackId) return res.status(400).json({ error: 'Missing trackId.' });
    if (!event.blockedTracks) event.blockedTracks = {};
    event.blockedTracks[trackId] = {
        name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 120) : 'Unknown Track',
        artist: typeof artist === 'string' ? artist.trim().slice(0, 120) : '',
        blockedAt: Date.now()
    };
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/unblock-track', (req, res) => {
    const event = req.event;
    const { trackId } = req.body;
    if (typeof trackId === 'string' && event.blockedTracks) delete event.blockedTracks[trackId];
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

// Genre blocking reuses the exact same systemConfigs.genreFilter array the
// Settings tab's filter chips already read/write (see /admin/config above) -
// these just add/remove one key at a time instead of replacing the whole
// array, so the Blocked tab and Settings tab never fight over it.
app.post('/e/:slug/api/admin/block-genre', (req, res) => {
    const event = req.event;
    const { genreKey } = req.body;
    if (typeof genreKey !== 'string' || !Object.prototype.hasOwnProperty.call(GENRE_CATEGORIES, genreKey)) {
        return res.status(400).json({ error: 'Unknown genre.' });
    }
    if (!Array.isArray(event.systemConfigs.genreFilter)) event.systemConfigs.genreFilter = [];
    if (!event.systemConfigs.genreFilter.includes(genreKey)) event.systemConfigs.genreFilter.push(genreKey);
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

app.post('/e/:slug/api/admin/unblock-genre', (req, res) => {
    const event = req.event;
    const { genreKey } = req.body;
    if (typeof genreKey === 'string') {
        event.systemConfigs.genreFilter = (event.systemConfigs.genreFilter || []).filter(k => k !== genreKey);
    }
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

// Combined search for the Blocked tab: one query hits Spotify for both
// tracks and artists (type=track,artist in a single call) and checks the
// query against the curated genre categories locally - no separate genre
// search exists on Spotify's side, and this is a small fixed list anyway.
// Each result carries `blocked` so the UI shows the right button state
// without a second round-trip.
app.get('/e/:slug/api/admin/blocklist-search', async (req, res) => {
    const event = req.event;
    const query = req.query.q;
    if (!query) return res.json({ tracks: [], artists: [], genres: [] });
    if (!spotifyAccessToken) await getSpotifyToken();
    try {
        const searchRes = await fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track,artist&limit=8`, {
            headers: { 'Authorization': `Bearer ${spotifyAccessToken}` }
        });
        if (!searchRes.ok) return res.status(502).json({ error: 'Spotify search temporarily unavailable.' });
        const data = await searchRes.json();

        const tracks = (data.tracks?.items || []).map(t => ({
            id: t.id,
            name: t.name,
            artist: (t.artists || []).map(a => a.name).join(', '),
            artwork: t.album?.images?.[0]?.url || 'https://picsum.photos/48',
            year: parseInt((t.album?.release_date || '').slice(0, 4), 10) || null,
            blocked: isTrackBlocked(event, t.id)
        }));

        const artists = (data.artists?.items || []).map(a => ({
            id: a.id,
            name: a.name,
            image: a.images?.[a.images.length - 1]?.url || null,
            blocked: isArtistBlocked(event, a.id)
        }));

        const q = query.trim().toLowerCase();
        const genres = Object.keys(GENRE_CATEGORIES)
            .filter(key => key.includes(q) || GENRE_LABELS[key].toLowerCase().includes(q))
            .map(key => ({
                key,
                label: GENRE_LABELS[key],
                blocked: (event.systemConfigs.genreFilter || []).includes(key)
            }));

        res.json({ tracks, artists, genres });
    } catch (err) {
        console.error('[BLOCKLIST SEARCH] Failed:', err.message);
        res.status(500).json({ error: 'Search unavailable' });
    }
});

// =========================================================
// ADMIN: SEARCH, ADD TRACK & QUEUE ACTIONS
// =========================================================

// Admin-only search, used by the "Add a Song" panel in the Live Queue tab.
// Deliberately much simpler than the public /api/search: one page of 10
// results, no explicit/radio-edit/decade/genre/cooldown filtering - those
// rules are for guests, not for the DJ manually placing a track.
app.get('/e/:slug/api/admin/search', async (req, res) => {
    const query = req.query.q;
    if (!query) return res.json({ tracks: [] });
    if (!spotifyAccessToken) await getSpotifyToken();
    try {
        const searchRes = await fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=10`, {
            headers: { 'Authorization': `Bearer ${spotifyAccessToken}` }
        });
        if (!searchRes.ok) return res.status(502).json({ error: 'Spotify search temporarily unavailable.' });
        const data = await searchRes.json();
        const tracks = (data.tracks?.items || []).map(track => ({
            id: track.id,
            name: track.name,
            artist: (track.artists || []).map(a => a.name).join(', '),
            artwork: track.album?.images?.[0]?.url || 'https://picsum.photos/48',
            year: parseInt((track.album?.release_date || '').slice(0, 4), 10) || null,
            explicit: track.explicit || false,
            duration: formatDuration(track.duration_ms)
        }));
        res.json({ tracks });
    } catch (err) {
        console.error('[ADMIN SEARCH] Failed:', err.message);
        res.status(500).json({ error: 'Search feature unavailable' });
    }
});

// Manually drops a track straight into the live queue, bypassing every
// guest-side gate (credits, cooldown, queue cap, filters, geofence) - this
// is the DJ overriding, not a guest requesting. `label` becomes the
// "requested by" name shown on the card (defaults to "DJ Added").
// The one implementation of "a DJ drops a track straight into the live queue".
// Used by the admin page's Add a Song box AND the master video catalog's
// Add to Queue button, so both behave exactly like a guest request that skipped
// the gates. Returns { ok: true, track } or { ok: false, status, error }.
async function addTrackToEventQueue(event, trackId, labelRaw) {
    if (!trackId || !/^[A-Za-z0-9]{22}$/.test(trackId)) {
        return { ok: false, status: 400, error: 'Invalid track ID.' };
    }
    if (!spotifyAccessToken) await getSpotifyToken();
    let t;
    try {
        const lookupRes = await fetch(`https://api.spotify.com/v1/tracks/${encodeURIComponent(trackId)}`, {
            headers: { 'Authorization': `Bearer ${spotifyAccessToken}` }
        });
        if (!lookupRes.ok) return { ok: false, status: 400, error: 'Track not found on Spotify.' };
        t = await lookupRes.json();
        if (!t || !t.id) return { ok: false, status: 400, error: 'Track not found on Spotify.' };
    } catch (err) {
        return { ok: false, status: 500, error: 'Could not verify track with Spotify.' };
    }

    const verifiedTrack = {
        id: t.id,
        name: t.name,
        artist: (t.artists || []).map(a => a.name).join(', ') || 'Unknown Artist',
        artwork: t.album?.images?.[0]?.url || 'https://picsum.photos/48',
        explicit: t.explicit || false,
        duration: formatDuration(t.duration_ms || 0),
        durationMs: t.duration_ms || 0, // raw ms, for the music-video eager verification trigger below
        year: parseInt((t.album?.release_date || '').slice(0, 4), 10) || null
    };
    const requesterName = (typeof labelRaw === 'string' && labelRaw.trim() !== '') ? labelRaw.trim().slice(0, 30) : 'DJ Added';

    const existingTrack = event.activeQueue.find(tr => tr.id === verifiedTrack.id);
    if (existingTrack) {
        if (!existingTrack.requesters) existingTrack.requesters = [];
        existingTrack.requesters.push(requesterName);
    } else {
        event.activeQueue.push({
            id: verifiedTrack.id,
            title: verifiedTrack.name,
            artist: verifiedTrack.artist,
            artwork: verifiedTrack.artwork,
            explicit: verifiedTrack.explicit,
            year: verifiedTrack.year || null,
            duration: verifiedTrack.duration,
            upvoters: [],
            downvoters: [],
            requesters: [requesterName],
            order: nextQueueOrder(event)
        });
        pushQueueToSpotify(event);
    }

    // Item 1: same eager verification trigger as the guest-request route -
    // a DJ-added track is just as much "known to be coming up" as a guest
    // request is.
    triggerMusicVideoVerification(verifiedTrack.id, verifiedTrack.artist, verifiedTrack.name, verifiedTrack.durationMs);

    event.requestLog.push({
        trackId: verifiedTrack.id,
        title: verifiedTrack.name,
        artist: verifiedTrack.artist,
        artwork: verifiedTrack.artwork,
        explicit: verifiedTrack.explicit,
        voterId: 'admin-added',
        username: requesterName,
        status: 'queued',
        requestedAt: Date.now()
    });
    if (event.requestLog.length > 2000) event.requestLog = event.requestLog.slice(-2000);

    events.scheduleSave(event.slug);
    return { ok: true, track: { id: verifiedTrack.id, title: verifiedTrack.name, artist: verifiedTrack.artist } };
}

app.post('/e/:slug/api/admin/add-track', async (req, res) => {
    const { trackId, label } = req.body;
    const result = await addTrackToEventQueue(req.event, trackId, label);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ success: true });
});

// Exports this event's "rules" (credit/countdown/filter/kiosk settings) as a
// small JSON blob for the "Duplicate as Template" button on admin.html.
// Deliberately excludes eventName, venue, password, queue/history/stats,
// and anything Spotify - a template is just the settings, not a clone.
app.get('/e/:slug/api/admin/export-template', (req, res) => {
    const sc = req.event.systemConfigs;
    const kc = req.event.kioskConfigs;
    res.json({
        systemConfigs: {
            maxCredits: sc.maxCredits,
            countdownLength: sc.countdownLength,
            explicitBlockActive: sc.explicitBlockActive,
            radioEditsOnly: sc.radioEditsOnly,
            queueCapEnabled: sc.queueCapEnabled,
            maxQueueLength: sc.maxQueueLength,
            genreFilter: sc.genreFilter || [],
            decadeFilter: sc.decadeFilter || [],
            guestSpotifyConnectEnabled: sc.guestSpotifyConnectEnabled,
            spotifyAutoQueueEnabled: sc.spotifyAutoQueueEnabled
        },
        kioskConfigs: {
            maxCredits: kc.maxCredits,
            countdownLength: kc.countdownLength,
            spotifyConnectEnabled: kc.spotifyConnectEnabled,
            displayOnlyMode: kc.displayOnlyMode,
            alwaysOn: !!kc.alwaysOn
        }
    });
});

app.post('/e/:slug/api/admin/action', (req, res) => {
    const event = req.event;
    const { id, action } = req.body;
    if (action === 'clearQueue') {
        event.activeQueue.forEach(t => { skipWhenItPlays(event, t); markRequestLogStatus(event, t.id, 'removed'); });
        event.activeQueue = [];
        events.scheduleSave(event.slug);
        return res.json({ success: true });
    }
    if (action === 'clearHistory') {
        event.playedHistory = [];
        events.scheduleSave(event.slug);
        return res.json({ success: true });
    }
    if (action === 'resetSettings') {
        // Danger Zone -> Reset all settings. Puts every setting back to what a brand new event
        // starts with (taken from the same blankEventState used at creation, so the two can't drift).
        // KEPT: the event name, Site Mode (it can be a plan limit, not a preference), the "what's
        // playing now" readout, and everything that isn't a setting - venue name/pin, passwords,
        // Spotify login, queue, played history, request log, blocked guests/artists/songs,
        // the Music Scheduler's playlists + timetable, uploaded visuals, and the live Mute/Show Queue
        // screen overrides.
        const fresh = events.blankEventState(event.slug, event.systemConfigs.eventName, null, null);
        const keep = {
            eventName: event.systemConfigs.eventName,
            siteMode: event.systemConfigs.siteMode,
            listingVisibility: event.systemConfigs.listingVisibility,
            lastSwitchedPlaylist: event.systemConfigs.lastSwitchedPlaylist
        };
        event.systemConfigs = { ...fresh.systemConfigs, ...keep };
        event.kioskConfigs = fresh.kioskConfigs;
        const vcfg = ensureVisualsConfigs(event);
        vcfg.musicVideosEnabled = false;
        vcfg.musicVideoSubtitlesEnabled = false;
        vcfg.karaokeModeEnabled = false;
        vcfg.maxVideoRating = '';
        vcfg.preferVisualizersEnabled = false;
        vcfg.showClockEnabled = false;
        vcfg.showVenueCodeEnabled = false;
        vcfg.showLogoEnabled = false;
        vcfg.musicVideoOffsetMs = MUSIC_VIDEO_OFFSET_DEFAULT_MS;
        vcfg.musicVideoInfoSeconds = MUSIC_VIDEO_INFO_SECONDS_DEFAULT;
        vcfg.musicVideoLyricsStyle = MUSIC_VIDEO_LYRICS_STYLE_DEFAULT;
        events.scheduleSave(event.slug);
        return res.json({ success: true });
    }

    const trackIndex = event.activeQueue.findIndex(t => t.id === id);
    if (trackIndex !== -1) {
        if (action === 'played') {
            markTrackPlayedByIndex(event, trackIndex);
        } else if (action === 'remove') {
            const [track] = event.activeQueue.splice(trackIndex, 1);
            skipWhenItPlays(event, track);
            markRequestLogStatus(event, track.id, 'removed');
            logDepartedTrack(event, track, 'dropped');
        }
    }
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

// Replaces the old "Top" button's fake-upvote trick with a real manual
// position - the DJ drags a track in the Live Queue (via the handle icon)
// and the admin UI sends the queue's new full id order here every time a
// drag settles. Re-assigning `order` (1, 2, 3...) for every id in the given
// list, in the order given, rather than trying to compute a single track's
// new index - simplest way to stay correct even if two admins are looking
// at slightly different snapshots, and it self-heals if any ids are
// missing/stale (they're just ignored).
app.post('/e/:slug/api/admin/reorder', (req, res) => {
    const event = req.event;
    const { orderedIds } = req.body;
    if (!Array.isArray(orderedIds)) return res.status(400).json({ error: 'orderedIds must be an array.' });
    let position = 1;
    orderedIds.forEach(id => {
        const track = event.activeQueue.find(t => t.id === id);
        if (track) track.order = position++;
    });
    events.scheduleSave(event.slug);
    res.json({ success: true });
});

// --- Auto-sync + now-playing cache (per event) ---
// Two jobs share this one poll per event so we're not hitting Spotify twice a tick:
//   1. Remove a request from the local queue the moment Spotify actually starts
//      playing it, so the DJ doesn't have to manually click "Played" for every
//      guest request.
//   2. Cache the current track/progress so the "Now Playing" bar on all three
//      pages can poll a cheap local endpoint instead of every browser hitting
//      Spotify's API directly every few seconds.
const spotifyErrLoggedAt = new Map();
const spotifyQueueErrLoggedAt = new Map();

// =========================================================
// NOW-PLAYING SYNC
// Keeps the queue in step with what Spotify is playing
// =========================================================

const spotifyAccountCache = new Map(); // slug -> { name, at } (which Spotify account the event is linked to)
async function syncNowPlayingForEvent(event) {
    if (jumpingEvents.has(event.slug)) return;   // Play now is skipping to a song; it syncs when it arrives
    const token = await getDjAccessToken(event);
    if (!token) {
        // Spotify itself is unreachable/disconnected (token refresh failed,
        // Spotify's own API is down, etc.) - this is the same kind of
        // transient gap as the "leave the last known cache in place" case
        // below for a non-ok player response, just one step earlier in the
        // pipeline. Wiping trackId/title/artist here (as this used to do)
        // made a brief outage indistinguishable from the song genuinely
        // changing to "nothing" - which tore down the Music Video overlay
        // and, once Spotify reconnected, restarted it from scratch instead
        // of just holding the existing video paused through the gap (see
        // the isPlaying:false handling in the /api/music-video route).
        // Keep the last known track identity and position; only the
        // connectivity flags actually change.
        const prev = event.cachedNowPlaying || {};
        event.cachedNowPlaying = {
            ...prev,
            connected: false, isPlaying: false,
            trackId: prev.trackId || null, title: prev.title || null, artist: prev.artist || null,
            artwork: prev.artwork || null, progressMs: prev.progressMs || 0, durationMs: prev.durationMs || 0,
            updatedAt: Date.now(), upcoming: prev.upcoming || [],
            deviceName: prev.deviceName || null, volumePercent: prev.volumePercent ?? null,
            shuffleState: prev.shuffleState || false, repeatState: prev.repeatState || 'off'
        };
        return;
    }
    try {
        // Full player state (not just /currently-playing) - this is the one call
        // that also returns device name/volume, shuffle_state, and repeat_state,
        // which the admin playback tab needs to show accurate button/slider state.
        //
        // Fired together with the queue fetch below (Promise.all) rather than
        // one after the other - these are independent reads, and awaiting them
        // sequentially was roughly doubling the round-trip time of every sync
        // tick for no reason.
        // Progress is read at some moment DURING the player request, not when
        // the queue call (the slower of the two) finally finishes - so the
        // capture time recorded below is the midpoint of the player request
        // itself. Stamping it with the end of Promise.all made every
        // reading look fresher than it was, i.e. the video ran behind.
        const requestedAt = Date.now();
        let playerReceivedAt = requestedAt;
        const [res, queueRes] = await Promise.all([
            fetch('https://api.spotify.com/v1/me/player', {
                headers: { 'Authorization': `Bearer ${token}` }
            }).then(r => { playerReceivedAt = Date.now(); return r; }),
            fetch('https://api.spotify.com/v1/me/player/queue', {
                headers: { 'Authorization': `Bearer ${token}` }
            }).catch(err => {
                console.error(`[SPOTIFY SYNC] (${event.slug}) Upcoming queue fetch failed:`, err.message);
                return null;
            })
        ]);
        if (res.status === 204 || res.status === 404) {
            // Spotify says this account has no active player. Record WHY it looks that way
            // (status code + which Spotify account the site is connected to) so the
            // /api/now-playing page can show it - the usual cause is that music is playing
            // on a different Spotify account, or in a private session, than the linked one.
            let spotifyAccount = spotifyAccountCache.get(event.slug) || null;
            if (!spotifyAccount || Date.now() - spotifyAccount.at > 120000) {
                let name = null;
                try {
                    const meRes = await fetch('https://api.spotify.com/v1/me', { headers: { 'Authorization': `Bearer ${token}` } });
                    if (meRes.ok) { const me = await meRes.json(); name = me.display_name || me.id || null; }
                    else name = 'could not read account (HTTP ' + meRes.status + ')';
                } catch (e) { name = 'could not read account (' + e.message + ')'; }
                spotifyAccount = { name, at: Date.now() };
                spotifyAccountCache.set(event.slug, spotifyAccount);
                console.log(`[SPOTIFY SYNC] (${event.slug}) Spotify returned ${res.status} for /me/player (no active player). Linked account: ${name}`);
            }
            event.cachedNowPlaying = { connected: true, isPlaying: false, trackId: null, title: null, artist: null, artwork: null, progressMs: 0, durationMs: 0, updatedAt: Date.now(), upcoming: [], deviceName: null, volumePercent: null, shuffleState: false, repeatState: 'off', spotifyStatus: res.status, spotifyAccount: spotifyAccount.name };
            return;
        }
        if (!res.ok) {
            // Leave the last known playback in place on a transient error, but SAY what Spotify
            // answered. This used to return silently, which hid rate limits (429), an expired
            // or revoked login (401), and a missing permission or non-Premium account (403).
            let errText = '';
            try { errText = (await res.text()).slice(0, 200); } catch (e) { /* ignore */ }
            const retryAfter = res.headers && res.headers.get ? res.headers.get('retry-after') : null;
            if (res.status === 429) spotifyNoteRateLimited(res);
            const prevNp = event.cachedNowPlaying || {};
            event.cachedNowPlaying = { ...prevNp, spotifyStatus: res.status, spotifyError: errText || null, retryAfterSec: retryAfter ? Number(retryAfter) : null, spotifyErrorAt: Date.now() };
            if (Date.now() - (spotifyErrLoggedAt.get(event.slug) || 0) > 60000) {
                spotifyErrLoggedAt.set(event.slug, Date.now());
                console.error(`[SPOTIFY SYNC] (${event.slug}) Spotify answered /me/player with HTTP ${res.status}${retryAfter ? ' (retry after ' + retryAfter + 's)' : ''}: ${errText}`);
            }
            return;
        }
        if (event.cachedNowPlaying && event.cachedNowPlaying.spotifyStatus) {
            const { spotifyStatus, spotifyError, retryAfterSec, spotifyErrorAt, ...cleaned } = event.cachedNowPlaying;
            event.cachedNowPlaying = cleaned; // Spotify is answering normally again
        }
        const data = await res.json();
        const item = data?.item;

        let upcoming = event.cachedNowPlaying.upcoming;
        let upcomingSource = (event.cachedNowPlaying && event.cachedNowPlaying.upcomingSource) || 'spotify';   // kept as-is through a transient failure
        let queueDiag = null;   // set when Spotify's queue could not be read; shown at /api/now-playing
        if (!(queueRes && queueRes.ok)) {
            // This used to be swallowed silently, which is why "now playing" could work while "up
            // next" stayed empty with no clue why. Spotify answers 403 here for accounts that are
            // not Premium (it is a generic "Forbidden", not a clear message), and for a missing
            // permission or a development-mode restriction.
            let qErr = '';
            if (queueRes) { try { qErr = (await queueRes.text()).slice(0, 200); } catch (e) { /* ignore */ } }
            const qStatus = queueRes ? queueRes.status : 'network error';
            if (qStatus === 429) spotifyNoteRateLimited(queueRes);
            queueDiag = { queueStatus: qStatus, queueError: qErr || null };
            if (Date.now() - (spotifyQueueErrLoggedAt.get(event.slug) || 0) > 60000) {
                spotifyQueueErrLoggedAt.set(event.slug, Date.now());
                console.error(`[SPOTIFY SYNC] (${event.slug}) Spotify's queue (/me/player/queue) answered ${qStatus}${qErr ? ': ' + qErr : ''}` +
                    (qStatus === 403 ? ' - usually a non-Premium account, a missing permission (reconnect Spotify), or a development-mode restriction. Showing this app\'s own request queue as "up next" instead.' : ''));
            }
            if (qStatus === 403) {
                // Persistent refusal: show what this app knows is coming (guest requests, in queue order).
                upcoming = buildSortedQueue(event).slice(0, 40).map(q => ({
                    id: q.id, title: q.title, artist: q.artist, artwork: q.artwork || null, durationMs: 0, year: q.year || null
                }));
                upcomingSource = 'requests';
            }
            // Any other failure (429, 5xx, network) is transient: keep the last good list.
        }
        if (queueRes && queueRes.ok) {
            upcomingSource = 'spotify';
            const queueData = await queueRes.json();
            upcoming = (queueData.queue || []).slice(0, 40).map(t => ({
                id: t.id,
                title: t.name,
                artist: (t.artists || []).map(a => a.name).join(', '),
                artwork: t.album?.images?.[0]?.url || null,
                durationMs: t.duration_ms || 0,
                year: parseInt((t.album?.release_date || '').slice(0, 4), 10) || null
            }));

            // Item 1: a track can reach Spotify's own queue without ever
            // passing through this app's guest-request route (queued
            // directly in Spotify, or staged by pushQueueToSpotify
            // itself) - diff against what the PREVIOUS poll saw so eager
            // verification fires exactly once per track as it first appears,
            // not on every single poll it happens to still be sitting there.
            const previouslySeenIds = new Set((event.cachedNowPlaying.upcoming || []).map(u => u.id));
            upcoming.forEach(u => {
                if (!previouslySeenIds.has(u.id)) {
                    triggerMusicVideoVerification(u.id, u.artist, u.title, u.durationMs);
                }
            });
        }

        // Before the old reading is overwritten: did the track change early (a crossfade)?
        noteTrackChangeForCrossfade(event.slug, event.cachedNowPlaying, item?.id || null, Math.round((requestedAt + playerReceivedAt) / 2));

        event.cachedNowPlaying = {
            connected: true,
            isPlaying: !!data.is_playing,
            trackId: item?.id || null,
            isrc: item?.external_ids?.isrc || null,
            title: item?.name || null,
            artist: item ? (item.artists || []).map(a => a.name).join(', ') : null,
            artwork: item?.album?.images?.[0]?.url || null,
            year: parseInt((item?.album?.release_date || '').slice(0, 4), 10) || null,
            progressMs: data.progress_ms || 0,
            durationMs: item?.duration_ms || 0,
            updatedAt: Date.now(),
            progressCapturedAt: Math.round((requestedAt + playerReceivedAt) / 2),
            upcoming,
            upcomingSource,
            ...(queueDiag || {}),
            deviceName: data.device?.name || null,
            volumePercent: typeof data.device?.volume_percent === 'number' ? data.device.volume_percent : null,
            shuffleState: !!data.shuffle_state,
            repeatState: data.repeat_state || 'off',
            contextUri: data.context?.uri || null
        };

        // A request that could not be sent earlier (no active device) goes as soon as music is playing.
        if (data.is_playing && event.activeQueue.some(t => !t.spotifyAt) && Date.now() - (spotifyPushTriedAt.get(event.slug) || 0) > 15000) {
            pushQueueToSpotify(event);
        }

        const nowPlayingId = item?.id;
        if (!nowPlayingId || nowPlayingId === event.lastSyncedNowPlayingId) return;
        event.lastSyncedNowPlayingId = nowPlayingId;

        const trackIndex = findQueueIndexForPlaying(event.activeQueue, item);
        const skips = event.spotifySkips || {};
        const skipId = [item.id, item.linked_from?.id].find(id => id && skips[id]);
        if (skipId) {
            const recent = Date.now() - skips[skipId] < SPOTIFY_SKIP_TTL_MS;
            delete skips[skipId];
            events.scheduleSave(event.slug);
            if (recent && trackIndex === -1 && data.is_playing) {
                await spotifyPlayerCommand(event, 'POST', '/next');
                return;
            }
        }
        if (trackIndex !== -1) {
            const track = markTrackPlayedByIndex(event, trackIndex);
            events.scheduleSave(event.slug);
            console.log(`[SPOTIFY SYNC] (${event.slug}) Now playing, removed from local queue:`, track.title);
        } else if (data.is_playing) {
            // Not a guest/DJ request - Spotify is playing it by itself (fallback
            // playlist, scheduler playlist, etc). Log it so Song History shows
            // everything that played, in order.
            logSpotifyPlayedTrack(event, item);
            events.scheduleSave(event.slug);
        }
    } catch (err) {
        console.error(`[SPOTIFY SYNC] (${event.slug}) Poll failed:`, err.message);
    }
}

// Only polls events currently loaded in memory (i.e. touched recently this
// session), and only ones with a Spotify DJ connection actually set up -
// no point waking up every event ever created on every tick.
//
// Runs every event's sync concurrently (Promise.allSettled) instead of one
// at a time - with several events loaded (this cache never evicts, so it
// only grows over a server's lifetime) a sequential loop meant one slow or
// hung Spotify call held up the refresh for every other event too, and the
// nominal "every 4s" cadence could stretch out to many multiples of that as
// more events accumulated. isSyncing guards against a tick still running
// when the next setInterval fire comes around, which would otherwise pile
// up more and more concurrent requests over time rather than just skipping
// that tick and catching up on the next one.
// Normal cadence for the "Now Playing" cache - plenty for the UI bar and
// for the scheduler most of the time.
const NOW_PLAYING_NORMAL_POLL_MS = 4000;
// While a scheduler switch is pending AND we're waiting on a currently-
// playing track to finish (see schedulerBoundaryWatch above), the gap
// between the real track-change boundary and us noticing it is exactly
// however long we go between polls of THAT event - so it gets polled every
// tick instead, to keep the "how much of the wrong track could play before
// we catch it and switch" window as tight as the process loop allows.
const SCHEDULER_FAST_POLL_MS = 1000;

// Tracks the last time each event's now-playing was actually polled from
// Spotify, so the two cadences above can share one process tick without
// hitting Spotify 4x more often than needed for events that aren't
// mid-switch. Runtime-only, same reasoning as schedulerBoundaryWatch.
const nowPlayingLastSyncedAt = new Map();

// ---- Idle-aware polling ----
// An event that nobody has a page open for does NOT need Spotify polled every 4s
// (that was ~43,000 calls/day per event, burning the shared quota even with no one
// using the site - and an uptime monitor keeps the server awake to do it forever).
// "Viewer" = any request to that event within the last VIEWER_ACTIVE_MS. Open
// guest/kiosk/admin/visuals pages poll constantly, so they keep the event "active".
// Idle events are still read occasionally so Song History and the scheduler stay correct;
// a pending scheduler switch always uses the fast cadence regardless.
const eventLastViewerAt = new Map();           // slug -> last request time
const VIEWER_ACTIVE_MS = 5 * 60 * 1000;
const IDLE_POLL_SCHEDULER_MS = 15 * 1000;      // nobody watching, but a schedule is running
const IDLE_POLL_MS = 60 * 1000;                // nobody watching, no schedule

// ---- Quiet hours (overnight) ----
// Nobody uses the site overnight in New Zealand, so with no page open the background
// poller makes NO Spotify calls at all during this window. The moment anyone opens a
// page it polls normally again. It ends 30 minutes before the earliest use (~6:30am) so
// the morning is warm. Change with env vars on Render:
//   QUIET_HOURS=00:30-06:00     (24h clock, local to QUIET_HOURS_TZ; wraps past midnight if needed)
//   QUIET_HOURS=off             (disable quiet hours)
//   QUIET_HOURS_TZ=Pacific/Auckland
const QUIET_HOURS_TZ = process.env.QUIET_HOURS_TZ || 'Pacific/Auckland';
const QUIET_HOURS_WINDOW = (() => {
    const raw = (process.env.QUIET_HOURS || '00:30-06:00').trim();
    if (/^off$/i.test(raw)) return null;
    const m = raw.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    if (!m) { console.error(`[SYNC] QUIET_HOURS "${raw}" is not HH:MM-HH:MM - quiet hours disabled.`); return null; }
    return { start: Number(m[1]) * 60 + Number(m[2]), end: Number(m[3]) * 60 + Number(m[4]) };
})();
let quietHoursFormatter = null;
function inQuietHours(nowMs) {
    if (!QUIET_HOURS_WINDOW) return false;
    try {
        if (!quietHoursFormatter) quietHoursFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: QUIET_HOURS_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
        const parts = quietHoursFormatter.formatToParts(new Date(nowMs || Date.now()));
        const mins = Number(parts.find(p => p.type === 'hour').value) * 60 + Number(parts.find(p => p.type === 'minute').value);
        const { start, end } = QUIET_HOURS_WINDOW;
        return start <= end ? (mins >= start && mins < end) : (mins >= start || mins < end);
    } catch (e) {
        return false; // bad timezone name etc: fail open (keep polling) rather than silently stop
    }
}
let lastQuietState = null;

let isSyncingAllEvents = false;
let syncAllStartedAt = 0;
const noSpotifyLoginLoggedAt = new Map();
async function syncAllLoadedEvents() {
    if (isSyncingAllEvents) {
        // A tick that never finishes (e.g. a Spotify request that hangs) used to freeze
        // every later poll forever. Give up on it after a minute and carry on.
        if (Date.now() - syncAllStartedAt < 60000) return;
        console.error('[SYNC] Previous now-playing tick was stuck for over 60s - resetting.');
    }
    isSyncingAllEvents = true;
    syncAllStartedAt = Date.now();
    try {
        const loaded = events.getLoadedEvents();
        const connected = loaded.filter(e => e.spotify.djRefreshToken && !isBasicMode(e));
        // Say so (every 5 minutes) when an event is skipped for having no saved Spotify
        // login - otherwise now-playing just silently never updates.
        loaded.filter(e => !e.spotify.djRefreshToken && !isBasicMode(e)).forEach(e => {
            if (Date.now() - (noSpotifyLoginLoggedAt.get(e.slug) || 0) > 300000) {
                noSpotifyLoginLoggedAt.set(e.slug, Date.now());
                console.log(`[SPOTIFY SYNC] (${e.slug}) No saved Spotify login for this event - now playing is not being read. Connect Spotify in Admin -> Settings.`);
            }
        });
        // Now-playing sync only matters (and only works) for events with
        // Spotify connected. The scheduler tick, though, runs for every
        // loaded event - even one with no Spotify connection yet still has
        // a requests-open/closed setting the timetable can drive.
        const now = Date.now();
        const quietNow = inQuietHours(now);
        if (quietNow !== lastQuietState) {
            if (lastQuietState !== null || quietNow) console.log(`[SYNC] Quiet hours ${quietNow ? 'started: no Spotify polling for events with nobody on their pages' : 'ended: normal polling resumed'}.`);
            lastQuietState = quietNow;
        }
        // While Spotify has us rate limited, don't poll at all (the scheduler tick below still runs).
        const dueForSync = spotifyInBackoff() ? [] : connected.filter(event => {
            const waitingOnBoundary = !!event.schedulerRuntime?.pendingSwitchUri;
            // Also poll every second in the last seconds of a song, so a skip,
            // pause or the real track change reaches the displays quickly.
            const np0 = event.cachedNowPlaying;
            let nearSongEnd = false;
            if (np0 && np0.isPlaying && np0.durationMs && np0.progressCapturedAt) {
                const remaining = np0.durationMs - (np0.progressMs + (now - np0.progressCapturedAt));
                nearSongEnd = remaining < 12000 && remaining > -6000;
            }
            const viewerActive = now - (eventLastViewerAt.get(event.slug) || 0) < VIEWER_ACTIVE_MS;
            let interval;
            if (!viewerActive && !waitingOnBoundary && quietNow) return false; // overnight and nobody there: no Spotify calls
            if (waitingOnBoundary) interval = SCHEDULER_FAST_POLL_MS;
            else if (viewerActive) interval = nearSongEnd ? SCHEDULER_FAST_POLL_MS : NOW_PLAYING_NORMAL_POLL_MS;
            else interval = (event.musicScheduler && event.musicScheduler.enabled) ? IDLE_POLL_SCHEDULER_MS : IDLE_POLL_MS;
            const lastSynced = nowPlayingLastSyncedAt.get(event.slug) || 0;
            return now - lastSynced >= interval;
        });
        dueForSync.forEach(event => nowPlayingLastSyncedAt.set(event.slug, now));
        await Promise.allSettled(dueForSync.map(event => syncNowPlayingForEvent(event)));
        // The scheduler tick itself is cheap (array scan + comparisons, no
        // Spotify call unless a switch/volume change is actually due), so
        // it just runs every process tick for every loaded event rather
        // than needing its own throttle.
        await Promise.allSettled(loaded.filter(event => !isBasicMode(event)).map(event => tickMusicScheduler(event).catch(err => {
            console.error(`[SCHEDULER] (${event.slug}) Tick failed:`, err.message);
        })));
    } finally {
        isSyncingAllEvents = false;
    }
}
setInterval(syncAllLoadedEvents, SCHEDULER_FAST_POLL_MS);

// Public (no admin auth) - the guest, kiosk, and admin pages all poll this for
// the live "Now Playing" bar. Only ever exposes playback state, nothing about
// the connected account itself.
// The playlist name(s) behind whatever is playing, for the "Playing from" line on the guest page.
// A scheduler mix gives back the playlists it was made from.
const playlistNameCache = new Map(); // "slug:playlistId" -> { at, name }
async function playingFromNames(event, contextUri) {
    const m = /^spotify:(?:user:[^:]+:)?playlist:([A-Za-z0-9]{22})$/.exec(contextUri || '');
    if (!m) return [];
    const id = m[1];
    if (event.mixSources && event.mixSources[id]) return event.mixSources[id];
    try {
        const curated = (await curatedPlaylistsList()).find(r => parseCuratedPlaylistId(r.uri) === id);
        if (curated) return [curated.label];
        const own = (event.musicScheduler?.playlists || []).find(p => extractSpotifyPlaylistId(p.uri) === id);
        if (own && !own.label.startsWith('Mix: ')) return [own.label];
        const key = event.slug + ':' + id;
        let hit = playlistNameCache.get(key);
        if (!hit || Date.now() - hit.at > 10 * 60 * 1000) {
            const token = await getDjAccessToken(event);
            const r = token ? await fetch(`https://api.spotify.com/v1/playlists/${id}?fields=name`, { headers: { Authorization: `Bearer ${token}` } }) : null;
            hit = { at: Date.now(), name: r && r.ok ? String((await r.json()).name || '') : '' };
            playlistNameCache.set(key, hit);
        }
        const name = hit.name || (own && own.label) || '';
        // Mixes made before their sources were recorded carry them in their name
        const mix = /^(?:Cuelistr )?Mix: (.+)$/.exec(name);
        return mix ? mix[1].split(' + ') : (name ? [name] : []);
    } catch (e) { return []; }
}

app.get('/e/:slug/api/now-playing', publicReadLimiter, async (req, res) => {
    // spotifyLinked / lastPolledAt / serverNow are diagnostics: they show whether this
    // event has a saved Spotify login and whether the background sync is actually running.
    const np = req.event.cachedNowPlaying || {};
    // hasVideo on each upcoming row feeds the "(Video)" tag in admin/manager.
    const upcoming = Array.isArray(np.upcoming) ? await annotateQueueVideo(req.event, np.upcoming) : np.upcoming;
    res.json({
        ...np,
        upcoming,
        playingFrom: await playingFromNames(req.event, np.contextUri),
        spotifyLinked: !!(req.event.spotify && req.event.spotify.djRefreshToken),
        lastPolledAt: nowPlayingLastSyncedAt.get(req.event.slug) || null,
        serverNow: Date.now()
    });
});

// =========================================================
// VISUALS SCREEN FEEDS
// Ambient slides and music-video selection for visuals.html
// =========================================================

// Public (no admin auth) - whatever eventually renders the Ambient Visuals
// lane (kiosk, a standalone signage screen, etc.) polls this for "what
// should be on screen right now". Resolves each item in the active block's
// sequence (photo/video mediaIds become real urls) here so the display
// side never has to also fetch/hold the whole library just to look up a
// few ids. Returns active:false whenever the scheduler is off or no ambient
// block covers this moment - callers should hold whatever was last showing
// rather than blank the screen on a brief gap.
app.get('/e/:slug/api/ambient-visuals', publicReadLimiter, (req, res) => {
    const event = req.event;
    const vcfg = ensureVisualsConfigs(event);
    // Screen overrides from Admin -> Settings -> Content ride along on every
    // response so the display can apply them even when nothing is scheduled.
    const overrides = { muted: !!(vcfg.muteVisuals || vcfg.muteAll), showQueue: !!vcfg.showQueue, showClock: !!vcfg.showClockEnabled, showLogo: !!vcfg.showLogoEnabled, showCustom: !!vcfg.showCustom };
    if (vcfg.showCustom) overrides.customSlide = vcfg.customSlide;
    if (!event.musicScheduler?.enabled) {
        return res.json({ active: false, ...overrides });
    }
    const rule = getActiveAmbientRule(event);
    if (!rule) {
        return res.json({ active: false, ...overrides });
    }
    const byId = new Map((event.ambientMedia || []).map(m => [m.id, m]));
    // Resolves each stored item to what the display actually consumes (a
    // real url instead of a mediaId it can't look up itself). 'customVisual'
    // items (layered compositions from the Custom Visual editor) are sent
    // with every media reference in their background/layers resolved to a url
    // too; a layer whose file has gone missing is left out, and a background
    // whose file is missing falls back to black.
    const items = (rule.items || []).map(it => {
        if (it.type === 'photo' || it.type === 'video') {
            const media = byId.get(it.mediaId);
            if (!media) return null;
            return { type: it.type, url: media.url, durationSec: it.durationSec, ...sanitizeMediaFx(it), ...(it.transition ? { transition: it.transition } : {}) };
        }
        if (it.type === 'queue' || it.type === 'clock' || it.type === 'ad') {
            return { ...it };
        }
        if (it.type === 'customVisual') {
            const isMedia = o => o && (o.type === 'photo' || o.type === 'video');
            let background = it.background || { type: 'color', color: '#000000' };
            if (isMedia(background)) {
                const m = byId.get(background.mediaId);
                background = m ? { ...background, url: m.url } : { type: 'color', color: '#000000' };
            }
            const layers = (it.layers || [])
                .map(l => {
                    if (!isMedia(l)) return l;
                    const m = byId.get(l.mediaId);
                    return m ? { ...l, url: m.url } : null;
                })
                .filter(Boolean);
            return { type: 'customVisual', durationSec: it.durationSec, background, layers, ...(it.transition ? { transition: it.transition } : {}) };
        }
        return null;
    }).filter(Boolean);
    if (items.length === 0) {
        return res.json({ active: false, ...overrides });
    }
    res.json({
        active: true,
        ruleId: rule.id,
        items,
        ...overrides
    });
});

// Public (no admin auth), polled every few seconds by the display - see
// pollMusicVideo in visual-display.html. Two independent things have to
// line up for a video to actually play: (1) a Music Videos block has to
// be active right now (the scheduler side - see the Music Videos lane),
// AND (2) this particular song has to land on a "video" slot in that
// block's videosInARow/visualsAfter repeating pattern rather than a
// "visuals" slot. Even then, a video is only ever returned once it has an
// entry in verifiedMusicVideoCache - the audio-cross-correlation-backed
// result from findAudioVerifiedMusicVideo, normally already resolved by now
// thanks to the eager, queue-time trigger (see triggerMusicVideoVerification)
// - anything unresolved or unmatched falls straight back to Ambient
// Visuals, same as if no Music Videos block were active at all.

// --- Look-ahead for seamless video switching ---------------------------------
// The display needs two things BEFORE a song changes so the next video can be
// loaded, buffered and parked at its exact start point in the hidden player:
//   clock - where the current song is (so the display can predict its end)
//   next  - the next song in Spotify's queue and, if the catalog has an
//           enabled, playable video for it, which one and where it starts.
// next.known is true only when the answer is certain (catalog is
// authoritative). When it is false the display never cuts away early.
// A scheduler playlist switch is about to cut off whatever the old playlist has lined up next, so the
// display must not load or show a video for it. Not while guest requests are waiting (those still
// play), and not once a switch has failed (the old playlist really is carrying on).
const MV_JUST_SWITCHED_MS = 8000; // the old "up next" can linger this long after a switch
function mvSwitchDue(event) {
    return !!(event.musicScheduler?.enabled && event.schedulerRuntime?.pendingSwitchUri
        && !guestRequestsPending(event) && !schedulerSwitchState.get(event.slug)?.failed);
}
function mvJustSwitched(event) {
    return Date.now() - (event.schedulerRuntime?.switchedAt || 0) < MV_JUST_SWITCHED_MS;
}

async function mvBuildClockAndNext(event, vcfg, runtime, np) {
    const clock = {
        trackId: np.trackId, title: np.title || '', artist: np.artist || '',
        progressMs: np.progressMs || 0, durationMs: np.durationMs || 0,
        isPlaying: !!np.isPlaying,
        updatedAt: np.progressCapturedAt || np.updatedAt,
        serverNow: Date.now()
    };
    const up = Array.isArray(np.upcoming) ? np.upcoming[0] : null;
    if (!up || !up.id) return { clock, next: null };
    const next = { trackId: up.id, title: up.title || '', artist: up.artist || '', durationMs: up.durationMs || 0, year: up.year || null, videoId: null, startMs: 0, known: false };
    if (mvSwitchDue(event) || mvJustSwitched(event)) {
        // Remember the song being replaced, in case Spotify starts it before the switch lands.
        if (mvSwitchDue(event) && np.trackId !== runtime.doomedTrackId) runtime.doomedTrackId = up.id;
        next.known = true;
        return { clock, next };
    }
    try {
        // An active Music Videos block always decides (its videos-then-visuals pattern); the
        // Settings toggle is only the fallback for when no block is active - then videos play whenever available.
        const mvBlockNow = event.musicScheduler?.enabled ? getActiveMusicVideoRule(event) : null;
        const forceVideos = !!vcfg.musicVideosEnabled && !mvBlockNow;
        let allowed = true;
        if (!forceVideos) {
            if (!event.musicScheduler?.enabled) allowed = false;
            else {
                const rule = getActiveMusicVideoRule(event);
                if (!rule) allowed = false;
                else {
                    const videosInARow = Number.isInteger(rule.videosInARow) && rule.videosInARow >= 1 ? rule.videosInARow : 2;
                    const visualsAfter = Number.isInteger(rule.visualsAfter) && rule.visualsAfter >= 0 ? rule.visualsAfter : 1;
                    const cycleLength = videosInARow + visualsAfter;
                    const counted = runtime.cache && runtime.cache.trackId === np.trackId;
                    const curCycle = (runtime.cycleCount || 0) + (counted || runtime.cache?.trackId === null ? 0 : 1);
                    if (((curCycle + 1) % cycleLength) >= videosInARow) allowed = false;
                }
            }
        }
        if (!allowed) { next.known = true; return { clock, next }; }

        const lookup = await videoCatalog.lookup({ trackId: up.id, title: up.title, artist: up.artist }, catalogLookupOpts(vcfg));
        if (lookup.status === 'hit') {
            const row = lookup.row;
            const ytCheck = await youtubeCheckVideo(row.youtubeId);
            let blocked = false;
            if (musicVideoDenylist.has(up.id)) blocked = true;
            else if (!videoRatingAllowed(row, vcfg.maxVideoRating) && !musicVideoAllowlist.has(up.id)) blocked = true;
            else if (ytCheck && ytCheck.embeddable === false) blocked = true;
            else if (catalogRecentlyFailed(runtime, up.id, row)) blocked = true;
            next.known = true;
            if (!blocked) { next.videoId = row.youtubeId; next.startMs = row.startMs || 0; next.source = 'catalog'; }
        } else if (lookup.status === 'disabled' || lookup.status === 'no_video' || !MV_AUTO_MATCH) {
            next.known = true; // the catalog decides: no video for the next song
        }
    } catch (e) { next.known = false; next.videoId = null; }
    return { clock, next };
}

app.get('/e/:slug/api/music-video', publicReadLimiter, async (req, res) => {
    const event = req.event;
    if (req.query.d === '1') ensureMusicVideoRuntime(event).displayLastPolledAt = Date.now();
    const vcfg = ensureVisualsConfigs(event);
    const emptyResponse = { enabled: false, matched: false, videoId: null, introOffsetMs: 0, trackId: (event.cachedNowPlaying && event.cachedNowPlaying.trackId) || null, progressMs: 0, durationMs: 0, isPlaying: false, updatedAt: Date.now(), subtitlesEnabled: !!vcfg.musicVideoSubtitlesEnabled, lyricsStyle: vcfg.musicVideoLyricsStyle, visualsSig: visualsConfigSig(vcfg), videoOffsetMs: vcfg.musicVideoOffsetMs, infoPopupSeconds: vcfg.musicVideoInfoSeconds };

    // Mute / Show Queue from Admin -> Settings -> Content win over videos:
    // returning nothing makes the display drop the video, after which its
    // ambient poll applies the black-out or the queue board.
    if (vcfg.muteVisuals || vcfg.muteAll || vcfg.showQueue || vcfg.showCustom || vcfg.karaokeModeEnabled) return res.json({ ...emptyResponse, override: true, reason: 'admin_override_mute_or_show_queue_or_custom_is_on' });

    // An active Music Videos block in the scheduler decides when videos show (and sets the
    // videos-then-visuals pattern). Admin -> Settings -> Content -> Music Videos is the
    // fallback for when no block is active: on = a video attempt for every song.
    // An active Music Videos block always decides (its videos-then-visuals pattern); the
        // Settings toggle is only the fallback for when no block is active - then videos play whenever available.
        const mvBlockNow = event.musicScheduler?.enabled ? getActiveMusicVideoRule(event) : null;
        const forceVideos = !!vcfg.musicVideosEnabled && !mvBlockNow;
    const np = event.cachedNowPlaying;
    const runtime = ensureMusicVideoRuntime(event);

    // Every reply below (match or not) also carries the song clock and the
    // next song's video, so the display can get that video ready in advance.
    {
        const sendJsonRaw = res.json.bind(res);
        let extraPromise = null;
        res.json = (body) => {
            if (!np || !np.trackId) return sendJsonRaw(body);
            if (!extraPromise) extraPromise = mvBuildClockAndNext(event, vcfg, runtime, np).catch(() => null);
            extraPromise.then(extra => sendJsonRaw(extra ? { ...body, ...extra } : body));
        };
    }

    // RULE: if a video is already playing, it must finish. Once a video has
    // been offered for the song that is playing right now, nothing about the
    // schedule (the Music Videos block ending, the scheduler being switched
    // off, the pattern landing on a "visuals" slot) is allowed to take it
    // away mid-song. Those checks only decide about the NEXT song. Only the
    // explicit admin Mute / Show Queue overrides above still win instantly.
    const committed = !!(np && np.trackId && runtime.cache.trackId === np.trackId &&
                         runtime.cache.matched && runtime.cache.videoId);

    let rule = null;
    if (!forceVideos && !committed) {
        if (!event.musicScheduler?.enabled) return res.json({ ...emptyResponse, reason: 'videos_toggle_off_and_scheduler_disabled' });
        rule = getActiveMusicVideoRule(event);
        if (!rule) {
            // No Music Videos block covers this moment - reset so the NEXT
            // block this event runs into always starts on a video slot, not
            // however far a previous block's pattern happened to have gotten.
            runtime.lastActiveRuleId = undefined;
            return res.json({ ...emptyResponse, reason: 'no_active_music_video_block_in_scheduler' });
        }
    }

    if (!np || !np.trackId || !np.title || !np.artist) {
        return res.json({ ...emptyResponse, enabled: true, reason: 'no_now_playing_info_from_spotify' });
    }


    // The old playlist's next song starting just ahead of a scheduler switch: it is about to be
    // replaced, so no video (and it doesn't count towards the videos-then-visuals pattern).
    if (runtime.doomedTrackId === np.trackId && runtime.cache.trackId !== np.trackId
        && (mvSwitchDue(event) || mvJustSwitched(event))) {
        return res.json({ ...emptyResponse, enabled: true, reason: 'playlist_switch_due' });
    }

    // Spotify isn't currently reporting this song as playing - either it's
    // genuinely paused, or the connection itself dropped for a moment (see
    // syncNowPlayingForEvent, which now preserves the last known track
    // through that kind of gap instead of wiping it). If this exact track
    // already has a matched video from a moment ago, keep reporting it -
    // just with isPlaying:false - so the display holds the video paused in
    // place (its existing pause handling) rather than tearing the whole
    // overlay down and having to restart it from ambient the instant
    // playback resumes. A track with no prior match, or no track at all,
    // still falls back to the plain empty response - there's nothing to
    // hold onto.
    if (!np.isPlaying) {
        if (runtime.cache.trackId === np.trackId && runtime.cache.matched) {
            return res.json({
                enabled: true,
                matched: true,
                videoId: runtime.cache.videoId,
                introOffsetMs: runtime.cache.introOffsetMs || 0,
                videoKind: runtime.cache.kind || '',
                skips: runtime.cache.skips || [],
                trackId: np.trackId,
                progressMs: np.progressMs,
                durationMs: np.durationMs,
                isPlaying: false,
                updatedAt: np.progressCapturedAt || np.updatedAt,
                serverNow: Date.now(),
                subtitlesEnabled: !!vcfg.musicVideoSubtitlesEnabled, lyricsStyle: vcfg.musicVideoLyricsStyle, visualsSig: visualsConfigSig(vcfg),
                videoOffsetMs: vcfg.musicVideoOffsetMs, infoPopupSeconds: vcfg.musicVideoInfoSeconds
            });
        }
        return res.json({ ...emptyResponse, enabled: true, reason: 'spotify_reports_not_playing' });
    }

    // A different block became active since the last poll (or this is the
    // very first poll of a fresh one) - always start it on its first
    // video slot.
    if (forceVideos) {
        runtime.lastActiveRuleId = undefined;
    } else if (rule && runtime.lastActiveRuleId !== rule.id) {
        runtime.lastActiveRuleId = rule.id;
        runtime.cycleCount = 0;
    }

    const videosInARow = rule && Number.isInteger(rule.videosInARow) && rule.videosInARow >= 1 ? rule.videosInARow : 2;
    const visualsAfter = rule && Number.isInteger(rule.visualsAfter) && rule.visualsAfter >= 0 ? rule.visualsAfter : 1;
    const cycleLength = videosInARow + visualsAfter;

    const isNewTrack = runtime.cache.trackId !== np.trackId;
    if (isNewTrack) {
        // Only an actual track change advances the pattern position -
        // repeated polls mid-song must never move it forward.
        if (runtime.cache.trackId !== null) runtime.cycleCount++;
        runtime.cache = { trackId: np.trackId, searchedTrackId: null, matched: false, videoId: null, introOffsetMs: 0 };
    }

    if (!forceVideos && !committed && (runtime.cycleCount % cycleLength) >= videosInARow) {
        // This song lands on a "visuals" slot in the pattern - hand back
        // to Ambient Visuals without spending a YouTube search on it.
        return res.json({ ...emptyResponse, enabled: true, matched: false, reason: 'pattern_says_this_song_is_a_visuals_slot' });
    }

    // --- Curated catalog: the primary source. Looked up on EVERY poll (it is an
    // in-memory index, no Redis call) so an edit in the master grid applies to
    // the song playing right now, not only to the next one.
    let catalogLookup;
    try {
        catalogLookup = await videoCatalog.lookup({ trackId: np.trackId, isrc: np.isrc, title: np.title, artist: np.artist }, catalogLookupOpts(vcfg));
    } catch (e) {
        catalogLookup = { status: 'error', error: e.message };
    }
    const failedHere = new Set(
        [...runtime.blacklist].filter(k => k.startsWith(np.trackId + '|')).map(k => k.split('|')[1])
    );
    let catalogDecided = false;
    if (catalogLookup.status === 'hit') {
        const row = catalogLookup.row;
        const ytCheck = await youtubeCheckVideo(row.youtubeId);
        runtime.lastYtCheck = { videoId: row.youtubeId, ...ytCheck };
        let blockedBy = null;
        if (musicVideoDenylist.has(np.trackId)) blockedBy = 'denylist';
        else if (!videoRatingAllowed(row, vcfg.maxVideoRating) && !musicVideoAllowlist.has(np.trackId)) blockedBy = 'over_age_limit: limit is ' + ratingLimitLabel(vcfg) + ' but this catalog row is rated ' + (VIDEO_RATING_LABELS[row.rating] || 'not set');
        else if (ytCheck && ytCheck.embeddable === false) blockedBy = 'catalog_video_cannot_play: ' + (ytCheck.problem || 'embedding disabled') ;
        else if (catalogRecentlyFailed(runtime, np.trackId, row)) blockedBy = 'catalog_video_failed_recently_will_retry_in_2_min_or_when_row_is_edited';
        if (blockedBy) {
            runtime.cache = { trackId: np.trackId, searchedTrackId: np.trackId, matched: false, videoId: null, introOffsetMs: 0, blockedBy };
        } else {
            // SYNC RULE - DO NOT CHANGE WITHOUT THE OWNER'S EXPLICIT SAY-SO
            // The start time a person sets in the master catalog (row.startMs) is set PRECISELY and is
            // EXACTLY the point in the YouTube video that must line up with the start of the song's audio.
            // It travels untouched:  master grid -> Redis row.startMs -> introOffsetMs in /api/music-video
            // -> mvIntroOffsetMs -> mvTargetSec() in visuals.html.
            // For a catalog video, nothing may round it, clamp it, guess it, auto-measure it, replace it,
            // or add a default on top of it. A deploy must leave every saved start time AND the way it is
            // applied exactly as it was - changing the sync maths (mvTargetSec, mvVideoLeadMs, latency or
            // drift handling, the startMs -> introOffsetMs hand-off) shifts every video at once.
            // If a change touches any of that, stop and ask first.
            runtime.cache = { trackId: np.trackId, searchedTrackId: np.trackId, matched: true, videoId: row.youtubeId, introOffsetMs: row.startMs || 0, source: 'catalog', rowId: row.id, kind: row.kind || '', skips: Array.isArray(row.skips) ? row.skips : [] };
            if (!(runtime.catalogServed instanceof Set)) runtime.catalogServed = new Set();
            runtime.catalogServed.add(`${np.trackId}|${row.youtubeId}`);
        }
        catalogDecided = true;
    } else if (catalogLookup.status === 'disabled' || catalogLookup.status === 'no_video') {
        // The catalog HAS a row for this song. It is authoritative: a row switched
        // OFF, or one still missing its YouTube ID, means ambient visuals. The
        // automatic selector must never second-guess a person's row.
        runtime.cache = { trackId: np.trackId, searchedTrackId: np.trackId, matched: false, videoId: null, introOffsetMs: 0 };
        catalogDecided = true;
    } else if (!MV_AUTO_MATCH) {
        // Catalog miss with the old pipeline switched off: ambient visuals.
        runtime.cache = { trackId: np.trackId, searchedTrackId: np.trackId, matched: false, videoId: null, introOffsetMs: 0 };
        catalogDecided = true;
    } else if (runtime.cache.source === 'catalog') {
        // The row that was playing was just deleted/disabled; let the old path run.
        runtime.cache = { trackId: np.trackId, searchedTrackId: null, matched: false, videoId: null, introOffsetMs: 0 };
    }

    // Check the verified cache fresh once per track (cached across the rest
    // of that song's polls) rather than re-checking every 3 seconds.
    // (Old automatic pipeline - only reached when MV_AUTO_MATCH=1 and the
    // catalog had no row for this song.)
    if (!catalogDecided && runtime.cache.searchedTrackId !== np.trackId) {
        const excludeVideoIds = new Set(
            [...runtime.blacklist].filter(k => k.startsWith(np.trackId + '|')).map(k => k.split('|')[1])
        );

        const hasCachedEntry = verifiedMusicVideoCache.has(np.trackId);
        const cachedEntry = hasCachedEntry ? verifiedMusicVideoCache.get(np.trackId) : undefined;
        const cachedIsUsable = hasCachedEntry && !(cachedEntry && excludeVideoIds.has(cachedEntry.videoId));

        if (cachedIsUsable && cachedEntry && cachedEntry.guessed) {
            // A guess exists for this track but hasn't been upgraded to a real,
            // audio-measured offset yet. A guess is never eligible to reach the
            // display - only the measured offset is (see mvMaybeUpgradeGuess) -
            // so this is treated the same as "no verified answer yet" below:
            // fall back to ambient for THIS play-through and keep trying to
            // upgrade the guess in the background, without blocking or
            // delaying this fallback. searchedTrackId stays null so every
            // following poll re-checks the cache; the moment the background
            // upgrade lands a measured offset, the next poll picks it up from
            // the branch below.
            runtime.cache = { trackId: np.trackId, searchedTrackId: null, matched: false, videoId: null, introOffsetMs: 0 };
            mvMaybeUpgradeGuess(np.trackId, np.artist, np.title, np.durationMs);
        } else if (cachedIsUsable) {
            // Some other event (or an earlier play of this song at THIS
            // event, or - per item 1 - this same play, started well before
            // the song actually began) already did the real work of
            // checking this song's audio and reached a confirmed answer - a
            // real, measured match, or a confirmed "nothing syncs" - reuse
            // that outright. No placeholder, no guessing, no wait.
            // Skipped when the cached video is one THIS event just
            // blacklisted via /sync-failed - see that handler, which also
            // clears this global cache entry so it gets re-verified for
            // everyone, but the local exclude-list check here closes the
            // gap for the moment in between.
            runtime.cache = {
                trackId: np.trackId, searchedTrackId: np.trackId,
                matched: !!cachedEntry, videoId: cachedEntry ? cachedEntry.videoId : null,
                introOffsetMs: cachedEntry ? cachedEntry.introOffsetMs : 0
            };
        } else {
            // No verified answer yet - either this track skipped straight to
            // playing without ever sitting in a queue we saw (an admin
            // force-play via Spotify directly, say), or item 1's eager check
            // simply hasn't finished yet. Fall back to ambient visuals for
            // THIS play and (re)start verification now.
            // triggerMusicVideoVerification is a no-op if an eager run for
            // this track is already in flight; if it resolves before the
            // song ends, the next poll picks it up from the cache branch
            // above.
            // searchedTrackId stays null on purpose: this poll has no verified
            // answer yet, so every following poll must re-check the cache.
            // (It used to be set to np.trackId here, which made this branch
            // run once per song - a verification finishing a few seconds after
            // the song started was then never picked up, even though the
            // comment above says the next poll would.)
            runtime.cache = { trackId: np.trackId, searchedTrackId: null, matched: false, videoId: null, introOffsetMs: 0 };
            triggerMusicVideoVerification(np.trackId, np.artist, np.title, np.durationMs, excludeVideoIds);
        }

        // Item 8: the denylist is a hard block regardless of family mode -
        // covers a track that was verified and cached BEFORE it was added to
        // the denylist (triggerMusicVideoVerification only stops NEW checks,
        // it can't retroactively un-cache one that already resolved).
        // The allowlist only matters when the event has an age limit set: with
        // one set, a track's video plays ONLY if a human has already approved
        // it here, regardless of what the automated pipeline concluded -
        // deliberately stricter than the normal "show unless rejected"
        // default, since automated moderation alone isn't a strong enough
        // guarantee for that audience (see the comment on musicVideoAllowlist
        // above).
        if (runtime.cache.matched) {
            if (musicVideoDenylist.has(np.trackId)) {
                runtime.cache.matched = false;
                runtime.cache.videoId = null;
                runtime.cache.blockedBy = 'denylist';
            } else if (vcfg.maxVideoRating && !musicVideoAllowlist.has(np.trackId)) {
                runtime.cache.matched = false;
                runtime.cache.videoId = null;
                runtime.cache.blockedBy = 'age_limit_not_allowlisted';
            }
        }
    }

    // Plain-English explanation of why there's no video, so "nothing shows"
    // can be diagnosed by just opening this route in a browser mid-song.
    let mvReason = 'matched';
    if (!runtime.cache.matched) {
        const retry = verificationRetryState.get(np.trackId);
        const cachedNow = verifiedMusicVideoCache.has(np.trackId) ? verifiedMusicVideoCache.get(np.trackId) : undefined;
        if (runtime.cache.blockedBy) mvReason = runtime.cache.blockedBy;
        else if (cachedNow === null) mvReason = 'verified_no_video_passed_all_checks';
        else if (cachedNow && cachedNow.guessed) {
            // A match exists but only as a guess - never shown live (see the
            // cache branches above) until mvMaybeUpgradeGuess lands a real,
            // audio-measured offset.
            const upgradeRetry = mvUpgradeRetryState.get(np.trackId);
            mvReason = mvUpgradeInFlight.has(np.trackId) ? 'guessed_match_measuring_now'
                : upgradeRetry ? `guessed_match_awaiting_measurement_retrying (attempt ${upgradeRetry.attempts}, next try in ${Math.max(0, Math.round((upgradeRetry.notBefore - Date.now()) / 1000))}s)`
                : 'guessed_match_awaiting_measurement';
        }
        else if (verificationInFlight.has(np.trackId)) mvReason = 'verification_running_now';
        else if (retry) mvReason = `verification_inconclusive_retrying (attempt ${retry.attempts}, next try in ${Math.max(0, Math.round((retry.notBefore - Date.now()) / 1000))}s) - check server logs for [MV-MATCH]/[MUSIC VIDEO] errors`;
        else mvReason = 'verification_waiting_to_start';
        if (!MV_AUTO_MATCH && !runtime.cache.blockedBy) {
            mvReason = catalogLookup.status === 'disabled' ? 'catalog_row_disabled'
                : catalogLookup.status === 'no_video' ? 'catalog_row_has_no_youtube_video_yet'
                : catalogLookup.status === 'error' ? `catalog_unavailable (${catalogLookup.error})`
                : 'no_catalog_row';
        }
    }
    // The offset is read fresh from the verified cache on every poll so a
    // measured offset (see mvMaybeUpgradeGuess) replaces a guessed one while
    // the video is already playing - the display applies introOffsetMs live.
    const vcNow = verifiedMusicVideoCache.get(np.trackId);
    const fromCatalog = !!(runtime.cache.matched && runtime.cache.source === 'catalog');
    const offsetFromCache = !fromCatalog && !!(runtime.cache.matched && vcNow && vcNow.videoId === runtime.cache.videoId);
    // SYNC RULE (see the catalog hit above): for a catalog video (fromCatalog) this MUST stay exactly
    // row.startMs - never the measured/guessed cache value, never adjusted.
    const mvOffsetNow = offsetFromCache ? (vcNow.introOffsetMs || 0) : (runtime.cache.introOffsetMs || 0);
    res.json({
        displayLastPolledAt: runtime.displayLastPolledAt ? new Date(runtime.displayLastPolledAt).toISOString() : 'never (no display page has polled since server start)',
        displayTrace_newestFirst: Array.isArray(runtime.playerTrace) ? runtime.playerTrace : [],
        youtubeCheck: runtime.lastYtCheck || null,
        offsetSource: !runtime.cache.matched ? 'none' : fromCatalog ? 'catalog (start time set by a person)' : (offsetFromCache && vcNow.guessed) ? 'guessed (video is longer than the song; extra length assumed to be an intro)' : (offsetFromCache && vcNow.verified) ? 'measured from audio' : 'exact length match (offset 0)',
        reason: mvReason,
        catalog: { status: catalogLookup.status, via: catalogLookup.via || null, rowId: catalogLookup.row ? catalogLookup.row.id : null },
        detail: runtime.cache.matched ? undefined : verificationDiagCache.get(np.trackId),
        youtube: { apiKeySet: !!YOUTUBE_API_KEY, quotaUsedToday: youtubeQuotaUsedToday, quotaBudget: YOUTUBE_DAILY_QUOTA_BUDGET },
        enabled: true,
        matched: runtime.cache.matched,
        videoId: runtime.cache.videoId,
        title: np.title, artist: np.artist, year: np.year || null,
        introOffsetMs: mvOffsetNow,
        source: runtime.cache.source || null,
        videoKind: runtime.cache.kind || '',   // catalog "Video type" (video | visualizer | lyric | audio | blank)
        skips: runtime.cache.skips || [],      // catalog "Skip points": [{ fromMs, toMs }] in VIDEO time; the display jumps over each one
        trackId: np.trackId,
        progressMs: np.progressMs,
        durationMs: np.durationMs,
        isPlaying: np.isPlaying,
        // updatedAt = when Spotify's progress was actually read; serverNow = the
        // server's clock at this instant. The display uses the DIFFERENCE of the
        // two (both server clock) so its own clock being off can't skew sync.
        updatedAt: np.progressCapturedAt || np.updatedAt,
        serverNow: Date.now(),
        subtitlesEnabled: !!vcfg.musicVideoSubtitlesEnabled, lyricsStyle: vcfg.musicVideoLyricsStyle, visualsSig: visualsConfigSig(vcfg),
        videoOffsetMs: vcfg.musicVideoOffsetMs, infoPopupSeconds: vcfg.musicVideoInfoSeconds
    });
});

// ---------------------------------------------------------------------------
// Synced lyrics for the on-screen lyrics layer (replaces YouTube's own subtitles).
// Looked up on LRCLIB (free, no key) by artist / title / length and cached in
// memory (hits for a week, misses for an hour). Only TIME-SYNCED lyrics are used;
// a song with only plain lyrics, or none, simply shows nothing. This never touches
// the video sync - the display just reads the song clock it already has.
// ---------------------------------------------------------------------------
const LYRICS_CACHE = new Map();               // key -> { at, ttl, lines }
const LYRICS_HIT_TTL_MS = 7 * 24 * 3600 * 1000;
const LYRICS_MISS_TTL_MS = 3600 * 1000;
const LYRICS_CACHE_MAX = 2000;
const LYRICS_UA = 'dj-request-station (synced lyrics for the visuals display)';

// =========================================================
// LYRICS
// =========================================================

// "[01:23.45] text" (also [mm:ss] and [mm:ss.xxx], and several stamps on one line) -> [{ t (ms), text }] sorted.
function parseLrc(lrc) {
    const out = [];
    for (const raw of String(lrc || '').split(/\r?\n/)) {
        const stamps = [];
        let rest = raw;
        let m;
        while ((m = rest.match(/^\s*\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/))) {
            const frac = m[3] ? Number((m[3] + '00').slice(0, 3)) : 0;
            stamps.push(Number(m[1]) * 60000 + Number(m[2]) * 1000 + frac);
            rest = rest.slice(m[0].length);
        }
        if (!stamps.length) continue;                       // [ar:..] [ti:..] style tags, blanks
        const text = rest.replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, '').replace(/\s+/g, ' ').trim();   // drop word-level <mm:ss> stamps
        for (const t of stamps) out.push({ t, text });
    }
    out.sort((a, b) => a.t - b.t);
    return out;
}

// Spotify titles carry extras LRCLIB doesn't ("- Remastered 2011", "(feat. X)").
function lyricsCleanTitle(title) {
    return String(title || '')
        .replace(/\s+-\s+(?:\d{4}\s+)?(?:remaster(?:ed)?|live|mono|stereo|single|radio|album|deluxe|bonus|version|edit|mix).*$/i, '')
        .replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\b[^\)\]]*[\)\]]/ig, '')
        .replace(/\s*[\(\[]\s*(?:remaster(?:ed)?|live|mono|stereo|radio edit|single version|album version|deluxe)[^\)\]]*[\)\]]/ig, '')
        .replace(/\s+/g, ' ').trim();
}
function lyricsNorm(x) { return String(x || '').toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); }
function lyricsPrimaryArtist(artist) {
    return String(artist || '').split(/\s*(?:,|&|;|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bx\b|\band\b)\s*/i)[0].trim() || String(artist || '').trim();
}

async function lrclibJson(url) {
    try {
        const r = await fetch(url, { timeout: 6000, headers: { 'User-Agent': LYRICS_UA, 'Accept': 'application/json' } });
        if (!r.ok) return null;
        return await r.json();
    } catch (e) { return null; }
}

async function fetchSyncedLyrics(title, artist, durationMs) {
    const dur = Math.round((Number(durationMs) || 0) / 1000);
    const titles = [...new Set([String(title || '').trim(), lyricsCleanTitle(title)].filter(Boolean))];
    const artists = [...new Set([String(artist || '').trim(), lyricsPrimaryArtist(artist)].filter(Boolean))];
    const closeEnough = r => !dur || !r || !Number.isFinite(Number(r.duration)) || Math.abs(Number(r.duration) - dur) <= 6;
    const usable = r => r && r.syncedLyrics && !r.instrumental && closeEnough(r);

    // 1) exact signature (fast, precise)
    for (const t of titles) for (const a of artists) {
        const q = `track_name=${encodeURIComponent(t)}&artist_name=${encodeURIComponent(a)}` + (dur ? `&duration=${dur}` : '');
        const r = await lrclibJson(`https://lrclib.net/api/get?${q}`);
        if (usable(r)) return parseLrc(r.syncedLyrics);
    }
    // 2) fuzzy search, best length match that has synced lyrics
    for (const t of titles) for (const a of artists) {
        const list = await lrclibJson(`https://lrclib.net/api/search?track_name=${encodeURIComponent(t)}&artist_name=${encodeURIComponent(a)}`);
        if (!Array.isArray(list)) continue;
        // Several uploads can exist for one song (original, translations, romanisations) with near-identical lengths, and
        // which one came first in the list could change from day to day. Pick deterministically: exact title and artist
        // match first, then closest length, then the OLDEST upload (the original is normally uploaded before any translation).
        const nt = lyricsNorm(t), na = lyricsNorm(a);
        const score = r => (lyricsNorm(r.trackName) === nt ? 4 : 0) + (lyricsNorm(r.artistName) === na ? 4 : (na && lyricsNorm(r.artistName).includes(na) ? 2 : 0));
        // A different edit of the song has lyrics timed differently, so matching the length comes before matching names.
        const sameLength = r => (!dur || Math.abs((Number(r.duration) || dur) - dur) <= 2) ? 1 : 0;
        const best = list.filter(usable).sort((x, y) =>
            (sameLength(y) - sameLength(x)) ||
            (score(y) - score(x)) ||
            (Math.abs((Number(x.duration) || dur) - dur) - Math.abs((Number(y.duration) || dur) - dur)) ||
            ((Number(x.id) || Infinity) - (Number(y.id) || Infinity)))[0];
        if (best) return parseLrc(best.syncedLyrics);
    }
    return null;
}

app.get('/e/:slug/api/music-video/lyrics', publicReadLimiter, async (req, res) => {
    const title = String(req.query.title || '').slice(0, 200);
    const artist = String(req.query.artist || '').slice(0, 200);
    const durationMs = Number(req.query.durationMs) || 0;
    if (!title) return res.json({ lines: null });
    const key = (lyricsCleanTitle(title) + '|' + lyricsPrimaryArtist(artist) + '|' + Math.round(durationMs / 4000)).toLowerCase();
    const hit = LYRICS_CACHE.get(key);
    if (hit && Date.now() - hit.at < hit.ttl) return res.json({ lines: hit.lines });
    let lines = null;
    try { lines = await fetchSyncedLyrics(title, artist, durationMs); } catch (e) { lines = null; }
    if (lines && !lines.some(l => l.text)) lines = null;
    if (LYRICS_CACHE.size >= LYRICS_CACHE_MAX) LYRICS_CACHE.delete(LYRICS_CACHE.keys().next().value);
    LYRICS_CACHE.set(key, { at: Date.now(), ttl: lines ? LYRICS_HIT_TTL_MS : LYRICS_MISS_TTL_MS, lines });
    res.json({ lines });
});

// ---------------------------------------------------------------------------
// BPM for track names in DJ (Basic) mode. Spotify's own audio-features endpoint is closed to apps created after
// Nov 2024, so tempo comes from ReccoBeats (free, no key, takes Spotify track ids). Results are estimates, cached in
// memory (hits 30 days, misses 6 hours). Only Spotify track ids are sent to them. A lookup that fails just shows
// no BPM; nothing else depends on it.
// ---------------------------------------------------------------------------
const BPM_CACHE = new Map();                 // spotify track id -> { at, bpm (0 = none found) }
const BPM_HIT_TTL_MS = 30 * 24 * 3600 * 1000;
const BPM_MISS_TTL_MS = 6 * 3600 * 1000;
const BPM_CACHE_MAX = 20000;
const BPM_BATCH = 25;

// =========================================================
// BPM, KARAOKE & VIDEO FEEDBACK
// =========================================================

async function fetchBpmBatch(ids) {
    const found = new Map();
    try {
        const r = await fetch(`https://api.reccobeats.com/v1/audio-features?ids=${ids.join(',')}`, {
            timeout: 8000, headers: { 'Accept': 'application/json', 'User-Agent': LYRICS_UA }
        });
        if (!r.ok) return null;                                    // rate limit / outage: don't cache, try again later
        const body = await r.json();
        const items = Array.isArray(body) ? body : (body.content || body.audio_features || []);
        for (const it of items) {
            if (!it) continue;
            const href = String(it.href || it.track_href || it.uri || '');
            const m = href.match(/(?:track[\/:])([A-Za-z0-9]{22})/);
            const id = m ? m[1] : (/^[A-Za-z0-9]{22}$/.test(String(it.id || '')) ? it.id : null);
            const tempo = Number(it.tempo);
            if (id && Number.isFinite(tempo) && tempo > 0) found.set(id, Math.round(tempo));
        }
        // A single id with an answer we could not match back by href: it can only be that one.
        if (ids.length === 1 && !found.size && items.length === 1 && Number(items[0] && items[0].tempo) > 0) found.set(ids[0], Math.round(Number(items[0].tempo)));
    } catch (e) { return null; }
    return found;
}

app.get('/e/:slug/api/bpm', publicReadLimiter, async (req, res) => {
    const ids = [...new Set(String(req.query.ids || '').split(',').map(x => x.trim()).filter(x => /^[A-Za-z0-9]{22}$/.test(x)))].slice(0, 50);
    const out = {};
    const need = [];
    const now = Date.now();
    for (const id of ids) {
        const hit = BPM_CACHE.get(id);
        if (hit && now - hit.at < (hit.bpm ? BPM_HIT_TTL_MS : BPM_MISS_TTL_MS)) out[id] = hit.bpm;
        else need.push(id);
    }
    for (let i = 0; i < need.length; i += BPM_BATCH) {
        const chunk = need.slice(i, i + BPM_BATCH);
        const found = await fetchBpmBatch(chunk);
        if (found === null) continue;                              // couldn't ask: leave these out so the page asks again later
        for (const id of chunk) {
            const bpm = found.get(id) || 0;
            if (BPM_CACHE.size >= BPM_CACHE_MAX) BPM_CACHE.delete(BPM_CACHE.keys().next().value);
            BPM_CACHE.set(id, { at: Date.now(), bpm });
            out[id] = bpm;
        }
    }
    res.json({ bpm: out });
});

// Karaoke Mode feed: whether the mode is on, the style, and the song that is playing with its position, so the
// display can run full-screen lyrics without needing a matched video. (Lyrics themselves come from
// /api/music-video/lyrics above.)
app.get('/e/:slug/api/karaoke', publicReadLimiter, (req, res) => {
    const event = req.event;
    const vcfg = ensureVisualsConfigs(event);
    const np = event.cachedNowPlaying || {};
    res.json({
        enabled: !!vcfg.karaokeModeEnabled,
        style: vcfg.musicVideoLyricsStyle,
        trackId: np.trackId || null,
        title: np.title || '',
        artist: np.artist || '',
        durationMs: np.durationMs || 0,
        progressMs: np.progressMs || 0,
        isPlaying: !!np.isPlaying,
        updatedAt: np.progressCapturedAt || np.updatedAt || Date.now(),
        serverNow: Date.now()
    });
});

// The display tells the server what the YouTube player actually said (error
// code, stuck state), so the cause shows up in /api/music-video as displayReported.
app.post('/e/:slug/api/music-video/player-event', publicReadLimiter, (req, res) => {
    const { trackId, videoId, kind, detail } = req.body || {};
    const runtime = ensureMusicVideoRuntime(req.event);
    if (!Array.isArray(runtime.playerTrace)) runtime.playerTrace = [];
    runtime.playerTrace.unshift({
        at: new Date().toISOString().slice(11, 23),
        kind: String(kind || '').slice(0, 40), detail: String(detail == null ? '' : detail).slice(0, 200),
        videoId: String(videoId || '').slice(0, 20)
    });
    runtime.playerTrace.length = Math.min(runtime.playerTrace.length, 15);
    res.json({ success: true });
});

// A catalog video was picked by a person, so one bad moment (slow load, a
// wrong start time, a hiccup) must not ban it until the server restarts. A
// failure only holds it back for CATALOG_FAIL_HOLD_MS, and editing the row
// (new start time, new YouTube ID, anything) clears the hold straight away.
const CATALOG_FAIL_HOLD_MS = 2 * 60 * 1000;
function catalogRecentlyFailed(runtime, trackId, row) {
    const fails = runtime.catalogFails;
    if (!(fails instanceof Map)) return false;
    const at = fails.get(`${trackId}|${row.youtubeId}`);
    if (!at) return false;
    return Date.now() - at < CATALOG_FAIL_HOLD_MS && at > (row.updatedAt || 0);
}

// The display reports here when a video it was offered turned out not to
// actually work in practice - couldn't hold sync with the song, or errored
// at real playback time (region lock, an owner opt-out that only surfaces
// at play time, etc). Blacklisted per trackId+videoId pair so the next
// search for this SAME song excludes it and tries the next-best candidate,
// rather than silently offering the identical broken video again next time
// this track comes up.
app.post('/e/:slug/api/music-video/sync-failed', publicReadLimiter, (req, res) => {
    const event = req.event;
    const { trackId, videoId, keepCurrent } = req.body || {};
    if (typeof trackId !== 'string' || !trackId || typeof videoId !== 'string' || !videoId) {
        return res.status(400).json({ error: 'trackId and videoId are required.' });
    }
    const runtime = ensureMusicVideoRuntime(event);
    if (runtime.catalogServed instanceof Set && runtime.catalogServed.has(`${trackId}|${videoId}`)) {
        // Catalog video: short hold only (see catalogRecentlyFailed), never the permanent blacklist.
        if (!(runtime.catalogFails instanceof Map)) runtime.catalogFails = new Map();
        runtime.catalogFails.set(`${trackId}|${videoId}`, Date.now());
        if (!keepCurrent && runtime.cache.trackId === trackId) runtime.cache = { trackId, searchedTrackId: null, matched: false, videoId: null };
        return res.json({ success: true });
    }
    runtime.blacklist.add(`${trackId}|${videoId}`);
    // If this video was the server-wide "verified" answer for this song,
    // it's now known to be wrong in practice (whatever the audio check
    // thought) - clear it so the NEXT poll (here and at every other event
    // playing this song) re-verifies from scratch and tries a different
    // candidate, rather than everyone continuing to get handed the same
    // video straight from cache forever.
    const cachedMatch = verifiedMusicVideoCache.get(trackId);
    if (cachedMatch && cachedMatch.videoId === videoId) {
        verifiedMusicVideoCache.delete(trackId);
        events.scheduleMusicVideoCacheSave(musicVideoCacheSnapshot); // item 2: debounced Redis persist
    }
    // Force the next poll to search again instead of re-offering the
    // video that was just reported as not working.
    // keepCurrent: the video is already on screen and playing - it finishes.
    // Blacklisting it is enough; the next play of this track skips it.
    if (!keepCurrent && runtime.cache.trackId === trackId) {
        runtime.cache = { trackId, searchedTrackId: null, matched: false, videoId: null };
    }
    res.json({ success: true });
});

// ============================================================
// Fallback routes
// ============================================================

// Bare, un-slugged paths from old bookmarks/muscle memory - point people at
// the new event-creation flow instead of silently 404ing.
// Slugless host pages: like /manager, they open the event this device last used (see admin.html /
// scheduler.html). No saved event, or not logged in, sends them to /account?next=... to pick one.
app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});
app.get('/scheduler', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'scheduler.html'));
});

// Slugless pages, so each can be installed once as an Android app. Both read which
// event to use from this device (localStorage) - see kiosk.html / manager.html.
app.get('/kiosk', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'kiosk.html'));
});
app.get('/manager', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'manager.html'));
});

// Event creation now lives at its own explicit path - the bare root is the
// guest page (see below), not this. voterIdentityMiddleware isn't relevant
// here since there's no :slug yet to scope a cookie to.
// Old host pages now all live at /account
app.get(['/new', '/new-event'], (req, res) => {
    res.redirect('/account');
});

// Public list of songs that have a music video: Artist | Title | Video Type, A-Z by artist then title.
// Only rows that are switched ON and have a YouTube link are included (the others can't play). Cached for a minute.
let publicCatalogCsv = { at: 0, csv: '' };
app.get('/video-catalog.csv', async (req, res) => {
    try {
        if (!publicCatalogCsv.csv || Date.now() - publicCatalogCsv.at > 60 * 1000) {
            const rows = (await videoCatalog.list()).filter(r => r && r.enabled && r.youtubeId);
            const cmp = (a, b) => String(a || '').localeCompare(String(b || ''), 'en', { sensitivity: 'base', numeric: true });
            rows.sort((a, b) => cmp(a.artist, b.artist) || cmp(a.song, b.song));
            const KIND = { video: 'Music video', visualizer: 'Visualizer', lyric: 'Lyric video', audio: 'Audio' };
            const cell = (v) => {
                let t = String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
                if (/^[=+@]/.test(t)) t = "'" + t;                       // stop spreadsheets reading it as a formula
                return /[",]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
            };
            const lines = ['Artist,Title,Video Type'].concat(rows.map(r => [cell(r.artist), cell(r.song), cell(KIND[r.kind] || '')].join(',')));
            publicCatalogCsv = { at: Date.now(), csv: '\uFEFF' + lines.join('\r\n') + '\r\n' };   // BOM so Excel reads accents correctly
        }
        res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'inline; filename="cuelistr-video-catalogue.csv"', 'Cache-Control': 'public, max-age=60' });
        res.send(publicCatalogCsv.csv);
    } catch (e) {
        res.status(500).type('text/plain').send('Could not load the video catalogue right now.');
    }
});
// The public catalogue as a plain page that opens in a browser tab: just the table.
// Artist | Title | Video Type, A-Z by artist then title; only videos that are ON and have a YouTube link.
const PUBLIC_KIND_LABELS = { video: 'Music video', visualizer: 'Visualizer', lyric: 'Lyric video', audio: 'Audio' };
const htmlEsc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let publicCatalogPage = { at: 0, html: '' };
app.get('/video-catalogue', async (req, res) => {
    try {
        if (!publicCatalogPage.html || Date.now() - publicCatalogPage.at > 60 * 1000) {
            const cmp = (a, b) => String(a || '').localeCompare(String(b || ''), 'en', { sensitivity: 'base', numeric: true });
            const rows = (await videoCatalog.list()).filter(r => r && r.enabled && r.youtubeId && r.artist && r.song)
                .sort((a, b) => cmp(a.artist, b.artist) || cmp(a.song, b.song));
            const body = rows.map(r => `<tr><td>${htmlEsc(r.artist)}</td><td>${htmlEsc(r.song)}</td><td>${htmlEsc(PUBLIC_KIND_LABELS[r.kind] || '')}</td></tr>`).join('');
            publicCatalogPage = { at: Date.now(), html: `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Video Catalogue</title>
<link rel="icon" type="image/svg+xml" href="/assets/cuelistr-icon.svg">
<style>
body{margin:0;padding:24px 20px 48px;background:#fff;color:#000;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:15px}
table{width:100%;max-width:900px;margin:0 auto;border-collapse:collapse}
th{text-align:left;padding:8px 10px;border-bottom:2px solid #000}
td{padding:7px 10px;border-bottom:1px solid #ddd}
thead{display:table-header-group}tr{page-break-inside:avoid}
</style></head><body>
<table><thead><tr><th>Artist</th><th>Title</th><th>Video Type</th></tr></thead><tbody>${body}</tbody></table>
</body></html>` };
        }
        res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60' });
        res.send(publicCatalogPage.html);
    } catch (e) {
        res.status(500).type('text/plain').send('Could not load the video catalogue right now.');
    }
});
// Short link used in password reset emails
// Emailed reset links (/reset?u=..&t=..) keep working: the query string is passed on to /account.
app.get(['/reset', '/reset-password'], (req, res) => {
    const i = req.originalUrl.indexOf('?');
    res.redirect('/account' + (i === -1 ? '' : req.originalUrl.slice(i)));
});
// Host home page: sign up / log in, your events, create event, password. Must sit above the
// app.get('*') guest-page fallback or these paths just land on the guest page.
app.get('/account', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'account.html'));
});
// Help + support: user guide, FAQs and the support form. Linked from the admin and manager sidebars.
app.get(['/help', '/support'], (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'help.html'));
});
app.get('/landing', (req, res) => {
    res.redirect('/account');
});

// Opened from the "new account waiting" email. A button (rather than approving on the
// click itself) so mail scanners that pre-open links can't approve anyone by accident.
app.get('/approve', async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
    const username = typeof req.query.u === 'string' ? req.query.u : '';
    const token = typeof req.query.t === 'string' ? req.query.t : '';
    const page = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cuelistr - Approve account</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#121212;color:#fff;font-family:-apple-system,Segoe UI,Arial,sans-serif;padding:24px;box-sizing:border-box}
.c{background:#181818;border:1px solid #282828;border-radius:14px;padding:28px;max-width:420px;width:100%}h1{margin:0 0 10px;font-size:1.4rem}p{color:#b3b3b3;line-height:1.5}
button{width:100%;background:#fff;color:#000;border:none;border-radius:8px;padding:14px;font-weight:700;font-size:1rem;cursor:pointer}button:hover{background:#1DB954;color:#fff}button:disabled{opacity:.5}</style></head><body><div class="c">${body}</div></body></html>`;
    const user = events.isValidUsername(username) ? await events.getUser(username) : null;
    if (!user || !approvalTokenOk(user, token)) {
        return res.status(400).send(page('<h1>Link not valid</h1><p>This approval link is wrong or the account no longer exists. You can approve accounts from the Master page.</p>'));
    }
    if (user.approved !== false) return res.send(page(`<h1>Already approved</h1><p>${escEmail(user.username)} can already log in.</p>`));
    const payload = JSON.stringify({ username: user.username, token }).replace(/</g, '\\u003c');
    res.send(page(`<h1>Approve ${escEmail(user.username)}?</h1><p>${escEmail(user.email)} will get an email saying they can log in and create events.</p>
<button id="b">Approve</button><p id="m"></p>
<script>
var d = ${payload}, b = document.getElementById('b'), m = document.getElementById('m');
b.onclick = function () {
  b.disabled = true; b.textContent = 'Approving...';
  fetch('/api/account/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) })
    .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
    .then(function (r) {
      if (!r.ok) { b.disabled = false; b.textContent = 'Approve'; m.textContent = r.j.error || 'Could not approve.'; return; }
      b.style.display = 'none';
      m.textContent = r.j.emailed ? 'Approved. They have been emailed.' : 'Approved, but the email to them could not be sent.';
    })
    .catch(function () { b.disabled = false; b.textContent = 'Approve'; m.textContent = 'Could not reach the server.'; });
};
</script>`));
});
app.get(['/request', '/join', '/app', '/cuelistr'], (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// The single guest URL. With no event chosen yet, index.html renders itself
// in a "no venue selected" state (empty queue, disabled search) and the
// guest picks a venue from the sidebar's Change Venue screen without ever
// navigating away from this path. Every other unmatched path also falls
// back here rather than to new-event.html, per the "always go to the guest
// page" requirement - only /new and /admin /kiosk (redirected above) lead to
// anything else.
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// =========================================================
// SHUTDOWN & STARTUP
// =========================================================

// Flush any debounced-but-not-yet-written event saves on shutdown.
async function shutdown() {
    await events.flushAllSaves();
    await events.flushMusicVideoCacheSave(musicVideoCacheSnapshot); // item 2
    await events.flushFamilyListsSave(familyListsSnapshot); // item 8
    process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

app.listen(PORT, async () => {
    console.log(`[SERVER] Running on port ${PORT}`);
    if (!CLIENT_ID || !CLIENT_SECRET) {
        console.warn('==========================================================');
        console.warn('[SERVER] SPOTIFY_CLIENT_ID and/or SPOTIFY_CLIENT_SECRET are');
        console.warn('not set. Search and song requests will not work until both');
        console.warn('are set in your environment variables and the server is');
        console.warn('redeployed/restarted.');
        console.warn('==========================================================');
    }
    // Item 2: seed the in-memory verifiedMusicVideoCache from Redis before
    // anything else runs, so a restart/redeploy doesn't throw away prior
    // audio-verification work. Loaded here (not at module load time, above)
    // because it needs the network, and nothing tries to read the cache
    // before the server is actually accepting requests.
    try {
        const persisted = await events.loadMusicVideoCache();
        const needsNullPurge = persisted[MV_CACHE_SCHEMA_KEY] !== MV_CACHE_SCHEMA_VERSION;
        let purgedNulls = 0;
        for (const [trackId, result] of Object.entries(persisted)) {
            if (trackId === MV_CACHE_SCHEMA_KEY) continue;
            if (needsNullPurge && result === null) { purgedNulls++; continue; }
            verifiedMusicVideoCache.set(trackId, result);
        }
        console.log(`[SERVER] Loaded ${verifiedMusicVideoCache.size} cached music-video verification(s) from Redis.` +
            (needsNullPurge ? ` Dropped ${purgedNulls} legacy "no match" entr${purgedNulls === 1 ? 'y' : 'ies'} (may have been recorded during quota/ytdl failures) - they will be re-verified.` : ''));
        if (needsNullPurge) events.scheduleMusicVideoCacheSave(musicVideoCacheSnapshot);
    } catch (err) {
        console.error('[SERVER] Failed to load persisted music-video cache:', err.message);
    }
    // Item 8: seed the denylist/allowlist the same way, before anything else
    // runs - a track shouldn't be able to slip past a restart-cleared
    // denylist for even one request.
    try {
        const persisted = await events.loadFamilyLists();
        for (const trackId of persisted.denylist) musicVideoDenylist.add(trackId);
        for (const [trackId, entry] of Object.entries(persisted.allowlist)) musicVideoAllowlist.set(trackId, entry);
        console.log(`[SERVER] Loaded family-mode lists from Redis: ${musicVideoDenylist.size} denylisted, ${musicVideoAllowlist.size} allowlisted.`);
    } catch (err) {
        console.error('[SERVER] Failed to load persisted family-mode lists:', err.message);
    }
    // Item 5: warm the NSFWJS model now rather than on the first frame check
    // of the night, so an event's very first music video isn't the one that
    // eats a multi-second model-load cold start. A failure here is logged
    // once and clearly, rather than silently surfacing later as every
    // checkFrameSafety call quietly reporting "not flagged".
    // The frame-moderation model only served the old automatic video matching. With catalog-only videos it isn't
    // needed (family mode uses each catalog row's own NSFW flag), so it is not loaded.
    if (!MV_AUTO_MATCH) {
        console.log('[SERVER] Music videos come from the catalog only: no automatic matching, and no moderation model is loaded.');
    } else {
        let fullInstall = true;
        try { require.resolve('nsfwjs'); require.resolve('@tensorflow/tfjs-node'); } catch (e) { fullInstall = false; }
        if (!fullInstall) {
            console.log('[SERVER] Basic install detected (music-video packages not present) - skipping moderation model and music-video features. Events in Full mode need the full package.json.');
        } else try {
            await getNsfwModel();
            console.log('[SERVER] NSFWJS moderation model loaded from', NSFW_MODEL_PATH);
        } catch (e) {
            console.error('[SERVER] NSFWJS model failed to load - moderation checks will report "not flagged" (i.e. moderation is effectively OFF) until this is fixed. Run `node scripts/fetch-nsfw-model.js` and redeploy. Error:', e.message);
        }
    }
    // Bring every event with the Music Scheduler on back into memory, so its
    // playlist switches keep firing after a restart/redeploy even if nobody has
    // opened one of its pages yet.
    try {
        const n = await events.preloadSchedulerEvents();
        console.log(`[SERVER] Preloaded ${n} event(s) with the Music Scheduler enabled.`);
    } catch (err) {
        console.error('[SERVER] Failed to preload scheduler events:', err.message);
    }
    await getSpotifyToken();
});
