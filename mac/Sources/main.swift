// Agents: a window onto the sessions of a VS Code agent host, on this Mac or reached through a tunnel.

import AppKit

// Writing to a core that has just stopped must fail quietly, not end the app.
signal(SIGPIPE, SIG_IGN)

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
