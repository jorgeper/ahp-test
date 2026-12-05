/* What the interface asks of whatever stands behind it. Two things do: the mock host (`host.ts`), which plays
   made-up sessions, and the bridge (`bridge.ts`), which passes everything to the core and the agent host. */

import type { Answer, AutomationForm, Automations, DiffLine, FolderList, HostSetting, Session, Suggestion, TerminalMessage, View } from "./types.ts";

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
  onNotice(fn: (text: string, tone?: "error" | "info") => void): void;
  /** The app around the page wants a session opened, as when its notification was pressed. */
  onOpen(fn: (id: string) => void): void;
  /** A menu item of the app around the page was chosen: "new", "find" or "settings". */
  onCommand(fn: (name: string) => void): void;
  find(id: string | null): Session | undefined;
  /** The session the person is looking at: what happens there is read at once. */
  select(id: string | null): void;
  /** A new session that the host has not been told of yet: it becomes real when its first words are sent. */
  draft(agent?: string, cwd?: string): Session;
  /** `picked` names the suggestions that were taken while writing it, by their ids. */
  send(id: string, text: string, files?: string[], picked?: string[]): void;
  /** What the host suggests for the word the caret is in: files, folders, commands. Nothing, where it cannot say. */
  complete(id: string, text: string, offset: number): Promise<Suggestion[]>;
  /** Says something while a turn runs: the host keeps it and sends it when the turn is done. */
  queue(id: string, text: string): void;
  /** Takes back something that waits to be sent. */
  unqueue(id: string, message: string): void;
  /** Whether a conversation can be cut back to an earlier turn here. */
  readonly rewinds: boolean;
  /** Brings in the turns before the earliest one shown. */
  older(id: string): void;
  /** Cuts the conversation back to a turn, which stays; with no turn, to nothing. */
  rewind(id: string, turn?: string): void;
  onDraft(fn: (id: string, text: string) => void): void;
  /** Tells the host what is being written and not sent yet. */
  draftText(id: string, text: string): void;
  /** Turns one of a session's customizations on or off, for that session. */
  customize(id: string, custom: string, on: boolean): void;
  /** Starts or stops one of a session's MCP servers. */
  mcpServer(id: string, server: string, run: boolean): void;
  /** The host's own settings, where it has any that can be changed from here. */
  readonly settings: HostSetting[];
  setSetting(key: string, value: boolean | string | number): void;
  /** Whether a shell can be opened on the host's machine. */
  readonly terminals: boolean;
  /** Opens a shell on the host, in a folder, at a size. The page picks the address. */
  terminalNew(id: string, cwd: string | undefined, cols: number, rows: number): void;
  terminalInput(id: string, data: string): void;
  terminalResize(id: string, cols: number, rows: number): void;
  terminalClose(id: string): void;
  onTerminal(fn: (message: TerminalMessage) => void): void;
  /** Starts looking at the session's changes as the host gathers them: at one changeset, or at the first. */
  watchChanges(id: string, set?: string): void;
  unwatchChanges(id: string): void;
  /** The lines of one file's change. */
  diff(id: string, file: string): Promise<DiffLine[]>;
  /** Does what the host offers for the changes: for one file, or for all. */
  changeOp(id: string, operation: string, file?: string): void;
  /** The folders in a folder on the host's machine; with no path, in the folder the host starts in. Nothing,
   *  where the host's folders cannot be looked through. */
  folders(path?: string): Promise<FolderList | null>;
  /** Whether a session here can hold more than one chat. */
  readonly manyChats: boolean;
  /** Starts another chat in the session: an empty one, or a copy of the open one up to and with a turn. */
  chatNew(id: string, fork?: string): void;
  chatSelect(id: string, chat: string): void;
  chatRemove(id: string, chat: string): void;
  /** Stops the turn that is running. */
  cancel(id: string): void;
  /** Yes or no to a tool call that is waiting (`tool`, or else the first), with one of the host's own answers
   *  when it offered some. */
  confirm(id: string, yes: boolean, option?: string, tool?: string): void;
  /** Answers what the agent asked, each question by its id; with no answers, declines to. */
  answer(id: string, request: string, answers?: Record<string, Answer>): void;
  rename(id: string, title: string): void;
  /** The host's automations, and what can be asked about them. `onAutomations` is told when they change. */
  readonly automations: Automations;
  onAutomations(fn: () => void): void;
  /** Lets the host run automations, or stops it. */
  automationsOn(on: boolean): void;
  /** Keeps an automation: a new one, or the one named as the form now has it. */
  saveAutomation(form: AutomationForm, id?: string): void;
  enableAutomation(id: string, on: boolean): void;
  runAutomation(id: string): void;
  removeAutomation(id: string): void;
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
