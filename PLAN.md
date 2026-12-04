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

## 1. Questions from the agent (likely a hang today)

The agent can ask the person something: `chat/inputRequested`, then `chat/inputAnswerChanged` and `chat/inputCompleted`. Nothing in `src/` or `web/src/` handles these. A session whose agent asks a question probably shows "needs you" with nothing to answer.

- First reproduce it: a prompt that makes Copilot call `ask_user`. Note that `autoReplyEnabled` on the host, when on, answers these automatically.
- Core: carry the request into `view::turns` as its own part, and add an `answer` intent in `serve.rs` that dispatches the answer and completion.
- App: draw the question in the chat with its choices or a text box (`web/src/chat.ts`), and add it to the `web/scripts/fakehost.ts` and `mock.ts` scripts.
- Test: a recorded fixture like `tests/fixtures/chat-tool.json`, plus a `tests/serve.rs` case.

## 2. Automations

A saved prompt plus a session template (agent, folders, settings) that the host runs on triggers. Each run starts an ordinary session.

Protocol (`ahp-automations://` channel):
- Catalog: subscribe for the full list; then `automation/set` and `automation/removed` keep it current.
- Edit: `automation/createRequested`, `automation/updateRequested` (partial; keep unknown fields), `automation/removed`. Each entry lists which operations it allows (`AutomationEntry.operations`).
- Triggers: schedule (five-field cron and an IANA time zone; misfire policy, default run once) or a host-defined event (discovered with `listAutomationTriggerDefinitions`). No triggers means manual only.
- `enabled` controls automatic runs only. `runAutomation` (with an idempotency `requestId`) always works.
- `disableConditions`: for example, turn off after N runs.
- History: run summaries per automation, older pages with `fetchAutomationRuns`, each run its own `ahp-automation-run:` channel. Sessions an automation started carry the automation and run they came from.

Steps:
1. Turn it on for the standalone host. Find out whether a client may set `automationsEnabled` with `root/configChanged`, or whether it only comes from VS Code settings. Unverified.
2. Core: subscribe to the catalog in `Host::open` when the host supports it (handle "Automations are disabled" as off, not as an error), keep it in `serve.rs`, and send an `automations` message to the app. Add intents: create, update, remove, enable, run now.
3. App: an Automations view listing each one with its next run, last result and enabled switch. A create/edit form: title, prompt, agent, folder, schedule (cron with a readable summary, time zone defaulting to the Mac's), and "stop after N runs". Run history opens the run's session.
4. On sessions an automation started, show "Started by <automation>" in the list and the chat header.
5. Say plainly in the app that the host runs schedules, so the Mac must be awake with the host running. Missed runs follow the misfire policy.

## 3. Messages while the agent works

`chat/pendingMessageSet`, `chat/pendingMessageRemoved`, `chat/queuedMessagesReordered`. Lets the person send a follow-up during a running turn instead of the composer being blocked. The app already has a composer per session: add queued messages under it, with remove and reorder.

## 4. More than one chat per session

All three agents advertise fork and side chat. Requests `createChat` (with a source chat for a fork), `disposeChat`, `moveChat`; actions `session/chatAdded`, `session/chatRemoved`, `session/chatUpdated`, `session/chatsReordered`, `session/defaultChatChanged`, `chat/moved`. The core currently assumes the default chat. Needs tabs or a chat switcher in the session view.

## 5. Suggestions as you type

`completions` and `sessionConfigCompletions`, triggered by `@ # / space`: file and folder mentions, slash commands. Add a popup to the composer, with the core forwarding requests and results.

## 6. Browsing the host's files

`resourceList`, `resourceRead`, `resourceResolve`, `createResourceWatch` (also write, copy, move, delete, mkdir). First use: replace the typed folder field on the welcome screen (`web/src/main.ts`) with a real folder picker. Later: open a file an agent mentions.

## 7. Changes per session

`chat/changesetsChanged` and `session/changesetsChanged`, plus `invokeChangesetOperation`. A changed-files panel with diffs and the operations the host offers (keep, undo, and so on). `view::Row` already has a `changes` field to build on.

## 8. Terminals

`createTerminal` and `disposeTerminal`; `root.terminals`. A terminal pane on the host. Lower priority: needs a terminal emulator in the web view.

## 9. Host settings

`root.config` carries a schema and values, changed with `root/configChanged`. A Settings section built from the schema (titles and descriptions are in it), starting with the useful ones: `automationsEnabled`, `globalAutoApproveEnabled`, `terminalAutoApproveEnabled`, `editAutoApprovePatterns`, `sandbox`, `mcpServers`, `memoryMode`, `autoReplyEnabled`. Check whether the host accepts these from a client before building it.

## 10. Plugins and MCP servers per session

`session/customizationsChanged`, `session/customizationToggled`, `session/customizationRemoved`, `session/mcpServerStartRequested`, `session/mcpServerStopRequested`, `session/mcpServerBackgroundRequested`, `session/serverToolsChanged`. A per-session list to turn tools on and off.

## 11. Editing history

- `chat/truncated`: cut a chat back to a turn, for "edit and resend".
- `fetchTurns`: page in older turns of a long chat instead of loading them all.
- `chat/draftChanged`: keep the composer draft in step across clients.

## 12. Canvases

`chat/canvasesChanged` and `canvas/stateChanged`, with `canvasesEnabled` on the host. Interactive content an agent presents. Least understood: read the protocol guide before planning it.

## Notes for all of these

- `web/src/types.ts` and `src/view.rs` describe the same shapes; change both together.
- The fake host (`web/scripts/fakehost.ts`) and mock (`web/scripts/mock.ts`) need each new feature, so the page can be worked on without a real host.
- Anything the host says is shown with `Auth::shown`, and logs go through `Auth::safe`.
