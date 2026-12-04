# Step 1 · Local dump

> A record of the first stage. The terminal interface these notes test was removed in December 2026, and
> the program is now `ahp-core`: where a command below runs `ahp-tui` with no `--dump` or `--prompt`, there
> is nothing to run any more.

On macOS arm64, the standalone host published Copilot, accepted a GitHub CLI credential, and subsequently returned 25 Copilot models. Both `ahp-tui --dump` and `code agent ps --all` listed zero sessions on this fresh host. The machine already had VS Code windows open. The foreground host used a separate registry and server data directory, with no window attached to that instance. A run with every VS Code window closed remains untested.

| Question | Observation |
| --- | --- |
| Which Copilot provider? | Root advertised display name `Copilot`, provider ID `copilotcli`. It also listed `claude` and `codex`. Only Copilot was probed. Upstream maps the user-facing harness name `copilot` to `copilotcli` in `common/agentHostChatProviders.ts`. |
| What credential? | The required resource was `https://api.github.com`, with authorization server `https://github.com/login/oauth` and scopes `read:user` and `user:email`. A second, optional resource, `https://api.github.com/repos`, advertised `repo`. The probe sent the existing GitHub CLI credential only to the required resource on the local host. |
| Did it work? | AHP `authenticate` succeeded. The model count was zero before and immediately after the response, then 25 on a subsequent dump. Creating a session and streaming a turn are step 2. |
| Which protocol? | The standalone registry entry had schema version 2 and protocol hint `0.1.0`. The Rust 1.1.0 crates offered `1.0.0` and `0.9.0`. The host selected `1.0.0`. The published crates work without a downgrade. |
| Did discovery and admission work? | The dump discovered one token-protected TCP endpoint. An explicit address with either a missing or a deliberately incorrect token received HTTP 403. After Ctrl+C stopped the supervisor, its stale entry was ignored and discovery reported no live host. |

The installed `code` was Stable 1.147.0, commit `8a14f0cc1b08d531eb83255ea3764ae22aa932b5`. The server build in this run's CLI cache was `661626d0e72f97806550790a98fb87116c9db825`. Unknown 3 (dev tunnel credentials) needs the second machine and sign-in in step 4. Unknowns 4 and 5 (editor session kinds and idle timeout with sessions) need sessions. The populated catalog and Unix socket checks below use fixtures. Windows named pipes, Linux discovery, and a real editor socket remain untested.

## Reference findings

Both reference checkouts matched the commits listed in the spec.

- VS Code also reads a legacy array in `local-endpoint/metadata.json`. Per-instance files must match the SHA-256 filename for their identity and win duplicate identities. Portable mode takes precedence over `VSCODE_APPDATA` unless the CLI receives an explicit user data directory. This client only reads the registry.
- The standalone publisher currently hard-codes `0.1.0` in `cli/src/tunnels/agent_host_registry.rs`. VS Code's Rust client offers only `PROTOCOL_VERSION` in `agent.rs`. The SDK publishes the wider supported list used here. The CLI normalizes wildcard listen addresses before dialing. This client uses the published host as specified.
- `agent_ps.rs` follows `nextCursor` until exhausted. By default it queries every discovered host, so the live comparison used a registry containing exactly one instance. The root snapshot and the session catalog are separate requests.
- `ahp-ws` 1.1.0 wraps TCP and TLS streams. Its `from_stream` takes a concrete TCP/TLS stream, so an editor socket needs a small AHP transport adapter.
- `get_tunnel_with_connect_scope` lists by both labels, then calls `get_tunnel` for the selected tunnel with the `connect` scope. The first endpoint, port 31546, root WebSocket path and lifetime of the relay handle match the spec. VS Code pins the `tunnels` crate at `b73b0eb774b86a5b519c300f2f41c9072a66f663`. The CLI's GitHub tunnel device flow requests `read:user read:org`. AHP authentication has its own resource and scopes. Tunnel observations in this section are from source inspection.

