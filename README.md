# Hatzolah EMS

Dispatch, response tracking, patient care reports (PCRs) and statistics for a volunteer ambulance service.

## What it does

| Area | Details |
|---|---|
| **Live dispatch board** | Create calls, assign units, see every unit's status. Updates push to all screens instantly (no refresh). Calls waiting over 2 minutes without a unit en route are highlighted. |
| **Responding (phone-friendly)** | Members tap *I'm responding → On scene → Transporting → At hospital → Clear*. Every tap is time-stamped. Duty toggle shows who is available. |
| **Patient care reports** | Patient, history, assessment, vitals, treatments/medications, narrative, disposition, refusal (RMA) attestations, signatures. Autosave, completeness check before submit, supervisor review (approve / return with note). Approved reports are locked; corrections go in as addenda. Printable. |
| **Statistics** | Call volume by day/hour/weekday/nature/zone/priority, response-time medians and 90th percentiles, dispositions, hospitals, per-member activity, CSV export. |
| **Compliance** | Calls with no report, reports awaiting review, stale drafts, expiring EMT/CPR certifications. |
| **Administration** | Members and roles, vehicles, hospitals, password resets, full audit log. |

Roles: **admin** (everything), **supervisor** (reviews PCRs, statistics), **dispatcher** (runs calls; cannot read PCRs), **member** (responds, writes PCRs for calls they were on).

## Security design

- **Patient data is encrypted in the database** (AES-256-GCM, per-record binding) with keys the database never sees: call address/callback/notes, every PCR, review notes, addenda. A stolen database backup reveals no patient details. Statistics run on de-identified columns only.
- **Sign-in**: scrypt password hashes, 12-character minimum, lockout after 5 failures (15 min), optional two-step verification (authenticator app), temporary passwords that must be changed at first use.
- **Sessions**: HttpOnly + SameSite=Strict + Secure cookies, CSRF token on every change, 30-minute idle timeout, 12-hour maximum, immediate sign-out on role change or deactivation.
- **Least access**: enforced on the server for every request. Closed-call details and PCRs are visible only to the crew on that call and reviewers.
- **Audit trail**: every sign-in, every view of a call or PCR, every change and export. The audit table and PCR addenda are append-only and approved PCRs are immutable — enforced by database triggers, not just application code.
- Strict Content-Security-Policy, HSTS, no caching of API responses, request bodies never logged, rate limiting.

> **HIPAA note.** This software provides technical safeguards. Compliance also needs things software can't supply: a signed BAA with your hosting provider, encrypted and tested backups, access policies, and member training. Have your compliance officer or counsel review before entering real patient data.

## Run it

Requires Node 22.18+ and PostgreSQL 14+.

```bash
cp .env.example .env
# put a generated key into DATA_KEYS (command is in .env.example)
npm ci
npm run build          # builds the web client
npm run seed           # creates the first admin and prints a one-time password
npm start              # http://localhost:3000  (migrations run automatically)
```

`npm run seed -- --demo` additionally loads fictional members and 90 days of made-up calls for trying things out. Never use it on the live database.

With Docker: set `DB_PASSWORD` and `DATA_KEYS` in `.env`, then `docker compose up -d --build` and `docker compose exec app node server/seed.ts`.

**Production checklist**

1. Serve only over HTTPS (reverse proxy in front; `TRUST_PROXY=true`).
2. Back up the database nightly **and** store `DATA_KEYS` separately (password manager / secrets manager). Without the keys the patient data cannot be recovered; with only the backup an attacker gets nothing.
3. Turn on two-step verification for admins and supervisors.
4. To rotate keys, add a new key at the *front* of `DATA_KEYS` and keep the old ones listed.

## Development

```bash
npm run dev        # API on :3000 with reload
npm run dev:web    # web client on :5173, proxied to the API
npm test           # API tests against a Postgres test database (TEST_DATABASE_URL)
npm run typecheck
```

Layout: `server/` (Fastify API, SQL migrations), `web/` (React client), `shared.ts` (pick lists used by both), `tests/`.

## Not included (yet)

Radio/pager/SMS/push alerting, phone-system (CAD/ANI) integration, maps and GPS unit tracking, state NEMSIS export, drawn signatures, offline mode. These need outside services or hardware decisions specific to your organization.
