/* Automations: prompts the host runs by itself, on a schedule or when asked, each time in a session of its
   own. A dialog lists them and what they last did, and a form in the same dialog makes or changes one. */

import { ask, toast } from "tofu";
import { ago, button, ico, make } from "./dom.ts";
import { chooseFolder } from "./folders.ts";
import { DAYS, describe, due, type Every, here, pick, type Picked, unpick } from "./schedule.ts";
import { folderName, go, host } from "./state.ts";
import type { Automation, AutomationForm, AutomationRun } from "./types.ts";

const dialog = make("dialog", "t-dialog automations");
dialog.setAttribute("aria-label", "Automations");
document.body.append(dialog);

/** The automation in the form: its id, "new" for one not made yet, or nothing while the list shows. */
let editing: string | null = null;
/** Which automations show their earlier runs. */
const opened = new Set<string>();

const find = (id: string) => host.automations.items.find((a) => a.id === id);

/** The name of the automation a session was started by, when it was. */
export function startedBy(id: string | undefined): string | undefined {
  return id === undefined ? undefined : (find(id)?.title ?? "an automation");
}

export function openAutomations() {
  editing = null;
  draw();
  if (!dialog.open) dialog.showModal();
}

const runWords: Record<AutomationRun["status"], string> = { pending: "Starting", running: "Running", completed: "Finished", failed: "Failed", cancelled: "Stopped" };

function runRow(run: AutomationRun): HTMLElement {
  const row = make("li", "auto-run");
  const mark = make("span", `t-dot ${run.status === "failed" ? "danger" : run.status === "completed" ? "ok" : run.status === "cancelled" ? "" : "warn live"}`);
  const words = make("span", "t-spacer", `${runWords[run.status]} ${ago(run.ended ?? run.at)}${run.manual ? " · run by hand" : ""}`);
  if (run.error) words.title = run.error;
  row.append(mark, words);
  if (run.error) row.append(make("span", "auto-run-error", run.error));
  const session = run.session;
  if (session && host.find(session)) {
    row.append(
      button("t-btn small quiet", {
        text: "Open",
        on: () => {
          dialog.close();
          go.select(session);
        },
      }),
    );
  }
  return row;
}

function card(a: Automation): HTMLElement {
  const box = make("li", "auto");
  box.dataset.key = a.id;
  const head = make("div", "auto-head");
  const names = make("div", "auto-names");
  const agent = host.view.agents.find((x) => x.id === a.agent)?.name ?? a.agent;
  const when = a.schedule ? `${describe(a.schedule)}${a.enabled ? (a.next ? ` · next ${due(a.next)}` : "") : " · paused"}` : describe();
  names.append(make("b", "", a.title), make("small", "", when), make("small", "", [agent, a.cwd && folderName(a.cwd)].filter(Boolean).join(" · ")));
  if (a.otherTriggers) names.append(make("small", "", `Also started by ${a.otherTriggers} other trigger${a.otherTriggers > 1 ? "s" : ""} set up elsewhere`));
  head.append(names);
  if (a.schedule && a.canUpdate) {
    const on = make("input", "t-switch");
    on.type = "checkbox";
    on.checked = a.enabled;
    on.setAttribute("aria-label", `Follow the schedule of ${a.title}`);
    on.title = a.enabled ? "Following its schedule" : "Paused";
    on.addEventListener("change", () => host.enableAutomation(a.id, on.checked));
    head.append(on);
  }
  box.append(head);

  const acts = make("div", "auto-acts");
  const last = a.runs[0];
  const going = last && (last.status === "running" || last.status === "pending");
  if (last) {
    const all = button("t-btn small quiet", {
      text: a.runs.length > 1 ? `${a.runs.length} runs` : "1 run",
      on: () => {
        if (!opened.delete(a.id)) opened.add(a.id);
        draw();
      },
    });
    all.setAttribute("aria-expanded", String(opened.has(a.id)));
    acts.append(all);
  } else acts.append(make("small", "auto-none", "Not run yet"));
  acts.append(make("span", "t-spacer"));
  if (a.canRemove) {
    acts.append(
      button("t-btn icon small quiet", {
        icon: "delete",
        label: `Delete ${a.title}`,
        on: async () => {
          if (await ask({ title: `Delete “${a.title}”?`, body: "It stops running. The sessions it already made stay.", ok: "Delete", danger: true })) host.removeAutomation(a.id);
        },
      }),
    );
  }
  if (a.canUpdate) {
    acts.append(
      button("t-btn small", {
        text: "Edit",
        on: () => {
          editing = a.id;
          draw();
        },
      }),
    );
  }
  if (a.canRun) {
    const run = button("t-btn small primary", {
      text: going ? "Running…" : "Run now",
      on: () => {
        host.runAutomation(a.id);
        toast(`Running “${a.title}”`);
      },
    });
    run.disabled = Boolean(going);
    acts.append(run);
  }
  box.append(acts);
  if (last) {
    const runs = make("ul", "auto-runs");
    runs.append(...(opened.has(a.id) ? a.runs : [last]).map(runRow));
    box.append(runs);
  }
  return box;
}

