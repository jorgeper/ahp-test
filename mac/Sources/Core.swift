import Foundation

/// Cuts what the core writes into lines: a read may end in the middle of one. Only the pipe's handler uses
/// it, one read at a time.
private final class Lines: @unchecked Sendable {
    private var rest = Data()

    func take(_ data: Data) -> [String] {
        rest.append(data)
        var lines: [String] = []
        while let end = rest.firstIndex(of: 0x0A) {
            let line = rest.subdata(in: rest.startIndex..<end)
            rest.removeSubrange(rest.startIndex...end)
            if let text = String(data: line, encoding: .utf8), !text.isEmpty { lines.append(text) }
        }
        return lines
    }
}

/// The core: the Rust client, run as a helper beside the app. It talks to the agent host and speaks to the app
/// in lines of JSON, what there is to show on its standard output and what the person asked for on its
/// standard input. One runs at a time.
final class Core {
    /// Lines the core wrote, in order, on the main queue.
    var onLines: (([String]) -> Void)?
    /// The core ended, on the main queue. `true` when its last line said why.
    var onExit: ((Bool) -> Void)?

    private var process: Process?
    private var input: FileHandle?
    /// Counts the cores started, so that what an old one still has to say is not taken for the new one's.
    private var generation = 0
    private var saidDown = false
    /// The last thing the core wrote to its standard error, where a crash says what happened.
    private(set) var lastError: String?

    private static let program = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/ahp-core")

    /// Starts a core for the host at `address`, or for one found on this Mac when there is none. The address
    /// and the token go in its environment, where other programs cannot read them off its command line.
    func start(address: String?, tunnelToken: String?) {
        stop()
        generation += 1
        let mine = generation
        saidDown = false
        lastError = nil

        let process = Process()
        process.executableURL = Core.program
        process.arguments = ["--serve"]
        var environment = ProcessInfo.processInfo.environment
        // An app started from the Finder does not have the shell's search path, and the core looks for `gh`.
        environment["PATH"] = "/opt/homebrew/bin:/usr/local/bin:" + (environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")
        environment["AHP_ADDRESS"] = address
        environment["AHP_TUNNEL_TOKEN"] = tunnelToken
        process.environment = environment

        let toCore = Pipe()
        let fromCore = Pipe()
        process.standardInput = toCore
        process.standardOutput = fromCore
        let errors = Pipe()
        process.standardError = errors
        errors.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            let line = String(decoding: data, as: UTF8.self).split(whereSeparator: \.isNewline).first { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            guard let line else { return }
            DispatchQueue.main.async {
                // The first line of a crash names it; what follows is where in the code.
                guard let self, self.generation == mine, self.lastError == nil else { return }
                self.lastError = String(line.prefix(200))
            }
        }

        let reader = Lines()
        fromCore.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            let lines = reader.take(data)
            guard !lines.isEmpty else { return }
            DispatchQueue.main.async {
                guard let self, self.generation == mine else { return }
                if lines.contains(where: { $0.contains("\"type\":\"down\"") }) { self.saidDown = true }
                self.onLines?(lines)
            }
        }
        process.terminationHandler = { [weak self] _ in
            // Its last lines may still be on their way: let them arrive first.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                guard let self, self.generation == mine else { return }
                self.process = nil
                self.input = nil
                self.onExit?(self.saidDown)
            }
        }

        do {
            try process.run()
            self.process = process
            self.input = toCore.fileHandleForWriting
        } catch {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.generation == mine else { return }
                self.onLines?(["{\"type\":\"down\",\"text\":\"The app could not start its core.\"}"])
                self.onExit?(true)
            }
        }
    }

    /// Passes one message to the core.
    func send(_ line: String) {
        guard let input, process?.isRunning == true else { return }
        try? input.write(contentsOf: Data((line + "\n").utf8))
    }

    /// Ends the core, and with it the connection to the host. Nothing more is heard from it.
    func stop() {
        generation += 1
        try? input?.close()
        if process?.isRunning == true { process?.terminate() }
        process = nil
        input = nil
    }
}
