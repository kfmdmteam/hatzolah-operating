# Hatzolah EMS

Dispatch, response tracking, patient care reports (PCRs) and statistics for a volunteer ambulance service.

## What it does

| Area | Details |
|---|---|
| **Live dispatch board** | Create calls, assign units, see every unit's status; updates reach all screens instantly. Calls with no unit en route after 2 minutes are highlighted. Dispatcher signs on/off the desk; one-tap requests for ALS, police, fire, more units, mutual aid. |
| **Alerts to members' phones** | New calls push the nature and **address** to every responding member's phone, even with the app closed. Members choose always / only while available / never. Dispatch can also push an urgent message to everyone. |
| **Dispatch channel** | Encrypted two-way messaging between dispatch and members, live on the board. |
| **Responding (phone-friendly)** | *I'm responding → On scene → Transporting → At hospital → Clear*, vehicle selection, every tap time-stamped. Installs to the home screen like an app. |
| **Patient care reports** | Patient, history, assessment, vitals, treatments, narrative, disposition, refusal attestations, signatures. Autosave, completeness check, supervisor review, locked once approved, addenda, printable. |
| **Fleet & stock** | Rig checks, problems and maintenance per vehicle. Stock by location (each ambulance, storeroom) with minimums, expiry dates, low/expiring flags, and a full movement history. Crews record what they used; the service unit restocks and counts. |
| **Training & certificates** | Any number of certificates per member (EMT card, CPR, EVOC, ACLS…) with expiry tracking, plus CME hours logged by members and verified by a supervisor. |
| **Statistics** | Volume by day/hour/weekday/nature/zone/priority, response-time medians and 90th percentiles, ALS requests, dispositions, hospitals, per-member activity, CSV export. |
| **Compliance** | Calls with no report, reports awaiting review, stale drafts, expiring certifications. |
| **Privacy & security office** | Workforce status (training, signed agreement, two-step), access review, emergency-access review queue, disclosure accounting, incident log, audit log. See [docs/HIPAA.md](docs/HIPAA.md). |
| **Administration** | Members and roles, vehicles, hospitals, password resets. |

### Roles (a person can hold several)

| Role | Can |
|---|---|
| Regular member | Respond to calls, write PCRs for calls they were on, record stock used, log CME. |
| Dispatcher | Take calls, assign units, run the board and channel. Cannot read PCRs. |
| Service member | Vehicles, equipment and stock. No calls or patient information. |
| Supervisor / QA | Review and approve PCRs, verify CME and certificates, statistics. |
| Board member | Statistics, compliance, roster, training overview. No patient information. |
| Privacy / security officer | Audit log, access review, emergency-access review, disclosures, incidents. |
| Administrator | Members, roles and settings; full access. |

## Security design

- **Patient data is encrypted in the database** (AES-256-GCM, per-record binding) with keys the database never sees: call address/callback/notes, every PCR, review notes, addenda. A stolen database backup reveals no patient details. Statistics run on de-identified columns only.
- **Sign-in**: scrypt password hashes, 12-character minimum, lockout after 5 failures (15 min), two-step verification (authenticator app) — mandatory for admin, supervisor and privacy roles — temporary passwords that must be changed at first use, and a confidentiality agreement signed before first use.
- **Emergency access** for the rare case someone outside the crew needs a record now: reason required, 60 minutes, always reviewed.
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

### Deploy on a server (HTTPS certificate included)

On any Linux server with Docker (use a host that will sign a HIPAA BAA):

1. Point your domain (e.g. `ems.yourorg.org`) at the server and open ports 80 and 443.
2. `cp .env.example .env` and set `DOMAIN`, `DB_PASSWORD`, `DATA_KEYS`, and the `VAPID_*` keys (`npm run vapid` prints a pair).
3. `docker compose up -d --build` — Caddy obtains and renews the HTTPS certificate automatically.
4. `docker compose exec app node server/seed.ts` — prints the first admin's one-time password.

**Phone alerts** need the `VAPID_*` keys and HTTPS. Each member turns them on under Account on their own phone. On iPhone the app must first be added to the Home Screen (Share → Add to Home Screen); Android works straight from Chrome.

**Production checklist**

1. Serve only over HTTPS (reverse proxy in front; `TRUST_PROXY=true`).
2. Back up the database nightly **and** store `DATA_KEYS` separately (password manager / secrets manager). Without the keys the patient data cannot be recovered; with only the backup an attacker gets nothing.
3. Appoint a privacy officer and give them the Privacy role; work through [docs/HIPAA.md](docs/HIPAA.md).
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

Radio and phone-system (caller ID / ANI) integration, SMS or voice-call alerting, maps and GPS unit tracking, shift scheduling, state NEMSIS export, billing, drawn signatures, offline mode. These need outside services or hardware decisions specific to your organization.