## Commands

Commands below use shell variables for the checkout and the temporary directory. Run the host and client blocks in separate shells, with the same values for those paths. The host command suppresses the CLI's banner because it contains the connection URL.

```sh
cd ~/src/ahp-test
export AHP_TUI="$PWD/target/debug/ahp-tui"
cat SPEC.md
command -v cargo
cargo --version
command -v code
export PATH="/Applications/Visual Studio Code.app/Contents/Resources/app/bin:$PATH"
code --version
code agent host --help
code agent ps --help

check_dir=$(mktemp -d /tmp/ahp-step1.XXXXXXXX)
git clone --filter=blob:none --no-checkout --depth=1 https://github.com/microsoft/vscode "$check_dir/vscode"
git -C "$check_dir/vscode" sparse-checkout set --no-cone '/cli/' '/src/vs/platform/agentHost/'
git -C "$check_dir/vscode" checkout
git clone --depth=1 https://github.com/microsoft/agent-host-protocol "$check_dir/protocol"
git -C "$check_dir/vscode" rev-parse HEAD
git -C "$check_dir/protocol" rev-parse HEAD
git init
cargo build --locked
cargo fmt --check
cargo test --locked
cargo clippy --all-targets --locked -- -D warnings
```

Cargo was 1.96.1. The bundled `code` worked after adding its directory to this shell's search path. Git reinitialized the existing checkout. Four tests passed, including valid, malformed, unsupported, dead, legacy, duplicate and misnamed registry fixtures, a real Unix socket upgrade, nested credential redaction, and a two-page catalog fetched through the executable.

In the host shell, from the temporary directory:

```sh
cd "$check_dir"
mkdir -p portable/.vscode-server/cli cli server-data
ln -s /dev/null portable/.vscode-server/cli/agent-host-stable.log
export PATH="/Applications/Visual Studio Code.app/Contents/Resources/app/bin:$PATH"
export VSCODE_PORTABLE="$PWD/portable" VSCODE_CLI_DATA_DIR="$PWD/cli" VSCODE_AGENT_HOST_AHP_JSONL_LOGGING=false
exec code agent host --foreground --new-instance --user-data-dir "$VSCODE_PORTABLE/user-data" --server-data-dir "$PWD/server-data" >/dev/null 2>&1
```

In the client shell, with `AHP_TUI` and the bundled `code` on the paths set above:

```sh
cd "$check_dir"
export VSCODE_PORTABLE="$PWD/portable" VSCODE_CLI_DATA_DIR="$PWD/cli"
set -o pipefail
"$AHP_TUI" --dump | jq '{protocol, agents:[.root.agents[] | {provider, protectedResources}], sessions:(.sessions|length)}'
code agent ps --all
code agent ps --all --json | jq 'if type=="array" then map(keys) else keys end'
gh auth token --hostname github.com >/dev/null 2>&1
node check-auth.mjs
"$AHP_TUI" --dump | jq '{copilotModels:(.root.agents[]|select(.provider=="copilotcli")|.models|length)}'
python3 - <<'PY'
import json,os,subprocess
def capture(cmd):
    return json.loads(subprocess.check_output(cmd,stderr=subprocess.DEVNULL))
dump=capture([os.environ["AHP_TUI"],"--dump"])
cli=capture(["code","agent","ps","--all","--json"])
assert len(cli)==1 and "sessions" in cli[0]
assert dump["sessions"]==cli[0]["sessions"]
print("Identical session arrays; count =",len(dump["sessions"]))
PY

python3 - <<'PY'
import json,os,pathlib,subprocess
entry=json.loads(next(pathlib.Path(os.environ["VSCODE_PORTABLE"]).glob("user-data/agent-host/local-endpoint/entries/*.json")).read_bytes())
url="ws://127.0.0.1:%d/"%entry["endpoint"]["port"]
for suffix in ["","?tkn=invalid-test-value"]:
    r=subprocess.run([os.environ["AHP_TUI"],"--dump","--address",url+suffix],capture_output=True)
    assert r.returncode and b"HTTP 403" in r.stderr and b"invalid-test-value" not in r.stderr and not r.stdout
    print("Missing token" if not suffix else "Incorrect token", "returned HTTP 403")
PY
```

