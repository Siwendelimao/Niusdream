// macOS 14+ native services. No credentials in argv or logs.
import Foundation
import Security
import AppKit
import ScreenCaptureKit
import ImageIO
import UniformTypeIdentifiers

struct NativeFailure: Error, CustomStringConvertible {
    let description: String
    init(_ text: String) { description = text }
}
let service = "com.niusdream.local-secrets.v1"
let account = "master"
func readKey(create: Bool) throws -> Data {
    let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service, kSecAttrAccount as String: account,
        kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecSuccess {
        guard let data = result as? Data, data.count == 32 else { throw NativeFailure("Invalid Keychain master key; refusing to overwrite") }
        return data
    }
    guard status == errSecItemNotFound else { throw NativeFailure("Keychain access denied or locked (OSStatus \(status)); unlock login keychain and allow NiusDream") }
    guard create else { throw NativeFailure("Keychain master key missing; import password-protected export or re-enter API key") }
    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw NativeFailure("Secure random failed") }
    let data = Data(bytes)
    let item: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service, kSecAttrAccount as String: account,
        kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlocked, kSecValueData as String: data]
    let added = SecItemAdd(item as CFDictionary, nil)
    if added == errSecDuplicateItem { return try readKey(create: false) }
    guard added == errSecSuccess else { throw NativeFailure("Keychain creation failed (OSStatus \(added))") }
    return data
}
// Window filter construction touches WindowServer (SkyLight) synchronously.
// Keep it on the main actor, not the executor that resumes the shareable-content query.
@MainActor
func captureWindow(_ candidates: [SCWindow], title: String) async throws -> CGImage {
    let windows = candidates.filter { $0.windowLayer == 0 && $0.frame.width > 1 && $0.frame.height > 1 }
    let window: SCWindow
    if title.isEmpty {
        // CoreGraphics returns on-screen windows front-to-back. Take the frontmost
        // normal window of the active app, then match its ID in ScreenCaptureKit.
        guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
              let ordered = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
              let front = ordered.first(where: {
                  ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid &&
                  ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
              }),
              let id = (front[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
              let match = windows.first(where: { $0.windowID == id && $0.isOnScreen }) else {
            throw NativeFailure("The current front window is not available for capture")
        }
        window = match
    } else {
        let matches = windows.filter {
            ($0.title ?? "").localizedCaseInsensitiveContains(title) ||
            ($0.owningApplication?.applicationName ?? "").localizedCaseInsensitiveContains(title)
        }
        guard matches.count == 1, let match = matches.first else {
            let names = (matches.isEmpty ? windows : matches).map {
                ($0.owningApplication?.applicationName ?? "") + " — " + ($0.title ?? "")
            }.joined(separator: "\n")
            let reason = matches.isEmpty ? "No matching window" : "Multiple matching windows; use a more specific title"
            throw NativeFailure("\(reason): \(title). Available:\n\(names)")
        }
        window = match
    }
    let config = SCStreamConfiguration()
    config.width = max(1, Int(window.frame.width)); config.height = max(1, Int(window.frame.height))
    config.showsCursor = false
    let filter = SCContentFilter(desktopIndependentWindow: window)
    return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
}

func capture(_ target: String, _ title: String) async throws -> CGImage {
    guard CGPreflightScreenCaptureAccess() else {
        _ = CGRequestScreenCaptureAccess()
        throw NativeFailure("Screen Recording permission required: System Settings > Privacy & Security > Screen Recording. Allow NiusDream (Terminal for dev), then restart")
    }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    if target == "window" {
        return try await captureWindow(content.windows, title: title)
    }
    guard target == "screen", !content.displays.isEmpty else { throw NativeFailure("Invalid target or no displays") }
    let bounds = content.displays.map { CGDisplayBounds($0.displayID) }.reduce(CGRect.null) { $0.union($1) }
    guard let ctx = CGContext(data: nil, width: max(1, Int(bounds.width)), height: max(1, Int(bounds.height)), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { throw NativeFailure("Cannot create desktop image") }
    for display in content.displays {
        let config = SCStreamConfiguration()
        let rect = CGDisplayBounds(display.displayID)
        config.width = max(1, Int(rect.width)); config.height = max(1, Int(rect.height)); config.showsCursor = false
        let image = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: display, excludingWindows: []), configuration: config)
        ctx.draw(image, in: CGRect(x: rect.minX - bounds.minX, y: bounds.maxY - rect.maxY, width: rect.width, height: rect.height))
    }
    guard let image = ctx.makeImage() else { throw NativeFailure("Empty desktop image") }
    return image
}
func png(_ image: CGImage) throws -> Data {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { throw NativeFailure("PNG encoder unavailable") }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { throw NativeFailure("PNG encoding failed") }
    return data as Data
}
@main struct NativeServices {
    static func main() async {
        do {
            guard let op = CommandLine.arguments.dropFirst().first else { throw NativeFailure("Missing operation") }
            switch op {
            case "key-read", "key-create": print(try readKey(create: op == "key-create").base64EncodedString())
            case "process-start":
                guard CommandLine.arguments.count == 3, let pid = Int32(CommandLine.arguments[2]), pid > 0 else { throw NativeFailure("Invalid pid") }
                var seconds: UInt64 = 0, microseconds: UInt64 = 0
                let status = nis_process_start(pid, &seconds, &microseconds)
                guard status >= 0 else { throw NativeFailure("Cannot verify process identity") }
                print(status == 0 ? "" : "mac:\(seconds):\(microseconds)")
            case "capture":
                let input = FileHandle.standardInput.readDataToEndOfFile()
                guard let req = try JSONSerialization.jsonObject(with: input) as? [String: String] else { throw NativeFailure("Invalid capture request") }
                let image = try await capture(req["target"] ?? "screen", req["windowTitle"] ?? "")
                print(try png(image).base64EncodedString())
            default: throw NativeFailure("Unknown operation")
            }
        } catch {
            FileHandle.standardError.write(Data((String(describing: error) + "\n").utf8)); exit(1)
        }
    }
}
