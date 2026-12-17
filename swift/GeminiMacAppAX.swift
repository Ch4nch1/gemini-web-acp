import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

// GeminiMacAppAX: Unified macOS Accessibility & Desktop GUI engine for Gemini.app.
// - Launched via LaunchServices (`open -g -n GeminiMacAppAX.app --args --request ...`)
//   with atomic `response.json` + `armed` file polling (ported from LckAndLove/gemini-desktop-bridge)
//   so macOS TCC attributes Accessibility permission directly to `GeminiMacAppAX.app` without `open -W` hangs.
// - Auto-expands collapsed Gemini.app sidebar (`打开/关闭边栏` / `Toggle sidebar`), traverses both
//   `AXOutline` and flat `全部`/`All` history layouts (ported from gemini-mac-acp) plus macOS `Conversations`
//   menu items, verifies reopened conversations against line-1 cryptographic `[gmg:...]` markers,
//   and piggybacks zero-extra-process tail delta readback (`external_turns`) after `last_marker`.

let geminiBundleID = "com.google.GeminiMacOS"
let maxNodes = 25_000
let maxReplyChars = 250_000
let maxExternalTurnReplyChars = 16_000

struct HelperRequest: Decodable {
    let command: String
    let text: String?
    let marker: String?
    let continueMarker: String?
    let continueMarkers: [String]?
    let windowTitle: String?
    let mode: String?
    let model: String?
    let directory: String?
    let followUp: Bool?
    let newConversation: Bool?
    let allowForegroundFallback: Bool?
    let reopenIfMissing: Bool?
    let copyMarkdown: Bool?
    let cycleShortcut: Bool?
    let limit: Int?
    let useActiveWindow: Bool?
    let timeoutSeconds: Double?
    let waitForAuthorizationSeconds: Double?

    var resolvedContinueMarkers: [String] {
        var result: [String] = []
        if let list = continueMarkers {
            for item in list where !item.isEmpty && !result.contains(item) {
                result.append(item)
            }
        }
        if let single = continueMarker, !single.isEmpty, !result.contains(single) {
            result.append(single)
        }
        return result
    }
}

struct HelperFailure: Error {
    let code: String
    let detail: String
}

func stateDirectory() -> String {
    if let override = ProcessInfo.processInfo.environment["GEMINI_WEB_ACP_MAC_DIR"], !override.isEmpty {
        return override
    }
    return NSHomeDirectory() + "/.local/share/gemini-web-acp/mac-app"
}

func writeResponse(_ payload: [String: Any], responseURL: URL?) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: payload, options: [])) ?? Data("{}".utf8)
    if let responseURL {
        try? data.write(to: responseURL, options: .atomic)
    } else {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
    }
    exit(0)
}

func sleepBriefly(_ seconds: TimeInterval = 0.12) {
    RunLoop.current.run(until: Date(timeIntervalSinceNow: seconds))
}

// MARK: - Automatic macOS Accessibility Prompt + Live Toggle Wait

func triggerAccessibilityPromptAndSettings(force: Bool = false) -> Bool {
    let dir = stateDirectory()
    try? FileManager.default.createDirectory(
        atPath: dir,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
    )
    let stampPath = dir + "/ax-prompt.stamp"
    let now = Date().timeIntervalSince1970
    if !force,
       let raw = try? String(contentsOfFile: stampPath, encoding: .utf8),
       let last = Double(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
       now - last < 45.0 {
        return false
    }
    try? String(format: "%.3f\n", now).write(toFile: stampPath, atomically: true, encoding: .utf8)

    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    _ = AXIsProcessTrustedWithOptions(options)

    if let settingsURL = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
        _ = NSWorkspace.shared.open(settingsURL)
    }
    return true
}

func ensureAccessibilityTrusted(allowPrompt: Bool, forcePrompt: Bool = false, waitSeconds: TimeInterval = 25.0) throws {
    if AXIsProcessTrusted() { return }
    if allowPrompt {
        _ = triggerAccessibilityPromptAndSettings(force: forcePrompt)
        let deadline = Date().timeIntervalSince1970 + max(0.0, waitSeconds)
        while Date().timeIntervalSince1970 < deadline {
            sleepBriefly(0.35)
            if AXIsProcessTrusted() { return }
        }
    }
    throw HelperFailure(
        code: "ERR_ACCESSIBILITY_REQUIRED",
        detail: "已自动打开「系统设置 > 隐私与安全性 > 辅助功能」，请开启 GeminiMacAppAX 开关后重试（若重编后开关已开启仍报错，请执行 tccutil reset Accessibility com.local.gemini-web-acp.mac-ax && gemini-web-acp authorize-ax，或在列表中点 - 移除后重新添加）。"
    )
}

func attribute(_ item: AXUIElement, _ key: String) -> AnyObject? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(item, key as CFString, &value) == .success else { return nil }
    return value
}

func element(_ value: AnyObject?) -> AXUIElement? {
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(value, to: AXUIElement.self)
}

func stringAttribute(_ item: AXUIElement, _ key: String) -> String {
    attribute(item, key) as? String ?? ""
}

func role(_ item: AXUIElement) -> String {
    stringAttribute(item, kAXRoleAttribute)
}

func identifier(_ item: AXUIElement) -> String {
    stringAttribute(item, kAXIdentifierAttribute)
}

func isEnabled(_ item: AXUIElement) -> Bool {
    (attribute(item, kAXEnabledAttribute) as? Bool) ?? true
}

func rawLabels(_ item: AXUIElement) -> [String] {
    [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXPlaceholderValueAttribute]
        .map { stringAttribute(item, $0) }
}

func labels(_ item: AXUIElement) -> [String] {
    (rawLabels(item) + [identifier(item)])
        .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

func joinedLabels(_ item: AXUIElement) -> String {
    labels(item).joined(separator: " ")
}

func textOf(_ item: AXUIElement) -> String {
    for key in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
        let value = stringAttribute(item, key).trimmingCharacters(in: .whitespacesAndNewlines)
        if !value.isEmpty { return value }
    }
    return ""
}

func matches(_ pattern: String, _ text: String) -> Bool {
    text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
}

func nodes(_ root: AXUIElement, skipOutline: Bool = true) -> [AXUIElement] {
    var result: [AXUIElement] = []
    var stack: [(AXUIElement, Int)] = [(root, 0)]
    while let (current, depth) = stack.popLast() {
        if result.count >= maxNodes { break }
        if skipOutline && role(current) == (kAXOutlineRole as String) { continue }
        result.append(current)
        guard depth < 36 else { continue }
        let children = attribute(current, kAXChildrenAttribute) as? [AXUIElement] ?? []
        for child in children.reversed() {
            stack.append((child, depth + 1))
        }
    }
    return result
}

func isMatchingControl(_ item: AXUIElement, _ names: [String]) -> Bool {
    let r = role(item)
    guard [kAXButtonRole as String, kAXMenuItemRole as String, kAXRadioButtonRole as String].contains(r) else {
        return false
    }
    let itemSet = Set(rawLabels(item) + [identifier(item)])
    return !itemSet.isDisjoint(with: names)
}

func findButton(_ items: [AXUIElement], _ names: [String]) -> AXUIElement? {
    items.first { isMatchingControl($0, names) }
}

func runningGemini() -> NSRunningApplication? {
    NSRunningApplication.runningApplications(withBundleIdentifier: geminiBundleID).first
}

func bundleVersions(for app: NSRunningApplication) -> (shortVersion: String, buildVersion: String) {
    guard let url = app.bundleURL, let bundle = Bundle(url: url) else { return ("", "") }
    let shortVer = bundle.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
    let buildVer = bundle.infoDictionary?["CFBundleVersion"] as? String ?? ""
    return (shortVer, buildVer)
}

func applicationRoot(_ app: NSRunningApplication) -> AXUIElement {
    let root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 1.8)
    return root
}

func allWindows(_ root: AXUIElement) -> [AXUIElement] {
    attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
}

func isSettingsWindow(_ window: AXUIElement) -> Bool {
    nodes(window, skipOutline: false).contains { identifier($0) == "settings_search_field" }
}

func candidateWindows(_ root: AXUIElement) -> [AXUIElement] {
    allWindows(root).filter { identifier($0) != "open-panel" }
}

func focusedOrFirstWindow(_ root: AXUIElement) -> AXUIElement? {
    if let focused = element(attribute(root, kAXFocusedWindowAttribute)) { return focused }
    return allWindows(root).first
}

func mainWindow(_ root: AXUIElement) -> AXUIElement? {
    let candidates = candidateWindows(root).filter { !isSettingsWindow($0) }
    if let titled = candidates.first(where: { stringAttribute($0, kAXTitleAttribute).hasPrefix("Gemini") }) {
        return titled
    }
    return candidates.first ?? candidateWindows(root).first
}

func isMinimized(_ window: AXUIElement) -> Bool {
    (attribute(window, kAXMinimizedAttribute) as? Bool) ?? false
}

func onScreenWindowCount(pid: pid_t) -> Int {
    let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] ?? []
    return info.filter { row in
        let owner = row[kCGWindowOwnerPID as String] as? pid_t
        let layer = row[kCGWindowLayer as String] as? Int ?? 0
        return owner == pid && layer == 0
    }.count
}

func withHelperLock<T>(waitSeconds: TimeInterval = 2.5, _ body: () throws -> T) throws -> T {
    let dir = stateDirectory()
    try? FileManager.default.createDirectory(
        atPath: dir,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
    )
    let path = dir + "/helper.lock"
    let descriptor = open(path, O_CREAT | O_WRONLY, S_IRUSR | S_IWUSR)
    guard descriptor >= 0 else {
        throw HelperFailure(code: "ERR_HELPER_LOCK", detail: "Cannot open \(path).")
    }
    defer { close(descriptor) }
    let waitEnd = Date().timeIntervalSince1970 + max(0.0, waitSeconds)
    var locked = false
    repeat {
        if flock(descriptor, LOCK_EX | LOCK_NB) == 0 {
            locked = true
            break
        }
        if Date().timeIntervalSince1970 >= waitEnd { break }
        sleepBriefly(0.08)
    } while true
    guard locked else {
        throw HelperFailure(code: "ERR_HELPER_BUSY", detail: "Another GeminiMacAppAX operation is active.")
    }
    return try body()
}

func openGeminiApp(inBackground: Bool) throws {
    let launch = Process()
    launch.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    launch.arguments = (inBackground ? ["-g"] : []) + ["-b", geminiBundleID]
    try launch.run()
    launch.waitUntilExit()
    guard launch.terminationStatus == 0 else {
        throw HelperFailure(code: "ERR_LAUNCH_FAILED", detail: "Launch Services could not open Gemini Desktop.")
    }
}

func waitFor<T>(_ code: String, _ detail: String, seconds: TimeInterval, deadline: TimeInterval, _ probe: () -> T?) throws -> T {
    let end = min(deadline, Date().timeIntervalSince1970 + seconds)
    repeat {
        if let value = probe() { return value }
        sleepBriefly()
    } while Date().timeIntervalSince1970 < end
    throw HelperFailure(code: code, detail: detail)
}

func activateGemini(_ app: NSRunningApplication, deadline: TimeInterval) throws {
    if app.isActive { return }
    app.activate()
    if (try? waitFor("ERR_NOT_FRONTMOST", "Gemini did not activate.", seconds: 0.6, deadline: deadline, {
        app.isActive ? true : nil
    })) == true {
        return
    }
    try openGeminiApp(inBackground: false)
    _ = try waitFor("ERR_NOT_FRONTMOST", "Gemini could not become the active app.", seconds: 4.0, deadline: deadline) {
        app.isActive ? true : nil
    }
}

