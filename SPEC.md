# ahp-tui: a terminal client for the VS Code agent host (proof of concept)

> A record of the first stage. The terminal interface this describes was removed in December 2026; the
> program lives on as `ahp-core`, the core of the Mac app (`README.md`).

`ahp-tui` is a working name. This spec is for an agent that builds the proof of concept from scratch. It
says what to build, what is already known to be true (with the source file that shows it), and what is
not yet known and must be tried first.

## Goal

A terminal app, run on the person's own machine, that connects to a VS Code agent host and lets them
create and use Copilot sessions on it. Two ways to connect:

1. **Local**: the host runs on the same machine. The app finds it by itself.
2. **Remote, through a Microsoft dev tunnel**: the host runs on another machine (a desktop), the app on a
   laptop. The app is given the tunnel's name.

The app speaks the Agent Host Protocol (AHP) and nothing else to the host. It does not run agents and
does not show a terminal of the agent's own interface: it draws the conversation from AHP state.

## What this proof of concept must show

- A session started in the app runs Copilot on the host, and its reply streams into the app.
- A tool call that waits for approval can be approved or denied from the app.
- The same works when the host is on another machine, through a tunnel.
- A session started somewhere else on the same host (VS Code's own agent view, or a second copy of the
  app) appears in the app's list and updates live.

## Not in this proof of concept

- More than one host at a time (one connection per run).
- Claude, Codex or any provider other than `copilot`. The provider is a setting, so they are not ruled
  out, only not tried.
- Terminals, changesets, automations, comments, MCP sign-in, model sources, file attachments, forking
  chats, more than one chat per session.
- Reconnect with replay after a dropped connection. On a drop the app says so and exits.
- Starting or stopping the host. The person starts it.
- Packaging, configuration files, themes.

## The pieces

```
ahp-tui  ──AHP over WebSocket──►  VS Code agent host  ──►  Copilot
(this app)                        (started by the person)
```

- **The host** is VS Code's, started by the person with `code agent host` (local) or
  `code agent host --tunnel` (remote). It owns the sessions and keeps running when the app exits.
- **AHP** is a JSON-RPC 2.0 protocol. State lives in channels named by URI: `ahp-root://` (agents,
  models), `ahp-session:/<uuid>`, `ahp-chat:/<uuid>`. A client subscribes to a channel, gets a snapshot,
  then gets ordered actions that a pure reducer applies to the snapshot. The client changes state by
  dispatching actions and calling a few commands.

## Decisions already made

| Decision | Choice | Why |
|---|---|---|
| Language | Rust | VS Code's own command line is a Rust AHP client that does every step this app needs, tunnel included. It is the working reference. |
| AHP client | the `ahp`, `ahp-types` and `ahp-ws` crates | Published by the protocol's repo. `ahp` has the client, the reducers and a `Transport` trait; `ahp-ws` is the WebSocket transport. |
| Tunnel client | the `tunnels` crate from `github.com/microsoft/dev-tunnels`, feature `connections` | It is what VS Code's command line uses. Pin the same revision VS Code pins in `cli/Cargo.toml`. |
| Terminal interface | `ratatui` with `crossterm`, on `tokio` | Common, and enough for two panes. |
| Host | VS Code's agent host only | The person chose it. Nothing in the app should depend on VS Code beyond discovery and the tunnel, so another AHP host could be tried later with `--address`. |

If the person would rather have TypeScript: the protocol repo has a TypeScript client too, and Microsoft
publishes a dev tunnels SDK for it, but there is no reference client to copy from. Ask before switching.

## What is known, and where it is shown

Read these before writing code. Paths are in `github.com/microsoft/vscode` (main, commit `aaed1d5`,
2026-12-02) and `github.com/microsoft/agent-host-protocol` (main, commit `63c0ac7`).

### Finding a local host

Source: `src/vs/platform/agentHost/LOCAL_ENDPOINT.md`, `cli/src/tunnels/agent_host_registry.rs`,
`cli/src/tunnels/user_data_path.rs`.

- Each running host writes one JSON file in `<userDataPath>/agent-host/local-endpoint/entries/`.
  `<userDataPath>` is VS Code's user data folder; it differs by platform and by Stable or Insiders, and
  `user_data_path.rs` has the rules.
- An entry has `schemaVersion` (2), `type` (`editor` or `standalone`), `pid`, `instanceId`,
  `protocolVersion`, `connectionToken`, and `endpoint`: either `{type: "tcp", host, port}` (the
  standalone host) or `{type: "socket", path}` (a Unix socket or Windows pipe, used by a running VS Code
  window).
- Treat every entry as untrusted: skip one that does not parse, has another schema version, or whose
  process is dead. Never rebuild an address; use it as written.
- This file format is VS Code's own and not part of AHP. It has changed once already. Keep the reading
  of it in one module.

### Connecting to a local host

Source: `cli/src/commands/agent.rs` (`connect_to_endpoint`, `connect_ws_over_socket`).