function list(): Node[] {
  const all = host.automations;
  const title = make("h2", "t-dialog-title", "Automations");
  const close = button("t-btn", { text: "Done", on: () => dialog.close() });
  if (!all.on) {
    const acts = make("div", "t-dialog-acts");
    acts.append(close, button("t-btn primary", { text: "Turn on automations", on: () => host.automationsOn(true) }));
    return [
      title,
      make("p", "t-dialog-body", `An automation is something you would say to an agent, kept on ${host.view.host.name} and run there by itself: every weekday morning, once a week, or when you ask. Each run is a session of its own in the list.`),
      make("p", "t-dialog-body", "Automations are turned off on this host. Turning them on changes the host's own setting, for everyone who uses it."),
      acts,
    ];
  }
  const out: Node[] = [title, make("p", "t-dialog-body", `${host.view.host.name} runs these, so it has to be awake and its agent host running when one is due.`)];
  if (all.items.length) {
    const items = make("ul", "auto-list");
    items.append(...all.items.map(card));
    out.push(items);
  } else out.push(make("div", "auto-empty", "Nothing is automated yet."));
  const acts = make("div", "t-dialog-acts");
  const off = button("t-btn quiet", {
    text: "Turn off",
    on: async () => {
      if (await ask({ title: "Turn off automations?", body: "Nothing runs by itself until they are turned on again. What is set up here is kept.", ok: "Turn off" })) host.automationsOn(false);
    },
  });
  acts.append(
    off,
    make("span", "t-spacer"),
    close,
    button("t-btn primary", {
      icon: "add",
      text: "New automation",
      on: () => {
        editing = "new";
        draw();
      },
    }),
  );
  out.push(acts);
  return out;
}

function labelled(text: string, control: HTMLElement, hint = ""): HTMLElement {
  const field = make("label", "t-field");
  field.append(make("span", "t-label", text), control);
  if (hint) field.append(make("span", "t-hint", hint));
  return field;
}

function choose(choices: [string, string][], now: string): HTMLSelectElement {
  const select = make("select", "t-select");
  for (const [value, words] of choices) {
    const option = make("option", "", words);
    option.value = value;
    select.append(option);
  }
  select.value = now;
  return select;
}

