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
| Automatic logoff | Sessions end after 30 idle minutes (configurable) and 12 hours at most. Background updates do not keep a session alive. |
| Encryption at rest | Call details, PCRs, notes, messages, disclosures and incident details are encrypted with AES-256-GCM before reaching the database; keys live outside the database. Key rotation: `npm run rotate-keys`. |
| Audit controls | Every sign-in (and failure), every view of a call or PCR, every change, print, export and emergency access. The log is append-only at the database level. |
| Integrity | Approved PCRs are immutable (database trigger); corrections are append-only addenda; encrypted fields are authenticated and bound to their record. |
| Person authentication | Strong password hashing (scrypt), lockout, authenticator-app two-step verification — mandatory for admin, supervisor and privacy roles. |
| Transmission security | HTTPS only (certificate obtained automatically by the included Caddy setup), HSTS, secure cookies. Phone alerts are end-to-end encrypted to the device. |

## Administrative safeguards (§164.308) — supported by the software

| Requirement | In the software | You must also |
|---|---|---|
| Assigned security responsibility | "Privacy / security officer" role with its own workspace. | Formally appoint the officer(s) in writing. |
| Workforce access management / minimum necessary | Role-based access enforced server-side: dispatchers cannot read PCRs; service and board members see no patient information; members see only calls they ran. Role changes and deactivation take effect instantly. | Review role assignments periodically; deactivate people who leave the same day. |
| Information system activity review | Privacy → Access review (per-person counts), Audit log, Emergency access queue. | Actually review them on a schedule (monthly is typical) and keep a note that you did. |
| Security awareness and training | Training date per person; Workforce tab flags missing/expired training; confidentiality agreement signed in-app before first use. | Deliver the training. |
| Security incident procedures | Anyone can report from their Account page; privacy officer tracks investigation, breach determination and resolution. | Follow breach-notification rules (patients, HHS, possibly media) within the legal deadlines. |
| Contingency plan | Health check endpoint; stateless app; all data in one Postgres database. | Nightly encrypted off-site backups; store `DATA_KEYS` separately; test a restore. |
| Business associate contracts | — | Sign a BAA with your hosting provider (and backup provider). Do not host on a provider that will not sign one. |
| Risk analysis | — | Perform and document a risk analysis; repeat when things change. |

## Privacy Rule items

| Requirement | In the software |
|---|---|
| Accounting of disclosures (§164.528) | Each PCR has a permanent disclosure log (date, recipient, purpose, what was released); full list under Privacy → Disclosures. |
| Amendment (§164.526) | Addenda on approved PCRs. |
| Access by the patient (§164.524) | Print a PCR (the print is logged); record the release as a disclosure. |
| Retention | Nothing clinical can be deleted once submitted. Keep backups for the period your state requires (commonly 6–10 years; longer for minors). |

## Known limits — decide how to handle these

- **Phone alerts show the address on the lock screen.** That is the point of an alert, and it is encrypted in transit, but
  anyone who can see the phone can read it. Require a phone passcode in your policy; members can set alerts to "only while available".
- **Lost phone:** the member (Account → sign out other devices) or an admin (reset password) ends its session immediately.
- **Typed signatures**, not drawn ones. Check whether your state or billing arrangements require more.
- **Dispatch channel** messages are encrypted and limited to members and dispatch, but they are a chat, not the medical record — keep patient details in the PCR.
