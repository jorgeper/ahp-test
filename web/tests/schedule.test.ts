/* A schedule as the form holds it and as cron writes it. Run with `bun test`. */

import { expect, test } from "bun:test";
import { describe, due, here, pick, unpick } from "../src/schedule.ts";

const zone = here();

test("the shapes the form offers are read from cron and written back the same", () => {
  for (const [cron, every] of [["5 * * * *", "hourly"], ["30 8 * * *", "daily"], ["0 9 * * 1-5", "weekdays"], ["15 18 * * 3", "weekly"]] as const) {
    const p = pick({ cron, zone });
    expect(p.every).toBe(every);
    expect(unpick(p)).toEqual({ cron, zone });
  }
  expect(pick({ cron: "15 18 * * 7", zone }).day).toBe(0);
  expect(unpick(pick())).toBeUndefined();
});

test("a schedule the form has no shape for is kept as it was written", () => {
  for (const cron of ["*/15 * * * *", "0 9 1 * *", "0 9 * * MON", "0 9,17 * * *", "0 9 * *"]) {
    const p = pick({ cron, zone: "UTC" });
    expect(p.every).toBe("custom");
    expect(unpick(p)).toEqual({ cron, zone: "UTC" });
  }
});

test("a schedule is said in words", () => {
  expect(describe()).toBe("Only when you run it");
  expect(describe({ cron: "0 9 * * 1-5", zone })).toBe("Weekdays at 09:00");
  expect(describe({ cron: "15 18 * * 3", zone })).toBe("Every Wednesday at 18:15");
  expect(describe({ cron: "5 * * * *", zone })).toBe("Every hour at 05 past");
  expect(describe({ cron: "30 8 * * *", zone: "Pacific/Kiritimati" })).toBe("Every day at 08:30 (Pacific/Kiritimati)");
  expect(describe({ cron: "*/15 * * * *", zone })).toBe("On the schedule */15 * * * *");
});

test("when something is due is said from now", () => {
  const now = new Date(2026, 11, 4, 10, 0).getTime();
  expect(due(now + 20 * 60_000, now)).toBe("in 20 min");
  expect(due(new Date(2026, 11, 4, 17, 30).getTime(), now)).toBe("today at 17:30");
  expect(due(new Date(2026, 11, 5, 9, 0).getTime(), now)).toBe("tomorrow at 09:00");
  expect(due(now - 5, now)).toBe("any moment now");
});
