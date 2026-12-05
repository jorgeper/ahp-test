/* What the interface is given to draw, and what it may ask for. This is the contract between the page and
   whatever stands behind it: the mock host, with made-up sessions, or the core (`src/view.rs` and
   `src/serve.rs`), which fills the same shapes from the agent host. Change both sides together.
   The core never sends a secret to the page. The only ones that cross are the address and the tunnel token
   a person types into `connect`, on their way to the app's keychain. */

/** How a session stands, as its row shows it. */
export type Status = "idle" | "running" | "needs-you" | "error";

/** A model an agent can run: what the host calls it, and what a person reads. */
export type Model = { id: string; name: string };

/** An agent the host offers, and the models it can run. `id` is the host's own name for it. */
export type Agent = { id: string; name: string; models: Model[]; signedIn: boolean };

/** The few kinds of tool the interface tells apart; anything it does not recognise is "other". */
export type ToolKind = "shell" | "read" | "edit" | "search" | "fetch" | "other";

/** Where a tool call is: "waiting" is waiting for the person's yes or no. */
export type ToolState = "preparing" | "waiting" | "running" | "done" | "failed" | "denied";

export type DiffLine = { t: "+" | "-" | " " | "@"; text: string };
/** A file's changes. The core does not fetch the lines yet: from it, `lines` is empty and only the counts are known. */
export type Diff = { file: string; added: number; removed: number; lines: DiffLine[] };

/** An answer the host offers to a waiting tool call, in place of a plain yes or no. */
export type Choice = { id: string; label: string; kind: "approve" | "deny" | "other" };

export type ToolPart = {
  kind: "tool";
  id: string;
  tool: ToolKind;
  /** What it is doing, in a few words: "Read src/auth/redirect.ts". */
  title: string;
  state: ToolState;
  /** A shell command, a search, an address. */
  input?: string;
  output?: string;
  /** Files it changed or will change. */
  diffs?: Diff[];
  /** What is asked while it waits: "Run this command?". */
  question?: string;
  options?: Choice[];
  /** The yes or no is about what the tool brought back, not about running it. */
  result?: boolean;
  seconds?: number;
};

/** One thing the agent wants to know. `initial` is what its field starts as; `answer` is what was said, in words. */
export type Question = {
  id: string;
  kind: "text" | "number" | "integer" | "boolean" | "single-select" | "multi-select";
  title?: string;
  message: string;
  required?: boolean;
  options?: { id: string; label: string; description?: string; recommended?: boolean }[];
  initial?: string | number | boolean;
  answer?: string;
};

/** What a person answers a question with: words, a number, yes or no, one choice's id, or several. */
export type Answer = string | number | boolean | string[];

/** Something the agent asks the person. "gone" is a turn that ended before anyone answered. */
export type AskPart = {
  kind: "ask";
  id: string;
  message?: string;
  /** An address the agent wants looked at. */
  url?: string;
  questions: Question[];
  state: "waiting" | "answered" | "skipped" | "gone";
};

/** One piece of an answer, in the order it arrived. */
export type Part =
  | { kind: "markdown"; text: string }
  | AskPart
  | { kind: "thinking"; text: string; seconds?: number }
  | ToolPart
  | { kind: "note"; text: string }
  | { kind: "error"; text: string };

export type Turn = {
  id: string;
  prompt: string;
  /** Files sent along with the words. */
  files?: string[];
  parts: Part[];
  state: "running" | "complete" | "cancelled" | "error";
  /** When it began, while it runs; how long it took, once it has ended. */
  started?: number;
  seconds?: number;
  /** The model's id, when the host says which answered. */
  model?: string;
};

/** Something said while a turn ran. The host sends it as the next turn; with `steer`, into the one running. */
export type Queued = { id: string; text: string; steer?: boolean };

/** Something the host suggests for the word being written: a file, a folder or a command. `start` and `end`
 *  are the part of the text it takes the place of; without them it goes in at the caret. */
export type Suggestion = { id: string; label: string; insert: string; kind: "file" | "folder" | "command"; description?: string; start?: number; end?: number };

/** Something an agent shows beside the conversation, served live by an extension on the host. `url` is where
 *  it opens, when it can be opened in a browser. */
export type Canvas = { id: string; title: string; status?: string | null; from?: string | null; url?: string | null };

/** Something a session is given beyond its agent: a folder of rules, skills or agents (`holds` says which), a
 *  plugin, or an MCP server, with what is in it. `state` is how an MCP server is. */
export type Custom = {
  id: string;
  name: string;
  kind: string;
  on: boolean;
  description?: string;
  holds?: string;
  where?: string;
  state?: "ready" | "starting" | "stopped" | "sign-in" | "failed" | null;
  error?: string | null;
  children?: Custom[];
};

