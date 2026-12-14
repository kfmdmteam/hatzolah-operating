# Safety design

This system is built the way real-time control software is built: fixed limits, explicit state machines, deadlines
watched by the system rather than by people, and failures that announce themselves. This page lists each rule, where
it lives in the code, and the test that enforces it.

**What it is not.** Convex and Vercel are cloud services reached over the internet and phone networks. That makes this
a *soft* real-time system: timing is normally well under a second, but nothing here can give a hard guarantee.
**The radio remains the primary dispatch channel.** This software must never be the only way a call reaches a crew.

## The rules

| # | Rule | Where | Enforced by |
|---|---|---|---|
| 1 | **Every status change goes through one explicit state machine.** Anything not listed is refused. A unit can never move itself backwards; an approved report is terminal. | `convex/lib/fsm.ts` | `tests/fsm.test.ts` checks every (from, to) pair, not a sample |
| 2 | **Call status is derived, never set.** It is always "the furthest stage any active unit has reached", recomputed in the same transaction as the unit's change. | `deriveCallStatus`, `recompute` in `convex/calls.ts` | fsm + backend tests |
| 3 | **Only the server's clock counts.** Every time stamp is written by the server; first-reached times are never rewritten. Screens count deadlines from server time, not the phone's. | `convex/calls.ts`, `serverNow` in `Board.tsx` | backend test "first-reached times are never rewritten" |
| 4 | **Deadlines are watched by the system.** Each call has three: a unit assigned, a unit en route, a unit on scene (by priority). Missing one raises an alarm on every screen (audibly where sound is switched on), logs it, and re-alerts phones — including members who are off duty. | `DEADLINE` in `convex/lib/limits.ts`, `convex/watchdog.ts` | "an unanswered call raises alarms at each deadline without anyone watching" |
| 5 | **Two independent watchers.** Deadline timers are created in the same transaction as the call (they exist if and only if the call does). A separate sweep re-checks every open call every 30 s. Both run the same idempotent check. | `create` in `calls.ts`, `sweep` in `watchdog.ts` | "the sweep alone catches a call whose timers were lost" |
| 6 | **The dispatch desk has a heartbeat.** A signed-on dispatcher's screen proves it is alive every 20 s. Open calls with no live desk for 75 s is itself an alarm, pushed to dispatchers, supervisors and admins. | `desk`, `sweep` in `watchdog.ts` | "open calls with no dispatcher on the desk is an alarm" |
| 7 | **A silent crew is noticed.** A unit en route / on scene / transporting with no change for 45 minutes raises "unit silent — check on crew". | `UNIT_SILENT_AFTER` | watchdog test |
| 8 | **A dead connection announces itself.** Each screen checks the round trip to the server every 10 s. With no confirmed answer for 25 s a red banner says the screen is *not live* and to use the radio. | `useConnection` in `web/src/api.ts` | verified in a browser with the network cut: banner in 23 s |
| 9 | **Nothing is shown as done until the server confirms it.** If a tap is not confirmed within 12 s the person is told "NOT CONFIRMED". It stays queued and is delivered on reconnect. | `confirmed` in `web/src/api.ts` | — |
| 10 | **Retries are harmless.** Creating a call carries a request id: a double tap or a retry returns the same call. Repeating a status tap changes nothing. | `request_id` in `calls.create`, `responderTransition` | "creation is idempotent", "repeats are harmless" |
| 11 | **Everything is bounded.** No function reads or writes an unbounded amount of data; every limit is a named constant in one file. A full board refuses new calls with a clear message instead of slowing down. | `convex/lib/limits.ts` | `tests/guard.test.ts` fails the build if any `.collect()` appears |
| 12 | **Reports cost the same on day 1 and year 10.** Statistics are counted into one small fixed-size document per day in the same transaction as the event. Percentiles come from fixed histograms (15 s resolution). | `convex/lib/rollup.ts`, `convex/stats.ts` | fsm + backend tests |
| 13 | **Deny by default.** Every function a client can call starts with the same access check. A function without one fails the build. | `guard` in `convex/lib/access.ts` | `tests/guard.test.ts` |
| 14 | **Alerts fail visibly.** Each phone alert is sent with its own timeout; transient failures are retried twice with back-off to the failed devices only; the call card shows how many devices were reached and how many were not. | `convex/pushNode.ts` | — (needs real phones; see below) |
| 15 | **One consistent picture.** The board is a single query: calls, units, desk and alarms come from one database snapshot, so the screen can never show a mix of old and new. | `board` in `calls.ts` | — |

## What happens when something fails

| Failure | What the system does |
|---|---|
| Dispatcher's computer dies mid-shift | Desk heartbeat stops → "DISPATCH DESK UNATTENDED" on every screen and pushed to dispatchers/supervisors within about 75–105 s. Deadline alarms keep working without any screen open. |
| Nobody answers a call | Alarm at the assignment deadline (P1: 60 s), again at en-route and on-scene deadlines. Each re-alerts all members, including off-duty. |
| A member's phone loses signal | Red "NO CONNECTION" banner within ~25 s. Taps are queued and shown as not confirmed. The board they see is frozen and labelled as such. |
| Phone alert cannot be delivered | Retried twice. Dead registrations are removed. The dispatcher sees "N not reached" on the call. The deadline alarm is the backstop. |
| Same button tapped twice / request retried | No duplicate call, no duplicate status change. |
| Two people edit the same patient report | The second save is refused with "changed elsewhere" — never a silent overwrite. |
| Session left open on an unattended screen | Ends after 30 idle minutes; the server stops sending data to it immediately. |
| Member deactivated or role changed | Their sessions are deleted in the same transaction; every live screen of theirs stops at once. |
| Convex or Vercel outage | Screens show NO CONNECTION. Nothing is lost that was confirmed. **Operations continue by radio and paper** — plan and drill for this. |

## Not verified here — verify before relying on it

- **Phone alert delivery** was not tested on real phones (it needs the live HTTPS site and real devices). Test on every member's phone at go-live, and remember phone operating systems may delay notifications in battery-saver or Do Not Disturb modes.
- **Timing under load.** Limits are sized for a volunteer service (hundreds of members, up to 200 open calls). Larger use needs load testing.
- **The cloud providers' own uptime** is outside this software's control.

## Changing a limit or deadline

Edit `convex/lib/limits.ts`, run `npm test`, deploy. Deadlines apply to new checks immediately.