- TCP: open a WebSocket to `ws://<host>:<port>/?tkn=<connectionToken>`.
- Socket: open the Unix socket, then do a WebSocket handshake over that stream with the same `?tkn=`.
- A wrong or missing token is refused with HTTP 403 at the handshake.
- Then send AHP `initialize` with the protocol versions the crate supports
  (`ahp_types::SUPPORTED_PROTOCOL_VERSIONS`). The entry's `protocolVersion` is only a hint.

### Connecting through a tunnel

Source: `cli/src/commands/agent.rs` (`connect_via_tunnel`), `cli/src/tunnels/dev_tunnels.rs`
(`connect_to_tunnel_port`, `get_tunnel_with_connect_scope`), `cli/src/constants.rs`.

1. Sign in to the dev tunnels service (see "Signing in" below).
2. List tunnels with the labels `vscode-server-launcher` and the tunnel's name, all labels required,
   asking for a token with the `connect` scope.
3. Connect to the tunnel's first endpoint through the relay with that connect token
   (`RelayTunnelClient`).
4. Open a channel to port **31546** on the tunnel (`AGENT_HOST_PORT`).
5. Do a WebSocket handshake over that stream, to `ws://localhost/`. No `?tkn=` is sent on this path.
6. Keep the relay handle alive for as long as the connection is used, then proceed as for a local host.

The `ahp` crate's `Transport` trait is three methods (send, receive, close), so the tunnel stream is
wrapped the way `WsTransport` in `agent.rs` wraps it.

On the host machine the person runs `code agent host --tunnel` (an alias for `code tunnel`; see
`AgentHostArgs` in `cli/src/commands/args.rs` for naming the machine).

### Signing in

There are two separate sign-ins. Do not mix them up.

- **To the dev tunnels service**, to look up the tunnel and get the connect token. VS Code's command
  line signs in to GitHub (or Microsoft) with a device code and asks for `read:user read:org`
  (`cli/src/auth.rs`). The tunnel is visible to the same account that started it on the host.
- **To the agent, through AHP**, so Copilot can run. Each agent in root state lists `protectedResources`
  (the resource, its authorization servers, the scopes it accepts). The client sends a token for a
  resource with the `authenticate` command. A call that needs one fails with `AuthRequired` (`-32007`),
  and VS Code's command line then signs in and retries (`request_with_auth` and
  `authenticate_from_error` in `agent.rs`). Spec: `docs/specification/authentication.md`.

### Using sessions

Source: `docs/guide/getting-started.md`, `docs/guide/state-model.md`,
`docs/specification/session-channel.md`, `docs/specification/chat-channel.md`. The Rust client's use is
in `clients/rust/README.md`.

- The session list is not in root state. Call `listSessions`, then keep it current from the
  `root/sessionAdded`, `root/sessionRemoved` and `root/sessionSummaryChanged` notifications.
- A summary's `status` is a bit set. Test bits, never compare for equality: Idle `1`, Error `2`,
  InProgress `8`, InputNeeded `24` (which includes the InProgress bit), IsRead `32`, IsArchived `64`.
- Create a session: pick a UUID, call `createSession` on `ahp-session:/<uuid>` with `provider:
  "copilot"` and the working directory, subscribe to it, and wait for `session/ready` or
  `session/creationFailed`. A ready session has a default chat.
- Send a prompt: subscribe to the chat, then dispatch `chat/turnStarted` with a new turn id and the
  message. The reply arrives as `chat/delta` and related actions, ending with `chat/turnComplete`.
- A tool call waiting for approval is in the state `pending-confirmation`. Answer it by dispatching
  `chat/toolCallConfirmed` with `approved: true`, or `approved: false` and a reason.
- Cancel a running turn by dispatching `chat/turnCancelled`.
- Apply every action with the crate's reducers. Do not write reducers by hand.
- Working directories are paths on the host's machine, not the app's.

## What is not known: try these before building the interface

Each is a short command-line experiment with no interface. Write down what happened in `NOTES.md`.

1. **Does Copilot run in a standalone host with no VS Code window?** Start `code agent host
   --foreground`, connect, read root state. Expected: an agent with provider `copilot`. Find out which
   token its `protectedResources` asks for and whether a GitHub token the app can get satisfies it.
2. **Which protocol version does the installed VS Code speak?** Compare the entry's `protocolVersion`
   and the `initialize` answer with the crate's supported versions. If they do not overlap, pin the
   crate version that matches and say so.
3. **Can an app that is not VS Code sign in to the dev tunnels service and see the person's tunnel?**
   VS Code uses its own GitHub OAuth app. Whether the service accepts a GitHub token from another app
   (one registered for this project, or the one `gh auth token` gives) is not known. Try it. Do not use
   VS Code's OAuth client id in this app: that would present the app as VS Code. If no other token is
   accepted, stop and report; the fallback is the host on localhost with an SSH port forward
   (`ssh -L`) and the app's `--address`, which needs none of the tunnel code.
4. **Does a session started in VS Code's agent view appear in `listSessions`?** Only sessions the agent
   host runs will. Find out which of VS Code's session kinds those are.
5. **What does `--idle-timeout` on `code agent host` do** to a host that has sessions but no client?

