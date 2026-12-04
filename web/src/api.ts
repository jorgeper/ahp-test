/* What the interface asks of whatever stands behind it. Two things do: the mock host (`host.ts`), which plays
   made-up sessions, and the bridge (`bridge.ts`), which passes everything to the core and the agent host. */

import type { Session, View } from "./types.ts";

/** What changed: a session, and whether its row in the list (title, state, order) changed with it. `null` is
 *  everything. */
export type Change = { id: string | null; list: boolean };
/** Something worth telling the person about a session that is not the one open. */
export type Alert = { session: Session; why: "needs-you" | "done" | "error" };
/** Asking the person which host to talk to. */
export type Setup = { error?: string; busy: boolean };
/** Where a host is: its address, token and all, and the access token of a tunnel in front of it; or on this
 *  computer, where a running host is found without being named. */
export type Where = { address: string; tunnelToken?: string } | { local: true };

export interface Host {
  readonly view: View;
  /** False for the mock: nothing it shows exists, and some of what it offers is only drawn. */
  readonly real: boolean;
  /** Set while there is no host to talk to and the person has to say which. */
  setup: Setup | null;
  /** Why the connection is gone, when it is. */
  problem: string | null;
  onChange(fn: (change: Change) => void): void;
  onAlert(fn: (alert: Alert) => void): void;
  /** Something went wrong that belongs to no one place on the page. */
  onNotice(fn: (text: string) => void): void;
  /** The app around the page wants a session opened, as when its notification was pressed. */
  onOpen(fn: (id: string) => void): void;
  /** A menu item of the app around the page was chosen: "new", "find" or "settings". */
  onCommand(fn: (name: string) => void): void;
  find(id: string | null): Session | undefined;
  /** The session the person is looking at: what happens there is read at once. */
  select(id: string | null): void;
  /** A new session that the host has not been told of yet: it becomes real when its first words are sent. */
  draft(agent?: string, cwd?: string): Session;
  send(id: string, text: string, files?: string[]): void;
  /** Stops the turn that is running. */
  cancel(id: string): void;
  /** Yes or no to a tool call that is waiting (`tool`, or else the first), with one of the host's own answers
   *  when it offered some. */
  confirm(id: string, yes: boolean, option?: string, tool?: string): void;
  rename(id: string, title: string): void;
  archive(id: string, on: boolean): void;
  /** What is handed back can be given to `restore`; nothing is handed back when there is no undoing it. */
  remove(id: string): { session: Session; at: number } | undefined;
  restore(session: Session, at: number): void;
  read(id: string, on: boolean): void;
  setModel(id: string, model: string): void;
  setAgent(id: string, agent: string): void;
  setFolder(id: string, cwd: string): void;
  /** Connects again, to the host given or else to the one used before; `false` lets go of the host. */
  connect(on: boolean, where?: Where): void;
}