To finish the check, I sent Ctrl+C in the host shell and ran `"$AHP_TUI" --dump` again in the client shell. It reported no host. The registry PID no longer existed. VS Code's supervisor creates its own admission-token file and registry entry during a normal protected launch. I removed the test registry, CLI cache and server data after verifying shutdown.

### Credential probe

This was the complete temporary `check-auth.mjs` used above, run with Node v22.23.1. It verifies the expected isolated loopback target and the advertised GitHub resource before retrieving the credential. It passes the credential to AHP in memory.

```js
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(process.env.VSCODE_PORTABLE, 'user-data/agent-host/local-endpoint/entries');
const files = readdirSync(dir).filter(f => f.endsWith('.json'));
assert.equal(files.length, 1);
const e = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
assert.equal(e.type, 'standalone');
assert.equal(e.endpoint.type, 'tcp');
assert.equal(e.endpoint.host, '127.0.0.1');
const url = new URL('ws://127.0.0.1/');
url.port = String(e.endpoint.port);
url.searchParams.set('tkn', e.connectionToken);

const socket = new WebSocket(url);
const watchdog = setTimeout(() => { console.error('probe timed out'); process.exit(1); }, 60000);
const pending = new Map();
let seq = 0;
function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, {resolve, reject, method});
    socket.send(JSON.stringify({jsonrpc:'2.0', id, method, params}));
  });
}
socket.onmessage = ({data}) => {
  const reply = JSON.parse(data);
  const req = pending.get(reply.id);
  if (!req) return;
  pending.delete(reply.id);
  if (reply.error) req.reject(new Error(req.method + ' returned AHP ' + reply.error.code));
  else req.resolve(reply.result);
};
try {
  await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = () => fail(new Error('upgrade failed')); });
  const channel = 'ahp-root://';
  await rpc('initialize', {channel, clientId:'step-one-credential-check', protocolVersions:['1.0.0','0.9.0']});
  const root = await rpc('subscribe', {channel});
  const copilot = root.snapshot.state.agents.find(a => a.provider === 'copilotcli');
  const resource = copilot.protectedResources.find(r => r.required && r.resource === 'https://api.github.com');
  assert.ok(resource?.authorization_servers.includes('https://github.com/login/oauth'));
  const token = execFileSync('gh', ['auth','token','--hostname','github.com'], {encoding:'utf8', stdio:['ignore','pipe','ignore']}).trim();
  assert.ok(token.length > 0);
  await rpc('authenticate', {channel, resource:resource.resource, token});
  console.log('authenticate RPC succeeded');
  const updated = await rpc('subscribe', {channel});
  const models = updated.snapshot.state.agents.find(a => a.provider === copilot.provider).models;
  console.log('Copilot models before and after:', copilot.models?.length ?? 0, models?.length ?? 0);
} catch (err) {
  console.error(err instanceof Error && /^(authenticate|subscribe|initialize) returned AHP -?\d+$/.test(err.message) ? err.message : 'probe failed');
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  socket.close();
}
```

## Step 2 · Copilot sign-in and first turn

The installed host created a provisional Copilot session and returned a usable default chat while its lifecycle was still `creating`. Waiting for `ready` before the first send timed out after 60 seconds. An AHP subscription probe returned `creating` twice with the same default chat. VS Code's `node/copilot/copilotAgent.ts` documents deferred materialization on first send. Sending to that chat produced `session/ready`, followed by a streamed reply. The command also handles hosts that are ready at subscription time.

I used a new temporary directory, the two-shell setup from step 1, and an empty test repository:

```sh
check_dir=$(mktemp -d /tmp/ahp-local.XXXXXXXX)
cd "$check_dir"
mkdir -p portable/.vscode-server/cli cli server-data work
ln -s /dev/null portable/.vscode-server/cli/agent-host-stable.log
git -C work init -q
export PATH="/Applications/Visual Studio Code.app/Contents/Resources/app/bin:$PATH"
export VSCODE_PORTABLE="$PWD/portable" VSCODE_CLI_DATA_DIR="$PWD/cli" VSCODE_AGENT_HOST_AHP_JSONL_LOGGING=false
exec code agent host --foreground --new-instance --user-data-dir "$VSCODE_PORTABLE/user-data" --server-data-dir "$PWD/server-data" >/dev/null 2>&1
```

In the client shell, I built with `cargo build --locked`, changed to the same temporary directory and ran:

```sh
export AHP_TUI="$HOME/src/ahp-test/target/debug/ahp-tui"
export VSCODE_PORTABLE="$PWD/portable"
"$AHP_TUI" --cwd "$PWD/work" --prompt 'Please count from one to twelve in words, one number per line. Do not use tools.'
python3 - <<'PY'
import os,subprocess,time
p=subprocess.Popen([os.environ['AHP_TUI'],'--cwd',os.path.join(os.getcwd(),'work'),'--prompt','Without using tools, list the first twenty positive integers and their squares, one entry per line.'],stdout=subprocess.PIPE)
start=time.monotonic(); batches=[]
while chunk:=os.read(p.stdout.fileno(),4096):
    batches.append((time.monotonic()-start,len(chunk)))
assert p.wait()==0 and len(batches)>1
print('stdout reads:',len(batches),'first/last seconds:',round(batches[0][0],2),round(batches[-1][0],2))
PY
```

The first reply counted from one through twelve. The second produced 41 stdout reads, starting at 2.79 seconds and ending at 8.81 seconds. Both reached ready and completed. I stopped the foreground host with Ctrl+C.

The client delegates the existing GitHub CLI credential in memory for the advertised Copilot resource. On macOS it verifies Microsoft's signing team and that the registered process owns the selected local endpoint before reading the credential. GitHub CLI manages the original credential. Other platforms and explicit addresses currently require sign-in on the host. This check used a discovered macOS standalone host.

## Step 3 · Local terminal interface

Two copies of the TUI connected to the same isolated macOS standalone host. The first created a Copilot session and received the reply `indigo lighthouse`. The second acquired the session in its list after the first send. Selecting it showed the same conversation. Both clients then showed the next turn, the pending tool call, and the result. The creating client can select an unsent draft immediately.

### Two-client check

I reused the temporary `work` repository from step 2. With the same environment and paths as that step, I ran the supervisor with a 30-second timeout:

```sh
exec code agent host --foreground --new-instance --idle-timeout 30 --user-data-dir "$VSCODE_PORTABLE/user-data" --server-data-dir "$PWD/server-data" >/dev/null 2>&1
```

In the client shell I used two independent terminals in a private tmux server. Here `check_dir` is the temporary directory and `AHP_TUI` is the built executable. The commands are grouped by interaction. I waited for the corresponding UI state between groups.