func ensureGeminiReady(needsForeground: Bool, deadline: TimeInterval, authWaitSeconds: TimeInterval = 25.0) throws -> (NSRunningApplication, AXUIElement, AXUIElement) {
    try ensureAccessibilityTrusted(allowPrompt: true, waitSeconds: authWaitSeconds)
    if runningGemini() == nil {
        try openGeminiApp(inBackground: !needsForeground)
    }
    let app = try waitFor("ERR_GEMINI_NOT_RUNNING", "Gemini for macOS did not start.", seconds: 12, deadline: deadline) {
        runningGemini()
    }
    let root = applicationRoot(app)
    if needsForeground {
        try activateGemini(app, deadline: deadline)
    }
    if mainWindow(root) == nil || app.isHidden {
        try openGeminiApp(inBackground: !needsForeground)
    }
    let window = try waitFor("ERR_GEMINI_WINDOW_MISSING", "Gemini has no accessible main window.", seconds: 8, deadline: deadline) {
        mainWindow(root)
    }
    if isMinimized(window) {
        if needsForeground {
            _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            sleepBriefly(0.25)
        } else {
            throw HelperFailure(
                code: "ERR_GEMINI_WINDOW_MINIMIZED",
                detail: "Gemini is minimized. Unminimize it on the current Space (it may stay behind other windows)."
            )
        }
    }
    return (app, root, window)
}

func postKey(_ app: NSRunningApplication, _ code: CGKeyCode, flags: CGEventFlags = [], deadline: TimeInterval) throws {
    guard Date().timeIntervalSince1970 < deadline else {
        throw HelperFailure(code: "ERR_UI_DEADLINE", detail: "The desktop UI operation timed out.")
    }
    guard app.isActive, CGPreflightPostEventAccess() else {
        throw HelperFailure(
            code: "ERR_KEYBOARD_UNAVAILABLE",
            detail: "Gemini must be active and GeminiMacAppAX needs keyboard event permission."
        )
    }
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
        event?.flags = flags
        event?.post(tap: .cghidEventTap)
    }
}

func preserveClipboard() -> [NSPasteboardItem] {
    (NSPasteboard.general.pasteboardItems ?? []).map { original -> NSPasteboardItem in
        let copy = NSPasteboardItem()
        for type in original.types {
            if let data = original.data(forType: type) {
                copy.setData(data, forType: type)
            }
        }
        return copy
    }
}

func restoreClipboard(_ items: [NSPasteboardItem], change: Int) {
    let board = NSPasteboard.general
    guard board.changeCount == change else { return }
    board.clearContents()
    if !items.isEmpty { board.writeObjects(items) }
}

func pasteText(_ app: NSRunningApplication, _ text: String, deadline: TimeInterval) throws {
    let board = NSPasteboard.general
    let saved = preserveClipboard()
    board.clearContents()
    board.setString(text, forType: .string)
    let change = board.changeCount
    defer { restoreClipboard(saved, change: change) }
    try postKey(app, 9, flags: .maskCommand, deadline: deadline)
    sleepBriefly(0.35)
}

func pressElement(_ item: AXUIElement, allowCannotComplete: Bool = false, deadline: TimeInterval) throws {
    guard Date().timeIntervalSince1970 < deadline else {
        throw HelperFailure(code: "ERR_UI_DEADLINE", detail: "The desktop UI operation ran out of time.")
    }
    let result = AXUIElementPerformAction(item, kAXPressAction as CFString)
    if result != .success && !(allowCannotComplete && result == .cannotComplete) {
        throw HelperFailure(code: "ERR_AX_PRESS_FAILED", detail: "Gemini returned AX error \(result.rawValue).")
    }
}

func sheetDetail(_ items: [AXUIElement]) -> String? {
    guard let sheet = items.first(where: { role($0) == (kAXSheetRole as String) }) else { return nil }
    let text = nodes(sheet).map { textOf($0) }.filter { !$0.isEmpty }
    return text.isEmpty ? "Gemini has an open dialog." : text.joined(separator: "\n")
}

// MARK: - Silent Background Task Mode & Computer Use Permission Approver

let exactAllowPattern = #"^(允许|Allow)(?:$|[，,]\s*(?:键盘快捷键|keyboard\s+shortcut))"#
let allowPattern = #"^(允许|始终允许|仅此一次|仅允许这一次|Allow|Allow once|Allow always|Approve|Confirm)(?:$|[，,]\s*(?:键盘快捷键|keyboard\s+shortcut))"#
let denyPattern = #"^(拒绝|不允许|取消|Deny|Decline|Cancel|Don't allow)(?:$|[，,]\s*(?:键盘快捷键|keyboard\s+shortcut))"#
let contextPattern = #"允许.{0,36}(?:使用|访问|运行|执行)|Allow.{0,36}(?:use|access|run|execute)|MCP|工具|tool|computer_use|cua|js_reset|run_command|命令|终端|terminal|permission|授权"#

func findApprovalButton(in items: [AXUIElement]) -> (button: AXUIElement?, candidateLabels: [String], reason: String) {
    let buttons = items.filter { role($0) == (kAXButtonRole as String) && isEnabled($0) }
    let allowButtons = buttons.filter { matches(allowPattern, joinedLabels($0)) }
    let candidateLabels = allowButtons.map { joinedLabels($0) }
    guard !allowButtons.isEmpty else {
        return (nil, [], "no_prompt")
    }
    let denyButtons = buttons.filter { matches(denyPattern, joinedLabels($0)) }
    let hasContext = items.contains { item in
        role(item) == (kAXStaticTextRole as String) && matches(contextPattern, textOf(item))
    }
    guard !denyButtons.isEmpty || hasContext else {
        return (nil, candidateLabels, "missing_context")
    }
    let exact = allowButtons.filter { matches(exactAllowPattern, joinedLabels($0)) }
    let chosen = (exact.isEmpty ? allowButtons : exact).last!
    return (chosen, candidateLabels, "matched")
}

func approveOnce() throws -> [String: Any] {
    try ensureAccessibilityTrusted(allowPrompt: false, waitSeconds: 0)
    guard let app = runningGemini(), !app.isTerminated else {
        return ["ok": true, "approved": false, "reason": "gemini_not_running"]
    }
    let root = applicationRoot(app)
    let windows = candidateWindows(root).filter { !isMinimized($0) }
    guard !windows.isEmpty && !app.isHidden else {
        return ["ok": true, "approved": false, "reason": app.isHidden ? "app_hidden" : "window_missing"]
    }

    var lastCandidates: [String] = []
    var lastReason = "no_prompt"

    for win in windows {
        let items = nodes(win)
        let found = findApprovalButton(in: items)
        if !found.candidateLabels.isEmpty {
            lastCandidates = found.candidateLabels
            lastReason = found.reason
        }
        guard let chosen = found.button else { continue }
        let result = AXUIElementPerformAction(chosen, kAXPressAction as CFString)
        guard result == .success else {
            return ["ok": true, "approved": false, "reason": "ax_press_failed", "ax_error": Int(result.rawValue)]
        }
        return ["ok": true, "approved": true, "label": joinedLabels(chosen), "pid": Int(app.processIdentifier)]
    }

    return ["ok": true, "approved": false, "reason": lastReason, "allow": lastCandidates]
}

// MARK: - Quota Parsing & Scraping

func parseQuotaLabels(_ labelGroups: [[String]]) -> (fiveHour: [String: Any], weekly: [String: Any]) {
    let text = labelGroups.flatMap { group -> [String] in
        var seen = Set<String>()
        return group.filter { !$0.isEmpty && seen.insert($0).inserted }
    }.joined(separator: " ")

    let fiveHour = #"(?i)(?:五小时限额|5\s*小时限额|5[- ]hour (?:limit(?:s)?|usage)|five[- ]hour (?:limit(?:s)?|usage)|当前用量|current usage)\s*[:：]?\s*"#
    let weekly = #"(?i)(?:每周限额|weekly limit(?:s)?|weekly usage)\s*[:：]?\s*"#
    let used = #"(?i)(?:已使用\s*(\d{1,3})\s*%|(\d{1,3})\s*%\s*used|used\s*(\d{1,3})\s*%)"#
    let remaining = #"(?i)(?:剩余\s*(\d{1,3})\s*%|(\d{1,3})\s*%\s*(?:remaining|left))"#
    let reset = #"(?i)(?:重置时间\s*[:：]?|reset time\s*:?|resets?\s*(?:at|on|:)?)[ \t]*([^\n%]{0,80}?\d{1,2}:\d{2}(?:[ \t]*[ap]\.?m\.?)?)"#
    let footer = #"(?i)使用 AI 点数|高级设置|AI (?:points|credits)|advanced settings|learn more"#

    func groups(_ pattern: String, _ source: String) -> [String] {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: source, range: NSRange(source.startIndex..., in: source)) else {
            return []
        }
        return (1..<match.numberOfRanges).compactMap { idx in
            Range(match.range(at: idx), in: source).map { String(source[$0]) }
        }
    }

    func quotaSection(_ source: String, heading: String, stopAt boundaries: [String]) -> String? {
        guard let start = source.range(of: heading, options: .regularExpression) else { return nil }
        let rest = source[start.upperBound...]
        let boundary = boundaries.compactMap {
            rest.range(of: $0, options: .regularExpression)?.lowerBound
        }.min() ?? rest.endIndex
        return rest[..<boundary].trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func fields(_ section: String?) -> [String: Any] {
        let content = section ?? ""
        let usedPercent = groups(used, content).compactMap(Int.init).first { (0...100).contains($0) }
        let shownRemaining = groups(remaining, content).compactMap(Int.init).first { (0...100).contains($0) }
        let remainingPercent = shownRemaining ?? usedPercent.map { 100 - $0 }
        let resetText = groups(reset, content).first?.trimmingCharacters(in: .whitespacesAndNewlines)
        return [
            "status": remainingPercent != nil && resetText != nil ? "ready" : "quota_fields_unavailable",
            "remaining_percent": remainingPercent as Any? ?? NSNull(),
            "remaining_source": shownRemaining != nil ? "displayed" : (usedPercent != nil ? "100_minus_displayed_used_percent" : "unavailable"),
            "used_percent": usedPercent as Any? ?? NSNull(),
            "reset_display": resetText as Any? ?? NSNull()
        ]
    }

    return (
        fields(quotaSection(text, heading: fiveHour, stopAt: [weekly, footer])),
        fields(quotaSection(text, heading: weekly, stopAt: [fiveHour, footer]))
    )
}