The command `code agent ps` (with `--address` or `--tunnel <name>`) lists sessions from VS Code's own
client. Use it to check the app's list against, and to prove the tunnel works before blaming the app.

## The app

### Command line

```
ahp-tui                       find a local host; if there are several, list them and ask
ahp-tui --address <ws-url>    connect to this address (a ?tkn= in the URL is passed as given)
ahp-tui --tunnel <name>       connect through the named dev tunnel
ahp-tui --provider <id>       the agent to create sessions with (default: copilot)
ahp-tui --cwd <path>          working directory for new sessions, on the host (default: the host's
                              defaultDirectory from initialize)
ahp-tui --dump                no interface: connect, print root state and the session list as JSON, exit
```

`--dump` is the first thing built and stays: it is how each unknown above is tried.

### Screen

Two panes and a status line.

```
┌ Sessions ─────────────┬ Fix the login redirect ───────────────────────┐
│ ● Fix the login redir │ you   the redirect loses the query string     │
│ ! Add retry to fetch  │                                               │
│   Rename config keys  │ copilot  Looking at auth/redirect.ts...       │
│                       │   ▸ read auth/redirect.ts            done     │
│                       │   ▸ edit auth/redirect.ts            waiting  │
│                       │     Approve this edit?  [y] yes  [d] deny     │
│                       ├───────────────────────────────────────────────┤
│                       │ > _                                           │
└───────────────────────┴───────────────────────────────────────────────┘
 desktop (tunnel) · copilot · 3 sessions · 1 needs you
```

- **Session list**: title and a mark for the state. `●` a turn is running, `!` it needs the person,
  `×` the last turn failed, nothing when idle. Unread sessions are bold. Archived sessions are hidden.
- **Conversation**: the selected session's default chat. The person's messages, the agent's text as it
  streams, and each tool call on one line with its name, a short description and its state. A tool call
  waiting for approval shows the question under it.
- **Input line**: one line of text, sent with Enter.
- **Status line**: which host and how it is reached, the provider, counts.

### Keys

| Key | Does |
|---|---|
| `Tab` | move between the list and the input line |
| `Up` / `Down` | in the list, choose a session |
| `n` | in the list, make a new session and select it |
| `Enter` | in the input line, send the text as a turn |
| `y` / `d` | approve or deny the oldest waiting tool call in the selected session |
| `Esc` | cancel the running turn in the selected session |
| `q` or `Ctrl+C` | quit (sessions keep running on the host) |

### Behaviour

- Selecting a session subscribes to it and its chat, and marks it read. Leaving it unsubscribes.
- Text typed while a turn runs is refused with a line in the status bar, not queued.
- Every failure is said in the status line in plain words with what the host answered: refused token,
  no host found, session creation failed, connection lost.
- Tokens are never printed, logged or written to a file by the app. A token it gets by signing in is
  kept in the operating system's keychain.
- A log file is written only with `--log <file>`, and it leaves out message text and tokens unless
  `--log-content` is also given.

## Layout of the code

Small modules with one job each, so the parts that depend on VS Code can be replaced:

| Module | Job |
|---|---|
| `discovery` | read and check the entry files; nothing else knows their format |
| `connect` | turn an entry, an address or a tunnel name into an `ahp` transport |
| `tunnel` | the dev tunnels sign-in, lookup and relay; only `connect` calls it |
| `auth` | answer `AuthRequired` by getting a token and calling `authenticate` |
| `model` | the app's view of root, session list and the open chat, fed by the crate's reducers |
| `ui` | drawing and keys; reads `model`, sends intents, never touches the connection |
| `main` | arguments, wiring, `--dump` |

## Steps, each with its check

1. **`--dump`, local.** Check: with `code agent host` running, it prints the agents and the session
   list, and the list matches `code agent ps --all`. Unknowns 1 and 2 are answered in `NOTES.md`.
2. **Sign-in to the agent.** Check: a session created from a small test command becomes ready and one
   prompt gets a streamed reply, printed to the terminal.
3. **The interface, local.** Check: every row of "What this proof of concept must show" except the
   tunnel one, done by hand and noted. Also: start a second copy of the app and see a turn sent in one
   appear in the other.
4. **`--dump --tunnel`.** Check: unknown 3 is answered. With `code agent host --tunnel` running on a
   second machine, the dump from the first machine matches `code agent ps --tunnel <name>` run there.
5. **The interface through the tunnel.** Check: the full list in "What this proof of concept must
   show", from the laptop against the desktop.

Stop after step 1 and after step 4 and report what the unknowns turned out to be before going on: either
can change the plan.

## Tests

- `discovery`: entry files that are valid, malformed, of another schema version, and for a dead
  process. Fixtures only; no VS Code needed.
- `model`: feed recorded snapshots and actions and check what the list and the conversation show,
  including the status bits.
- `connect`: a WebSocket handshake over a real Unix socket with a token, as VS Code's own test in
  `agent.rs` does.
- The tunnel and the real host are checked by hand in steps 4 and 5; say in `NOTES.md` what was tried.