function form(old?: Automation): Node[] {
  const agents = host.view.agents;
  const title = make("input", "t-input");
  title.value = old?.title ?? "";
  title.placeholder = "Morning check";
  title.required = true;
  title.autocomplete = "off";
  const prompt = make("textarea", "t-textarea");
  prompt.rows = 4;
  prompt.value = old?.prompt ?? "";
  prompt.placeholder = "Run the tests and tell me what broke since yesterday.";
  prompt.required = true;
  const agent = choose(agents.map((a) => [a.id, a.name]), old?.agent ?? agents[0]?.id ?? "");
  const model = make("select", "t-select");
  const models = (keep?: string) => {
    const list = agents.find((a) => a.id === agent.value)?.models ?? [];
    model.replaceChildren();
    for (const [value, words] of [["", "The host's default"], ...list.map((m) => [m.id, m.name])] as [string, string][]) {
      const option = make("option", "", words);
      option.value = value;
      model.append(option);
    }
    // A model the host no longer lists is kept as it is, by its id.
    if (keep && !list.some((m) => m.id === keep)) {
      const option = make("option", "", keep);
      option.value = keep;
      model.append(option);
    }
    model.value = keep ?? "";
  };
  models(old?.model);
  agent.addEventListener("change", () => models());
  const cwd = make("input", "t-input");
  cwd.value = old?.cwd ?? host.view.folders[0] ?? "";
  cwd.placeholder = "A folder on the host";
  cwd.autocomplete = "off";
  cwd.spellcheck = false;
  cwd.setAttribute("list", "auto-folders");
  const folders = make("datalist");
  folders.id = "auto-folders";
  for (const f of host.view.folders) {
    const option = make("option");
    option.value = f;
    folders.append(option);
  }

  const was: Picked = pick(old?.schedule);
  const every = choose(
    [
      ["manual", "Only when I run it"],
      ["hourly", "Every hour"],
      ["daily", "Every day"],
      ["weekdays", "Every weekday"],
      ["weekly", "Once a week"],
      ["custom", "Another schedule (cron)"],
    ],
    was.every,
  );
  const day = choose(DAYS.map((d, i) => [String(i), d]), String(was.day));
  const time = make("input", "t-input");
  time.type = "time";
  time.value = was.time;
  const minute = make("input", "t-input");
  minute.type = "number";
  minute.min = "0";
  minute.max = "59";
  minute.value = String(Number(was.time.slice(3)));
  const cron = make("input", "t-input auto-cron");
  cron.value = was.cron;
  cron.spellcheck = false;
  cron.autocomplete = "off";
  const zone = make("input", "t-input");
  zone.value = was.zone;
  zone.spellcheck = false;
  zone.autocomplete = "off";
  const until = make("input", "t-input");
  until.type = "date";
  // The host keeps a moment; the form shows its day here.
  if (old?.until) {
    const at = new Date(old.until);
    if (!Number.isNaN(at.getTime())) until.value = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
  }
  const enabled = make("input", "t-switch");
  enabled.type = "checkbox";
  enabled.checked = old?.enabled ?? true;

  const picked = (): Picked => ({ every: every.value as Every, day: Number(day.value), time: every.value === "hourly" ? `00:${String(Math.min(59, Math.max(0, Number(minute.value) || 0))).padStart(2, "0")}` : time.value || "09:00", cron: cron.value, zone: zone.value });
  const fields = {
    day: labelled("Day", day),
    time: labelled("Time", time),
    minute: labelled("Minutes past the hour", minute),
    cron: labelled("Schedule", cron, "Five parts: minute, hour, day of the month, month, day of the week. “0 9 * * 1-5” is weekdays at 09:00."),
    zone: labelled("Time zone", zone, `This computer is in ${here()}.`),
    until: labelled("Stop after", until, "Optional. After this day the schedule is paused."),
  };
  const followRow = make("label", "auto-follow");
  followRow.append(make("span", "t-spacer", "Follow this schedule"), enabled);
  const summary = make("p", "t-hint auto-summary");
  const when = make("div", "auto-when");
  when.append(fields.day, fields.time, fields.minute);
  const show = () => {
    const e = every.value as Every;
    fields.day.hidden = e !== "weekly";
    fields.time.hidden = !["daily", "weekdays", "weekly"].includes(e);
    fields.minute.hidden = e !== "hourly";
    when.hidden = fields.day.hidden && fields.time.hidden && fields.minute.hidden;
    fields.cron.hidden = e !== "custom";
    fields.zone.hidden = fields.until.hidden = followRow.hidden = e === "manual";
    const s = unpick(picked());
    summary.textContent = s ? `${describe(s)}.` : "It runs when you press Run now, and at no other time.";
  };
  for (const control of [every, day, time, minute, cron, zone]) control.addEventListener("input", show);
  show();

  const box = make("form", "auto-form");
  box.noValidate = true;
  const heading = make("h2", "t-dialog-title", old ? "Edit automation" : "New automation");
  const acts = make("div", "t-dialog-acts");
  const save = make("button", "t-btn primary", old ? "Save" : "Create");
  save.type = "submit";
  acts.append(
    button("t-btn", {
      text: "Cancel",
      on: () => {
        editing = null;
        draw();
      },
    }),
    save,
  );
  const withBrowse = make("span", "with-browse");
  withBrowse.append(
    cwd,
    button("t-btn", {
      icon: "folder",
      text: "Browse",
      on: async () => {
        const chosen = await chooseFolder(cwd.value);
        if (chosen) cwd.value = chosen;
      },
    }),
  );
  const folderField = labelled("Folder", withBrowse, "The folder on the host that each run works in.");
  const pair = make("div", "auto-pair");
  pair.append(labelled("Agent", agent), labelled("Model", model));
  box.append(heading, labelled("Name", title), labelled("What to say to the agent", prompt), pair, folderField, folders, labelled("When", every), when, fields.cron, summary, fields.zone, fields.until, followRow, acts);
  if (old?.otherTriggers) summary.after(make("p", "t-hint", `It is also started by ${old.otherTriggers} other trigger${old.otherTriggers > 1 ? "s" : ""}, set up elsewhere. Those are kept as they are.`));
  box.addEventListener("submit", (event) => {
    event.preventDefault();
    const missing = [title, prompt].find((f) => !f.value.trim());
    if (missing) {
      missing.closest(".t-field")?.classList.add("bad");
      return missing.focus();
    }
    const schedule = unpick(picked());
    if (schedule && schedule.cron.split(" ").length !== 5) {
      fields.cron.classList.add("bad");
      return cron.focus();
    }
    // The end of the day chosen, in this computer's own time.
    const stop = until.value && schedule ? new Date(`${until.value}T23:59:59`).toISOString() : undefined;
    const kept: AutomationForm = { title: title.value.trim(), prompt: prompt.value.trim(), agent: agent.value || undefined, model: model.value || undefined, cwd: cwd.value.trim() || undefined, schedule, enabled: schedule ? enabled.checked : false, until: stop };
    host.saveAutomation(kept, old?.id);
    editing = null;
    draw();
  });
  for (const f of [title, prompt, cron]) f.addEventListener("input", () => f.closest(".t-field")?.classList.remove("bad"));
  queueMicrotask(() => title.focus());
  return [box];
}

/** The form is left alone while it is being filled in; the list follows the host. */
let shown = "";
function draw() {
  const old = editing && editing !== "new" ? find(editing) : undefined;
  // The automation being changed was removed by someone else.
  if (editing && editing !== "new" && !old) editing = null;
  if (editing) {
    if (shown === editing) return;
    shown = editing;
    return dialog.replaceChildren(...form(old));
  }
  shown = "";
  dialog.replaceChildren(...list());
}

host.onAutomations(() => {
  if (dialog.open) draw();
});
// Leaving the dialog leaves the form: next time it opens on the list.
dialog.addEventListener("close", () => {
  editing = null;
  shown = "";
});
