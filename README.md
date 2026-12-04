# ahp-test

A client for the VS Code agent host, speaking AHP (the Agent Host Protocol) with the `ahp` crates:
**Agents**, a Mac app: a window onto the host's sessions, on this Mac or on another machine reached through
a Microsoft dev tunnel. The reason it exists is to drive agents that run on a Windows PC from a Mac.

It grew from a terminal client, `ahp-tui`. That interface was removed in December 2026; its program stayed
as the app's core, `ahp-core`. `SPEC.md` and `NOTES.md` are the record of that first stage and still call
it by the old name.

Nothing is built for the machine the host runs on: it only needs VS Code's `code agent host`. There is no
iPhone app.

## Where it stands

> **Nothing here has talked to a real host through a tunnel yet.** The app builds and runs on a Mac, and
> the core has been driven against a real host on the same Mac (create, an answer as it is written, a file
> edit, a shell command, rename, archive, delete). Every push builds the app on a Mac runner
> (`.github/workflows/mac.yml`).

What is tested: the core by the Rust tests (`cargo test`, including `tests/serve.rs`, which runs it against
a scripted host); the page's side of the conversation with the core by `bun test` in `web/`; and the two
together against a stand-in host (`web/scripts/fakehost.ts`, written from the protocol's types, not recorded
from a real host) by walking through the page in a headless browser. `BUGS.md` lists what a review found
and what is still open; `PLAN.md` lists what the protocol offers that the app does not use yet.

## How it is put together

| Part | Where | What it does |
|---|---|---|
| The page | `web/` | Draws everything, with [tofu](https://github.com/jorgeper/tofu). Also runs in a browser, against the core or a mock (`web/README.md`). |
| The core | `src/` (`ahp-core --serve`) | Talks to the host over AHP. Speaks lines of JSON on its standard input and output. |
| The shell | `mac/Sources/` | One window with a web view; starts the core, passes messages between the two, keeps the host's address in the keychain, shows notifications and the number on the icon. |

The page and the core agree on the shapes in `web/src/types.ts`, filled by `src/view.rs` and `src/serve.rs`.
The host's address carries its connection token, so it and a tunnel's access token reach the core in its
environment (`AHP_ADDRESS`, `AHP_TUNNEL_TOKEN`), never on a command line, and never reach the page.

## Build and run

Needs [Bun](https://bun.sh), [Rust](https://rustup.rs) and Xcode's command line tools (`xcode-select --install`).

```sh
mac/build.sh            # build/Agents.app, for this Mac's processor
open build/Agents.app
```

The first time, it asks where the host is. "Look on this Mac" finds a host started here with
`code agent host`; otherwise give an address (next section). The address and any tunnel token are kept in
the login keychain, under `com.jorgeper.agents`. The app is signed for this Mac only, so after a rebuild the
keychain may ask once more whether the new build may read them.

To try the same page in a browser instead, without the Swift:

```sh
cargo build --release
cd web && bun install
AHP_ADDRESS='ws://127.0.0.1:31546/?tkn=…' bun run dev     # then open http://127.0.0.1:3200/?core
bun run dev --fake                                        # the same, against a stand-in host with made-up sessions
```

## A host on a Windows machine, through a dev tunnel

On the Windows machine, once: install VS Code and the
[devtunnel CLI](https://learn.microsoft.com/azure/developer/dev-tunnels/get-started), then in PowerShell

```powershell
# A connection token of your own, in a file, so that it is the same every time the host starts.
[guid]::NewGuid().ToString("N") | Out-File -NoNewline -Encoding ascii $env:USERPROFILE\.agent-host-token

devtunnel user login                      # -g for a GitHub account
devtunnel create                          # prints the tunnel's id, like "abc123xy.usw2"
devtunnel port create <id> -p 31546
```

and each time, in two windows:

```powershell
code agent host --port 31546 --connection-token-file $env:USERPROFILE\.agent-host-token
devtunnel host <id>
```

Sign in to Copilot on that machine (in VS Code, or `gh auth login`): the app does not send a GitHub
credential to a host on another machine.

On the Mac there are two ways in. **Neither has been tried yet**; A is the one to try first.

**A. A forwarded port.** The tunnel's own program carries the port to this Mac, and the app sees a local
address. Install the devtunnel CLI, sign in with the same account, and leave this running:

```sh
devtunnel user login
devtunnel connect <id>          # the host's port 31546 is now 127.0.0.1:31546 here
```

In the app: address `ws://127.0.0.1:31546/?tkn=<what is in the token file>`, tunnel token left empty.

**B. Straight to the tunnel's address.** Nothing to leave running on the Mac, but the tunnel's access token
lasts about a day. On the Windows machine: `devtunnel token <id> --scopes connect`. In the app: address
`wss://<id>-31546.<cluster>.devtunnels.ms/?tkn=<connection token>` (the address `devtunnel host` prints,
with `wss` for `https`), and that access token in the second field. It is sent as the
`X-Tunnel-Authorization` header, and only over `wss`.

To see what the host says before involving the app, with either address:

```sh
AHP_ADDRESS='ws://127.0.0.1:31546/?tkn=…' cargo run -- --dump
```

## What works, and what is not there yet

Tested here against a stand-in host (`web/scripts/fakehost.ts`, written from the protocol's types) and in
`tests/serve.rs`: the list of sessions and their states, opening one, an answer arriving as it is written,
thinking, tool calls with what they ran and printed, approving and denying with the answers the host
offers, stopping a turn, starting a session with an agent, a folder and a model, renaming, archiving,
marking read, deleting, a wrong address or token, and a lost connection.

Tried against a real host on this Mac: creating a session, an answer arriving, tool calls, renaming,
archiving and deleting. Not tried against a real host: approving and denying (that host did not ask),
stopping a turn, and anything through a tunnel.

Not there yet: the lines of a file's changes (the host sends where to fetch them, and the app shows only
the file and its counts), files sent with a message, signing in to Copilot from the app for a remote host,
more than one host, and most of Settings.

## Still to decide

- **Signing in to Copilot on a remote host.** The core hands the GitHub credential only to a host on this
  Mac. For a host elsewhere, sign in on that machine. Letting the app send it to a host that was added by
  hand is possible, and not built.
- **Whether dev tunnels are allowed** on the machine the host runs on, where that is a work machine.
- **The name.** "Agents" and `com.jorgeper.agents` are working names.