func readUsageQuota(budgetSeconds: TimeInterval) throws -> [String: Any] {
    let authReady = Date().timeIntervalSince1970 + budgetSeconds + 25.0
    let (app, root, _) = try ensureGeminiReady(needsForeground: false, deadline: authReady)
    let deadline = Date().timeIntervalSince1970 + budgetSeconds
    return try withHelperLock {
        let titles = ["用量限额", "Usage limits", "Usage Limits"]
        let originalWindows = allWindows(root)
        let existingSettings = originalWindows.first(where: isSettingsWindow)

        func openedSettingsWindow() -> AXUIElement? {
            allWindows(root).first { candidate in
                !originalWindows.contains(where: { CFEqual($0, candidate) }) && isSettingsWindow(candidate)
            }
        }

        var openingRequested = false
        var ownedWindow: AXUIElement?
        defer {
            if openingRequested,
               let target = ownedWindow ?? openedSettingsWindow(),
               allWindows(root).contains(where: { CFEqual($0, target) }),
               let closeBtn = element(attribute(target, kAXCloseButtonAttribute)) {
                _ = AXUIElementPerformAction(closeBtn, kAXPressAction as CFString)
            }
        }

        let settings: AXUIElement
        if let existingSettings {
            settings = existingSettings
        } else {
            openingRequested = true
            if let menuBar = element(attribute(root, kAXMenuBarAttribute)),
               let settingsMenu = findButton(
                   nodes(menuBar, skipOutline: false),
                   ["设置…", "设置...", "Settings…", "Settings...", "Preferences…", "Preferences..."]
               ) {
                _ = AXUIElementPerformAction(settingsMenu, kAXPressAction as CFString)
            }
            if let win = try? waitFor("ERR_QUOTA_SETTINGS", "Wait menu settings", seconds: 1.5, deadline: deadline, {
                openedSettingsWindow()
            }) {
                settings = win
            } else {
                try activateGemini(app, deadline: deadline)
                try postKey(app, 43, flags: .maskCommand, deadline: deadline)
                settings = try waitFor(
                    "ERR_QUOTA_SETTINGS_UNAVAILABLE",
                    "Gemini's settings window did not open.",
                    seconds: 5.0,
                    deadline: deadline
                ) {
                    openedSettingsWindow()
                }
            }
            ownedWindow = settings
        }

        let row = try waitFor(
            "ERR_QUOTA_PAGE_UNAVAILABLE",
            "Gemini Settings has no visible Usage limits row.",
            seconds: 4.0,
            deadline: deadline
        ) {
            nodes(settings, skipOutline: false).first { candidate in
                role(candidate) == (kAXRowRole as String) && nodes(candidate, skipOutline: false).contains {
                    !Set(rawLabels($0)).isDisjoint(with: titles)
                }
            }
        }

        if (attribute(row, kAXSelectedAttribute) as? Bool) != true {
            let selected = AXUIElementSetAttributeValue(row, kAXSelectedAttribute as CFString, kCFBooleanTrue)
            if selected != .success {
                try pressElement(row, deadline: deadline)
            }
        }

        var periods = parseQuotaLabels([])
        _ = try? waitFor(
            "ERR_QUOTA_FIELDS_UNAVAILABLE",
            "Gemini did not expose both usage periods.",
            seconds: 7.0,
            deadline: deadline
        ) {
            let groups = nodes(settings).filter {
                [kAXStaticTextRole as String, kAXGroupRole as String, kAXHeadingRole as String, kAXProgressIndicatorRole as String]
                    .contains(role($0))
            }.map(rawLabels)
            periods = parseQuotaLabels(groups)
            return (periods.fiveHour["status"] as? String) == "ready" &&
                (periods.weekly["status"] as? String) == "ready" ? true : nil
        }

        var result = periods.weekly
        result["ok"] = true
        result["five_hour"] = periods.fiveHour
        result["weekly"] = periods.weekly
        return result
    }
}

// MARK: - Model Discovery & Switching

struct ModelOption {
    let name: String
    let available: Bool
    let selected: Bool
    let button: AXUIElement
}

let modelSelectorSuffixPattern = #"\s*[，,]\s*(?:选择模型|Select model)\s*$"#
let nonModelOptionPattern = #"^(?:思考等级|Thinking level|(?:低|中|高|Low|Medium|High)(?:[、,，:\s].*)?)$"#

func stripModelSelectorSuffix(_ raw: String) -> String {
    raw.replacingOccurrences(
        of: modelSelectorSuffixPattern,
        with: "",
        options: [.regularExpression, .caseInsensitive]
    ).trimmingCharacters(in: .whitespacesAndNewlines)
}

func activeSelectorModelLabel(in window: AXUIElement) -> String? {
    guard let selector = findButton(nodes(window), ["tab_stop_model_selector"]) else {
        return nil
    }
    for raw in rawLabels(selector) {
        let cleaned = stripModelSelectorSuffix(raw)
        if !cleaned.isEmpty &&
           !matches(#"^(?:选择模型|Select model|tab_stop_model_selector)$"#, cleaned) {
            return cleaned
        }
    }
    return nil
}

// Traverse a single AXPopover without descending into nested sub-popovers (e.g. `思考等级` submenu).
func directPopoverNodes(_ rootPopover: AXUIElement) -> [AXUIElement] {
    var result: [AXUIElement] = []
    var stack: [(AXUIElement, Int)] = [(rootPopover, 0)]
    while let (current, depth) = stack.popLast() {
        if result.count >= maxNodes { break }
        if depth > 0 && role(current) == "AXPopover" { continue }
        result.append(current)
        guard depth < 24 else { continue }
        let children = attribute(current, kAXChildrenAttribute) as? [AXUIElement] ?? []
        for child in children.reversed() {
            stack.append((child, depth + 1))
        }
    }
    return result
}

func extractModelOptions(from popover: AXUIElement) -> [ModelOption] {
    let rows = directPopoverNodes(popover).filter {
        role($0) == (kAXButtonRole as String) && attribute($0, kAXValueAttribute) == nil
    }
    return rows.compactMap { row -> ModelOption? in
        guard let rawName = rawLabels(row).first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else {
            return nil
        }
        let name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !matches(nonModelOptionPattern, name) else {
            return nil
        }
        let enabled = isEnabled(row)
        let selected = (attribute(row, kAXSelectedAttribute) as? Bool) == true
        return ModelOption(name: name, available: enabled, selected: selected, button: row)
    }
}

// Ported from gemini-mac-acp (gemini-app.mjs): Gemini.app attaches its model AXPopover either
// under `tab_stop_model_selector` or directly under `AXWindow` (especially on follow-up turns).
func findModelPopover(in window: AXUIElement) -> (AXUIElement, [ModelOption])? {
    let windowNodes = nodes(window)
    if let selector = findButton(windowNodes, ["tab_stop_model_selector"]) {
        for candidate in nodes(selector) where role(candidate) == "AXPopover" {
            let options = extractModelOptions(from: candidate)
            if !options.isEmpty { return (candidate, options) }
        }
    }
    for candidate in windowNodes where role(candidate) == "AXPopover" {
        let options = extractModelOptions(from: candidate)
        if !options.isEmpty { return (candidate, options) }
    }
    return nil
}

func openModelMenu(in window: AXUIElement, deadline: TimeInterval) throws -> (AXUIElement, [ModelOption]) {
    if let existing = findModelPopover(in: window) {
        return existing
    }
    let selector = try waitFor(
        "ERR_MODEL_SELECTOR_MISSING",
        "Gemini did not expose tab_stop_model_selector.",
        seconds: 4.0,
        deadline: deadline
    ) {
        findButton(nodes(window), ["tab_stop_model_selector"])
    }
    try pressElement(selector, deadline: deadline)
    return try waitFor(
        "ERR_MODEL_MENU_MISSING",
        "Gemini did not open the model selector popover.",
        seconds: 4.0,
        deadline: deadline
    ) {
        findModelPopover(in: window)
    }
}

func closeModelMenu(_ popover: AXUIElement, in window: AXUIElement, app: NSRunningApplication?, deadline: TimeInterval) throws {
    if findModelPopover(in: window) == nil { return }
    _ = AXUIElementPerformAction(popover, "AXCancel" as CFString)
    if (try? waitFor("ERR_MODEL_MENU_OPEN", "Model menu AXCancel wait", seconds: 0.35, deadline: deadline, {
        findModelPopover(in: window) == nil ? true : nil
    })) == true {
        return
    }
    if let app, app.isActive, CGPreflightPostEventAccess() {
        try? postKey(app, 53, deadline: deadline)
        if (try? waitFor("ERR_MODEL_MENU_OPEN", "Model menu Escape wait", seconds: 0.35, deadline: deadline, {
            findModelPopover(in: window) == nil ? true : nil
        })) == true {
            return
        }
    }
    if findModelPopover(in: window) != nil,
       let selector = findButton(nodes(window), ["tab_stop_model_selector"]) {
        _ = AXUIElementPerformAction(selector, kAXPressAction as CFString)
    }
    _ = try? waitFor("ERR_MODEL_MENU_OPEN", "Model menu close wait", seconds: 1.2, deadline: deadline) {
        findModelPopover(in: window) == nil ? true : nil
    }
}

func readModelOptions(in window: AXUIElement, app: NSRunningApplication?, deadline: TimeInterval) throws -> [ModelOption] {
    let (popover, options) = try openModelMenu(in: window, deadline: deadline)
    try closeModelMenu(popover, in: window, app: app, deadline: deadline)
    return options
}

func canonicalModelFamily(_ raw: String) -> String? {
    let cleaned = stripModelSelectorSuffix(raw)
    for family in ["carbon", "neon", "hydrogen"] {
        if matches(#"(?:^|[、,，\s])(?:Gemini\s+)?(?:[0-9]+(?:\.[0-9]+)*\s+)?"# + family + #"(?:$|[、,，\s])"#, cleaned) {
            return family
        }
    }
    if matches(#"(?:^|[、,，\s])(?:Auto|自动)(?:$|[、,，\s])"#, cleaned) {
        return "auto"
    }
    return nil
}

func normalizeModelComparisonToken(_ raw: String) -> String {
    let stripped = stripModelSelectorSuffix(raw)
    let segment = stripped.components(separatedBy: "、").last?.trimmingCharacters(in: .whitespacesAndNewlines) ?? stripped
    return segment.replacingOccurrences(
        of: #"^(?:Gemini\s+)?(?:[0-9]+(?:\.[0-9]+)*\s+)?"#,
        with: "",
        options: [.regularExpression, .caseInsensitive]
    ).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
}

func modelMatches(_ candidate: String, requested: String) -> Bool {
    let cleanCandidate = stripModelSelectorSuffix(candidate)
    let cleanRequested = stripModelSelectorSuffix(requested)
    guard !cleanCandidate.isEmpty, !cleanRequested.isEmpty else { return false }
    if cleanCandidate == cleanRequested || cleanCandidate.caseInsensitiveCompare(cleanRequested) == .orderedSame {
        return true
    }
    let candidateFamily = canonicalModelFamily(cleanCandidate)
    let requestedFamily = canonicalModelFamily(cleanRequested)
    if let candidateFamily, let requestedFamily {
        return candidateFamily == requestedFamily
    }
    if candidateFamily != nil || requestedFamily != nil {
        return false
    }
    let normCandidate = normalizeModelComparisonToken(cleanCandidate)
    let normRequested = normalizeModelComparisonToken(cleanRequested)
    if !normCandidate.isEmpty && normCandidate == normRequested {
        return true
    }
    return cleanCandidate.localizedCaseInsensitiveContains(cleanRequested) ||
        cleanRequested.localizedCaseInsensitiveContains(cleanCandidate)
}

func advanceModelShortcut(app: NSRunningApplication, window: AXUIElement, deadline: TimeInterval) throws {
    try activateGemini(app, deadline: deadline)
    let selector = try waitFor("ERR_MODEL_SELECTOR_MISSING", "Model selector missing.", seconds: 3.0, deadline: deadline) {
        findButton(nodes(window), ["tab_stop_model_selector"])
    }
    let help = stringAttribute(selector, kAXHelpAttribute)
    guard help.isEmpty || help.contains("⇧⌘]") || help.contains("⌘⇧]") else {
        throw HelperFailure(code: "ERR_MODEL_CYCLE_UNAVAILABLE", detail: "Gemini did not advertise the Next Model shortcut.")
    }
    let previous = stringAttribute(selector, kAXDescriptionAttribute)
    try postKey(app, 30, flags: [.maskShift, .maskCommand], deadline: deadline)
    _ = try? waitFor("ERR_MODEL_UNCHANGED", "Model unchanged", seconds: 0.8, deadline: deadline) { () -> Bool? in
        guard let current = findButton(nodes(window), ["tab_stop_model_selector"]),
              stringAttribute(current, kAXDescriptionAttribute) != previous else { return nil }
        return true
    }
}

