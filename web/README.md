# The web interface

What the Mac app shows in its window (see `../README.md`), built on [tofu](https://github.com/jorgeper/tofu).
It also runs in a browser, three ways:

```sh
cd web
bun install
bun run mock        # http://localhost:3100: made-up sessions and a mock host in the page, nothing else needed
bun run dev --fake  # http://127.0.0.1:3200/?core: the real page and core, against a stand-in host
AHP_ADDRESS='ws://127.0.0.1:31546/?tkn=…' bun run dev   # the same, against a real agent host
bun run build       # plain files in dist/, which the Mac app carries
bun run typecheck
```

`bun run dev` needs the core built first (`cargo build` in the folder above; `AHP_CORE` names another
build). With no `AHP_ADDRESS` the page asks for one, or looks for a host on this machine. A tunnel's access
token goes in `AHP_TUNNEL_TOKEN`. The stand-in host (`scripts/fakehost.ts`) was written from the protocol's
types, not recorded from a real host.

The rest of this page describes the mock, where every screen and state can be tried.

## What to try

- **Approve or deny.** "Fix the login redirect" is waiting to run a command: press `Y` or `D`, or the buttons.
- **Watch one work.** "Add retry to fetch" is running. After a while it asks to make an edit, and says so
  with a message even when another session is open.
- **Start a session.** `N`, choose an agent and a folder, and send something. "Explain…" gets an answer in
  words; "…fail…" gets one that goes wrong; anything else gets an edit and a test run, each asking first.
- **Stop a turn** with `Esc` or the square button.
- **Changes and details** from the button with a page on it, or the ⋯ menu. On a narrow window they come up
  on a sheet instead of a third pane.
- **Find anything** with `⌘K` (or `Ctrl K`): sessions, actions, and "Lose the connection to the host".
- **Settings** from the button with your picture. Theme and motion really change; the rest only shows what
  would be there.
- **A phone's width**: the list and the conversation take turns.

Addresses for going straight to a state: `?open=s-build`, `?new`, `?side=changes`, `?palette`,
`?settings=Approvals`, `?still` (nothing plays), `?pace=0.3` (everything plays faster).

## How it is put together

| File | What it is |
|---|---|
| `src/types.ts` | What the interface is given to draw, and the messages that cross to the core. The other side is `../src/view.rs` and `../src/serve.rs`. |
| `src/api.ts` | What the interface asks of a host, mock or real. |
| `src/bridge.ts` | The real host: the core's messages kept as a view, and the person's wishes sent back. Reaches the core through the Mac app, or through `scripts/dev.ts` in a browser. |
| `src/connect.ts` | The form that asks where the host is. |
| `src/host.ts` | The mock host: keeps the sessions, plays answers over time, waits for a yes or no. |
| `src/seed.ts` | The made-up sessions it starts with. |
| `src/main.ts` | Ties the parts together: choosing a session, drawing again when the host says something changed, the palette, the keyboard. |
| `src/state.ts` | What the parts share: the host, what the person has chosen, and `redraw`, which mends what is drawn in place. |
| `src/list.ts`, `head.ts`, `thread.ts`, `composer.ts`, `side.ts` | The list of sessions, the bar over the conversation, the conversation, the message field, the pane of changes and details. |
| `tests/bridge.test.ts` | `bun test`: the bridge's side of the conversation with the core, with the core played by hand. |
| `src/chat.ts` | Drawing a turn: words, thinking, tool calls, the question that needs an answer, diffs. |
| `src/md.ts` | Markdown drawn as nodes, never as markup, so what an agent writes cannot become part of the page. |
| `src/palette.ts`, `src/settings.ts` | The palette and the settings sheet. |
| `src/proposed.css` | Components tofu does not have yet (below). |
| `src/app.css` | What is this app's own. |

The interface only reads `host.view`, listens for changes, and calls the host's methods, so the mock and
the real host are interchangeable. What works against a host, and what is still only drawn in the mock, is
listed in `../README.md`.

## Proposed for tofu

Everything in `src/proposed.css` is general, uses only tofu's tokens, and is named `p-…` so that moving it
into tofu is a rename to `t-…`.

| Class | What it is | Why tofu might want it |
|---|---|---|
| `.t-app.fill` | An app that fills its window instead of being framed in the middle | An app to work in, rather than a list to read |
| `.p-app-side` | A third pane after `.t-app-main`, a sheet where there is no room | Details of what is open, without leaving it |
| `.p-list-head` | A heading between the rows of a `.t-list.nav` | Any list in groups: by day, by state |
| `.p-thread`, `.p-turn`, `.p-said`, `.p-reply`, `.p-turn-foot` | A conversation: a bubble for what was said, the answer on the page | Any app with messages; the Inbox sample has only cards |
| `.p-prose` | Writing that came as markdown: headings, lists, quotes, tables | Notes, help pages, anything long |
| `.t-code.p-code-named` | A code block that names its language | A small addition to `.t-code` |
| `.p-caret` | The caret after words still arriving | Anything that streams |
| `.p-acts`, `.p-act`, `.p-mark` | Steps taken, each a row that opens, with a mark for how it went | Logs, histories, jobs with steps |
| `.p-term` | What a command printed, scrolling on its own | Beside `.t-code` |
| `.p-ask` | A question on the page that needs a yes or a no | A confirmation that does not cover the page, as `ask()` does |
| `.p-diff`, `.p-count` | A change to a file, and "+12 −3" | Anything that shows versions |
| `.p-composer`, `.p-pick` | A field that grows, with a row of choices and a send button | The other half of a conversation |
| `.p-palette` | Type to find anything and do it | Every app with more than a few pages |

And three smaller things found on the way:

- **A menu that opens upward** when its button is at the foot of the window. Tofu always puts it below;
  `menu()` in `src/dom.ts` moves it.
- **Icons**: stop, send, attach, branch, sparkle (for thinking). The mock makes do with a drawn square, `up`,
  `add`, and `activity`.
- **A toast that knows about panes**: it is centred on the window, so it sits over the composer here.
