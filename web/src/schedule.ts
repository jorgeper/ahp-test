/* A schedule as a person picks one, and as cron writes it: five fields, minute, hour, day of the month,
   month, day of the week. The form offers the few shapes most schedules have; any other is typed as cron. */

import type { Schedule } from "./types.ts";

export type Every = "manual" | "hourly" | "daily" | "weekdays" | "weekly" | "custom";

/** What the form holds for a schedule. `time` is "09:00"; `day` is cron's day of the week, 0 for Sunday. */
export type Picked = { every: Every; time: string; day: number; cron: string; zone: string };

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The time zone of this computer, by its name. */
export const here = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const two = (n: number) => String(n).padStart(2, "0");
const whole = (s: string | undefined, max: number) => (s !== undefined && /^\d{1,2}$/.test(s) && Number(s) <= max ? Number(s) : null);

/** Reads a schedule into what the form can show. One it has no shape for is "custom", with its cron as it is. */
export function pick(schedule?: Schedule): Picked {
  const zone = schedule?.zone || here();
  if (!schedule) return { every: "manual", time: "09:00", day: 1, cron: "0 9 * * *", zone };
  const cron = schedule.cron.trim().split(/\s+/).join(" ");
  const [m, h, dom, mon, dow] = cron.split(" ");
  const minute = whole(m, 59);
  const hour = whole(h, 23);
  const custom: Picked = { every: "custom", time: "09:00", day: 1, cron, zone };
  if (cron.split(" ").length !== 5 || minute === null || dom !== "*" || mon !== "*") return custom;
  if (h === "*" && dow === "*") return { ...custom, every: "hourly", time: `00:${two(minute)}` };
  if (hour === null) return custom;
  const time = `${two(hour)}:${two(minute)}`;
  if (dow === "*") return { ...custom, every: "daily", time };
  if (dow === "1-5") return { ...custom, every: "weekdays", time };
  const day = whole(dow, 7);
  if (day !== null) return { ...custom, every: "weekly", time, day: day % 7 };
  return custom;
}

/** What the form holds, as the schedule to keep; nothing when it only runs by hand. */
export function unpick(p: Picked): Schedule | undefined {
  if (p.every === "manual") return undefined;
  const [h = 9, m = 0] = p.time.split(":").map(Number);
  const zone = p.zone.trim() || here();
  if (p.every === "custom") return { cron: p.cron.trim().split(/\s+/).join(" "), zone };
  if (p.every === "hourly") return { cron: `${m} * * * *`, zone };
  const days = p.every === "daily" ? "*" : p.every === "weekdays" ? "1-5" : String(p.day);
  return { cron: `${m} ${h} * * ${days}`, zone };
}

/** "Weekdays at 09:00": a schedule in words. The time zone is said when it is not this computer's. */
export function describe(schedule?: Schedule): string {
  if (!schedule) return "Only when you run it";
  const p = pick(schedule);
  const where = p.zone === here() ? "" : ` (${p.zone})`;
  if (p.every === "hourly") return `Every hour at ${p.time.slice(3)} past${where}`;
  if (p.every === "daily") return `Every day at ${p.time}${where}`;
  if (p.every === "weekdays") return `Weekdays at ${p.time}${where}`;
  if (p.every === "weekly") return `Every ${DAYS[p.day]} at ${p.time}${where}`;
  return `On the schedule ${p.cron}${where}`;
}

/** "in 2 hours", "tomorrow at 09:00", "Mon 8 Dec at 09:00": when something is due, from now. */
export function due(at: number, now = Date.now()): string {
  const ms = at - now;
  if (ms <= 60_000) return "any moment now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `in ${mins} min`;
  const then = new Date(at);
  const time = `${two(then.getHours())}:${two(then.getMinutes())}`;
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  return `${then.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })} at ${time}`;
}
