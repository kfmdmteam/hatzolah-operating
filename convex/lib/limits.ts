// Every bound in the system lives here. Nothing in the backend reads or writes an unbounded amount of data,
// and every time-critical step has a named deadline. Change behaviour by changing these numbers, not the code.

export const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;

// ---- Hard bounds on work per function (well inside Convex's 32,000-document / 1-second transaction limits)
export const MAX_OPEN_CALLS = 200;          // board refuses new calls beyond this (operator must close stale ones)
export const MAX_RESPONDERS_PER_CALL = 40;
export const MAX_EVENTS_PER_CALL = 400;
export const MAX_ALARMS_PER_CALL = 12;
export const MAX_MEMBERS = 1500;
export const MAX_PAGE = 100;
export const MAX_EXPORT_ROWS = 5000;
export const MAX_PUSH_DEVICES_PER_MEMBER = 5;
export const MAX_STAT_KEYS = 80;            // distinct zones / impressions tracked per day before folding into "Other"

// ---- Dispatch deadlines, by priority [P1, P2, P3]. Missing one raises an alarm on the call and re-alerts phones.
export const DEADLINE = {
  unassigned: [60 * SEC, 90 * SEC, 180 * SEC],     // no unit attached to the call
  not_enroute: [120 * SEC, 180 * SEC, 300 * SEC],  // nobody rolling
  not_on_scene: [8 * MIN, 12 * MIN, 20 * MIN],     // nobody with the patient
} as const;
export type AlarmKind = keyof typeof DEADLINE | 'unit_silent' | 'desk_unattended';
export const UNIT_SILENT_AFTER = 45 * MIN;   // a unit on a call with no status change: welfare check
export const WATCHDOG_SWEEP = 30 * SEC;      // backstop sweep period (deadline timers are the primary mechanism)

// ---- Dispatcher desk heartbeat
export const DESK_HEARTBEAT = 20 * SEC;
export const DESK_TIMEOUT = 75 * SEC;        // desk considered unattended after this long without a heartbeat

// ---- Phone alerts
export const PUSH_ATTEMPTS = 3;
export const PUSH_RETRY_DELAY = [0, 5 * SEC, 20 * SEC];
export const PUSH_TIMEOUT = 8 * SEC;

// ---- Sessions and access
export const SESSION_IDLE = 30 * MIN;
export const SESSION_MAX = 12 * HOUR;
export const SESSION_TOUCH = 60 * SEC;       // client heartbeat while the user is active
export const VIEW_GRANT = 15 * MIN;          // an audited "open record" stays valid this long
export const EMERGENCY_ACCESS = 60 * MIN;
export const LOGIN_MAX_FAILS = 5;
export const LOGIN_LOCK = 15 * MIN;
export const PASSWORD_MIN = 12;
export const PBKDF2_ITERATIONS = 600_000;

// ---- Statistics histograms (fixed-size, so percentiles cost the same on day 1 and year 10)
export const HIST_RESPONSE = { bucket: 15 * SEC, buckets: 121 }; // 0..30 min in 15 s steps, last bucket = overflow
export const HIST_DURATION = { bucket: MIN, buckets: 181 };      // 0..3 h in 1 min steps, last bucket = overflow

// ---- Retention of operational (non-clinical) data
export const MESSAGE_RETENTION = 7 * DAY;
export const AUDIT_SEAL_BATCH = 500;
