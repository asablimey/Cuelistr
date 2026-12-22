const crypto = require('crypto');
const fetch = require('node-fetch');
const { promisify } = require('util');
const scryptAsync = promisify(crypto.scrypt);

// --- Upstash Redis (free tier) as the persistence layer -------------------
// Render's free plan spins the whole instance down after idle time and wipes
// its local disk on every redeploy, so anything written to `data/events` on
// disk was lost constantly. Upstash's free tier (10k commands/day, 256MB) is
// a hosted Redis reachable over plain HTTPS/REST - no TCP driver, no
// connection pool to reconnect after a cold start, just fetch() calls. Each
// event is stored as one JSON string under key `event:<slug>`, which mirrors
// the old "one JSON file per event" model almost exactly.
//
// Setup (one-time, both free):
//   1. Create a database at https://console.upstash.com (Redis, free tier)
//   2. Copy the "UPSTASH_REDIS_REST_URL" and "UPSTASH_REDIS_REST_TOKEN"
//   3. Add them as environment variables in Render's dashboard
// .trim() guards against leading/trailing whitespace; replacing any
// embedded whitespace/newline characters guards against a token that got
// split across lines by a dashboard's paste handling - either case produces
// the same "is not a legal HTTP header value" crash from node-fetch since
// HTTP header values can't contain raw whitespace/control characters.
function sanitizeEnvValue(v) {
    return (v || '').replace(/\s+/g, '').trim();
}
const UPSTASH_URL = sanitizeEnvValue(process.env.UPSTASH_REDIS_REST_URL);
const UPSTASH_TOKEN = sanitizeEnvValue(process.env.UPSTASH_REDIS_REST_TOKEN);

if (!UPSTASH_URL || !UPSTASH_TOKEN) {
    console.error('[EVENTS] Missing UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN env vars.');
    console.error('[EVENTS] Events will not persist across restarts. See eventStore.js header for setup.');
}

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/; // e.g. "prom-2026", 2-40 chars, lowercase/digits/hyphens

function isValidSlug(slug) {
    return typeof slug === 'string' && SLUG_PATTERN.test(slug);
}

function eventKey(slug) {
    return `event:${slug}`;
}

// --- Accounts -------------------------------------------------------------
// A thin layer alongside events: an account just needs a username, an email
// (for password-reset lookups), and a password hash. It does NOT replace an
// event's own admin password - it's a third accepted credential (see
// requireAdminAuth in server.js), and the thing that gates event creation on
// new-event.html now that anyone-can-create is going away.
const USERNAME_PATTERN = /^[a-z0-9_-]{3,30}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidUsername(username) {
    return typeof username === 'string' && USERNAME_PATTERN.test(username.toLowerCase());
}

function isValidEmail(email) {
    return typeof email === 'string' && email.length <= 254 && EMAIL_PATTERN.test(email.trim());
}

function userKey(username) {
    return `user:${username.toLowerCase()}`;
}

function emailIndexKey(email) {
    return `email-index:${email.trim().toLowerCase()}`;
}

// One Redis SET per account listing the slugs they've created - lets "My
// Events" be a single SMEMBERS instead of scanning every event ever made.
function userEventsKey(username) {
    return `user-events:${username.toLowerCase()}`;
}

// ==========================================================
// REDIS ACCESS (low-level)
// ==========================================================

