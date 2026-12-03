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

/** One piece of an answer, in the order it arrived. */
export type Part =
  | { kind: "markdown"; text: string }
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
};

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
export type Row = Pick<Session, "id" | "title" | "agent" | "cwd" | "status" | "unread" | "archived" | "updated" | "activity">;

/** A tool call as the core sends it: the files it changes come as `edits`, without their lines. */
export type WireTool = Omit<ToolPart, "diffs"> & { edits?: { file: string; added: number; removed: number }[] };
export type WireTurn = Omit<Turn, "parts"> & { parts: (Exclude<Part, ToolPart> | WireTool)[] };

/** From the core, one to a line. `setup`, `open` and `command` come from the app around the page, not from the
 *  core: whether a host is kept, a session to show, and a menu item the page carries out. */
export type FromCore =
  | { type: "host"; host: HostInfo; agents: Agent[]; agent: string; folders: string[] }
  | { type: "sessions"; sessions: Row[] }
  | { type: "chat"; session: string | null; turns: WireTurn[] }
  | { type: "turn"; session: string; turn: WireTurn }
  | { type: "notice"; tone: "error"; text: string; session: string | null }
  | { type: "down"; text: string }
  | { type: "setup"; saved: boolean; error?: string }
  | { type: "open"; session: string }
  | { type: "command"; name: "new" | "find" | "settings" };

/** To the core. `ready`, `connect`, `forget`, `notify` and `badge` are for the app around the page. */
export type ToCore =
  | { type: "select"; session: string | null }
  | { type: "create"; session: string; agent: string; cwd?: string; text: string; model?: string }
  | { type: "send"; session: string; text: string; model?: string }
  | { type: "cancel"; session: string }
  | { type: "confirm"; session: string; tool: string; yes: boolean; option?: string }
  | { type: "rename"; session: string; title: string }
  | { type: "archive"; session: string; on: boolean }
  | { type: "read"; session: string; on: boolean }
  | { type: "remove"; session: string }
  | { type: "ready" }
  | { type: "connect"; address?: string; tunnelToken?: string; local?: true }
  | { type: "forget" }
  | { type: "notify"; title: string; body: string; session: string }
  | { type: "badge"; count: number };
