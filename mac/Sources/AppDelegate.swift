import AppKit
import UserNotifications
import WebKit

/// The whole app: one window with the page in it, the core that talks to the host, the menus, and what the
/// Mac shows for it (notifications and the number on its icon). The page draws everything; this passes
/// messages between it and the core, and keeps the host's address.
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, UNUserNotificationCenterDelegate {
    private var window: NSWindow?
    private var web: WKWebView?
    private var files: WebFiles?
    private let core = Core()

    /// Whether the page has loaded and asked for its first news.
    private var ready = false
    /// What there was to tell the page before it had loaded.
    private var early: [String] = []
    /// The host the person gave in this run, kept here too so that a keychain that will not hold it, or
    /// will not give it back, does not turn it into another host.
    private var given: (address: String, tunnelToken: String?)?
    /// Whether the host answered since the core was last started by the person, which makes a lost
    /// connection worth trying again without being asked.
    private var wasUp = false
    private var retry: Timer?
    private var retryAfter: TimeInterval = 5
    private var askedToNotify = false

    /// The page's background, so the window is that colour before the page has drawn and around its title.
    /// These two are tofu's --t-bg, light and dark.
    private let pageColor = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            ? NSColor(srgbRed: 0x1c / 255, green: 0x1c / 255, blue: 0x1e / 255, alpha: 1)
            : .white
    }

    // MARK: Starting

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = makeMenu()

        let files = WebFiles(root: Bundle.main.resourceURL!.appendingPathComponent("web"))
        self.files = files
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(files, forURLScheme: WebFiles.scheme)
        configuration.userContentController.add(self, name: "agents")

        let web = WKWebView(frame: .zero, configuration: configuration)
        web.setValue(false, forKey: "drawsBackground")
        web.navigationDelegate = self
        self.web = web

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1180, height: 780),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Agents"
        window.titlebarAppearsTransparent = true
        window.backgroundColor = pageColor
        window.minSize = NSSize(width: 380, height: 420)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = web
        window.center()
        window.setFrameAutosaveName("agents")
        window.makeKeyAndOrderFront(nil)
        self.window = window

        core.onLines = { [weak self] lines in self?.fromCore(lines) }
        core.onExit = { [weak self] saidWhy in self?.coreEnded(saidWhy) }

        // A Mac that slept has lost its connection; ask again as soon as it wakes.
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(woke), name: NSWorkspace.didWakeNotification, object: nil)
        UNUserNotificationCenter.current().delegate = self

        web.load(URLRequest(url: URL(string: "\(WebFiles.scheme)://app/index.html")!))
        NSApp.activate(ignoringOtherApps: true)
    }

    /// Closing the window leaves the app running, so that it can still say when a session needs an answer.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        window?.makeKeyAndOrderFront(nil)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        core.stop()
    }

    // MARK: The host's address

    private var address: String? { given?.address ?? Keychain.read("address") }
    private var tunnelToken: String? { given != nil ? given?.tunnelToken : Keychain.read("tunnel-token") }

    /// Whether the person chose the host on this Mac, which has no address to keep.
    private var local: Bool {
        get { UserDefaults.standard.bool(forKey: "local") }
        set { UserDefaults.standard.set(newValue, forKey: "local") }
    }

    /// Starts the core for the host that is kept, or for one found on this Mac when the person chose that.
    private func connect() {
        retry?.invalidate()
        retry = nil
        let address = address
        // A kept address that cannot be read is asked for again. It is never taken to mean the host on this Mac.
        guard address != nil || local else {
            wasUp = false
            core.stop()
            return tell(["type": "setup", "saved": false, "error": "The host's address could not be read from the keychain. Give it again."])
        }
        tell(["type": "setup", "saved": true])
        core.start(address: address, tunnelToken: address == nil ? nil : tunnelToken)
    }

    @objc private func woke() {
        guard ready, wasUp else { return }
        retryAfter = 5
        connect()
    }

    // MARK: Talking to the page

    /// Hands the page messages, each a line of JSON, in order.
    private func tell(lines: [String]) {
        guard !lines.isEmpty else { return }
        guard ready else { return early.append(contentsOf: lines) }
        let all = "[" + lines.joined(separator: ",") + "]"
        web?.callAsyncJavaScript(
            "for (const message of JSON.parse(all)) window.agents.receive(message)",
            arguments: ["all": all],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    private func tell(_ message: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: message), let line = String(data: data, encoding: .utf8) else { return }
        tell(lines: [line])
    }

    private func fromCore(_ lines: [String]) {
        if lines.contains(where: { $0.contains("\"type\":\"host\"") }) {
            wasUp = true
            retryAfter = 5
        }
        tell(lines: lines)
    }

    private func coreEnded(_ saidWhy: Bool) {
        if !saidWhy {
            // A core that ended without a word crashed: what it last wrote says where.
            let why = core.lastError.map { "The app's core stopped: \($0)" } ?? "The connection to the host ended."
            tell(["type": "down", "text": why])
        }
        NSApp.dockTile.badgeLabel = nil
        // A connection that had worked is tried again, a little later each time.
        guard wasUp else { return }
        retry?.invalidate()
        retry = Timer.scheduledTimer(withTimeInterval: retryAfter, repeats: false) { [weak self] _ in self?.connect() }
        retryAfter = min(retryAfter * 2, 60)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "ready":
            ready = true
            // With no host kept, the page asks which one. A kept host worked before, so it is tried again
            // by itself when it cannot be reached now.
            if address != nil || local {
                wasUp = true
                connect()
            } else {
                tell(["type": "setup", "saved": false])
            }
            let waiting = early
            early = []
            tell(lines: waiting)
        case "connect":
            if let address = body["address"] as? String, !address.isEmpty {
                let tunnelToken = body["tunnelToken"] as? String
                given = (address, tunnelToken)
                let kept = Keychain.write("address", address)
                Keychain.write("tunnel-token", tunnelToken)
                local = false
                wasUp = false
                if !kept { tell(["type": "notice", "tone": "error", "text": "The keychain would not keep the host's address. It will be asked for again next time.", "session": NSNull()]) }
            } else if body["local"] as? Bool == true {
                given = nil
                Keychain.write("address", nil)
                Keychain.write("tunnel-token", nil)
                local = true
                wasUp = false
            }
            // With neither, this is "connect now" to the host already kept.
            retryAfter = 5
            connect()
        case "forget":
            retry?.invalidate()
            retry = nil
            wasUp = false
            given = nil
            core.stop()
            Keychain.write("address", nil)
            Keychain.write("tunnel-token", nil)
            local = false
            NSApp.dockTile.badgeLabel = nil
        case "badge":
            let count = body["count"] as? Int ?? 0
            NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil
        case "notify":
            notify(title: body["title"] as? String ?? "Agents", text: body["body"] as? String ?? "", session: body["session"] as? String ?? "")
        default:
            // Everything else is for the core.
            guard let data = try? JSONSerialization.data(withJSONObject: body), let line = String(data: data, encoding: .utf8) else { return }
            core.send(line)
        }
    }

    /// Links in an answer open in the browser; only the app's own pages are shown in the window.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if url.scheme == WebFiles.scheme || url.scheme == "about" { return decisionHandler(.allow) }
        if action.navigationType == .linkActivated, url.scheme == "http" || url.scheme == "https" { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    /// The page's own process was ended, as the system does to save memory: load it again, and it asks for
    /// its news as it did the first time.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ready = false
        retry?.invalidate()
        retry = nil
        core.stop()
        webView.load(URLRequest(url: URL(string: "\(WebFiles.scheme)://app/index.html")!))
    }

    // MARK: Notifications

    /// Says that a session wants the person, when the app is not the one in front (in front, the page says it).
    private func notify(title: String, text: String, session: String) {
        guard !NSApp.isActive else { return }
        let center = UNUserNotificationCenter.current()
        let post = {
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = text
            content.userInfo = ["session": session]
            center.add(UNNotificationRequest(identifier: session, content: content, trigger: nil))
        }
        if askedToNotify { return post() }
        askedToNotify = true
        center.requestAuthorization(options: [.alert, .sound]) { allowed, _ in
            if allowed { DispatchQueue.main.async { post() } }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        let session = response.notification.request.content.userInfo["session"] as? String
        DispatchQueue.main.async { [weak self] in
            NSApp.activate(ignoringOtherApps: true)
            self?.window?.makeKeyAndOrderFront(nil)
            if let session { self?.tell(["type": "open", "session": session]) }
            done()
        }
    }

    // MARK: Menus

    private func item(_ title: String, _ action: Selector?, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        if let action, responds(to: action) { item.target = self }
        return item
    }

    private func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
        let menu = NSMenu(title: title)
        for item in items { menu.addItem(item) }
        let holder = NSMenuItem()
        holder.submenu = menu
        return holder
    }

    private func makeMenu() -> NSMenu {
        let main = NSMenu()
        main.addItem(menu("Agents", [
            item("About Agents", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
            .separator(),
            item("Settings…", #selector(showSettings), ","),
            .separator(),
            item("Hide Agents", #selector(NSApplication.hide(_:)), "h"),
            item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            .separator(),
            item("Quit Agents", #selector(NSApplication.terminate(_:)), "q"),
        ]))
        main.addItem(menu("File", [
            item("New Session", #selector(newSession), "n"),
            .separator(),
            item("Close Window", #selector(NSWindow.performClose(_:)), "w"),
        ]))
        main.addItem(menu("Edit", [
            item("Undo", Selector(("undo:")), "z"),
            item("Redo", Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
            .separator(),
            item("Find a Session or an Action…", #selector(find), "k"),
        ]))
        let windowMenu = menu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:))),
            .separator(),
            item("Agents", #selector(showWindow), "0"),
        ])
        main.addItem(windowMenu)
        NSApp.windowsMenu = windowMenu.submenu
        return main
    }

    /// A menu item that the page carries out.
    private func command(_ name: String) {
        showWindow()
        tell(["type": "command", "name": name])
    }

    @objc private func showWindow() {
        window?.makeKeyAndOrderFront(nil)
    }

    @objc private func showSettings() { command("settings") }
    @objc private func newSession() { command("new") }
    @objc private func find() { command("find") }
}