/** One of the host's own settings, as one control. Without a `value` it is as the host has it by default. */
export type HostSetting = {
  key: string;
  title: string;
  description?: string;
  kind: "switch" | "choice" | "text" | "number";
  choices?: { id: string; label: string }[];
  value?: boolean | string | number;
  default?: boolean | string | number;
  readOnly: boolean;
};

/** What a terminal on the host says: that it is there with what is on its screen so far, what it prints after
 *  that, a new title, and that its shell ended. `data` is as the shell wrote it, control characters and all. */
export type TerminalMessage =
  | { type: "terminal"; id: string; title: string; data: string }
  | { type: "terminalData"; id: string; data: string }
  | { type: "terminalTitle"; id: string; title: string }
  | { type: "terminalExit"; id: string; code: number | null };

/** A file among a session's changes, as the host gathers them. */
export type ChangedFile = { id: string; file: string; added: number; removed: number; how: "added" | "removed" | "changed" };
/** Something the host offers to do with the changes: for all of them (`all`), for one file (`file`), or both.
 *  `confirm` is asked first, with `{0}` standing for the file's name. */
export type ChangeOp = { id: string; label: string; description?: string | null; confirm?: string | null; all: boolean; file: boolean; state: "ready" | "running" | "off" | "failed"; error?: string | null };
/** The changes of a session: the changesets its host offers, and what is in the one looked at (`set`). */
export type Changes = { sets: { id: string; label: string; description?: string | null }[]; set: string | null; state?: "working" | "ready" | "failed"; error?: string | null; files?: ChangedFile[]; operations?: ChangeOp[] };

/** The folders in a folder on the host's machine, each with its whole path, and the folder above it. */
export type FolderList = { path: string; parent?: string; folders: { name: string; path: string }[]; error?: string };

/** One of a session's chats. Most sessions have only the one they began with. */
export type ChatTab = { id: string; title: string; status: Status };

export type Session = {
  id: string;
  title: string;
  /** The id of the agent it belongs to. */
  agent: string;
  /** The id of the model the next turn goes to. */
  model: string;
  /** The folder on the host's machine. */
  cwd: string;
  branch?: string;
  status: Status;
  unread: boolean;
  archived: boolean;
  /** When it last changed, in milliseconds. */
  updated: number;
  /** The conversation. From the core, only the open session's is filled. */
  turns: Turn[];
  /** What the host says it is doing, for a row whose conversation is not loaded. */
  activity?: string;
  /** Not sent to yet: the host has not been told of it. */
  draft?: boolean;
  /** What the agent shows beside the open chat. */
  canvases?: Canvas[];
  /** The host holds turns from before the earliest one here. */
  more?: boolean;
  /** What the host keeps of a message not sent yet: written here or in another app on the same chat. */
  hostDraft?: string;
  /** What the session is given beyond its agent: rules, skills, plugins, MCP servers. */
  customs?: Custom[];
  /** The session's changes as its host gathers them, where it does. */
  gathered?: Changes;
  /** The session's chats, when the host has said, and the one that is shown. */
  chats?: ChatTab[];
  chat?: string;
  /** What was said while a turn ran and waits to be sent, in order. */
  queued?: Queued[];
  /** The id of the automation that started it, when one did. */
  automation?: string;
};

/** When an automation runs by itself: cron's five fields, read in a time zone named as "Europe/Lisbon". */
export type Schedule = { cron: string; zone: string };

/** One time an automation ran. Times are in milliseconds. */
export type AutomationRun = {
  id: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  at: number;
  ended?: number;
  /** The session to open to see what it did. */
  session?: string;
  /** Started by a person, not by the schedule. */
  manual?: boolean;
  error?: string;
};

/** A prompt the host runs by itself, each time in a session of its own. */
export type Automation = {
  id: string;
  title: string;
  prompt: string;
  agent?: string;
  model?: string;
  cwd?: string;
  /** Without one it runs only when asked to. */
  schedule?: Schedule;
  /** More things that start it, which this app does not show. */
  otherTriggers?: number;
  /** Whether its schedule is followed. */
  enabled: boolean;
  /** When it runs next. */
  next?: number;
  /** The moment after which the schedule is no longer followed, as the host wrote it. */
  until?: string;
  canUpdate: boolean;
  canRemove: boolean;
  canRun: boolean;
  /** Newest first. */
  runs: AutomationRun[];
};

/** What the form for an automation holds. */
export type AutomationForm = Pick<Automation, "title" | "prompt" | "agent" | "model" | "cwd" | "schedule" | "enabled" | "until">;

/** The host's automations: whether it has such a thing, and whether it is allowed to run them. */
export type Automations = { supported: boolean; on: boolean; items: Automation[] };

export type HostInfo = {
  name: string;
  /** How it is reached: "Local", "Dev tunnel". */
  via: string;
  kind: string;
  protocol: string;
  connected: boolean;
};

