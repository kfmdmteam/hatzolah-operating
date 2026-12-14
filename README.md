# Hatzolah EMS

Dispatch, response tracking, patient care reports (PCRs), stock, training and statistics for a volunteer ambulance service.

Runs on **Vercel** (web client) and **Convex** (backend, database, live updates, scheduled jobs). Built safety-first: see [docs/SAFETY.md](docs/SAFETY.md).

## What it does

| Area | Details |
|---|---|
| **Live dispatch board** | Create calls, assign units, see every unit's status; every screen is a live subscription. Dispatcher signs on/off the desk; one-tap requests for ALS, police, fire, more units, mutual aid. |
| **Deadline alarms** | Every call is watched by the server: no unit assigned, none en route, none on scene (times by priority). A missed deadline raises an alarm on all screens (audibly where sound is switched on) and re-alerts phones. An unattended dispatch desk and a silent crew raise alarms too. |
| **Link monitoring** | Each screen checks its connection every 10 s and shows a red NO CONNECTION banner when it is not live. Nothing is shown as done until the server confirms it. |
| **Alerts to members' phones** | New calls push the nature and **address** to every responding member's phone, even with the app closed. Members choose always / only while available / never. Dispatch can also push an urgent message to everyone. |
| **Dispatch channel** | Encrypted two-way messaging between dispatch and members, live on the board. |
| **Responding (phone-friendly)** | *I'm responding → On scene → Transporting → At hospital → Clear*, vehicle selection, every tap time-stamped. Installs to the home screen like an app. |
| **Patient care reports** | Patient, history, assessment, vitals, treatments, narrative, disposition, refusal attestations, signatures. Autosave, completeness check, supervisor review, locked once approved, addenda, printable. |
| **Fleet & stock** | Rig checks, problems and maintenance per vehicle. Stock by location (each ambulance, storeroom) with minimums, expiry dates, low/expiring flags, and a full movement history. Crews record what they used; the service unit restocks and counts. |
| **Training & certificates** | Any number of certificates per member (EMT card, CPR, EVOC, ACLS…) with expiry tracking, plus CME hours logged by members and verified by a supervisor. |
| **Statistics** | Volume by day/hour/weekday/nature/zone/priority, response-time medians and 90th percentiles, deadline alarms, ALS requests, dispositions, hospitals, per-member activity (by month), CSV export. |
| **Compliance** | Calls with no report, reports awaiting review, stale drafts, expiring certifications. |
| **Privacy & security office** | Workforce status (training, signed agreement, two-step), access review, emergency-access review queue, disclosure accounting, incident log, audit log. See [docs/HIPAA.md](docs/HIPAA.md). |
| **Administration** | Members and roles, vehicles, hospitals, sign-out-everywhere and two-step resets. |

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