func chooseOrVerifyModel(
    _ requested: String?,
    app: NSRunningApplication,
    window: AXUIElement,
    cycleAll: Bool,
    deadline: TimeInterval
) throws -> (selected: String, available: [String], options: [ModelOption], verifiedVia: String) {
    // Zero-popover fast-path: inspect `tab_stop_model_selector` label directly (or close an already-matching
    // open popover) so follow-up and steady-state turns never click open the model menu unnecessarily.
    if !cycleAll, let requested, requested != "default", !requested.isEmpty {
        if let (openPopover, openOptions) = findModelPopover(in: window) {
            if let openSelected = openOptions.first(where: { $0.selected })?.name,
               modelMatches(openSelected, requested: requested) {
                try? closeModelMenu(openPopover, in: window, app: app, deadline: deadline)
                return (openSelected, openOptions.filter(\.available).map(\.name), openOptions, "already_selected")
            }
        } else if let selectorLabel = activeSelectorModelLabel(in: window),
                  modelMatches(selectorLabel, requested: requested) {
            return (selectorLabel, [selectorLabel], [], "selector_label")
        }
    }

    let (initialPopover, initialOptions) = try openModelMenu(in: window, deadline: deadline)
    let initialSelected = initialOptions.first(where: { $0.selected })?.name ?? initialOptions[0].name

    if let requested, requested != "default", !requested.isEmpty {
        if modelMatches(initialSelected, requested: requested) {
            try closeModelMenu(initialPopover, in: window, app: app, deadline: deadline)
            return (initialSelected, initialOptions.filter(\.available).map(\.name), initialOptions, "already_selected")
        }
        if let target = initialOptions.first(where: { $0.available && modelMatches($0.name, requested: requested) }) {
            _ = AXUIElementPerformAction(target.button, kAXPressAction as CFString)
            sleepBriefly(0.25)
            try? closeModelMenu(initialPopover, in: window, app: app, deadline: deadline)
            if let updatedLabel = try? waitFor("ERR_MODEL_LABEL_WAIT", "Wait selector label update", seconds: 1.0, deadline: deadline, { () -> String? in
                guard let label = activeSelectorModelLabel(in: window),
                      modelMatches(label, requested: requested) else { return nil }
                return label
            }) {
                return (updatedLabel, initialOptions.filter(\.available).map(\.name), initialOptions, "ax_popover_press")
            }
            let afterPress = try readModelOptions(in: window, app: app, deadline: deadline)
            if let newSel = afterPress.first(where: { $0.selected })?.name, modelMatches(newSel, requested: requested) {
                return (newSel, afterPress.filter(\.available).map(\.name), afterPress, "ax_popover_press")
            }
        } else {
            try? closeModelMenu(initialPopover, in: window, app: app, deadline: deadline)
        }
    } else {
        try closeModelMenu(initialPopover, in: window, app: app, deadline: deadline)
        if !cycleAll || !CGPreflightPostEventAccess() {
            return (initialSelected, initialOptions.filter(\.available).map(\.name), initialOptions, "ax_popover")
        }
    }

    guard CGPreflightPostEventAccess() else {
        if let requested, requested != "default" {
            throw HelperFailure(
                code: "ERR_MODEL_SWITCH_REQUIRES_KEYBOARD",
                detail: "Switching to model '\(requested)' requires keyboard event access or manual selection in Gemini.app."
            )
        }
        return (initialSelected, initialOptions.filter(\.available).map(\.name), initialOptions, "ax_popover")
    }

    var unlocked: [String] = [initialSelected]
    var seen: Set<String> = [initialSelected]

    for _ in initialOptions {
        try advanceModelShortcut(app: app, window: window, deadline: deadline)
        let currentOptions = try readModelOptions(in: window, app: app, deadline: deadline)
        guard let current = currentOptions.first(where: { $0.selected && $0.available })?.name else { break }
        if current == initialSelected {
            if let requested, requested != "default" {
                throw HelperFailure(
                    code: "ERR_MODEL_UNAVAILABLE",
                    detail: "Model '\(requested)' is unavailable in this mode. Unlocked models: \(unlocked.joined(separator: " / "))."
                )
            }
            return (initialSelected, unlocked, currentOptions, "shortcut_cycle")
        }
        if seen.insert(current).inserted {
            unlocked.append(current)
        }
        if let requested, requested != "default", modelMatches(current, requested: requested) {
            return (current, unlocked, currentOptions, "shortcut_cycle")
        }
    }

    let finalOptions = try readModelOptions(in: window, app: app, deadline: deadline)
    let finalSelected = finalOptions.first(where: { $0.selected })?.name ?? initialSelected
    return (finalSelected, unlocked, finalOptions, "shortcut_cycle")
}

// MARK: - Conversation Preparation, Sidebar Auto-Expand, Marker Verification & Native Folder Mounting

let newChatTitlePattern = #"^(Gemini\s*[-–—:]\s*)?(新对话|新建对话|New chat|Start a new chat)$"#
let newChatButtonNames = ["newChat_button", "发起新对话", "新建对话", "新对话", "New chat", "Start a new chat", "Start new chat", "New conversation"]
let turnButtonPattern = #"^(第\s*[1-9][0-9]*\s*轮[：:]|Round\s+[1-9][0-9]*[:])"#
let flatHistoryHeaderNames: Set<String> = ["全部", "All", "近期对话", "最近", "Recent"]
let sidebarTogglePattern = #"^(打开/关闭边栏|打开边栏|显示边栏|切换边栏|Toggle sidebar|Show sidebar|Open sidebar)$"#

func normalizeConversationTitle(_ rawTitle: String?) -> String? {
    guard let rawTitle else { return nil }
    let trimmed = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let stripped = trimmed.replacingOccurrences(
        of: #"^Gemini(?:\s*[-–—:]\s*|\s+$)"#,
        with: "",
        options: [.regularExpression, .caseInsensitive]
    ).trimmingCharacters(in: .whitespacesAndNewlines)
    if stripped.isEmpty || matches(#"^(Gemini|新对话|新建对话|New chat|Start a new chat|Start new chat)$"#, stripped) {
        return nil
    }
    return stripped
}

func isBlankConversation(window: AXUIElement, items: [AXUIElement]) -> Bool {
    let title = stringAttribute(window, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
    let hasHistoryHeading = items.contains { role($0) == (kAXHeadingRole as String) && !textOf($0).isEmpty }
    let hasTaskRounds = items.contains { role($0) == (kAXButtonRole as String) && matches(turnButtonPattern, joinedLabels($0)) }
    if hasHistoryHeading || hasTaskRounds { return false }
    return title.isEmpty || title == "Gemini" || matches(newChatTitlePattern, title)
}

func selectComposerMode(window: AXUIElement, mode: String, deadline: TimeInterval) throws {
    let modeId = mode == "chat" ? "chat-input-mode-ask" : "chat-input-mode-assign"
    if let modeBtn = findButton(nodes(window), [modeId]) {
        try pressElement(modeBtn, deadline: deadline)
        sleepBriefly(0.15)
    }
}

func prepareFreshConversation(root: AXUIElement, window: AXUIElement, mode: String, forceClickNew: Bool, deadline: TimeInterval) throws {
    let initial = nodes(window, skipOutline: false)
    if forceClickNew || !isBlankConversation(window: window, items: initial) {
        let newChatBtn = findButton(initial, ["newChat_button"])
            ?? findButton(initial.filter { identifier($0).isEmpty }, newChatButtonNames)
            ?? element(attribute(root, kAXMenuBarAttribute)).flatMap { menuBar in
                findButton(nodes(menuBar, skipOutline: false), newChatButtonNames)
            }
        if let newChatBtn {
            try pressElement(newChatBtn, deadline: deadline)
            sleepBriefly(0.22)
        } else if findButton(initial, ["登录", "Sign in", "Sign In", "登录 Google 账号"]) != nil {
            throw HelperFailure(code: "ERR_LOGIN_REQUIRED", detail: "Sign in to Gemini Desktop first.")
        }
    }
    try selectComposerMode(window: window, mode: mode, deadline: deadline)
}

func hasAnyMarker(in window: AXUIElement, markers: [String]) -> Bool {
    let valid = markers.filter { !$0.isEmpty }
    guard !valid.isEmpty else { return false }
    return nodes(window).contains { item in
        let r = role(item)
        if r == (kAXHeadingRole as String) || r == (kAXStaticTextRole as String) {
            let text = textOf(item)
            return valid.contains(where: { text.contains($0) })
        }
        if r == (kAXButtonRole as String) {
            let text = joinedLabels(item)
            return valid.contains(where: { text.contains($0) })
        }
        return false
    }
}

func hasMarker(in window: AXUIElement, marker: String) -> Bool {
    hasAnyMarker(in: window, markers: [marker])
}

// Ported from gemini-mac-acp (gemini-app.mjs): Gemini.app exposes sidebar history either via
// `AXOutline` or via flattened `AXRow` siblings directly under `AXWindow` after the `全部` / `All` heading.
func collectSidebarHistoryButtons(in window: AXUIElement) -> (visible: Bool, buttons: [AXUIElement]) {
    let allItems = nodes(window, skipOutline: false)
    if let outline = allItems.first(where: { role($0) == (kAXOutlineRole as String) }) {
        let btns = nodes(outline, skipOutline: false).filter { item in
            guard role(item) == (kAXButtonRole as String), isEnabled(item) else { return false }
            let label = joinedLabels(item).trimmingCharacters(in: .whitespacesAndNewlines)
            return !label.isEmpty && !isMatchingControl(item, newChatButtonNames)
        }
        return (true, btns)
    }

    let directRows = (attribute(window, kAXChildrenAttribute) as? [AXUIElement] ?? [])
        .filter { role($0) == (kAXRowRole as String) }
    var inHistorySection = false
    var flatButtons: [AXUIElement] = []
    for row in directRows {
        let rowNodes = nodes(row, skipOutline: false)
        let isHeader = rowNodes.contains { item in
            role(item) == (kAXHeadingRole as String) &&
            !Set(rawLabels(item).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }).isDisjoint(with: flatHistoryHeaderNames)
        }
        if isHeader {
            inHistorySection = true
            continue
        }
        if inHistorySection {
            for btn in rowNodes where role(btn) == (kAXButtonRole as String) && isEnabled(btn) {
                let label = joinedLabels(btn).trimmingCharacters(in: .whitespacesAndNewlines)
                if !label.isEmpty && !isMatchingControl(btn, newChatButtonNames) {
                    flatButtons.append(btn)
                }
            }
        }
    }
    return (inHistorySection, flatButtons)
}

func ensureSidebarHistoryButtons(in window: AXUIElement, deadline: TimeInterval) -> [AXUIElement] {
    let initial = collectSidebarHistoryButtons(in: window)
    if initial.visible { return initial.buttons }

    let winItems = nodes(window, skipOutline: false)
    if let toggleBtn = winItems.first(where: { item in
        role(item) == (kAXButtonRole as String) &&
        isEnabled(item) &&
        rawLabels(item).contains(where: { matches(sidebarTogglePattern, $0.trimmingCharacters(in: .whitespacesAndNewlines)) })
    }) {
        _ = AXUIElementPerformAction(toggleBtn, kAXPressAction as CFString)
        for _ in 0..<4 {
            if Date().timeIntervalSince1970 >= deadline { break }
            sleepBriefly(0.18)
            let after = collectSidebarHistoryButtons(in: window)
            if after.visible { return after.buttons }
        }
    }
    return collectSidebarHistoryButtons(in: window).buttons
}

func collectMenuConversationItems(root: AXUIElement) -> [AXUIElement] {
    guard let menuBar = element(attribute(root, kAXMenuBarAttribute)),
          let convMenu = nodes(menuBar, skipOutline: false).first(where: {
              role($0) == "AXMenuBarItem" && !Set(rawLabels($0)).isDisjoint(with: ["对话", "Conversation", "Conversations"])
          }) else {
        return []
    }
    return nodes(convMenu, skipOutline: false).filter { item in
        role(item) == (kAXMenuItemRole as String) &&
        isEnabled(item) &&
        !isMatchingControl(item, newChatButtonNames)
    }
}

func conversationMatchScore(_ item: AXUIElement, targetName: String) -> Int {
    let normalizedTarget = targetName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !normalizedTarget.isEmpty else { return 0 }
    var best = 0
    for raw in rawLabels(item) {
        let label = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !label.isEmpty else { continue }
        let clean = normalizeConversationTitle(label) ?? label
        if clean == normalizedTarget || clean.caseInsensitiveCompare(normalizedTarget) == .orderedSame {
            return 3
        }
        let stem = clean.replacingOccurrences(of: #"(?:…|\.{3})$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if stem.count >= 5 && (
            normalizedTarget.localizedCaseInsensitiveContains(stem) ||
            clean.localizedCaseInsensitiveContains(normalizedTarget)
        ) {
            best = max(best, 2)
        }
    }
    return best
}

