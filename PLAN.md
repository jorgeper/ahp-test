# Plan: AHP features the client does not use yet

Written 2026-12-03, after probing both agent hosts on this Mac with `ahp`/`ahp-types` 1.1.0. Work through it in order. Each item says what the protocol offers, what we know about the hosts, and where it lands in this repo.

## What the client uses today

- Requests: `initialize`, `subscribe`/`unsubscribe`, `listSessions`, `createSession`, `disposeSession`, `authenticate`, `dispatchAction`.
- Actions it dispatches: `chat/turnStarted`, `chat/turnCancelled`, `chat/toolCallConfirmed`, `chat/toolCallResultConfirmed`, `session/titleChanged`, `session/isReadChanged`, `session/isArchivedChanged`.
- Shown but not acted on: reasoning, usage, terminal tool output (`src/view.rs`).

## What the hosts on this Mac support

| | Standalone host (the Mac app's default, `discovery::first`) | VS Code editor host |
|---|---|---|
| Server | VS Code Agent Host 1.149.0, TCP | Unix socket, advertises protocol 1.2.0 |
| Negotiated protocol | 1.0.0 | 1.0.0 |
| `automationsEnabled` | not set: automation requests fail with "Automations are disabled." | `true`, no automations yet |
| Event trigger types | — | none, so schedules and manual runs only |
| Agents | `copilotcli` (25 models), `claude` (5), `codex` (11) | same |
| Agent capabilities | all three: `multipleChats` (fork, side chat) and `multipleWorkingDirectories` (primary fixed) | same |
| Completion trigger characters | `@ # / space` | same |
| Host settings | about 100 keys in `root.config.schema`, almost all unset | many set |

To repeat the probe: copy `Cargo.toml`, `Cargo.lock` and `src/` to a scratch folder and, in `dump::read`, add a `subscribe` to `ahp-automations://` and a `listAutomationTriggerDefinitions` call, then run `--dump`. Keep it out of the repo.

## 1. Questions from the agent — done 2026-12-04

The agent can ask the person something. The standalone host sends it as a `chat/inputRequested` action after the agent's own `ask_user` tool call, with the questions already turned into typed fields (`text`, `number`, `integer`, `boolean`, `single-select`, `multi-select`). It sends a yes or no as a `single-select` with `True` and `False`.

- Core: the question is a part of its own (`view::Ask`, `kind: "ask"`), and the `ask_user` tool call beside it is left out. The `answer` intent (`serve.rs`) dispatches `chat/inputCompleted` with `accept` and the answers, or `decline` with none.
- App: a card with a field for each question, Send and Skip (`questionCard` in `web/src/chat.ts`). What is filled in is kept while the person looks at another session. Afterwards the card shows what was answered.
- The fake host asks one when a prompt says "ask" or "question". Tests: `view.rs`, `serve.rs` (unit), `tests/serve.rs`, `web/tests/bridge.test.ts`.
- Tried on the real host with Copilot: an answer continues the turn, and Skip ends the question and the agent says it got no answer.

Left out:
- Free text in place of a choice (`allowFreeformInput`): the host did not offer it, and what it expects back is not known.
- Drafts are not shared with other clients (`chat/inputAnswerChanged`).
- Limits on a field (`min`, `max`, `format`) are not checked on the page; the host is left to refuse.

## 2. Automations — done 2026-12-04

A saved prompt plus a session template (agent, model, folder) that the host runs on a schedule or when asked. Each run starts an ordinary session, which carries the automation it came from.

What the standalone host does (VS Code Agent Host 1.149.0):
- A client may turn them on: `root/configChanged` with `automationsEnabled: true` is accepted. Subscribing to `ahp-automations://` works even while they are off; creating and running then fail with "Automations are disabled."
- Create, update, remove, `runAutomation` and schedules all work. `nextRunAt` is set once a schedule is followed.
- The only stop condition it takes is `afterDate`. `afterRuns` is refused.
- It offers no event triggers (`listAutomationTriggerDefinitions` is empty).

What was built:
- Core: `src/automations.rs` (what is shown, and how the form becomes a definition, keeping what the form does not show). `serve.rs` subscribes to the catalog, sends an `automations` message, and takes `automationsOn`, `automationSave`, `automationEnable`, `automationRun` and `automationRemove`. A session's row carries `automation`.
- App: the clock button in the list's bar, shown when the host has automations (`web/src/automations.ts`, `schedule.ts`). A dialog lists them with schedule, next run, runs and a pause switch; a form makes or edits one (name, prompt, agent, model, folder, when, time zone, stop after). A session one started says "Started by …" in its bar and has a clock in its row.
- The fake host keeps automations and runs them by hand, but never by schedule.

Left out:
- Older runs than the host sends at first (`fetchAutomationRuns`), and stopping a run from the dialog.
- Event triggers and more than one schedule: kept as they are when edited, but not shown or changed.
- The misfire policy is left at the host's default (run once).

## 3. Messages while the agent works — done 2026-12-04

- [x] Sending while a turn runs queues the message (`chat/pendingMessageSet`, kind `queued`). The host starts it as the next turn by itself. Queued messages are listed above the composer, each with a remove button (`chat/pendingMessageRemoved`).
- [x] Core: intents `queue` and `unqueue`, message `queued`. Checked on the real host.

Left out: reordering (`chat/queuedMessagesReordered`), and a "send now" button. The core takes `steer: true` on `queue`, but on this host a steering message behaved the same as a queued one in a turn without tools, so there is no button for it yet.

## 4. More than one chat per session — done 2026-12-04

- [x] A session with more than one chat shows its chats as tabs under the header: switch, close, and "+" for a new one. "New chat in this session" is also in the More menu.
- [x] "Continue from here in a new chat" under a finished turn forks the chat up to and with that turn (`createChat` with a `fork` source).
- [x] Core: intents `chatNew`, `chatSelect`, `chatRemove`, message `chats`. The core follows one chat at a time and turns to another when asked, or when the shown one is removed. Checked on the real host: new chat, a turn in it, switch back, fork, dispose.

Left out: side chats, `moveChat`, reordering, and a chat with another agent than its session's. Hidden chats are not listed. The stand-in host works in one chat of a session at a time.

## 5. Suggestions as you type — done 2026-12-04

- [x] Typing `@` or `#` and a few letters lists matching files from the host; `/` at the start of a message lists its commands. Arrows choose, Enter or Tab takes one, Escape closes the list.
- [x] What was picked goes along with the message as an attachment, as the host gave it. The core keeps the last 400 suggestions by id, so the page never handles the attachment itself.
- [x] Core: intent `complete`, message `completions`; `send` takes `attachments`.

Left out: commands that insert nothing and change a setting instead (`/autopilot on`, `/allow-all on`) are not offered. `sessionConfigCompletions` is not used. Not sent with a queued message or with the first message of a new session, which has no session to ask yet.

## 6. Browsing the host's files — done 2026-12-04

- [x] "Browse" beside the folder field on the welcome screen, and in the automation form, opens a folder chooser over the host's folders (`resourceList`), starting at the folder typed or the host's own. Folders beginning with a dot come last.
- [x] Core: intent `folders`, message `folders`. A folder that cannot be read says why and leaves the chooser where it was.

Left out: opening a file an agent mentions, watching, and writing. `resourceRead` is used by item 7 only.

## 7. Changes per session — done 2026-12-04

- [x] The Changes pane shows what the host gathers, where it gathers anything: its changesets to choose from (this host: "Session" and "Working Set"), their files with counts and line-by-line diffs, and the operations it offers per file (this host: Accept and Discard, with the host's own confirmation text).
- [x] Core: `src/changes.rs`; intents `changes`, `changesClose`, `diff`, `changeOp`; messages `changes`, `diff`. Diffs are worked out in the core from the before and after the host serves (`resourceRead`), with the `similar` crate.
- [x] Checked on the real host: list, diff, accept one file, discard another.

Found: `ahp-types` 1.1.0 reads a changeset's snapshot as a session, because its address begins like one, and fails. The core subscribes with a plain request and reads the state itself. Actions on the channel arrive normally. Also: in a git folder this host gives each session its own worktree.

Left out: operations on a range of lines, changesets per turn (`{turnId}`), review marks, and diffs for more than 12 files at once (names and counts only). A session whose host gathers nothing keeps the old list built from the turns' edits.

## 8. Terminals — done 2026-12-04

- [x] "Terminal" in a session's More menu (and in the palette) opens a shell on the host's machine in a dock under the conversation, in the session's folder. It is a real terminal (xterm.js, in the app's colours): typing, colours, resize, full-screen programs. Closing the dock ends the shell; after `exit`, a key starts another.
- [x] Core: intents `terminalNew`, `terminalInput`, `terminalResize`, `terminalClose`; messages `terminal`, `terminalData`, `terminalTitle`, `terminalExit`. The terminal is claimed by this client (`createTerminal` with a client claim). What it prints goes through `Auth::printed`, which masks this client's secrets and keeps control characters, where `shown` would strip them.
- [x] Checked on the real host: a zsh, a command, a resize, `exit`.

Left out: more than one terminal, terminals an agent's tool call owns (`root.terminals`), and keeping a shell alive while the dock is closed. New dependencies: `@xterm/xterm`, `@xterm/addon-fit`.

## 9. Host settings — done 2026-12-04

- [x] Settings has a "Host settings" page built from the host's schema: every setting that is a switch, a choice, a line of text or a number (100 on this host), with its title and description, and a field to find one. Read-only ones are shown disabled. Turning on anything named auto-approve asks first.
- [x] Core: message `settings`, intent `setting` (checked against the schema: known key, not read-only, right type, one of the choices). Sent as `root/configChanged`. The host accepts these from a client; checked with `automationsEnabled`.

Left out: settings that are lists or have parts (`mcpServers`, `sandbox`, `permissions`, `editAutoApprovePatterns`), and putting a setting back to "unset".

## 10. Plugins and MCP servers per session — done 2026-12-04

- [x] "Skills, plugins and servers" in a session's More menu opens a Tools tab in the side pane: the session's folders of skills, rules, agents and hooks with what is in each, its plugins, and its MCP servers with their state. Each has a switch for this session; an MCP server has Start and Stop.
- [x] Core: `src/customs.rs`; message `customizations`; intents `customize` (`session/customizationToggled`, keeping decisions made for other scopes) and `mcpServer` (`session/mcpServerStartRequested` / `StopRequested`).
- [x] Checked on the real host: listing (17 entries, one MCP server), a skill and a whole folder off and on again.

Not checked on the real host: stopping and starting an MCP server (works against the stand-in). Left out: `session/customizationRemoved`, signing in to an MCP server that needs it, `session/mcpServerBackgroundRequested`, and the session's server tools.

## 11. Editing history — done 2026-12-04

- [x] Change an earlier message: an edit button beside each message you sent (shown on hover) takes that message, its answer and everything after it out of the conversation (`chat/truncated`), after asking, and puts its words back in the field.
- [x] Earlier turns: when the host holds more of a long chat than it sent (`turnsNextCursor`), "Show earlier turns" at the top brings in the next page (`fetchTurns`). This closes C12 in `BUGS.md`.
- [x] Drafts: what is being written is told to the host once typing rests (`chat/draftChanged`), and a draft the host holds fills the field when a session is opened with nothing typed.
- [x] Core: intents `older`, `rewind`, `draft`; `chat` carries `more`; message `draft`. Checked on the real host: cut back to a turn, clear a chat, set and clear a draft.

Not checked on the real host: `fetchTurns`, since no chat here was long enough to come in part (works against the stand-in). Left out: undoing the file changes of the turns taken out.

## 12. Canvases — done 2026-12-04, first step only

- [x] A chat's canvases are listed under the header: each with its title, what it says of itself, the extension it is from, and "Open", which opens its live page in the browser.
- [x] Core: follows each canvas the open chat lists (`chat/canvasesChanged`, then a subscription per `ahp-canvas:` address and `canvas/stateChanged`); message `canvases`. Only an `http(s)` address is passed to the page.

Not checked on the real host: `canvasesEnabled` is off there and no canvas extension is installed, so there was nothing to show. Built from the protocol types and tried against the stand-in host (say "show me a board").

Left out, and a decision rather than a gap: showing a canvas inside the app. The Mac app refuses every page but its own (`AppDelegate.swift`, `decidePolicyFor`), which is what keeps a host from putting arbitrary pages in the window. Showing canvases inside would mean allowing framed pages from the host, and for a host on another machine reading them through `resourceRead`.

## Notes for all of these

- `web/src/types.ts` and `src/view.rs` describe the same shapes; change both together.
- The fake host (`web/scripts/fakehost.ts`) and mock (`web/scripts/mock.ts`) need each new feature, so the page can be worked on without a real host.
- Anything the host says is shown with `Auth::shown`, and logs go through `Auth::safe`.