- **Patient data is encrypted before it is stored** (AES-256-GCM, bound to its record): call address/callback/notes, every PCR, review notes, addenda, messages, disclosures, incidents. Statistics run on de-identified counters only.
- **Sign-in**: [Clerk](https://clerk.com) proves who the person is (password or Google, verified email, its own lockout). The server then checks that the verified email belongs to an active member and opens the app's own session. Two-step verification (authenticator app) is the app's own and is mandatory for admin, supervisor and privacy roles; five wrong codes lock that member for 15 minutes. A confidentiality agreement is signed before first use. Anyone can create a Clerk account, but only emails an administrator has put on the roster get in.
- **Sessions**: random tokens stored only as hashes, 30-minute idle timeout, 12-hour maximum, ended instantly on sign-out, reset, deactivation or role change.
- **Least access**, enforced on the server by one guard that every function must call (the build fails otherwise). Closed-call details and PCRs are visible only to the crew on that call and reviewers.
- **Every view of a patient record is audited by construction**: data is released only after an "open record" step that writes the audit entry. The audit log is sealed with chained hashes so tampering is detected.
- **Emergency access** for the rare case someone outside the crew needs a record now: reason required, 60 minutes, always reviewed.

Read [docs/HIPAA.md](docs/HIPAA.md) — including the section on what moving to Vercel + Convex changed — before entering real patient data.

## Deploy (Vercel + Convex)

You need a Convex account and a Vercel account. **Sign a BAA with each before real patient data goes in.**

1. **Create the Convex project.** In this folder run `npx convex dev` once, sign in, and create a project. Stop it when it says functions are ready.
2. **Set the secrets on the production deployment** (never in a file):
   ```bash
   npx convex env set --prod DATA_KEYS "k1:$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"
   npm run vapid          # prints a key pair for phone alerts
   npx convex env set --prod VAPID_PUBLIC_KEY  "<public key>"
   npx convex env set --prod VAPID_PRIVATE_KEY "<private key>"
   npx convex env set --prod VAPID_SUBJECT "mailto:it@yourorg.org"
   npx convex env set --prod ORG_NAME "Your Hatzolah"
   ```
   **Save a copy of `DATA_KEYS` in a password manager.** If it is lost, the patient data cannot be recovered.
3. **Add two repository secrets** on GitHub (Settings → Secrets and variables → Actions): `VERCEL_TOKEN` (Vercel → Account Settings → Tokens) and `CONVEX_DEPLOY_KEY` (Convex dashboard → production deployment → Settings → Deploy keys). Every push to `main` then runs `.github/workflows/deploy.yml`: type check and tests first, then the backend, then the client. The Vercel project `hatzolah-operating` is created on the first run. Nothing deploys if a test fails or the encryption key is missing.
4. **Connect Clerk.** Create a Clerk application, add a JWT template named `convex` with claims `aud: "convex"`, `email: {{user.primary_email_address}}`, `email_verified: {{user.email_verified}}`, `last_sign_in_at: {{user.last_sign_in_at}}`, then `npx convex env set --prod CLERK_JWT_ISSUER_DOMAIN <Clerk Frontend API URL>`, put the publishable key in `.env.production`, and allow the Clerk domain in the Content-Security-Policy in `vercel.json`.
5. **Create the first administrator:** `npx convex run --prod seed:admin '{"email":"you@example.org"}'`.
6. Sign in on the site with that email, sign the agreement, set up two-step verification, add members (each with their email) under Admin.

**Phone alerts**: each member turns them on under Account on their own phone. On iPhone the app must first be added to the Home Screen (Share → Add to Home Screen); Android works straight from Chrome. Test every phone at go-live.

**Go-live checklist**

1. BAAs signed with Convex and Vercel; Clerk moved to a production instance (needs a domain you own) and its terms checked by the privacy officer (it holds member emails and sign-in records, not patient data).
2. `DATA_KEYS` backed up separately; Convex backups switched on.
3. Convex dashboard access limited to named officers with two-factor sign-in.
4. Privacy officer appointed and given the Privacy role; [docs/HIPAA.md](docs/HIPAA.md) worked through.
5. Alerts tested on every member's phone; an outage drill done (radio and paper).

## Development

```bash
npm install
npx convex dev            # local or cloud dev backend; writes .env.local
npx convex env set DATA_KEYS "k1:<base64 of 32 random bytes>"
npx convex run seed:admin '{"email":"you@example.org"}' # first admin;  `npx convex run seed:demo` adds fictional data (never on production)
npm run dev               # web client on :5173
npm test                  # state machines, access-guard coverage, whole-backend tests
npm run typecheck
```

Layout: `convex/` (backend; `lib/limits.ts` holds every bound and deadline, `lib/fsm.ts` every state machine, `lib/access.ts` the guard), `web/` (React client), `shared.ts` (pick lists used by both), `tests/`, `docs/`.

Key rotation: put a new key at the front of `DATA_KEYS` (keep the old one), run `npx convex run --prod maintenance:rotateKeys`, then remove the old key.

## Not included (yet)

Radio and phone-system (caller ID / ANI) integration, SMS or voice-call alerting, maps and GPS unit tracking, shift scheduling, state NEMSIS export, billing, drawn signatures, offline data entry. These need outside services or hardware decisions specific to your organization.