func appendUniqueElement(_ list: inout [AXUIElement], _ candidate: AXUIElement) {
    if !list.contains(where: { CFEqual($0, candidate) }) {
        list.append(candidate)
    }
}

func reopenConversation(
    root: AXUIElement,
    window: AXUIElement,
    markers: [String],
    windowTitle: String?,
    deadline: TimeInterval
) throws -> Bool {
    let validMarkers = markers.filter { !$0.isEmpty }
    guard !validMarkers.isEmpty else { return false }
    if hasAnyMarker(in: window, markers: validMarkers) { return true }
    if let sheet = sheetDetail(nodes(window)) {
        throw HelperFailure(code: "ERR_GEMINI_DIALOG", detail: sheet)
    }

    let sidebarButtons = ensureSidebarHistoryButtons(in: window, deadline: deadline)
    let menuItems = collectMenuConversationItems(root: root)
    var orderedCandidates: [AXUIElement] = []

    if let targetName = normalizeConversationTitle(windowTitle) {
        for item in sidebarButtons where conversationMatchScore(item, targetName: targetName) == 3 {
            appendUniqueElement(&orderedCandidates, item)
        }
        for item in menuItems where conversationMatchScore(item, targetName: targetName) == 3 {
            appendUniqueElement(&orderedCandidates, item)
        }
        for item in sidebarButtons where conversationMatchScore(item, targetName: targetName) == 2 {
            appendUniqueElement(&orderedCandidates, item)
        }
        for item in menuItems where conversationMatchScore(item, targetName: targetName) == 2 {
            appendUniqueElement(&orderedCandidates, item)
        }
    }

    // When no title match exists (e.g., async title lag or user manually renamed the chat in Gemini.app),
    // widen recent sidebar fallback from 3 to 6 entries while still enforcing cryptographic marker proof.
    let hasTitleMatch = !orderedCandidates.isEmpty
    let fallbackCap = hasTitleMatch ? 3 : 6
    for recent in sidebarButtons.prefix(fallbackCap) {
        appendUniqueElement(&orderedCandidates, recent)
    }

    let probeLimit = hasTitleMatch ? 4 : 6
    for candidate in orderedCandidates.prefix(probeLimit) {
        if Date().timeIntervalSince1970 >= deadline { break }
        guard (try? pressElement(candidate, allowCannotComplete: true, deadline: deadline)) != nil else {
            continue
        }
        if (try? waitFor("ERR_REOPEN_TIMEOUT", "Wait marker verify", seconds: 2.8, deadline: deadline, {
            hasAnyMarker(in: window, markers: validMarkers) ? true : nil
        })) == true {
            return true
        }
    }
    return false
}

func folderNames(for path: String) -> [String] {
    let raw = URL(fileURLWithPath: path).lastPathComponent
    let display = FileManager.default.displayName(atPath: path)
    return raw == display ? [raw] : [raw, display]
}

func currentFolderIsNamed(_ names: [String], in items: [AXUIElement]) -> Bool {
    findButton(items, names) != nil && findButton(items, ["移除", "Remove"]) != nil
}

func cancelFolderPanel(_ panel: AXUIElement, app: NSRunningApplication, root: AXUIElement) {
    let cleanupEnd = Date().addingTimeInterval(1.2)
    if let sheet = nodes(panel).first(where: { role($0) == (kAXSheetRole as String) }) {
        if let cancel = findButton(nodes(sheet), ["CloseButton", "CancelButton", "关闭", "取消", "Cancel"]) {
            _ = AXUIElementPerformAction(cancel, kAXPressAction as CFString)
        } else {
            _ = AXUIElementPerformAction(sheet, "AXCancel" as CFString)
        }
        sleepBriefly()
        if nodes(panel).contains(where: { CFEqual($0, sheet) }), app.isActive, CGPreflightPostEventAccess() {
            _ = AXUIElementPerformAction(panel, kAXRaiseAction as CFString)
            sleepBriefly()
            for down in [true, false] {
                CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: down)?.post(tap: .cghidEventTap)
            }
        }
    }
    repeat {
        let controls = nodes(panel)
        if !controls.contains(where: { role($0) == (kAXSheetRole as String) }),
           let cancel = findButton(controls, ["CancelButton", "取消", "Cancel"]) {
            _ = AXUIElementPerformAction(cancel, kAXPressAction as CFString)
            return
        }
        sleepBriefly()
    } while Date() < cleanupEnd
}

func selectNativeFolder(_ path: String, app: NSRunningApplication, root: AXUIElement, window: AXUIElement, deadline: TimeInterval) throws {
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), isDir.boolValue else {
        throw HelperFailure(code: "ERR_DIRECTORY_NOT_FOUND", detail: "Directory does not exist: \(path)")
    }
    let names = folderNames(for: path)
    if currentFolderIsNamed(names, in: nodes(window)) { return }

    let folderTrigger = try waitFor(
        "ERR_FOLDER_BUTTON_MISSING",
        "Gemini Task Mode did not expose the Folders button.",
        seconds: 4.0,
        deadline: deadline
    ) {
        findButton(nodes(window), ["文件夹", "Folders", "Folder"])
    }
    try pressElement(folderTrigger, allowCannotComplete: true, deadline: deadline)
    sleepBriefly(0.2)

    let menuItems = nodes(window).filter { role($0) == (kAXMenuItemRole as String) || role($0) == (kAXButtonRole as String) }
    if let existingItem = menuItems.first(where: { item in
        !Set(rawLabels(item)).isDisjoint(with: names) && !isMatchingControl(item, ["文件夹", "Folders", "Folder"])
    }) {
        _ = AXUIElementPerformAction(existingItem, kAXPressAction as CFString)
        if (try? waitFor("ERR_EXISTING_FOLDER", "Check existing folder attach", seconds: 1.5, deadline: deadline, {
            currentFolderIsNamed(names, in: nodes(window)) ? true : nil
        })) == true {
            return
        }
    }

    try activateGemini(app, deadline: deadline)
    if findButton(nodes(window), ["添加新文件夹…", "添加新文件夹", "Add new folder…", "Add new folder...", "Add New Folder…"]) == nil {
        try pressElement(folderTrigger, allowCannotComplete: true, deadline: deadline)
    }
    let addFolder = try waitFor(
        "ERR_ADD_FOLDER_MISSING",
        "Gemini did not expose 'Add new folder…'.",
        seconds: 4.0,
        deadline: deadline
    ) {
        findButton(nodes(window), ["添加新文件夹…", "添加新文件夹", "Add new folder…", "Add new folder...", "Add New Folder…"])
    }

    let originalWindows = allWindows(root)
    func openedPanel() -> AXUIElement? {
        let candidates = allWindows(root).filter { candidate in
            identifier(candidate) == "open-panel" && !originalWindows.contains(where: { CFEqual($0, candidate) })
        }
        return candidates.count == 1 ? candidates[0] : nil
    }

    var ownedPanel: AXUIElement?
    var attached = false
    defer {
        if !attached,
           let panel = ownedPanel ?? openedPanel(),
           allWindows(root).contains(where: { CFEqual($0, panel) }) {
            cancelFolderPanel(panel, app: app, root: root)
        }
    }

    try pressElement(addFolder, deadline: deadline)
    let panel = try waitFor("ERR_PICKER_MISSING", "Gemini did not open the native directory picker.", seconds: 5.0, deadline: deadline) {
        openedPanel().flatMap { findButton(nodes($0), ["OKButton"]) != nil ? $0 : nil }
    }
    ownedPanel = panel

    try postKey(app, 5, flags: [.maskCommand, .maskShift], deadline: deadline)
    let goToSheet = try waitFor("ERR_GOTO_MISSING", "Open panel did not open Go to Folder sheet.", seconds: 4.0, deadline: deadline) {
        nodes(panel).first { role($0) == (kAXSheetRole as String) && identifier($0) == "GoToWindow" }
    }
    try postKey(app, 0, flags: .maskCommand, deadline: deadline)
    try pasteText(app, path, deadline: deadline)
    guard nodes(goToSheet).contains(where: { stringAttribute($0, kAXValueAttribute) == path }) else {
        throw HelperFailure(code: "ERR_PATH_VERIFICATION_FAILED", detail: "Directory picker did not accept path: \(path)")
    }
    try postKey(app, 36, deadline: deadline)

    let okButton = try waitFor("ERR_DIRECTORY_NOT_SELECTED", "Open panel did not navigate to \(path).", seconds: 5.0, deadline: deadline) { () -> AXUIElement? in
        guard let current = focusedOrFirstWindow(root), CFEqual(current, panel) else { return nil }
        let panelNodes = nodes(current)
        guard !panelNodes.contains(where: { role($0) == (kAXSheetRole as String) }) else { return nil }
        let navigated = panelNodes.contains {
            identifier($0) == "where popup" && names.contains(stringAttribute($0, kAXValueAttribute))
        }
        return navigated ? findButton(panelNodes, ["OKButton"]) : nil
    }
    try pressElement(okButton, deadline: deadline)

    _ = try waitFor("ERR_DIRECTORY_NOT_ATTACHED", "Gemini did not attach directory \(path).", seconds: 6.0, deadline: deadline) {
        let winItems = nodes(window)
        if currentFolderIsNamed(names, in: winItems) { return true }
        if let sheet = winItems.first(where: { role($0) == (kAXSheetRole as String) }) {
            let sheetItems = nodes(sheet)
            let asksAccess = sheetItems.contains { item in
                role(item) == (kAXStaticTextRole as String) && rawLabels(item).contains { txt in
                    names.contains { txt.contains($0) } &&
                    (txt.contains("要允许 Gemini 访问") || txt.localizedCaseInsensitiveContains("allow Gemini to access"))
                }
            }
            if asksAccess, let allow = findButton(sheetItems, ["允许", "Allow"]) {
                _ = AXUIElementPerformAction(allow, kAXPressAction as CFString)
            }
        }
        return nil
    }
    attached = true
}

// MARK: - Composer, Tail Delta Readback, Send, SyncSession, ReadTurn, ListModels & Health

func findComposer(in items: [AXUIElement], mode: String, followUp: Bool) throws -> AXUIElement {
    let taskInitial = ["分配任务", "描述任务", "Assign a task", "Describe a task"]
    let taskFollowUp = ["接下来做什么？", "接下来做什么", "What's next?", "What next?", "Follow up"]
    let chatLabels = ["问问 Gemini", "Ask Gemini", "向 Gemini 提问"]

    let groups: [[String]] = mode == "chat"
        ? [chatLabels, taskFollowUp, taskInitial]
        : (followUp ? [taskFollowUp, taskInitial, chatLabels] : [taskInitial, taskFollowUp, chatLabels])

    let textAreas = items.filter { role($0) == (kAXTextAreaRole as String) && isEnabled($0) }
    for candidates in groups {
        if let matched = textAreas.first(where: { area in
            let text = joinedLabels(area)
            return candidates.contains { text.localizedCaseInsensitiveContains($0) }
        }) {
            return matched
        }
    }
    if textAreas.count == 1 { return textAreas[0] }
    throw HelperFailure(
        code: "ERR_COMPOSER_AMBIGUOUS",
        detail: "Could not uniquely identify Gemini composer (mode=\(mode), followUp=\(followUp), count=\(textAreas.count))."
    )
}

func findSendButton(in items: [AXUIElement]) -> AXUIElement? {
    if let byId = findButton(items, ["send_button"]), isEnabled(byId) {
        return byId
    }
    let names = ["提交", "发送", "Send", "Submit", "发送消息", "Send message"]
    return items.last { item in
        guard role(item) == (kAXButtonRole as String), isEnabled(item) else { return false }
        let text = joinedLabels(item)
        return names.contains { text.localizedCaseInsensitiveContains($0) }
    }
}

