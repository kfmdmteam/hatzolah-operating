# HIPAA safeguards: what the software does, and what your organization must do

This maps the HIPAA Security Rule (45 CFR 164.308–312) and the parts of the Privacy Rule that touch software to
what is built in. **No software makes an organization "HIPAA compliant" on its own, and there is no official HIPAA
certificate for software** — compliance is the organization's policies, people and contracts plus the tools. The
right-hand column is the part only you can do. Have counsel or a compliance consultant review before go-live.

## Technical safeguards (§164.312) — built in

| Requirement | How it is met |
|---|---|
| Unique user identification | Every person signs in with their own unit number; shared accounts are not possible. |
| Emergency access procedure | "Emergency access": a member outside the crew can open one record for 60 minutes after typing a reason. Logged, and each use must be reviewed by the privacy officer (someone other than the user). |
| Automatic logoff | Sessions end after 30 idle minutes and 12 hours at most. Live background updates do not keep a session alive; when a session ends the server stops sending data to that screen at once. |
| Encryption at rest | Call details, PCRs, notes, messages, disclosures and incident details are encrypted with AES-256-GCM, bound to their record, before they are stored. Anyone browsing the database (dashboard, export, backup) sees only ciphertext. Key rotation: `npx convex run maintenance:rotateKeys`. |
| Audit controls | Every sign-in (and failure), every change, print, export and emergency access. Patient records cannot be read without first passing through an "open record" step that writes the audit entry, so every view is logged by construction. No function edits or deletes audit entries, and the log is sealed with a chained SHA-256 every 10 minutes: Privacy → Audit log shows whether the seals still verify. |
| Integrity | Approved PCRs are terminal in the report state machine: no function can edit, resubmit, re-review or delete one (tested). Corrections are append-only addenda. Encrypted fields are authenticated and bound to their record. |
| Person authentication | Clerk verifies the password (or Google sign-in) and the email address and applies its own lockout; the server admits only verified emails on the roster. Authenticator-app two-step verification is the app's own, mandatory for admin, supervisor and privacy roles. Clerk holds member emails and sign-in records only; no patient data passes through it. |
| Transmission security | HTTPS/WSS only (certificates are issued and renewed automatically by Vercel and Convex), HSTS, strict Content-Security-Policy. Phone alerts are end-to-end encrypted to the device. |

## Administrative safeguards (§164.308) — supported by the software

| Requirement | In the software | You must also |
|---|---|---|
| Assigned security responsibility | "Privacy / security officer" role with its own workspace. | Formally appoint the officer(s) in writing. |
| Workforce access management / minimum necessary | Role-based access enforced server-side: dispatchers cannot read PCRs; service and board members see no patient information; members see only calls they ran. Role changes and deactivation take effect instantly. | Review role assignments periodically; deactivate people who leave the same day. |
| Information system activity review | Privacy → Access review (per-person counts), Audit log, Emergency access queue. | Actually review them on a schedule (monthly is typical) and keep a note that you did. |
| Security awareness and training | Training date per person; Workforce tab flags missing/expired training; confidentiality agreement signed in-app before first use. | Deliver the training. |
| Security incident procedures | Anyone can report from their Account page; privacy officer tracks investigation, breach determination and resolution. | Follow breach-notification rules (patients, HHS, possibly media) within the legal deadlines. |
| Contingency plan | All data in one Convex deployment; nothing clinical can be deleted. | Turn on Convex backups (and export them on a schedule); store `DATA_KEYS` separately; test a restore; keep a paper/radio procedure for outages. |
| Business associate contracts | — | **Sign a BAA with both Convex and Vercel before any real patient data is entered.** Each offers BAAs only on certain plans; Their current terms have not been verified for this project — confirm directly with each. If either will not sign, do not go live on it. |
| Risk analysis | — | Perform and document a risk analysis; repeat when things change. |

## Privacy Rule items

| Requirement | In the software |
|---|---|
| Accounting of disclosures (§164.528) | Each PCR has a permanent disclosure log (date, recipient, purpose, what was released); full list under Privacy → Disclosures. |
| Amendment (§164.526) | Addenda on approved PCRs. |
| Access by the patient (§164.524) | Print a PCR (the print is logged); record the release as a disclosure. |
| Retention | Nothing clinical can be deleted once submitted. Keep backups for the period your state requires (commonly 6–10 years; longer for minors). |

## What changed by moving to Vercel + Convex — read this

| Topic | Effect | What to do |
|---|---|---|
| **No IP addresses in the audit log** | Convex functions do not see the caller's network address. The log has who, what, which record and when — not from where. | Accept, or ask counsel whether your policy needs it. |
| **Database-level locks are gone** | The Postgres version enforced "approved reports and the audit log cannot be changed" with database triggers. Convex has none, so this is enforced by the application (no function exists to do it, and tests prove it) plus audit seals that detect tampering. A person with Convex dashboard write access could still edit a stored record directly. | Give Convex dashboard access to as few people as possible (ideally two named officers), with two-factor sign-in on their Convex accounts. Check the seal status regularly. |
| **Encryption key is held by the same provider as the data** | `DATA_KEYS` is a Convex environment variable. It keeps patient data unreadable in the dashboard, exports and backups, but it does not protect against someone with full administrative access to the deployment. | Same as above: tightly limit deployment access. |
| **Session token is kept in the browser** | Convex has no cookie-based sessions, so the session token is in the browser's local storage rather than an HttpOnly cookie. A strict Content-Security-Policy (no third-party or inline scripts) is the defence. Tokens are random, stored only as hashes, expire on the server, and are revoked instantly on sign-out, timeout, reset or role change. | Do not add third-party scripts (analytics, chat widgets) to this app. |
| **Sign-in depends on Clerk** | Password guessing limits are Clerk's. A Clerk outage blocks new sign-ins; people already signed in keep working, because sessions are the app's own. Wrong authenticator codes lock the member for 15 minutes. | Keep the radio and paper procedure for outages. |

## Known limits — decide how to handle these

- **Phone alerts show the address on the lock screen.** That is the point of an alert, and it is encrypted in transit, but
  anyone who can see the phone can read it. Require a phone passcode in your policy; members can set alerts to "only while available".
- **Lost phone:** the member (Account → sign out other devices) or an admin (Admin → Sign out everywhere) ends its session immediately.
- **Typed signatures**, not drawn ones. Check whether your state or billing arrangements require more.
- **Dispatch channel** messages are encrypted and limited to members and dispatch, but they are a chat, not the medical record — keep patient details in the PCR.