export type View = {
  host: HostInfo;
  agents: Agent[];
  sessions: Session[];
  /** Folders used before, offered for a new session. */
  folders: string[];
};

// ---------- What crosses between the page and the core ----------

/** A session's row as the core sends it: a `Session` without its conversation. */
export type Row = Pick<Session, "id" | "title" | "agent" | "cwd" | "status" | "unread" | "archived" | "updated" | "activity" | "automation">;

/** A tool call as the core sends it: the files it changes come as `edits`, without their lines. */
export type WireTool = Omit<ToolPart, "diffs"> & { edits?: { file: string; added: number; removed: number }[] };
export type WireTurn = Omit<Turn, "parts"> & { parts: (Exclude<Part, ToolPart> | WireTool)[] };

/** From the core, one to a line. `setup`, `open` and `command` come from the app around the page, not from the
 *  core: whether a host is kept, a session to show, and a menu item the page carries out. */
export type FromCore =
  | { type: "host"; host: HostInfo; agents: Agent[]; agent: string; folders: string[] }
  | { type: "sessions"; sessions: Row[] }
  | { type: "automations"; supported: boolean; on: boolean; automations: Automation[] }
  | { type: "chat"; session: string | null; turns: WireTurn[]; more?: boolean }
  | { type: "draft"; session: string | null; chat: string | null; text: string }
  | { type: "turn"; session: string; turn: WireTurn }
  | { type: "queued"; session: string | null; messages: Queued[] }
  | { type: "completions"; session: string; seq: number; items: Suggestion[] }
  | ({ type: "folders"; seq: number } & FolderList)
  | { type: "chats"; session: string | null; open: string | null; chats: ChatTab[] }
  | { type: "notice"; tone: "error" | "info"; text: string; session: string | null }
  | TerminalMessage
  | { type: "canvases"; session: string | null; items: Canvas[] }
  | { type: "customizations"; session: string | null; items: Custom[] }
  | { type: "settings"; settings: HostSetting[] }
  | ({ type: "changes"; session: string | null } & Changes)
  | { type: "diff"; session: string; seq: number; file: string; lines: DiffLine[] }
  | { type: "down"; text: string }
  | { type: "setup"; saved: boolean; error?: string }
  | { type: "open"; session: string }
  | { type: "command"; name: "new" | "find" | "settings" };

/** To the core. `ready`, `connect`, `forget`, `notify` and `badge` are for the app around the page. */
export type ToCore =
  | { type: "select"; session: string | null }
  | { type: "create"; session: string; agent: string; cwd?: string; text: string; model?: string }
  | { type: "send"; session: string; text: string; model?: string; attachments?: string[] }
  | { type: "complete"; session: string; text: string; offset: number; seq: number }
  | { type: "folders"; path?: string; seq: number }
  | { type: "older"; session: string }
  | { type: "rewind"; session: string; turn?: string }
  | { type: "draft"; session: string; text: string }
  | { type: "customize"; session: string; id: string; on: boolean }
  | { type: "mcpServer"; session: string; id: string; run: boolean }
  | { type: "setting"; key: string; value: boolean | string | number }
  | { type: "terminalNew"; id: string; cwd?: string; cols: number; rows: number }
  | { type: "terminalInput"; id: string; data: string }
  | { type: "terminalResize"; id: string; cols: number; rows: number }
  | { type: "terminalClose"; id: string }
  | { type: "changes"; session: string; set?: string }
  | { type: "changesClose"; session: string }
  | { type: "diff"; session: string; file: string; seq: number }
  | { type: "changeOp"; session: string; operation: string; file?: string }
  | { type: "cancel"; session: string }
  | { type: "chatNew"; session: string; fork?: string }
  | { type: "chatSelect"; session: string; chat: string }
  | { type: "chatRemove"; session: string; chat: string }
  | { type: "queue"; session: string; text: string; model?: string; steer?: boolean }
  | { type: "unqueue"; session: string; id: string }
  | { type: "confirm"; session: string; tool: string; yes: boolean; option?: string }
  | { type: "answer"; session: string; request: string; answers?: Record<string, Answer> }
  | { type: "rename"; session: string; title: string }
  | { type: "automationsOn"; on: boolean }
  | ({ type: "automationSave"; id?: string } & AutomationForm)
  | { type: "automationEnable"; id: string; on: boolean }
  | { type: "automationRun"; id: string }
  | { type: "automationRemove"; id: string }
  | { type: "archive"; session: string; on: boolean }
  | { type: "read"; session: string; on: boolean }
  | { type: "remove"; session: string }
  | { type: "ready" }
  | { type: "connect"; address?: string; tunnelToken?: string; local?: true }
  | { type: "forget" }
  | { type: "notify"; title: string; body: string; session: string }
  | { type: "badge"; count: number };