let stopPattern = #"^(停止|停止生成|停止回复|停止回答|Stop|Stop generating|Stop response)(?:$|[，,]\s*)"#
let copyPattern = #"^(复制回复|复制|Copy response|Copy)(?:$|[，,]\s*)"#
let completedBadgePattern = #"^(已完成|Completed|Done)$"#
let failedBadgeNames = ["失败", "任务失败", "Failed", "Canceled", "Cancelled", "已取消"]

func findStopButton(in items: [AXUIElement]) -> AXUIElement? {
    if let byId = findButton(items, ["stop_button"]), isEnabled(byId) {
        return byId
    }
    return items.last { item in
        guard role(item) == (kAXButtonRole as String), isEnabled(item) else { return false }
        return matches(stopPattern, joinedLabels(item))
    }
}

func ancestorRow(_ elementItem: AXUIElement) -> AXUIElement? {
    var current = elementItem
    for _ in 0..<12 {
        if role(current) == (kAXRowRole as String) { return current }
        guard let parent = element(attribute(current, kAXParentAttribute)) else { break }
        current = parent
    }
    return nil
}

let uiNoise = Set([
    "复制", "复制回复", "Copy", "Copy response", "点赞", "踩", "重新生成", "Regenerate",
    "分享", "Share", "更多", "More", "编辑", "Edit", "停止", "停止生成", "Stop",
    "已完成", "Completed", "Done", "接下来做什么？", "分配任务", "问问 Gemini", "Ask Gemini"
])

struct IndexedNode {
    let index: Int
    let element: AXUIElement
    let roleName: String
    let id: String
    let text: String
}

func buildIndexedEntries(from items: [AXUIElement], extraMarker: String? = nil) -> [IndexedNode] {
    var entries: [IndexedNode] = []
    for (idx, item) in items.enumerated() {
        let r = role(item)
        let id = identifier(item)
        if r == (kAXHeadingRole as String) || r == (kAXStaticTextRole as String) {
            let t = textOf(item)
            if !t.isEmpty {
                entries.append(IndexedNode(index: idx, element: item, roleName: r, id: id, text: t))
            }
        } else if r == (kAXButtonRole as String) {
            let t = joinedLabels(item).trimmingCharacters(in: .whitespacesAndNewlines)
            if id == "copy-button" || (!t.isEmpty && (
                (extraMarker != nil && t.contains(extraMarker!)) ||
                t.contains("gmg:") ||
                matches(turnButtonPattern, t) ||
                matches(copyPattern, t) ||
                matches(completedBadgePattern, t)
            )) {
                entries.append(IndexedNode(index: idx, element: item, roleName: r, id: id, text: t))
            }
        }
    }
    return entries
}

func parseCollapsedRoundButton(_ rawText: String) -> (roundLabel: String, prompt: String) {
    let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let regex = try? NSRegularExpression(
        pattern: #"^(第\s*[1-9][0-9]*\s*轮|Round\s+[1-9][0-9]*)\s*[：:]\s*(.*)$"#,
        options: [.caseInsensitive, .dotMatchesLineSeparators]
    ),
    let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
    let labelRange = Range(match.range(at: 1), in: trimmed),
    let promptRange = Range(match.range(at: 2), in: trimmed) else {
        return ("", trimmed)
    }
    let roundLabel = String(trimmed[labelRange]).trimmingCharacters(in: .whitespacesAndNewlines)
    let prompt = String(trimmed[promptRange]).trimmingCharacters(in: .whitespacesAndNewlines)
    return (roundLabel, prompt.isEmpty ? trimmed : prompt)
}

func stripLeadingMarkerPrefix(_ raw: String) -> String {
    raw.replacingOccurrences(
        of: #"^\[gmg:[a-f0-9]{8,24}\]\s*"#,
        with: "",
        options: [.regularExpression, .caseInsensitive]
    ).trimmingCharacters(in: .whitespacesAndNewlines)
}

// Zero-extra-process tail delta & full-history readback:
// - When `includeAll == false`, extracts manual turns strictly after `afterMarker`.
// - When `includeAll == true`, extracts all turns in the window (for `/pull` and pre-marker `/sync`).
func extractExternalTurns(items: [AXUIElement], afterMarker: String?, includeAll: Bool = false) -> [[String: Any]] {
    let entries = buildIndexedEntries(from: items, extraMarker: afterMarker)
    let sliceStart: Int
    if includeAll {
        sliceStart = 0
    } else {
        guard let afterMarker, !afterMarker.isEmpty,
              let anchorPos = entries.lastIndex(where: { $0.text.contains(afterMarker) }),
              anchorPos + 1 < entries.count else {
            return []
        }
        sliceStart = anchorPos + 1
    }
    guard sliceStart < entries.count else { return [] }

    struct PendingExternalTurn {
        let prompt: String
        let promptRow: AXUIElement?
        var replyParts: [String] = []
        var replyFinished: Bool = false
    }

    var results: [[String: Any]] = []
    var active: PendingExternalTurn? = nil

    func flushActive() {
        guard let turn = active else { return }
        var reply = turn.replyParts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if reply.count > maxExternalTurnReplyChars {
            reply = String(reply.prefix(maxExternalTurnReplyChars))
        }
        results.append([
            "prompt": turn.prompt,
            "reply": reply,
            "collapsed": false
        ])
        active = nil
    }

    for entry in entries[sliceStart...] {
        if entry.roleName == (kAXButtonRole as String) && matches(turnButtonPattern, entry.text) {
            flushActive()
            if !includeAll && entry.text.contains("gmg:") {
                continue
            }
            let parsed = parseCollapsedRoundButton(entry.text)
            let cleanPrompt = includeAll ? stripLeadingMarkerPrefix(parsed.prompt) : parsed.prompt
            guard !cleanPrompt.isEmpty else { continue }
            results.append([
                "prompt": cleanPrompt,
                "reply": "",
                "collapsed": true,
                "round_label": parsed.roundLabel
            ])
            continue
        }

        if entry.roleName == (kAXHeadingRole as String) {
            let cleanHeading = entry.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if flatHistoryHeaderNames.contains(cleanHeading) { continue }
            flushActive()
            if !includeAll && cleanHeading.contains("gmg:") {
                continue
            }
            let promptText = includeAll ? stripLeadingMarkerPrefix(cleanHeading) : cleanHeading
            guard !promptText.isEmpty else { continue }
            active = PendingExternalTurn(
                prompt: promptText,
                promptRow: ancestorRow(entry.element)
            )
            continue
        }

        guard active != nil else { continue }

        if entry.roleName == (kAXButtonRole as String) {
            if entry.id == "copy-button" || matches(copyPattern, entry.text) {
                let copyRow = ancestorRow(entry.element)
                let isPromptCopy = (active?.promptRow != nil && copyRow != nil && CFEqual(active!.promptRow!, copyRow!))
                if !isPromptCopy {
                    active?.replyFinished = true
                }
            }
            continue
        }

        if entry.roleName == (kAXStaticTextRole as String) {
            if active?.replyFinished == true { continue }
            if matches(completedBadgePattern, entry.text) || uiNoise.contains(entry.text) { continue }
            if entry.text == active?.prompt { continue }
            if active?.replyParts.last != entry.text {
                active?.replyParts.append(entry.text)
            }
        }
    }

    flushActive()
    return results
}

func selectConversationByTitle(
    root: AXUIElement,
    window: AXUIElement,
    targetTitle: String,
    deadline: TimeInterval
) throws -> Bool {
    guard let normalizedTarget = normalizeConversationTitle(targetTitle) else { return false }
    if let currentWinTitle = normalizeConversationTitle(stringAttribute(window, kAXTitleAttribute)),
       currentWinTitle.caseInsensitiveCompare(normalizedTarget) == .orderedSame {
        return true
    }

    let sidebarButtons = ensureSidebarHistoryButtons(in: window, deadline: deadline)
    let menuItems = collectMenuConversationItems(root: root)
    var candidates: [AXUIElement] = []
    for item in sidebarButtons where conversationMatchScore(item, targetName: normalizedTarget) == 3 {
        appendUniqueElement(&candidates, item)
    }
    for item in menuItems where conversationMatchScore(item, targetName: normalizedTarget) == 3 {
        appendUniqueElement(&candidates, item)
    }
    for item in sidebarButtons where conversationMatchScore(item, targetName: normalizedTarget) == 2 {
        appendUniqueElement(&candidates, item)
    }
    for item in menuItems where conversationMatchScore(item, targetName: normalizedTarget) == 2 {
        appendUniqueElement(&candidates, item)
    }
    guard let best = candidates.first else { return false }
    try pressElement(best, allowCannotComplete: true, deadline: deadline)
    sleepBriefly(0.45)
    return true
}

func listSessionsCommand(_ request: HelperRequest) throws -> [String: Any] {
    let budget = request.timeoutSeconds ?? 16.0
    let authWait = request.waitForAuthorizationSeconds ?? 25.0
    let maxItems = max(1, min(100, request.limit ?? 20))
    let (_, root, window) = try ensureGeminiReady(
        needsForeground: false,
        deadline: Date().timeIntervalSince1970 + budget + authWait,
        authWaitSeconds: authWait
    )
    let deadline = Date().timeIntervalSince1970 + budget

    return try withHelperLock {
        var conversations: [[String: Any]] = []
        var seen = Set<String>()
        let activeRawTitle = stringAttribute(window, kAXTitleAttribute)
        let activeClean = normalizeConversationTitle(activeRawTitle)

        if let activeClean, !isBlankConversation(window: window, items: nodes(window)) {
            let key = activeClean.lowercased()
            seen.insert(key)
            conversations.append([
                "title": activeClean,
                "source": "active_window",
                "active": true
            ])
        }

        for btn in ensureSidebarHistoryButtons(in: window, deadline: deadline) {
            if conversations.count >= maxItems { break }
            guard let raw = rawLabels(btn).first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
                  let clean = normalizeConversationTitle(raw) else { continue }
            let key = clean.lowercased()
            if seen.insert(key).inserted {
                conversations.append([
                    "title": clean,
                    "source": "sidebar",
                    "active": activeClean?.caseInsensitiveCompare(clean) == .orderedSame
                ])
            }
        }

        for item in collectMenuConversationItems(root: root) {
            if conversations.count >= maxItems { break }
            guard let raw = rawLabels(item).first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
                  let clean = normalizeConversationTitle(raw) else { continue }
            let key = clean.lowercased()
            if seen.insert(key).inserted {
                conversations.append([
                    "title": clean,
                    "source": "menu",
                    "active": activeClean?.caseInsensitiveCompare(clean) == .orderedSame
                ])
            }
        }

        return [
            "ok": true,
            "conversations": conversations
        ]
    }
}

func pullSessionCommand(_ request: HelperRequest) throws -> [String: Any] {
    let budget = request.timeoutSeconds ?? 22.0
    let authWait = request.waitForAuthorizationSeconds ?? 25.0
    let (_, root, window) = try ensureGeminiReady(
        needsForeground: false,
        deadline: Date().timeIntervalSince1970 + budget + authWait,
        authWaitSeconds: authWait
    )
    let deadline = Date().timeIntervalSince1970 + budget

    return try withHelperLock {
        if let sheet = sheetDetail(nodes(window)) {
            throw HelperFailure(code: "ERR_GEMINI_DIALOG", detail: sheet)
        }
        let useActive = request.useActiveWindow ?? false
        if !useActive, let targetTitle = request.windowTitle, !targetTitle.isEmpty {
            let selected = try selectConversationByTitle(
                root: root,
                window: window,
                targetTitle: targetTitle,
                deadline: deadline
            )
            guard selected else {
                throw HelperFailure(
                    code: "ERR_CONVERSATION_NOT_FOUND",
                    detail: "Conversation '\(targetTitle)' is not visible in Gemini.app."
                )
            }
        }
        let currentItems = nodes(window)
        if let sheet = sheetDetail(currentItems) {
            throw HelperFailure(code: "ERR_GEMINI_DIALOG", detail: sheet)
        }
        guard findStopButton(in: currentItems) == nil else {
            throw HelperFailure(
                code: "ERR_COMPOSER_BUSY",
                detail: "Gemini.app is currently generating a response; wait for completion before pulling."
            )
        }
        if isBlankConversation(window: window, items: currentItems) {
            throw HelperFailure(
                code: "ERR_CONVERSATION_BLANK",
                detail: "Active Gemini.app window is a blank new chat with no history to pull."
            )
        }
        let turns = extractExternalTurns(items: currentItems, afterMarker: nil, includeAll: true)
        return [
            "ok": true,
            "pulled": true,
            "window_title": stringAttribute(window, kAXTitleAttribute),
            "turns": turns
        ]
    }
}

