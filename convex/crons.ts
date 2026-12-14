import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("watchdog sweep: deadlines and dispatch desk", { seconds: 30 }, internal.watchdog.sweep);
crons.interval("housekeeping: expired sessions, grants, old messages", { minutes: 1 }, internal.watchdog.housekeeping);
crons.interval("seal audit log", { minutes: 10 }, internal.watchdog.sealAudit);
crons.daily("CME deadline reminders", { hourUTC: 15, minuteUTC: 0 }, internal.cme.remind);
export default crons;