// Upstash's REST API takes commands as a path-segment array, e.g.
// GET /GET/mykey  or  POST /SET  with body ["SET","mykey","value"].
// Using the pipeline-free single-command form here since event payloads can
// be large (SET body as JSON) and this keeps each call self-contained.
async function redis(command) {
    if (!UPSTASH_URL || !UPSTASH_TOKEN) {
        throw new Error('Upstash not configured (missing/invalid env vars)');
    }
    const res = await fetch(UPSTASH_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${UPSTASH_TOKEN}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(command)
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Upstash error ${res.status}: ${text}`);
    }
    const data = await res.json();
    if (data.error) throw new Error(`Upstash error: ${data.error}`);
    return data.result;
}

async function redisGet(key) {
    return redis(['GET', key]);
}

async function redisSet(key, value) {
    return redis(['SET', key, value]);
}

async function redisDel(key) {
    return redis(['DEL', key]);
}

// SADD/SREM/SMEMBERS on a single "event-index" set let us list every slug
// without doing a KEYS scan (which Upstash discourages / rate-limits harder).
const INDEX_KEY = 'event-index';

async function redisIndexAdd(slug) {
    return redis(['SADD', INDEX_KEY, slug]);
}

async function redisIndexRemove(slug) {
    return redis(['SREM', INDEX_KEY, slug]);
}

async function redisIndexMembers() {
    const members = await redis(['SMEMBERS', INDEX_KEY]);
    return Array.isArray(members) ? members : [];
}

// ==========================================================
// EVENT STATE: DEFAULT SHAPE
// ==========================================================

// Fresh state for a brand new event - mirrors what used to be hardcoded
// module-level globals in the single-tenant version of server.js.
function blankEventState(slug, eventName, adminPasswordHash, venue) {
    return {
        slug,
        adminPasswordHash,
        createdAt: Date.now(),

        // The account that created this event, if any (null for events made
        // before accounts existed, or in the unlikely case account lookup
        // fails at creation time). Purely additive to adminPasswordHash -
        // requireAdminAuth in server.js accepts EITHER this account's
        // current password OR the event's own password OR the master
        // password. Never used to restrict who can manage the event, only
        // to add one more valid way in.
        ownerUsername: null,

        // Optional venue pin, set at creation time from the map picker on
        // new-event.html. All three are null together when the organizer
        // skipped the location step - never partially set.
        venueLatitude: venue && typeof venue.latitude === 'number' ? venue.latitude : null,
        venueLongitude: venue && typeof venue.longitude === 'number' ? venue.longitude : null,
        venueName: venue && typeof venue.venueName === 'string' ? venue.venueName.trim().slice(0, 120) : null,

        systemConfigs: {
            maxCredits: 3,
            countdownLength: 60,
            requestsAllowed: true,
            explicitBlockActive: false,
            radioEditsOnly: false,
            eventName: eventName || slug,
            queueCapEnabled: false,
            maxQueueLength: 50,
            genreFilter: [],
            decadeFilter: [],
            // Check-in radius (meters) around the pinned venue location -
            // see REQUEST_RADIUS_METERS in server.js, which this overrides
            // per-event once an admin changes it on the new Location
            // settings tab. On by default; switching locationLockEnabled
            // off lets anyone request from anywhere, regardless of distance
            // from the venue.
            locationLockEnabled: true,
            locationRadiusMeters: 300,
            guestSpotifyConnectEnabled: false,
            spotifyAutoQueueEnabled: true,
            // 'full' = everything; 'basic' = guests search + request, DJ sees
            // the queue and plays it. Enforced server-side (see siteModeGate
            // in server.js), not just hidden in the UI.
            siteMode: 'basic',
            // 'public' = listed on the guest map and venues page; 'link' = only
            // reachable by the event's own link/QR code. Enforced in
            // getActiveEventsSummary, so it never leaves the server.
            listingVisibility: 'public',
            // Whatever's actually live right now - manual switch or
            // scheduled one, updated the moment either actually takes
            // effect. Purely a "what's playing" readout; not the thing to
            // revert to (see fallbackPlaylistUri below).
            lastSwitchedPlaylist: '',
            // The admin's own baseline pick from the Fallback Playlist box
            // on the settings page - set ONLY by that manual action, never
            // touched by the scheduler. This is what a scheduler gap (a
            // stretch of time no rule covers) seamlessly hands back to.
            // Kept separate from lastSwitchedPlaylist so the scheduler
            // overwriting "what's playing" all day doesn't erase the
            // admin's actual baseline choice.
            fallbackPlaylistUri: ''
        },
        kioskConfigs: {
            requestsAllowed: true,
            spotifyConnectEnabled: false,
            maxCredits: 3,
            countdownLength: 60,
            displayOnlyMode: false,
            alwaysOn: false
        },

        activeQueue: [],
        playedHistory: [],
        requestLog: [],
        queueHistoryLog: [],

        // Powers the "N-song gap" rule (see SONG_REQUEST_GAP in server.js): every
        // time a track leaves the active queue (played OR dropped), this counter
        // ticks up by one and the track's id is stamped with the count it left
        // on. A later request for that same id is blocked until the counter has
        // advanced far enough past that stamp - i.e. until enough *other* songs
        // have come and gone in between. Persists for the life of the event
        // (never reset, never trimmed), unlike queueHistoryLog which caps at
        // 3000 entries - this is a tiny id->number map, not a growing log.
        songDepartureCounter: 0,
        songLastDeparture: {}, // trackId -> songDepartureCounter value at departure

        // Plain objects instead of Maps so this round-trips through
        // JSON.stringify/parse with no extra conversion step.
        voterCreditState: {},   // voterId -> { available, lastRefill }
        voterLastVoteAt: {},    // voterId -> timestamp
        voterLastRequestAt: {}, // voterId -> timestamp

        // voterId -> { label, blockedAt }. A blocked guest's requests/votes
        // are rejected server-side (see requireNotBlocked in server.js) -
        // the label is just whatever name they were last seen requesting
        // under, purely so the admin dashboard can show who this is.
        blockedVoters: {},

        // artistId -> { name, blockedAt }. Every track by this artist (matched
        // on the track's primary artist) is filtered out of guest search and
        // rejected if requested directly by ID.
        blockedArtists: {},

        // trackId -> { name, artist, blockedAt }. Same idea as blockedArtists
        // but for one specific song rather than everything by an artist.
        blockedTracks: {},

        // voterId -> { label, lastSeenAt }. A running directory of every guest
        // who's successfully had a track verified through /api/request or
        // /api/kiosk-request, keyed by their server-issued identity - powers
        // the "block a guest by name" list in the admin Blocked tab. Guests
        // don't have accounts, so `label` is just whatever name they were
        // last seen requesting under, overwritten on every new request.
        voterNames: {},

        spotify: {
            djRefreshToken: null,
            djAccessToken: null,
            djAccessTokenExpiresAt: 0,
            pendingLoginState: null
        },

        lastSyncedNowPlayingId: null,

        // Old one-song-ahead marker; only read to carry over a queue saved by an earlier version.
        pushedNextTrackId: null,
        cachedNowPlaying: {
            connected: false, isPlaying: false, trackId: null, title: null,
            artist: null, artwork: null, progressMs: 0, durationMs: 0,
            updatedAt: Date.now(), upcoming: [],
            deviceName: null, volumePercent: null, shuffleState: false, repeatState: 'off'
        },

        // --- Music Scheduler ---------------------------------------------
        // A day/time timetable that drives playlist switches, volume, and
        // requests-open/closed automatically (see tickMusicScheduler in
        // server.js). `playlists` is the small named palette an admin builds
        // up on the Scheduler page (label + Spotify playlist URI); `rules`
        // are the actual timeline blocks, each referencing a playlist by id.
        //
        // Ambient Visuals rules are a second, independent kind of block on
        // the same `rules` array (see `laneType` below) - they don't play
        // music at all, so they never reference `playlists`/`playlistId`.
        // Instead each one directly owns an ordered list of media ids
        // (pointing into `ambientMedia` below) plus how long to hold each
        // photo on screen. They're free to run at the same time as a
        // crowdDJ/Karaoke block since visuals and audio aren't competing
        // for the same output - see the separate per-lane overlap check in
        // the POST /api/admin/scheduler route in server.js.
        musicScheduler: {
            enabled: false,
            playlists: [], // { id, label, uri, type: 'crowddj'|'karaoke' }
            // { id, laneType, days: [0-6], start: "HH:MM", end: "HH:MM",
            //   name (optional - admin-chosen label shown on the block
            //     instead of the auto-generated playlist/filename title),
            //   -- music blocks (laneType 'crowddj'/'karaoke', or omitted
            //      for anything saved before laneType existed) --
            //   playlistId, volume: null|0-100, requestsAllowed: null|boolean,
            //   -- ambient blocks (laneType 'ambient') --
            //   mediaIds: [ambientMedia id, ...], photoDurationSec: number }
            rules: [],
            // IANA zone (e.g. "Pacific/Auckland") that every rule's HH:MM is
            // read in - set from the DJ's browser the first time they save
            // the schedule (see scheduler.html). Null until then, which
            // tickMusicScheduler in server.js falls back to server-local
            // time for (almost certainly wrong for the actual venue).
            timezone: null
        },

        // Media library backing Ambient Visuals blocks - every photo/video
        // an admin has ever uploaded for this event, regardless of which (if
        // any) block currently uses it. Uploaded directly from the browser
        // to Cloudinary (see the ambient-media routes in server.js), so
        // this only ever stores the resulting metadata, never file bytes.
        // { id, url, filename, type: 'photo'|'video', createdAt }
        ambientMedia: [],

        // Runtime-only bookkeeping for the scheduler - not meant to be
        // edited by hand, just persisted so a server restart mid-transition
        // doesn't lose track of a switch that was waiting to happen.
        // activeRuleId: whichever rule the clock currently says should be
        // "on", used to detect boundary crossings. pendingSwitchUri/Label:
        // set the moment a boundary is crossed and the playlist actually
        // needs to change; cleared once the seamless handoff (see
        // tickMusicScheduler) has actually fired.
        schedulerRuntime: {
            activeRuleId: null,
            pendingSwitchUri: null,
            pendingSwitchLabel: null
        }
    };
}

// In-memory cache of loaded events: slug -> event object. This is the live
// working copy every route reads/mutates directly; writes to Redis are what
// make that copy durable across restarts/deploys/idle-sleeps.
const cache = new Map();

// ==========================================================
// EVENT SAVING & LOADING
// ==========================================================

// slug -> true once we've confirmed (via Redis) that it exists, so repeated
// getEvent() calls for a live event don't need a network round-trip just to
// check existence - the cache being populated already implies existence.
async function existsRemotely(slug) {
    try {
        const raw = await redisGet(eventKey(slug));
        return raw != null;
    } catch (err) {
        console.error(`[EVENTS] existsRemotely("${slug}") failed:`, err.message);
        return false;
    }
}

async function loadFromRedis(slug) {
    try {
        const raw = await redisGet(eventKey(slug));
        if (raw == null) return null;
        return JSON.parse(raw);
    } catch (err) {
        console.error(`[EVENTS] Failed to load "${slug}" from Redis:`, err.message);
        return null;
    }
}

// Debounced per-slug writes so a burst of votes/requests doesn't hit Redis on
// every single mutation - callers just call scheduleSave(slug) after any
// change and this coalesces writes that land within the same window. This
// also matters for staying comfortably inside Upstash's free daily command
// quota, since a naive "write on every mutation" approach burns through it
// fast on a busy event.
const pendingSaves = new Map(); // slug -> Timeout
const SAVE_DEBOUNCE_MS = 1500;

async function writeToRedisNow(slug) {
    const event = cache.get(slug);
    if (!event) return;
    try {
        await redisSet(eventKey(slug), JSON.stringify(event));
    } catch (err) {
        console.error(`[EVENTS] Failed to save "${slug}" to Redis:`, err.message);
        // Try again shortly rather than leaving the change only in memory.
        // scheduleSave ignores the call if a save is already pending.
        if (cache.has(slug)) setTimeout(() => scheduleSave(slug), 5000);
    }
}

function scheduleSave(slug) {
    if (pendingSaves.has(slug)) return;
    const timeout = setTimeout(() => {
        pendingSaves.delete(slug);
        writeToRedisNow(slug).catch(err => console.error(`[EVENTS] Debounced save failed for "${slug}":`, err.message));
    }, SAVE_DEBOUNCE_MS);
    pendingSaves.set(slug, timeout);
}

// Flushes every pending write immediately - used on shutdown so a debounce
// window in flight doesn't silently drop the last few minutes of a night.
async function flushAllSaves() {
    const slugs = [];
    for (const [slug, timeout] of pendingSaves.entries()) {
        clearTimeout(timeout);
        slugs.push(slug);
    }
    pendingSaves.clear();
    await Promise.all(slugs.map(slug => writeToRedisNow(slug)));
}

// --- Music-video verification cache (global, not per-event) ---------------
// Persists verifiedMusicVideoCache (see server.js's findAudioVerifiedMusicVideo
// / triggerMusicVideoVerification) across restarts and deploys, so audio-
// verification work already done for a track - a real ffmpeg download and
// cross-correlation, not a cheap lookup - isn't thrown away every time the
// process restarts. Stored as a single JSON blob (an object keyed by
// trackId, same shape as the in-memory Map it mirrors) rather than one
// Redis key per track: this dataset is small and flat compared to the
// per-event blobs above, so it doesn't need its own index/eviction
// machinery, just one key.
const MUSIC_VIDEO_CACHE_KEY = 'music-video-cache';

// Called once at server startup, before the first verification can run -
// see app.listen in server.js. Returns a plain object (trackId -> result),
// or {} if nothing's been saved yet / the load fails, so callers can seed
// their in-memory Map straight from it without a null check.
async function loadMusicVideoCache() {
    try {
        const raw = await redisGet(MUSIC_VIDEO_CACHE_KEY);
        if (raw == null) return {};
        return JSON.parse(raw);
    } catch (err) {
        console.error('[EVENTS] Failed to load music-video cache from Redis:', err.message);
        return {};
    }
}

// Debounced the same way per-event writes are above (SAVE_DEBOUNCE_MS) -
// without this, a queue's worth of tracks all resolving verification within
// a few seconds of each other (see the eager, queue-time trigger) would
// otherwise hit Redis once per track instead of once per burst. `getSnapshot`
// is a function, not a value, and is only called once the debounce window
// actually fires - so the write always reflects everything added during
// that window, not just whatever existed the moment the timer was first
// scheduled.
let musicVideoCacheSaveTimeout = null;
function scheduleMusicVideoCacheSave(getSnapshot) {
    if (musicVideoCacheSaveTimeout) return;
    musicVideoCacheSaveTimeout = setTimeout(async () => {
        musicVideoCacheSaveTimeout = null;
        try {
            await redisSet(MUSIC_VIDEO_CACHE_KEY, JSON.stringify(getSnapshot()));
        } catch (err) {
            console.error('[EVENTS] Failed to save music-video cache to Redis:', err.message);
        }
    }, SAVE_DEBOUNCE_MS);
}

// Mirrors flushAllSaves() above - called from the same shutdown handler in
// server.js so a debounce window still in flight doesn't drop whatever
// verification work finished right before the process went down.
async function flushMusicVideoCacheSave(getSnapshot) {
    if (musicVideoCacheSaveTimeout) {
        clearTimeout(musicVideoCacheSaveTimeout);
        musicVideoCacheSaveTimeout = null;
    }
    try {
        await redisSet(MUSIC_VIDEO_CACHE_KEY, JSON.stringify(getSnapshot()));
    } catch (err) {
        console.error('[EVENTS] Failed to flush music-video cache to Redis:', err.message);
    }
}

// Mirrors loadMusicVideoCache/scheduleMusicVideoCacheSave/flushMusicVideoCacheSave
// above, but for item 8's family-mode safety lists rather than the technical
// match cache. Deliberately global (one key, not per-event) - the denylist in
// particular is meant to be a hard block everywhere, not something that has
// to be re-added at every event. Stored together as one blob (denylist +
// allowlist) since they're small, related, and always read/written together
// by the admin surface that manages them - no reason to split into two Redis
// keys and two debounce timers for data this size.
const FAMILY_LISTS_KEY = 'music-video-family-lists';

// ==========================================================
// FAMILY MODE LISTS (global)
// ==========================================================

// Called once at server startup alongside loadMusicVideoCache - see app.listen
// in server.js. Returns { denylist: [], allowlist: {} } if nothing's been
// saved yet / the load fails, so callers can seed both in-memory structures
// straight from it without a null check.
async function loadFamilyLists() {
    try {
        const raw = await redisGet(FAMILY_LISTS_KEY);
        if (raw == null) return { denylist: [], allowlist: {} };
        const parsed = JSON.parse(raw);
        return {
            denylist: Array.isArray(parsed.denylist) ? parsed.denylist : [],
            allowlist: (parsed.allowlist && typeof parsed.allowlist === 'object') ? parsed.allowlist : {}
        };
    } catch (err) {
        console.error('[EVENTS] Failed to load family-mode lists from Redis:', err.message);
        return { denylist: [], allowlist: {} };
    }
}

// Debounced the same way scheduleMusicVideoCacheSave is - `getSnapshot` is a
// function, called only once the debounce window fires, so a burst of admin
// edits in quick succession still lands as one write reflecting all of them.
let familyListsSaveTimeout = null;
function scheduleFamilyListsSave(getSnapshot) {
    if (familyListsSaveTimeout) return;
    familyListsSaveTimeout = setTimeout(async () => {
        familyListsSaveTimeout = null;
        try {
            await redisSet(FAMILY_LISTS_KEY, JSON.stringify(getSnapshot()));
        } catch (err) {
            console.error('[EVENTS] Failed to save family-mode lists to Redis:', err.message);
        }
    }, SAVE_DEBOUNCE_MS);
}

// Mirrors flushMusicVideoCacheSave - called from the same shutdown handler in
// server.js so a debounce window still in flight doesn't drop a last-minute
// admin edit to either list.
async function flushFamilyListsSave(getSnapshot) {
    if (familyListsSaveTimeout) {
        clearTimeout(familyListsSaveTimeout);
        familyListsSaveTimeout = null;
    }
    try {
        await redisSet(FAMILY_LISTS_KEY, JSON.stringify(getSnapshot()));
    } catch (err) {
        console.error('[EVENTS] Failed to flush family-mode lists to Redis:', err.message);
    }
}

// slug -> last time it was touched via getEvent. Used only to decide what's
// safe to drop from the in-memory cache below; has no effect on the data
// itself, which always lives in Redis regardless of cache state.
const lastAccess = new Map();

// ==========================================================
// EVENT LOOKUP & MEMORY CLEANUP
// ==========================================================

// NOTE: this becomes async (unlike the old disk version) since a cache miss
// now means a network call to Redis instead of a local fs read. Every
// call site in server.js already does `await events.getEvent(...)` or
// receives the resolved value via async route handlers, so this is safe.
// Events saved before the Music Scheduler existed won't have these fields at
// all (Redis just returns whatever was written at the time) - back them in
// with fresh defaults rather than letting every scheduler code path have to
// null-check its way down to event.musicScheduler.rules. Mutates in place
// and only ever adds missing pieces, never overwrites something that's
// already there.
function ensureSchedulerDefaults(event) {
    if (!event.musicScheduler || typeof event.musicScheduler !== 'object') {
        event.musicScheduler = { enabled: false, playlists: [], rules: [], timezone: null };
    } else {
        if (!Array.isArray(event.musicScheduler.playlists)) event.musicScheduler.playlists = [];
        if (!Array.isArray(event.musicScheduler.rules)) event.musicScheduler.rules = [];
        if (typeof event.musicScheduler.enabled !== 'boolean') event.musicScheduler.enabled = false;
        if (typeof event.musicScheduler.timezone !== 'string') event.musicScheduler.timezone = null;
    }
    if (!event.schedulerRuntime || typeof event.schedulerRuntime !== 'object') {
        event.schedulerRuntime = { activeRuleId: null, pendingSwitchUri: null, pendingSwitchLabel: null };
    }
    // Events saved before Ambient Visuals existed won't have this at all -
    // back it in as an empty library rather than making every ambient-media
    // route null-check event.ambientMedia before touching it.
    if (!Array.isArray(event.ambientMedia)) {
        event.ambientMedia = [];
    }
    // Events saved before the fallback/scheduled split existed only have
    // lastSwitchedPlaylist. Seed fallbackPlaylistUri from it once so a gap
    // in the timetable has something to hand back to, instead of silently
    // being an empty string on every pre-existing event.
    if (event.systemConfigs && typeof event.systemConfigs.fallbackPlaylistUri !== 'string') {
        event.systemConfigs.fallbackPlaylistUri = event.systemConfigs.lastSwitchedPlaylist || '';
    }
    // Events saved before Basic/Full mode existed.
    if (event.systemConfigs) {
        const sc = event.systemConfigs;
        if (sc.siteMode !== 'basic' && sc.siteMode !== 'full') sc.siteMode = 'full';
        // Events saved before Public / Link only existed stay listed, as they were.
        if (sc.listingVisibility !== 'public' && sc.listingVisibility !== 'link') sc.listingVisibility = 'public';
    }
    return event;
}

async function getEvent(slug) {
    lastAccess.set(slug, Date.now());
    if (cache.has(slug)) return cache.get(slug);
    const loaded = await loadFromRedis(slug);
    if (!loaded) return null;
    ensureSchedulerDefaults(loaded);
    cache.set(slug, loaded);
    return loaded;
}

// Without this, every event ever created stays in memory for the life of
// the process - anyone can create events with no auth (see POST /api/events),
// so unbounded cache growth is an easy, unauthenticated memory-exhaustion
// path. Evicting an idle event just means the next request for it pays one
// Redis read to reload it; nothing is lost since a save always happens
// before eviction is even considered.
const CACHE_IDLE_EVICT_MS = 1000 * 60 * 60 * 2; // 2 hours untouched
const CACHE_SWEEP_INTERVAL_MS = 1000 * 60 * 15;
function evictIdleEvents() {
    const now = Date.now();
    for (const slug of cache.keys()) {
        if (pendingSaves.has(slug)) continue; // never evict something with an unsaved write pending
        // An event whose Music Scheduler is switched on must stay loaded: the scheduler
        // only ticks for events held in memory, so evicting it would silently stop
        // its playlist switches until someone happened to open one of its pages.
        const cached = cache.get(slug);
        if (cached && cached.musicScheduler && cached.musicScheduler.enabled) continue;
        const touched = lastAccess.get(slug) || 0;
        if (now - touched > CACHE_IDLE_EVICT_MS) {
            cache.delete(slug);
            lastAccess.delete(slug);
        }
    }
}
setInterval(evictIdleEvents, CACHE_SWEEP_INTERVAL_MS);

// ==========================================================
// CREATING EVENTS & EVENT PASSWORDS
// ==========================================================

// Copies over a whitelisted, type-checked subset of another event's
// systemConfigs/kioskConfigs onto a freshly-created blank event - powers
// "duplicate this event as a template" from admin.html (see
// GET /e/:slug/api/admin/export-template in server.js). Deliberately never
// touches eventName, venue, requestsAllowed, genre/decade keyword validity
// (that list lives in server.js), or anything Spotify/queue/history-related -
// a template is just "the rules", not a clone of the live event.
function applyTemplateConfig(event, templateConfig) {
    if (!templateConfig || typeof templateConfig !== 'object') return;
    const sys = templateConfig.systemConfigs;
    if (sys && typeof sys === 'object') {
        if (parseInt(sys.maxCredits) >= 1) event.systemConfigs.maxCredits = parseInt(sys.maxCredits);
        if (parseInt(sys.countdownLength) >= 5) event.systemConfigs.countdownLength = parseInt(sys.countdownLength);
        if (typeof sys.explicitBlockActive === 'boolean') event.systemConfigs.explicitBlockActive = sys.explicitBlockActive;
        if (typeof sys.radioEditsOnly === 'boolean') event.systemConfigs.radioEditsOnly = sys.radioEditsOnly;
        if (typeof sys.queueCapEnabled === 'boolean') event.systemConfigs.queueCapEnabled = sys.queueCapEnabled;
        if (Number.isFinite(parseInt(sys.maxQueueLength)) && parseInt(sys.maxQueueLength) > 0) event.systemConfigs.maxQueueLength = parseInt(sys.maxQueueLength);
        if (Array.isArray(sys.genreFilter)) event.systemConfigs.genreFilter = sys.genreFilter.filter(g => typeof g === 'string').slice(0, 20);
        if (Array.isArray(sys.decadeFilter)) event.systemConfigs.decadeFilter = sys.decadeFilter.map(y => parseInt(y)).filter(y => Number.isInteger(y));
        if (typeof sys.guestSpotifyConnectEnabled === 'boolean') event.systemConfigs.guestSpotifyConnectEnabled = sys.guestSpotifyConnectEnabled;
        if (typeof sys.spotifyAutoQueueEnabled === 'boolean') event.systemConfigs.spotifyAutoQueueEnabled = sys.spotifyAutoQueueEnabled;
        if (sys.listingVisibility === 'public' || sys.listingVisibility === 'link') event.systemConfigs.listingVisibility = sys.listingVisibility;
        if (typeof sys.locationLockEnabled === 'boolean') event.systemConfigs.locationLockEnabled = sys.locationLockEnabled;
        const radius = parseInt(sys.locationRadiusMeters, 10);
        if (Number.isInteger(radius) && radius >= 10 && radius <= 5000) event.systemConfigs.locationRadiusMeters = radius;
    }
    // Music videos on/off and the age limit ('' = no limit, else g | 13 | 16 | 18). The rest of the
    // visuals settings are filled in with their defaults the first time the event is used.
    const vis = templateConfig.visualsConfigs;
    if (vis && typeof vis === 'object') {
        if (!event.visualsConfigs || typeof event.visualsConfigs !== 'object') event.visualsConfigs = {};
        if (typeof vis.musicVideosEnabled === 'boolean') event.visualsConfigs.musicVideosEnabled = vis.musicVideosEnabled;
        if (typeof vis.maxVideoRating === 'string' && ['', 'g', '13', '16', '18'].includes(vis.maxVideoRating)) event.visualsConfigs.maxVideoRating = vis.maxVideoRating;
    }
    const kiosk = templateConfig.kioskConfigs;
    if (kiosk && typeof kiosk === 'object') {
        if (Number.isFinite(parseInt(kiosk.maxCredits))) event.kioskConfigs.maxCredits = parseInt(kiosk.maxCredits);
        if (Number.isFinite(parseInt(kiosk.countdownLength))) event.kioskConfigs.countdownLength = parseInt(kiosk.countdownLength);
        if (typeof kiosk.spotifyConnectEnabled === 'boolean') event.kioskConfigs.spotifyConnectEnabled = kiosk.spotifyConnectEnabled;
        if (typeof kiosk.displayOnlyMode === 'boolean') event.kioskConfigs.displayOnlyMode = kiosk.displayOnlyMode;
        if (typeof kiosk.alwaysOn === 'boolean') event.kioskConfigs.alwaysOn = kiosk.alwaysOn;
    }
}

async function createEvent(slug, eventName, adminPassword, venue, templateConfig, ownerUsername) {
    if (!isValidSlug(slug)) {
        return { error: 'Event URL can only use lowercase letters, numbers, and hyphens (2-40 characters).' };
    }
    if (cache.has(slug) || await existsRemotely(slug)) {
        return { error: 'That event URL is already taken.' };
    }
    if (!adminPassword || adminPassword.length < 4) {
        return { error: 'Admin password must be at least 4 characters.' };
    }
    // Trim/cap here too, not just on later admin updates - this was previously
    // unbounded and unsanitized at creation time, letting an arbitrarily long
    // or markup-laden name get stored from the very first request.
    const safeEventName = typeof eventName === 'string' ? eventName.trim().slice(0, 60) : '';

    // Venue location is now required at creation time - validate shape here
    // rather than trust the client, and reject rather than silently drop a
    // malformed/missing value (unlike the old "optional" behavior).
    const venueLatValid = venue && typeof venue.latitude === 'number' && isFinite(venue.latitude) && venue.latitude >= -90 && venue.latitude <= 90;
    const venueLngValid = venue && typeof venue.longitude === 'number' && isFinite(venue.longitude) && venue.longitude >= -180 && venue.longitude <= 180;
    if (!venueLatValid || !venueLngValid) {
        return { error: 'A venue location is required to create an event.' };
    }
    const safeVenue = {
        latitude: venue.latitude,
        longitude: venue.longitude,
        venueName: typeof venue.venueName === 'string' ? venue.venueName.trim().slice(0, 120) : ''
    };

    const adminPasswordHash = await hashPassword(adminPassword);
    // Re-check for a race: two creates for the same never-before-seen slug
    // could both pass the check above while their scrypt hash was pending.
    if (cache.has(slug) || await existsRemotely(slug)) {
        return { error: 'That event URL is already taken.' };
    }
    const event = blankEventState(slug, safeEventName, adminPasswordHash, safeVenue);
    if (typeof ownerUsername === 'string' && ownerUsername) {
        event.ownerUsername = ownerUsername.toLowerCase();
    }
    applyTemplateConfig(event, templateConfig);
    cache.set(slug, event);
    lastAccess.set(slug, Date.now());
    await writeToRedisNow(slug); // write immediately on creation, don't wait for debounce
    await redisIndexAdd(slug);   // register in the slug index for listing/summaries
    if (event.ownerUsername) {
        try {
            await redis(['SADD', userEventsKey(event.ownerUsername), slug]);
        } catch (err) {
            // Non-fatal - the event still exists and works fine, it just
            // won't show up in "My Events" until this is retried/fixed.
            console.error(`[EVENTS] Failed to link "${slug}" to owner "${event.ownerUsername}":`, err.message);
        }
    }
    return { event };
}

// Salted scrypt hash, stored as "salt:hash" hex - avoids pulling in bcrypt
// for what's a single low-stakes password per event.
//
// Uses the async scrypt (backed by libuv's threadpool) instead of scryptSync.
// scryptSync runs on the main thread and BLOCKS the entire Node event loop
// for the duration of the hash - since this used to run on every single
// admin-authenticated request, a burst of concurrent requests (wrong
// passwords or not) would serialize and stall every event on the server,
// not just the one being hit. The async version still costs real CPU, but
// it no longer blocks other requests from being handled while it runs.
async function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = (await scryptAsync(password, salt, 64)).toString('hex');
    return `${salt}:${hash}`;
}

async function verifyPassword(password, storedHash) {
    if (!storedHash || typeof password !== 'string') return false;
    const [salt, hash] = storedHash.split(':');
    if (!salt || !hash) return false;
    const candidate = (await scryptAsync(password, salt, 64)).toString('hex');
    // Constant-time compare to avoid leaking timing info about the hash.
    const a = Buffer.from(hash, 'hex');
    const b = Buffer.from(candidate, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

// Master-panel-only: overwrites an event's admin password hash with a
// freshly generated one, without touching anything else - queue, history,
// Spotify connection, settings all survive untouched. Used when a DJ has
// lost their event's individual password; the master password itself
// already lets them manage the event, but not see or change what the
// per-event password actually is (it's only ever stored hashed).
async function resetEventPassword(slug) {
    const event = await getEvent(slug);
    if (!event) return { error: 'Event not found.' };
    const newPassword = crypto.randomBytes(4).toString('hex'); // 8 hex chars, easy to read/type back
    event.adminPasswordHash = await hashPassword(newPassword);
    await writeToRedisNow(slug); // immediate, like createEvent - don't leave this on the debounce timer
    return { newPassword };
}

// ==========================================================
// EVENT LISTS (scheduler preload, master console)
// ==========================================================

// Only iterates events currently held in memory - used by the Spotify polling
// loop so it doesn't wake up every event ever created, just ones with recent
// activity in this server session.
function getLoadedEvents() {
    return [...cache.values()];
}

// Loads every event whose Music Scheduler is switched on into memory. The scheduler
// tick only runs for events held in the cache, and after a restart, redeploy or
// idle-sleep nothing is cached until someone opens one of that event's pages - so
// without this, scheduled playlist switches never fire on their own. Events with the
// scheduler off are dropped from the cache again straight away (one Redis read each).
async function preloadSchedulerEvents() {
    let slugs;
    try {
        slugs = await redisIndexMembers();
    } catch (err) {
        console.error('[EVENTS] Could not read event index to preload scheduler events:', err.message);
        return 0;
    }
    let kept = 0;
    for (const slug of slugs) {
        try {
            const wasCached = cache.has(slug);
            const ev = await getEvent(slug);
            if (!ev) continue;
            if (ev.musicScheduler && ev.musicScheduler.enabled) {
                kept++;
            } else if (!wasCached) {
                cache.delete(slug);
                lastAccess.delete(slug);
            }
        } catch (err) {
            console.error(`[EVENTS] Could not preload "${slug}":`, err.message);
        }
    }
    return kept;
}

// Lightweight summary of every event that exists - "active" here just means
// "exists" (there's no separate archive/expiry step yet, an event only goes
// away via deleteEvent). Used by the guest-facing Change Venue screen
// (Venue List + Map tabs), so this deliberately returns only what a guest is
// allowed to see - no adminPasswordHash, no Spotify tokens, no queue/request
// data. Reads the slug index then fetches each event fresh from Redis rather
// than routing through the in-memory cache, so listing every venue doesn't
// require every event to already be loaded.
async function getActiveEventsSummary() {
    let slugs;
    try {
        slugs = await redisIndexMembers();
    } catch (err) {
        console.error('[EVENTS] Failed to read event index:', err.message);
        return [];
    }
    const summaries = [];
    await Promise.all(slugs.map(async (slug) => {
        try {
            const raw = await redisGet(eventKey(slug));
            if (raw == null) return; // index entry pointing at a deleted event; skip
            const data = JSON.parse(raw);
            if (data.systemConfigs && data.systemConfigs.listingVisibility === 'link') return; // Link only: not on the map or venues page
            summaries.push({
                slug: data.slug || slug,
                eventName: (data.systemConfigs && data.systemConfigs.eventName) || data.slug || slug,
                venueName: data.venueName || null,
                hostUsername: data.ownerUsername || null,
                latitude: typeof data.venueLatitude === 'number' ? data.venueLatitude : null,
                longitude: typeof data.venueLongitude === 'number' ? data.venueLongitude : null
            });
        } catch (err) {
            console.error(`[EVENTS] Skipping unreadable event "${slug}":`, err.message);
        }
    }));
    return summaries;
}

// Master-admin-only listing: same event set as getActiveEventsSummary above,
// but this one is never exposed to guests (see the /api/master/events route
// in server.js, gated on the master password only), so it's fine to include
// a bit more operational context - createdAt, whether requests are open -
// to help a DJ recognize which of several stale/forgotten events is which.
// Still never includes adminPasswordHash or Spotify tokens: the master
// password already grants full control over any single event via the
// existing per-slug admin routes, so there's no reason for this list itself
// to carry secrets over the wire too.
async function getAllEventsForMaster() {
    let slugs;
    try {
        slugs = await redisIndexMembers();
    } catch (err) {
        console.error('[EVENTS] Failed to read event index:', err.message);
        return [];
    }
    const summaries = [];
    const allRequests = [];
    const allGuests = new Set();
    // Top 5 by how often a key appears. Songs match on title + artist.
    const top = (rows, keyOf, labelOf) => {
        const m = new Map();
        for (const r of rows) {
            const k = String(keyOf(r) || '').trim().toLowerCase();
            if (!k) continue;
            const e = m.get(k) || { label: labelOf(r), count: 0, artwork: r.artwork || null, title: r.title || '', artist: r.artist || '' };
            if (!e.artwork && r.artwork) e.artwork = r.artwork;
            e.count++;
            m.set(k, e);
        }
        return [...m.values()].sort((a, b) => b.count - a.count).slice(0, 5);
    };
    const statsFor = (rows) => ({
        topSongs: top(rows, r => r.title && `${r.title}|${r.artist}`, r => `${r.title} - ${r.artist}`),
        topArtists: top(rows, r => r.artist, r => r.artist)
    });
    await Promise.all(slugs.map(async (slug) => {
        try {
            const raw = await redisGet(eventKey(slug));
            if (raw == null) return; // index entry pointing at a deleted event; skip
            const data = JSON.parse(raw);
            // Guest requests only: songs the DJ added are left out of the stats.
            const log = (data.requestLog || []).filter(r => r.voterId !== 'admin-added');
            const guests = new Set(log.map(r => r.voterId).filter(Boolean));
            for (const r of log) allRequests.push(r);
            for (const g of guests) allGuests.add(g);
            summaries.push({
                slug: data.slug || slug,
                eventName: (data.systemConfigs && data.systemConfigs.eventName) || data.slug || slug,
                venueName: data.venueName || null,
                createdAt: typeof data.createdAt === 'number' ? data.createdAt : null,
                requestsAllowed: !!(data.systemConfigs && data.systemConfigs.requestsAllowed),
                siteMode: (data.systemConfigs && data.systemConfigs.siteMode === 'basic') ? 'basic' : 'full',
                requestCount: log.length,
                guestCount: guests.size,
                playedCount: (data.playedHistory || []).length,
                lastRequestAt: log.reduce((m, r) => Math.max(m, r.requestedAt || 0), 0),
                recent: log.slice(-8).reverse().map(r => ({ title: r.title, artist: r.artist, username: r.username, artwork: r.artwork || null })),
                latitude: typeof data.venueLatitude === 'number' ? data.venueLatitude : null,
                longitude: typeof data.venueLongitude === 'number' ? data.venueLongitude : null,
                ...statsFor(log)
            });
        } catch (err) {
            console.error(`[EVENTS] Skipping unreadable event "${slug}" in master list:`, err.message);
        }
    }));
    summaries.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)); // newest first
    summaries.totals = { guestCount: allGuests.size, ...statsFor(allRequests) };
    return summaries;
}

// ===========================================================================
// Accounts
// ===========================================================================
// Same storage philosophy as events: Redis is the source of truth, an
// in-memory cache avoids paying a network round-trip on every request that
// needs to check a password. This matters here specifically because
// requireAdminAuth in server.js re-checks credentials on EVERY admin API
// call (there's no admin session token, just a resent header) - once an
// event has an ownerUsername, that means a Redis read per admin action
// unless the user record is cached the same way loaded events already are.

const userCache = new Map();       // username (lowercase) -> user object
const userLastAccess = new Map();  // username -> last touched, for idle eviction

function userEvictIdle() {
    const now = Date.now();
    for (const username of userCache.keys()) {
        const touched = userLastAccess.get(username) || 0;
        if (now - touched > CACHE_IDLE_EVICT_MS) {
            userCache.delete(username);
            userLastAccess.delete(username);
        }
    }
}
setInterval(userEvictIdle, CACHE_SWEEP_INTERVAL_MS);

// Returns true/false rather than throwing, so every caller below can turn a
// Redis outage into a clean { error } response instead of an unhandled
// rejection that would crash the whole process (Express 4 doesn't catch
// rejected promises in async route handlers - see loadFromRedis/
// existsRemotely above for the same defensive pattern applied to events).
async function writeUserNow(username) {
    const user = userCache.get(username);
    if (!user) return false;
    try {
        await redisSet(userKey(username), JSON.stringify(user));
        return true;
    } catch (err) {
        console.error(`[USERS] Failed to save "${username}" to Redis:`, err.message);
        return false;
    }
}

const DB_ERROR = { error: 'Could not reach the database right now. Try again in a moment.' };

// Creates a new account. Returns { user } (never including passwordHash) or
// { error }. Username uniqueness and email uniqueness are both enforced -
// the email index exists purely so forgot-password can look someone up
// without a full scan.
const PENDING_USERS_KEY = 'pending-users';

async function createUser(username, email, password) {
    if (!isValidUsername(username)) {
        return { error: 'Username must be 3-30 characters: lowercase letters, numbers, hyphens, or underscores.' };
    }
    if (!isValidEmail(email)) {
        return { error: 'Enter a valid email address.' };
    }
    if (!password || password.length < 8) {
        return { error: 'Password must be at least 8 characters.' };
    }
    const key = username.toLowerCase();
    let existing, emailOwner;
    try {
        existing = await redisGet(userKey(key));
        emailOwner = await redisGet(emailIndexKey(email));
    } catch (err) {
        console.error(`[USERS] Lookup failed while creating "${key}":`, err.message);
        return DB_ERROR;
    }
    if (existing != null) {
        return { error: 'That username is already taken.' };
    }
    if (emailOwner != null) {
        return { error: 'That email is already registered to an account.' };
    }
    const passwordHash = await hashPassword(password);
    const user = {
        username: key,
        email: email.trim(),
        passwordHash,
        createdAt: Date.now(),
        approved: false, // waits for the owner to approve it
        resetToken: null,
        resetTokenExpiresAt: null
    };
    userCache.set(key, user);
    userLastAccess.set(key, Date.now());
    const saved = await writeUserNow(key);
    if (!saved) {
        userCache.delete(key); // don't leave a phantom "account" only the in-memory cache knows about
        return DB_ERROR;
    }
    try {
        await redisSet(emailIndexKey(email), key);
    } catch (err) {
        // The account itself is already saved and usable at this point -
        // only the email index (used by forgot-password) failed to write.
        // Not worth rolling back a real account over; log it and move on.
        console.error(`[USERS] Account "${key}" saved, but its email index failed:`, err.message);
    }
    try { await redis(['SADD', PENDING_USERS_KEY, key]); }
    catch (err) { console.error(`[USERS] Account "${key}" saved, but couldn't be added to the pending list:`, err.message); }
    return { user: { username: user.username, email: user.email, createdAt: user.createdAt, approved: false } };
}

async function getUser(username) {
    if (typeof username !== 'string' || !username) return null;
    const key = username.toLowerCase();
    userLastAccess.set(key, Date.now());
    if (userCache.has(key)) return userCache.get(key);
    let raw;
    try {
        raw = await redisGet(userKey(key));
    } catch (err) {
        console.error(`[USERS] Failed to load "${key}" from Redis:`, err.message);
        return null;
    }
    if (raw == null) return null;
    try {
        const user = JSON.parse(raw);
        userCache.set(key, user);
        return user;
    } catch (err) {
        console.error(`[USERS] Failed to parse user "${key}":`, err.message);
        return null;
    }
}

async function getUserByEmail(email) {
    if (!isValidEmail(email)) return null;
    try {
        const username = await redisGet(emailIndexKey(email));
        if (!username) return null;
        return await getUser(username);
    } catch (err) {
        console.error('[USERS] Email lookup failed:', err.message);
        return null;
    }
}

// Returns the account's public fields + a verified flag - never the hash
// itself. Used by the login route.
async function verifyUserCredentials(username, password) {
    const user = await getUser(username);
    if (!user) return null;
    const ok = await verifyPassword(password, user.passwordHash);
    return ok ? user : null;
}

// Same salted-scrypt verification the event admin password already uses -
// this is what lets an event's ownerUsername account password double as a
// valid admin credential in requireAdminAuth.
async function verifyUserPassword(username, password) {
    const user = await getUser(username);
    if (!user) return false;
    return verifyPassword(password, user.passwordHash);
}

async function setUserPassword(username, newPassword) {
    const key = username.toLowerCase();
    const user = await getUser(key);
    if (!user) return { error: 'Account not found.' };
    const previousHash = user.passwordHash;
    user.passwordHash = await hashPassword(newPassword);
    user.resetToken = null;
    user.resetTokenExpiresAt = null;
    userCache.set(key, user);
    const saved = await writeUserNow(key);
    if (!saved) {
        user.passwordHash = previousHash; // don't leave the cache claiming a password that was never persisted
        userCache.set(key, user);
        return DB_ERROR;
    }
    return { success: true };
}

// Master-panel-only, same shape as resetEventPassword: generates and stores
// a brand new password, returns it once in plaintext so it can be handed to
// the account holder out of band.
async function resetUserPasswordByMaster(username) {
    const key = username.toLowerCase();
    const user = await getUser(key);
    if (!user) return { error: 'Account not found.' };
    const previousHash = user.passwordHash;
    const newPassword = crypto.randomBytes(4).toString('hex');
    user.passwordHash = await hashPassword(newPassword);
    user.resetToken = null;
    user.resetTokenExpiresAt = null;
    userCache.set(key, user);
    const saved = await writeUserNow(key);
    if (!saved) {
        user.passwordHash = previousHash;
        userCache.set(key, user);
        return DB_ERROR;
    }
    return { newPassword };
}

// ==========================================================
// PASSWORD RESET TOKENS
// ==========================================================

// Mints a single-use, time-limited token for the "forgot password" email
// flow - same pattern as the Spotify login ticket in server.js (plaintext
// value + expiry stored on the record, cleared on first use whether or not
// it was valid). 30 minutes is generous for someone to open an email and
// click through, short enough that a stale link isn't a standing risk.
async function createPasswordResetToken(username) {
    const key = username.toLowerCase();
    const user = await getUser(key);
    if (!user) return null;
    const token = crypto.randomBytes(16).toString('hex');
    user.resetToken = token;
    user.resetTokenExpiresAt = Date.now() + 30 * 60 * 1000;
    userCache.set(key, user);
    const saved = await writeUserNow(key);
    // If this didn't persist, don't hand out a token whose expiry/validity
    // Redis doesn't actually agree on - safer to fail the email send than
    // issue a link that might validate against stale cached state after a
    // restart evicts it.
    return saved ? token : null;
}

async function verifyAndConsumeResetToken(username, token) {
    const key = username.toLowerCase();
    const user = await getUser(key);
    if (!user || !user.resetToken || !token) return false;
    const valid = user.resetToken === token && Date.now() < (user.resetTokenExpiresAt || 0);
    // Single-use regardless of outcome - a token that's been tried once
    // (right or wrong) shouldn't still be sitting there to retry.
    user.resetToken = null;
    user.resetTokenExpiresAt = null;
    userCache.set(key, user);
    await writeUserNow(key); // best-effort; even if this write fails, the in-memory cache no longer honors the token for the rest of this process's life
    return valid;
}

// ==========================================================
// A USER'S EVENTS & DELETING EVENTS
// ==========================================================

async function getUserEventSlugs(username) {
    try {
        const members = await redis(['SMEMBERS', userEventsKey(username.toLowerCase())]);
        return Array.isArray(members) ? members : [];
    } catch (err) {
        console.error(`[USERS] Failed to read events for "${username}":`, err.message);
        return [];
    }
}

// "My Events" listing for new-event.html - same summary shape as the master
// list (minus anything only the master password holder should see, which
// is nothing extra here since these are all events the account itself owns).
async function getUserOwnedEventsSummary(username) {
    const slugs = await getUserEventSlugs(username);
    const summaries = [];
    await Promise.all(slugs.map(async (slug) => {
        try {
            const raw = await redisGet(eventKey(slug));
            if (raw == null) return; // stale index entry pointing at a deleted event
            const data = JSON.parse(raw);
            summaries.push({
                slug: data.slug || slug,
                eventName: (data.systemConfigs && data.systemConfigs.eventName) || data.slug || slug,
                venueName: data.venueName || null,
                createdAt: typeof data.createdAt === 'number' ? data.createdAt : null,
                requestsAllowed: !!(data.systemConfigs && data.systemConfigs.requestsAllowed)
            });
        } catch (err) {
            console.error(`[USERS] Skipping unreadable event "${slug}" for "${username}":`, err.message);
        }
    }));
    summaries.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return summaries;
}

// Every photo/video the account has put in ANY of its events' Ambient Visuals libraries,
// so the scheduler can offer them again instead of making the DJ upload the same file per
// event. Deduped by URL; posters made from Curated Visuals (they carry one event's QR code)
// are left out. Returns newest first.
async function getUserAmbientMedia(username, excludeSlug) {
    const slugs = await getUserEventSlugs(username);
    const byUrl = new Map();
    await Promise.all(slugs.map(async (slug) => {
        try {
            let data = cache.has(slug) ? cache.get(slug) : null;
            if (!data) {
                const raw = await redisGet(eventKey(slug));
                if (raw == null) return;
                data = JSON.parse(raw);
            }
            const eventName = (data.systemConfigs && data.systemConfigs.eventName) || data.slug || slug;
            (Array.isArray(data.ambientMedia) ? data.ambientMedia : []).forEach(m => {
                if (!m || typeof m.url !== 'string' || !m.url || m.curatedId) return;
                if (m.type !== 'photo' && m.type !== 'video') return;
                const prev = byUrl.get(m.url);
                if (prev && (prev.createdAt || 0) >= (m.createdAt || 0)) return;
                byUrl.set(m.url, { url: m.url, filename: m.filename || '', type: m.type, createdAt: m.createdAt || 0, eventName, fromSlug: slug });
            });
        } catch (err) {
            console.error(`[USERS] Skipping unreadable event "${slug}" for "${username}":`, err.message);
        }
    }));
    return [...byUrl.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// Permanently removes an event: cancels any pending debounced write (so it
// can't resurrect the entry a moment later), deletes it from Redis, removes
// it from the slug index, and drops it from the in-memory cache. The slug
// becomes available again immediately afterward.
async function deleteEvent(slug) {
    const owner = cache.has(slug) ? cache.get(slug).ownerUsername : null;
    const pending = pendingSaves.get(slug);
    if (pending) {
        clearTimeout(pending);
        pendingSaves.delete(slug);
    }
    cache.delete(slug);
    lastAccess.delete(slug);
    try {
        await redisDel(eventKey(slug));
        await redisIndexRemove(slug);
        if (owner) {
            await redis(['SREM', userEventsKey(owner), slug]).catch(err =>
                console.error(`[EVENTS] Failed to unlink "${slug}" from owner "${owner}":`, err.message));
        }
    } catch (err) {
        console.error(`[EVENTS] Failed to delete "${slug}":`, err.message);
        throw err;
    }
}


// ---------------------------------------------------------------------------
// Account approval + deletion. New accounts start with approved:false and sit in
// the "pending-users" set until approved by email link or from /master. Accounts
// created before this existed have no `approved` field and count as approved.
// ---------------------------------------------------------------------------
async function approveUser(username) {
    const user = await getUser(username);
    if (!user) return { error: 'No account with that username.' };
    if (user.approved !== false) return { user: { username: user.username, email: user.email }, already: true };
    user.approved = true;
    user.approvedAt = Date.now();
    const saved = await writeUserNow(user.username);
    if (!saved) { user.approved = false; delete user.approvedAt; return DB_ERROR; }
    try { await redis(['SREM', PENDING_USERS_KEY, user.username]); }
    catch (err) { console.error(`[USERS] Approved "${user.username}", but couldn't clear the pending list:`, err.message); }
    return { user: { username: user.username, email: user.email } };
}

async function removeUserRecords(user) {
    const key = user.username;
    try {
        await redisDel(userKey(key));
        if (user.email) await redisDel(emailIndexKey(user.email));
        await redisDel(userEventsKey(key));
        await redis(['SREM', PENDING_USERS_KEY, key]);
    } catch (err) {
        console.error(`[USERS] Failed to remove "${key}":`, err.message);
        return false;
    }
    userCache.delete(key);
    userLastAccess.delete(key);
    return true;
}

async function rejectPendingUser(username) {
    const user = await getUser(username);
    if (!user) return { error: 'No account with that username.' };
    if (user.approved !== false) return { error: 'That account is already approved.' };
    if (!(await removeUserRecords(user))) return DB_ERROR;
    return { success: true };
}

async function listPendingUsers() {
    let names = [];
    try { names = await redis(['SMEMBERS', PENDING_USERS_KEY]); } catch (err) { console.error('[USERS] Could not read the pending list:', err.message); }
    const out = [];
    for (const name of Array.isArray(names) ? names : []) {
        const u = await getUser(name);
        if (u && u.approved === false) out.push({ username: u.username, email: u.email, createdAt: u.createdAt });
        else redis(['SREM', PENDING_USERS_KEY, name]).catch(() => {});
    }
    out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return out;
}

// Deletes an account and every event it owns.
async function deleteUserAndEvents(username) {
    const user = await getUser(username);
    if (!user) return { error: 'Account not found.' };
    const slugs = await getUserEventSlugs(user.username);
    let deleted = 0;
    for (const slug of slugs) {
        try { await deleteEvent(slug); deleted++; }
        catch (err) { return { error: 'Could not delete all of your events. Nothing else was removed - try again.' }; }
    }
    if (!(await removeUserRecords(user))) return { error: 'Could not delete the account. Try again.' };
    return { deleted };
}

module.exports = {
    blankEventState, // the defaults a brand new event starts with - reused by the admin "Reset all settings"
    redis, // raw Upstash command helper, used by videoCatalog.js
    isValidSlug,
    getEvent,
    createEvent,
    deleteEvent,
    resetEventPassword,
    scheduleSave,
    flushAllSaves,
    loadMusicVideoCache,
    scheduleMusicVideoCacheSave,
    flushMusicVideoCacheSave,
    loadFamilyLists,
    scheduleFamilyListsSave,
    flushFamilyListsSave,
    verifyPassword,
    getLoadedEvents,
    preloadSchedulerEvents,
    getActiveEventsSummary,
    getAllEventsForMaster,

    // Accounts
    isValidUsername,
    isValidEmail,
    createUser,
    getUser,
    approveUser,
    rejectPendingUser,
    listPendingUsers,
    deleteUserAndEvents,
    getUserByEmail,
    verifyUserCredentials,
    verifyUserPassword,
    setUserPassword,
    resetUserPasswordByMaster,
    createPasswordResetToken,
    verifyAndConsumeResetToken,
    getUserOwnedEventsSummary,
    getUserAmbientMedia
};