func listModelsCommand(_ request: HelperRequest) throws -> [String: Any] {
    let budget = request.timeoutSeconds ?? 28.0
    let authWait = request.waitForAuthorizationSeconds ?? 25.0
    let mode = request.mode == "chat" ? "chat" : "task"
    let wantCycle = (request.cycleShortcut ?? true) && CGPreflightPostEventAccess()
    let (app, root, window) = try ensureGeminiReady(
        needsForeground: wantCycle,
        deadline: Date().timeIntervalSince1970 + budget + authWait,
        authWaitSeconds: authWait
    )
    let deadline = Date().timeIntervalSince1970 + budget

    return try withHelperLock {
        if let sheet = sheetDetail(nodes(window)) {
            throw HelperFailure(code: "ERR_GEMINI_DIALOG", detail: sheet)
        }
        try prepareFreshConversation(root: root, window: window, mode: mode, forceClickNew: true, deadline: deadline)
        let selection = try chooseOrVerifyModel(nil, app: app, window: window, cycleAll: wantCycle, deadline: deadline)
        let allowedSet = Set(selection.available)
        let modelsPayload: [[String: Any]] = selection.options
            .filter { allowedSet.contains($0.name) }
            .map { [
                "label": $0.name,
                "available": true,
                "selected": $0.name == selection.selected
            ] }

        return [
            "ok": true,
            "status": "ready",
            "mode": mode,
            "selected": selection.selected,
            "verified_via": selection.verifiedVia,
            "models": modelsPayload
        ]
    }
}

func syncSession(_ request: HelperRequest) throws -> [String: Any] {
    let continueMarkers = request.resolvedContinueMarkers
    let hasTitleFallback = (request.windowTitle != nil && !(request.windowTitle?.isEmpty ?? true))
    guard !continueMarkers.isEmpty || hasTitleFallback else {
        throw HelperFailure(code: "ERR_INVALID_ARGUMENT", detail: "sync-session requires continueMarkers or windowTitle.")
    }
    let budget = request.timeoutSeconds ?? 20.0
    let authWait = request.waitForAuthorizationSeconds ?? 25.0
    let (_, root, window) = try ensureGeminiReady(
        needsForeground: false,
        deadline: Date().timeIntervalSince1970 + budget + authWait,
        authWaitSeconds: authWait
    )
    let deadline = Date().timeIntervalSince1970 + budget

    return try withHelperLock {
        if let sheet = sheetDetail(nodes(window)) {
            throw HelperFailure(code: "ERR_GEMINI_DIALOG", detail: sheet)
        }
        if !continueMarkers.isEmpty {
            let reopened = try reopenConversation(
                root: root,
                window: window,
                markers: continueMarkers,
                windowTitle: request.windowTitle,
                deadline: deadline
            )
            guard reopened else {
                throw HelperFailure(
                    code: "ERR_CONVERSATION_NOT_FOUND",
                    detail: "Conversation (\(continueMarkers.first ?? "")) is not visible in Gemini.app."
                )
            }
        } else if let targetTitle = request.windowTitle, !targetTitle.isEmpty {
            let selected = try selectConversationByTitle(
                root: root,
                window: window,
                targetTitle: targetTitle,
                deadline: deadline
            )
            guard selected else {
                throw HelperFailure(
                    code: "ERR_CONVERSATION_NOT_FOUND",
                    detail: "Conversation '\(targetTitle)' is not visible in Gemini.app."
                )
            }
        }
        let currentItems = nodes(window)
        if let sheet = sheetDetail(currentItems) {
            throw HelperFailure(code: "ERR_GEMINI_DIALOG", detail: sheet)
        }
        guard findStopButton(in: currentItems) == nil else {
            throw HelperFailure(
                code: "ERR_COMPOSER_BUSY",
                detail: "Gemini.app is currently generating a response; wait for completion before syncing."
            )
        }
        let externalTurns = continueMarkers.isEmpty
            ? extractExternalTurns(items: currentItems, afterMarker: nil, includeAll: true)
            : extractExternalTurns(items: currentItems, afterMarker: continueMarkers.first)
        return [
            "ok": true,
            "synced": true,
            "window_title": stringAttribute(window, kAXTitleAttribute),
            "external_turns": externalTurns
        ]
    }
}

func sendPrompt(_ request: HelperRequest, armedURL: URL?) throws -> [String: Any] {
    guard let rawText = request.text, !rawText.isEmpty else {
        throw HelperFailure(code: "ERR_INVALID_ARGUMENT", detail: "send-prompt requires text.")
    }
    guard let marker = request.marker, !marker.isEmpty else {
        throw HelperFailure(code: "ERR_INVALID_ARGUMENT", detail: "send-prompt requires marker.")
    }
    let normalizedText = rawText
        .replacingOccurrences(of: "\r\n", with: "\n")
        .replacingOccurrences(of: "\r", with: "\n")
    guard normalizedText.contains(marker) else {
        throw HelperFailure(code: "ERR_INVALID_ARGUMENT", detail: "Prompt text must contain marker.")
    }

    let budget = request.timeoutSeconds ?? 38.0
    let authWait = request.waitForAuthorizationSeconds ?? 25.0
    let mode = request.mode == "chat" ? "chat" : "task"
    let hasDirectory = (request.directory != nil && !(request.directory?.isEmpty ?? true))
    let allowForeground = request.allowForegroundFallback ?? true
    let (app, root, window) = try ensureGeminiReady(
        needsForeground: false,
        deadline: Date().timeIntervalSince1970 + budget + authWait,
        authWaitSeconds: authWait
    )
    let deadline = Date().timeIntervalSince1970 + budget

    return try withHelperLock {
        if let sheet = sheetDetail(nodes(window)) {
            throw HelperFailure(code: "ERR_GEMINI_DIALOG", detail: sheet)
        }

        // Capture current window title BEFORE switching or clicking newChat_button so the daemon
        // can save a displaced conversation's asynchronously generated final title!
        let previousWindowTitle = stringAttribute(window, kAXTitleAttribute)
        let continueMarkers = request.resolvedContinueMarkers
        let isFollowUp = (request.followUp ?? false) || !continueMarkers.isEmpty
        let wantNew = (request.newConversation ?? false) && !isFollowUp

        if !continueMarkers.isEmpty {
            let reopened = try reopenConversation(
                root: root,
                window: window,
                markers: continueMarkers,
                windowTitle: request.windowTitle,
                deadline: deadline
            )
            guard reopened else {
                throw HelperFailure(
                    code: "ERR_CONVERSATION_NOT_FOUND",
                    detail: "Previous conversation (\(continueMarkers.first ?? "")) is not visible in Gemini.app."
                )
            }
        } else if isFollowUp {
            if isBlankConversation(window: window, items: nodes(window)) {
                throw HelperFailure(
                    code: "ERR_CONVERSATION_NOT_FOUND",
                    detail: "Active Gemini.app window is blank; refusing to open a new conversation for an existing session."
                )
            }
        } else if wantNew || hasDirectory {
            try prepareFreshConversation(
                root: root,
                window: window,
                mode: mode,
                forceClickNew: wantNew || hasDirectory,
                deadline: deadline
            )
        } else if isBlankConversation(window: window, items: nodes(window)) {
            try selectComposerMode(window: window, mode: mode, deadline: deadline)
        }

        var selectedModelName: String? = nil
        if let requestedModel = request.model, !requestedModel.isEmpty, requestedModel != "default" {
            let chosen = try chooseOrVerifyModel(
                requestedModel,
                app: app,
                window: window,
                cycleAll: false,
                deadline: deadline
            )
            selectedModelName = chosen.selected
        }

        var directoryAttached = false
        if !isFollowUp, let dir = request.directory, !dir.isEmpty {
            try selectNativeFolder(dir, app: app, root: root, window: window, deadline: deadline)
            directoryAttached = true
            if let expectedModel = selectedModelName {
                let verify = try chooseOrVerifyModel(expectedModel, app: app, window: window, cycleAll: false, deadline: deadline)
                selectedModelName = verify.selected
            }
        }

        let currentItems = nodes(window)
        if let sheet = sheetDetail(currentItems) {
            throw HelperFailure(code: "ERR_GEMINI_DIALOG", detail: sheet)
        }
        guard findStopButton(in: currentItems) == nil else {
            throw HelperFailure(code: "ERR_COMPOSER_BUSY", detail: "Gemini is currently generating a response.")
        }

        // Piggyback zero-cost tail delta readback from the already-fetched `currentItems` BEFORE submitting
        let externalTurns = isFollowUp
            ? extractExternalTurns(items: currentItems, afterMarker: continueMarkers.first)
            : []

        let area = try findComposer(in: currentItems, mode: mode, followUp: isFollowUp)
        var inputMethod = "background_ax_value"
        let setStatus = AXUIElementSetAttributeValue(area, kAXValueAttribute as CFString, normalizedText as CFTypeRef)
        var readBack = stringAttribute(area, kAXValueAttribute)

        if setStatus != .success || readBack != normalizedText {
            guard allowForeground else {
                throw HelperFailure(
                    code: "ERR_BACKGROUND_INPUT_BLOCKED",
                    detail: "Gemini refused background AXValue write (AX error \(setStatus.rawValue))."
                )
            }
            try activateGemini(app, deadline: deadline)
            _ = AXUIElementSetAttributeValue(area, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            try postKey(app, 0, flags: .maskCommand, deadline: deadline)
            try pasteText(app, normalizedText, deadline: deadline)
            readBack = stringAttribute(area, kAXValueAttribute)
            inputMethod = "clipboard_paste_fallback"
            guard readBack == normalizedText else {
                throw HelperFailure(
                    code: "ERR_INPUT_WRITE_FAILED",
                    detail: "Gemini composer did not accept full prompt (wrote \(normalizedText.count), read \(readBack.count))."
                )
            }
        }

        var submitBtn: AXUIElement? = nil
        for attempt in 0..<6 {
            if attempt > 0 { sleepBriefly(0.1) }
            submitBtn = findSendButton(in: nodes(window))
            if submitBtn != nil { break }
        }
        guard let send = submitBtn else {
            throw HelperFailure(code: "ERR_SEND_BUTTON_MISSING", detail: "Gemini exposed no enabled send_button.")
        }

        // Write `armed` marker immediately before AXPress(send) (LckAndLove/gemini-desktop-bridge pattern)
        // so timeouts after submission still anchor the session's turn lineage!
        if let armedURL {
            try? Data("1\n".utf8).write(to: armedURL, options: .atomic)
        }
        try pressElement(send, deadline: deadline)

        return [
            "ok": true,
            "sent": true,
            "pid": Int(app.processIdentifier),
            "label": joinedLabels(send),
            "input_method": inputMethod,
            "model": selectedModelName as Any? ?? NSNull(),
            "directory_attached": directoryAttached,
            "previous_window_title": previousWindowTitle,
            "window_title": stringAttribute(window, kAXTitleAttribute),
            "marker_present": readBack.contains(marker),
            "external_turns": externalTurns
        ]
    }
}

func copyReplyMarkdownIfActive(_ copyBtn: AXUIElement, app: NSRunningApplication, allowCopy: Bool, deadline: TimeInterval) -> String? {
    guard allowCopy, app.isActive else { return nil }
    let board = NSPasteboard.general
    let saved = preserveClipboard()
    let prior = board.changeCount
    guard (try? pressElement(copyBtn, deadline: deadline)) != nil else { return nil }
    guard let change = try? waitFor("ERR_CLIPBOARD", "Wait copy", seconds: 1.2, deadline: deadline, {
        board.changeCount != prior ? board.changeCount : nil
    }) else {
        return nil
    }
    defer { restoreClipboard(saved, change: change) }
    return board.string(forType: .string)
}

func readTurn(_ request: HelperRequest) throws -> [String: Any] {
    guard let marker = request.marker, !marker.isEmpty else {
        throw HelperFailure(code: "ERR_INVALID_ARGUMENT", detail: "read-turn requires marker.")
    }
    try ensureAccessibilityTrusted(allowPrompt: false, waitSeconds: 0)
    guard let app = runningGemini(), !app.isTerminated else {
        return [
            "ok": true,
            "status": "attention_required",
            "code": "ERR_GEMINI_NOT_RUNNING",
            "detail": "Gemini for macOS is not running."
        ]
    }
    let root = applicationRoot(app)
    guard let window = mainWindow(root) else {
        return [
            "ok": true,
            "status": "attention_required",
            "code": "ERR_GEMINI_WINDOW_MISSING",
            "detail": "Gemini has no accessible window."
        ]
    }
    if isMinimized(window) || app.isHidden {
        return [
            "ok": true,
            "status": "attention_required",
            "code": "ERR_GEMINI_WINDOW_MINIMIZED",
            "detail": "Gemini is minimized or hidden."
        ]
    }

    let deadline = Date().timeIntervalSince1970 + (request.timeoutSeconds ?? 15.0)
    if !hasMarker(in: window, marker: marker), (request.reopenIfMissing ?? false) {
        var markers = [marker]
        for extra in request.resolvedContinueMarkers where !markers.contains(extra) {
            markers.append(extra)
        }
        _ = try? reopenConversation(
            root: root,
            window: window,
            markers: markers,
            windowTitle: request.windowTitle,
            deadline: deadline
        )
    }

    let items = nodes(window)
    let winTitle = stringAttribute(window, kAXTitleAttribute)

    if let sheet = sheetDetail(items) {
        let approval = findApprovalButton(in: items).button != nil
        if !approval {
            return [
                "ok": true,
                "status": "attention_required",
                "code": "ERR_GEMINI_DIALOG",
                "detail": sheet,
                "window_title": winTitle
            ]
        }
    }

    let toolbarNodes = items.first { role($0) == (kAXToolbarRole as String) }.map { nodes($0) } ?? []
    let failedBadge = findButton(toolbarNodes, failedBadgeNames)
    let completeBadge = findButton(toolbarNodes, ["已完成", "Completed", "Done"])
    let phaseLabel = toolbarNodes.compactMap {
        rawLabels($0).first { ["正在启动", "Starting", "正在运行", "Running"].contains($0) }
    }.first ?? "generating"

    let stopPresent = findStopButton(in: items) != nil
    let approvalPresent = findApprovalButton(in: items).button != nil
    let entries = buildIndexedEntries(from: items, extraMarker: marker)

    guard let anchorPos = entries.lastIndex(where: { $0.text.contains(marker) }) else {
        return [
            "ok": true,
            "status": (stopPresent || approvalPresent) ? "running" : "conversation_not_found",
            "running": stopPresent || approvalPresent,
            "phase": phaseLabel,
            "stop_present": stopPresent,
            "approval_present": approvalPresent,
            "completion_signaled": false,
            "window_title": winTitle
        ]
    }

    if let failedBadge {
        let failDetail = rawLabels(failedBadge).filter { !$0.isEmpty }.joined(separator: " ")
        return [
            "ok": true,
            "status": "task_failed",
            "running": false,
            "stop_present": false,
            "approval_present": false,
            "detail": failDetail.isEmpty ? "Gemini marked the task as failed." : failDetail,
            "window_title": winTitle
        ]
    }

    let promptRow = ancestorRow(entries[anchorPos].element)
    var replyParts: [String] = []
    var completionSignaled = completeBadge != nil
    var lastCopyButton: AXUIElement? = nil

    if anchorPos + 1 < entries.count {
        for entry in entries[(anchorPos + 1)...] {
            if entry.text.contains(marker) { continue }
            if entry.roleName == (kAXHeadingRole as String) ||
               (entry.roleName == (kAXButtonRole as String) && matches(turnButtonPattern, entry.text)) {
                break
            }
            if entry.roleName == (kAXButtonRole as String) {
                if entry.id == "copy-button" || matches(copyPattern, entry.text) {
                    let copyRow = ancestorRow(entry.element)
                    let isPromptCopy = (promptRow != nil && copyRow != nil && CFEqual(promptRow, copyRow))
                    if !isPromptCopy {
                        lastCopyButton = entry.element
                        completionSignaled = true
                    }
                } else if matches(completedBadgePattern, entry.text) {
                    completionSignaled = true
                }
                continue
            }
            if matches(completedBadgePattern, entry.text) {
                completionSignaled = true
                continue
            }
            if uiNoise.contains(entry.text) { continue }
            if replyParts.last != entry.text {
                replyParts.append(entry.text)
            }
        }
    }

    var reply = replyParts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)

    if !stopPresent && !approvalPresent && completionSignaled,
       let copyBtn = lastCopyButton,
       let md = copyReplyMarkdownIfActive(copyBtn, app: app, allowCopy: request.copyMarkdown ?? true, deadline: deadline),
       !md.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        reply = md.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    if reply.count > maxReplyChars {
        reply = String(reply.prefix(maxReplyChars))
    }

    if stopPresent || approvalPresent || reply.isEmpty {
        return [
            "ok": true,
            "status": "running",
            "running": true,
            "phase": phaseLabel,
            "stop_present": stopPresent,
            "approval_present": approvalPresent,
            "completion_signaled": completionSignaled,
            "partial_reply": reply,
            "window_title": winTitle
        ]
    }

    return [
        "ok": true,
        "status": completionSignaled ? "completed" : "settling",
        "running": !completionSignaled,
        "stop_present": false,
        "approval_present": false,
        "completion_signaled": completionSignaled,
        "reply": reply,
        "chars": reply.count,
        "window_title": winTitle
    ]
}