```sh
cd "$check_dir"
export VSCODE_PORTABLE="$PWD/portable"
socket=${check_dir##*/}
tmux -L "$socket" new-session -d -s first -x 135 -y 34 "$AHP_TUI --cwd '$PWD/work' --log '$PWD/local-check.log'"
tmux -L "$socket" new-session -d -s second -x 135 -y 34 "$AHP_TUI --cwd '$PWD/work'"

tmux -L "$socket" send-keys -t first n
tmux -L "$socket" send-keys -t first Tab
tmux -L "$socket" send-keys -t first -l 'Reply with exactly the words indigo lighthouse. No tools.'
tmux -L "$socket" send-keys -t first Enter
tmux -L "$socket" capture-pane -pt second
tmux -L "$socket" send-keys -t second Up

tmux -L "$socket" send-keys -t first -l "Using a shell tool, run precisely this command to create a disposable test file: printf approved > $check_dir/approval-allowed.txt. Do not use any other command or file."
tmux -L "$socket" send-keys -t first Enter
tmux -L "$socket" capture-pane -pt second
tmux -L "$socket" send-keys -t second y
test "$(cat approval-allowed.txt)" = approved

tmux -L "$socket" send-keys -t first -l "Using a shell tool, request this exact command once: printf denied > $check_dir/approval-denied.txt. If I deny it, stop and reply denied. No other commands."
tmux -L "$socket" send-keys -t first Enter
tmux -L "$socket" send-keys -t first d
tmux -L "$socket" capture-pane -pt second
test ! -e approval-denied.txt

tmux -L "$socket" send-keys -t first -l 'Reply with exactly paper lantern. No tools.'
tmux -L "$socket" send-keys -t first Enter
tmux -L "$socket" send-keys -t first -l 'List the integers from 1 to 150, one sentence per integer. No tools.'
tmux -L "$socket" send-keys -t first Enter
tmux -L "$socket" send-keys -t first x
tmux -L "$socket" capture-pane -pt first
tmux -L "$socket" send-keys -t second Escape
tmux -L "$socket" send-keys -t first C-c
tmux -L "$socket" send-keys -t second q
```

For each file operation I subscribed to the selected chat independently and checked that `pending-confirmation.toolInput` contained exactly the requested `printf` command. The list marked the session with `!`, and the status line showed one session needing attention. The second client approved the first request, and both displayed the completed tool. On denial both showed cancellation, Copilot replied `denied`, and the denied file was absent. Typing `x` during the subsequent running turn produced the busy notice. Esc from the other client left the last turn in `cancelled` with no active turn.

The stream fixture in `tests/fixtures/chat-stream.json` preserves the recorded markdown part, delta and completion for the paper-lantern turn. It uses normalized identifiers and omits unrelated history and metadata. The catalog test covers partial summary changes, unread and archived flags, and the overlapping running and input-needed bits.

### Idle timeout and connection loss

With three saved sessions and the last turn cancelled, the supervisor PID was still alive 35, 90, 180 and 300 seconds after both clients quit. Checking the PID once per second, I observed exit after 331.7 seconds. The client did not reconnect during the measurement. The installed server has a 300-second backend shutdown delay. The CLI treats that running backend as activity, then starts its supervisor idle timer after the backend exits.

I restarted the same isolated host with the step 2 foreground command and ran:

```sh
"$AHP_TUI" --dump | jq '{sessions:(.sessions|length),savedTest:any(.sessions[];.title=="indigo lighthouse")}'
"$AHP_TUI" --cwd "$PWD/work" --log "$PWD/content-check.log" --log-content
```

All three sessions survived. I selected the saved lighthouse session and sent `Reply with exactly amber grove. No tools.`. It replied `amber grove`. The ordinary log held event names and timestamps. With `--log-content` enabled the log also contained the sent and returned text. I stopped this test supervisor with Ctrl+C while the client was connected. The client restored the terminal, reported connection loss and exited with status 1.

### Editor sessions

I opened VS Code's Agents window on the disposable folder and queried the editor-owned host:

```sh
code --agents "$PWD/work"
code agent ps --all --json | jq 'map({type:.host.type,count:(.sessions|length)})'
"$AHP_TUI" --dump | jq '{protocol, providers:[.root.agents[].provider], sessions:(.sessions|length)}'
```

The last two commands used the normal VS Code registry with the test-only environment overrides unset. The editor socket advertised 1.2.0 and negotiated 1.0.0. Both clients returned an empty catalog. Opening the Agents window alone did not publish a session. The upstream editor scheme for host-backed Copilot sessions is `agent-host-copilotcli`, defined through `common/agentHostConnectionsService.ts`. Accessibility inspection of the actual Agents window timed out, so the comparison after a *submitted editor-authored turn* is still open. Cross-client creation and live updates were verified using the two TUIs.
