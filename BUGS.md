# Bugs found in the 2026-12-03 review

From three code reviews (core, page, Mac app and the messages between them) and one live run of `--serve` against the standalone host on this Mac. Tick each one when it is fixed. "Seen live" means it was reproduced; the rest come from reading the code.

State on 2026-12-03: 43 of 46 fixed, and the terminal interface removed. Checked by `cargo test`, `bun test` in `web/` (8 tests of the bridge), and runs of the page in a browser against the fake host: a draft stays with its session, Y answers an approval, "Allow in this session" is kept, a selection and the keyboard's place in the list survive a whole turn, and after the core was killed and started again the open session went on working. Not yet checked on a real host or in the Mac app itself: the keychain, wake from sleep, sign-in again after `AuthRequired`.

## A. Connecting and reconnecting

- [x] A1. After sleep, a retry or any core restart, the open conversation is dead: the new core has no session open and the page never asks again. Sending fails with "that session is not the one open". (`web/src/bridge.ts` `#asked`, `mac/Sources/AppDelegate.swift` `woke`)
- [x] A2. A Keychain read or write that fails silently becomes "use the host on this Mac". (`AppDelegate.swift` `connect`, `Keychain.swift`)
- [x] A3. A saved host that is unreachable at launch shows the empty form: the address and token must be typed again, and nothing retries. (`bridge.ts` `down`, `AppDelegate.swift`)
- [x] A4. Messages from Swift are dropped before the page says `ready`, so a notification click that launches the app opens nothing. (`AppDelegate.swift` `tell`)
- [x] A5. No recovery when the web content process dies: blank window, notifications stop. (`AppDelegate.swift`)
- [x] A6. Sign-in is never redone: after the host asks again (`AuthRequired`, expired token) the core keeps saying Copilot is signed in and `send` never retries. (`src/session.rs` `authenticated`)
- [x] A7. `gh`, `ps`, `codesign` and `lsof` block the async loop with no timeout. (`src/auth.rs`)
- [ ] A8. Events are dropped silently when the stream lags behind (256 slots) during a slow select or sign-in; state is never resynced. (`src/serve.rs`, `src/app.rs`) — made much less likely: the buffer is now 16,384 events (`src/connect.rs`). A real fix needs the `ahp` crate to report the gap.
- [x] A9. One malformed session summary ends `--serve`. (`src/serve.rs` `run`)
- [x] A10. The core's stderr goes to `/dev/null`, so a crash leaves no trace. (`mac/Sources/Core.swift`)

## B. Sending and approving

- [x] B1. A half-typed message follows you to another session and is sent there. (`web/src/main.ts` `select`)
- [x] B2. Approve or deny carries no tool id; with two calls waiting, the button on one answers the other. (`web/src/chat.ts`, `bridge.ts` `confirm`)
- [x] B3. A failed first message cannot be retried and then vanishes with its prompt. (`bridge.ts` create/notice)
- [x] B4. "Always allow" promises not to ask again but sends a one-time yes when the host offers no options. (`web/src/chat.ts`)
- [x] B5. The welcome screen says the agent asks before it changes a file or runs a command. Seen live: this host did both without asking. (`web/src/main.ts`)
- [x] B6. Y and D do not answer a real approval, because the composer keeps focus: the core writes `sessions` before `turn`. (`web/src/main.ts`)
- [x] B7. Confirmation options of kind `other` always fail. (`web/src/chat.ts`, `src/serve.rs`)
- [x] B8. `send` fails for a session whose agent is not in the host's list, even when no sign-in is needed. (`src/session.rs` `sign_in`)
- [x] B9. Remove closes the session in the app before the host has disposed of it. (`src/serve.rs`)
- [x] B10. A sent turn the host never echoes blocks the session for good. (`src/serve.rs`, `src/app.rs`)

## C. What is shown

- [x] C1. Seen live: shell output appears twice (terminal preview and text result are joined). (`src/view.rs` `output`)
- [x] C2. Seen live: "Mark as unread" does nothing for the open session. (`src/serve.rs` `rows`)
- [x] C3. After a truncation, the "only the changed turn" shortcut leaves removed turns on the page. (`src/serve.rs` `emit`)
- [x] C4. A sent turn gets a new start time on every emit, so it is rewritten on every event and its timer restarts. (`src/view.rs` `sent`)
- [x] C5. Streaming redraws the whole last turn per update: selection is lost, a running command's output jumps to the top. (`web/src/main.ts`)
- [x] C6. Rows of sessions opened earlier show stale text from old turns. (`web/src/main.ts` `about`)
- [x] C7. A new session's row loses its provisional title until the host names it. (`src/serve.rs` `rows`)
- [x] C8. Arrow keys outside a field switch session, so the conversation cannot be scrolled by keyboard. (`web/src/main.ts`)
- [x] C9. Enter that confirms an IME candidate sends the message; Esc that cancels one stops the turn. (`web/src/main.ts`)
- [x] C10. The turn id goes into a selector unescaped. (`web/src/main.ts`)
- [x] C11. Redraws close the More menu and move focus out of the list and the folder field. (`web/src/main.ts`)
- [x] C12. Older turns of a long chat are never fetched. (`src/session.rs`) — fixed 2026-12-04 with `PLAN.md` item 11: "Show earlier turns" asks for them with `fetchTurns`.
- [x] C13. A folder that is not a `file://` path cannot be used for a new session from the app. (`src/session.rs` `directory_uri`)

## D. Terminal interface only

The terminal interface was removed on 2026-12-03 (`src/app.rs`, `ui.rs`, `model.rs`), and D3 and D4 went with it. The program is now `ahp-core`.

- [x] D1. A rejected turn leaves the TUI stuck: typing blocked, Esc refused. (`src/app.rs`)
- [x] D2. An answer that mentions "Bearer" or `tkn=` is blanked: the transcript uses `safe` where `shown` is meant. (`src/model.rs`)
- [x] D3. A stale error status clears the `selecting` guard and a typed draft is lost. (`src/ui.rs`)
- [x] D4. Draft rows that never reach the catalog pile up. (`src/model.rs`)
- [x] D5. `--prompt` can panic slicing inside a multi-byte character. (`src/session.rs`)

## E. Hardening and structure

- [x] E1. `ws://` to a host that is not this computer sends the token unencrypted with no warning. (`src/connect.rs`)
- [x] E2. Redaction misses key names such as `secret`, `cookie`, `privateKey`. (`src/dump.rs`)
- [x] E3. `verify_recipient` checks the registered PID, not the peer of the connected socket. Low: needs a same-user process. (`src/auth.rs`) — fixed for a host on a local socket: the process that answered must be the registered one. A host on a local port is still matched by who listens on it.
- [x] E4. No tests in `web/`: the bridge's message handling can be tested with a fake wire.
- [x] E5. The TUI and `--serve` each keep their own session state and have drifted (D1, D2). Share one, or drop the TUI.
- [x] E6. `web/src/main.ts` holds the list, composer, keyboard and startup in one 780-line file.
- [x] E7. The fake host drifts from the real one: unread never shows, `selectedOptionId` ignored. (`web/scripts/fakehost.ts`)
- [ ] E8. The CI download is only ad-hoc signed, so another Mac refuses it. Needs a Developer ID: a decision, not a code fix.

## Not ours

- The host reports 2 added lines for a one-line file, and a Read tool's output as a diff. Host behaviour.