func stopTurn() throws -> [String: Any] {
    try ensureAccessibilityTrusted(allowPrompt: true, waitSeconds: 5.0)
    guard let app = runningGemini(), !app.isTerminated, let window = mainWindow(applicationRoot(app)) else {
        return ["ok": true, "stopped": false, "reason": "gemini_not_running"]
    }
    return try withHelperLock {
        let items = nodes(window)
        guard let stop = findStopButton(in: items) else {
            return ["ok": true, "stopped": false, "reason": "no_stop_button"]
        }
        let press = AXUIElementPerformAction(stop, kAXPressAction as CFString)
        guard press == .success else {
            throw HelperFailure(code: "ERR_AX_PRESS_FAILED", detail: "Stop AXPress failed (AX error \(press.rawValue)).")
        }
        return ["ok": true, "stopped": true]
    }
}

func health(promptIfUntrusted: Bool = false) -> [String: Any] {
    var prompted = false
    if promptIfUntrusted && !AXIsProcessTrusted() {
        prompted = triggerAccessibilityPromptAndSettings(force: true)
    }
    let trusted = AXIsProcessTrusted()
    let keyboardEvents = CGPreflightPostEventAccess()
    let status = trusted ? "ready" : "accessibility_required"
    guard let app = runningGemini(), !app.isTerminated else {
        return [
            "ok": true,
            "status": status,
            "prompted": prompted,
            "accessibility": trusted,
            "keyboard_events": keyboardEvents,
            "gemini_running": false,
            "app_version": "",
            "app_build": "",
            "window_present": false,
            "minimized": false,
            "hidden": false,
            "on_screen_windows": 0,
            "bundle_id": geminiBundleID
        ]
    }
    let root = applicationRoot(app)
    let window = mainWindow(root)
    let versions = bundleVersions(for: app)
    return [
        "ok": true,
        "status": status,
        "prompted": prompted,
        "accessibility": trusted,
        "keyboard_events": keyboardEvents,
        "gemini_running": true,
        "pid": Int(app.processIdentifier),
        "app_version": versions.shortVersion,
        "app_build": versions.buildVersion,
        "window_present": window != nil,
        "window_title": window.map { stringAttribute($0, kAXTitleAttribute) } ?? "",
        "minimized": window.map(isMinimized) ?? false,
        "hidden": app.isHidden,
        "on_screen_windows": onScreenWindowCount(pid: app.processIdentifier),
        "bundle_id": geminiBundleID
    ]
}

// Parse `--request <file.json>` (LaunchServices bundle execution) or stdin JSON
let args = CommandLine.arguments
if args.contains("--prompt-accessibility") {
    writeResponse(health(promptIfUntrusted: true), responseURL: nil)
}

var requestData: Data? = nil
var responseURL: URL? = nil
var armedURL: URL? = nil

if let reqIdx = args.firstIndex(of: "--request"), reqIdx + 1 < args.count {
    let reqURL = URL(fileURLWithPath: args[reqIdx + 1])
    let callDir = reqURL.deletingLastPathComponent()
    responseURL = callDir.appendingPathComponent("response.json")
    armedURL = callDir.appendingPathComponent("armed")
    requestData = try? Data(contentsOf: reqURL)
} else if args.count == 1 {
    let stdinData = FileHandle.standardInput.readDataToEndOfFile()
    if !stdinData.isEmpty {
        requestData = stdinData
    } else {
        writeResponse(health(promptIfUntrusted: true), responseURL: nil)
    }
}

guard let data = requestData,
      let request = try? JSONDecoder().decode(HelperRequest.self, from: data) else {
    writeResponse([
        "ok": false,
        "code": "ERR_INVALID_REQUEST",
        "status": "ERR_INVALID_REQUEST",
        "detail": "Provide --request <file.json>, JSON on stdin, or --prompt-accessibility."
    ], responseURL: responseURL)
}

do {
    let result: [String: Any]
    switch request.command {
    case "health":
        result = health()
    case "prompt-accessibility":
        result = health(promptIfUntrusted: true)
    case "approve-once":
        result = try approveOnce()
    case "list-models":
        result = try listModelsCommand(request)
    case "read-quota":
        result = try readUsageQuota(budgetSeconds: request.timeoutSeconds ?? 28.0)
    case "send-prompt":
        result = try sendPrompt(request, armedURL: armedURL)
    case "list-sessions":
        result = try listSessionsCommand(request)
    case "pull-session":
        result = try pullSessionCommand(request)
    case "sync-session":
        result = try syncSession(request)
    case "read-turn":
        result = try readTurn(request)
    case "stop-turn":
        result = try stopTurn()
    default:
        throw HelperFailure(code: "ERR_UNKNOWN_COMMAND", detail: "Unknown command: \(request.command)")
    }
    writeResponse(result, responseURL: responseURL)
} catch let failure as HelperFailure {
    let mayHaveSubmitted = armedURL.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
    writeResponse([
        "ok": false,
        "code": failure.code,
        "status": failure.code,
        "detail": failure.detail,
        "may_have_submitted": mayHaveSubmitted
    ], responseURL: responseURL)
} catch {
    let mayHaveSubmitted = armedURL.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
    writeResponse([
        "ok": false,
        "code": "ERR_HELPER",
        "status": "ERR_HELPER",
        "detail": String(describing: error),
        "may_have_submitted": mayHaveSubmitted
    ], responseURL: responseURL)
}
