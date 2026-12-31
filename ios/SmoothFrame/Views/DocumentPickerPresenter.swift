import UIKit
import UniformTypeIdentifiers

/// Presents UIDocumentPickerViewController directly on the topmost UIViewController.
/// Supports both copy-into-sandbox (`asCopy: true`, most reliable with FlareStore / File Providers)
/// and in-place access (`asCopy: false`, zero-copy for large local MKVs), with diagnostic callbacks.
final class DocumentPickerPresenter: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private static var active: DocumentPickerPresenter?

    private let asCopy: Bool
    private let onPick: ([URL]) -> Void
    private let onEvent: (String) -> Void
    private var didFinishPick = false

    private init(asCopy: Bool, onPick: @escaping ([URL]) -> Void, onEvent: @escaping (String) -> Void) {
        self.asCopy = asCopy
        self.onPick = onPick
        self.onEvent = onEvent
    }

    static func present(
        contentTypes: [UTType] = [.item],
        allowsMultipleSelection: Bool = false,
        asCopy: Bool = true,
        onPick: @escaping ([URL]) -> Void,
        onEvent: @escaping (String) -> Void = { _ in }
    ) {
        DispatchQueue.main.async {
            guard let presenter = topViewController() else {
                onEvent("Error: No active view controller to present Files picker.")
                return
            }

            let delegate = DocumentPickerPresenter(asCopy: asCopy, onPick: onPick, onEvent: onEvent)
            active = delegate

            let picker = UIDocumentPickerViewController(forOpeningContentTypes: contentTypes, asCopy: asCopy)
            picker.delegate = delegate
            picker.allowsMultipleSelection = allowsMultipleSelection
            picker.shouldShowFileExtensions = true
            picker.presentationController?.delegate = delegate

            if let pop = picker.popoverPresentationController {
                pop.sourceView = presenter.view
                pop.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
                pop.permittedArrowDirections = []
            }

            onEvent("Picker opened (\(asCopy ? "copy" : "in-place"))")
            presenter.present(picker, animated: true)
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        didFinishPick = true
        let pick = onPick
        let report = onEvent
        let copyMode = asCopy
        Self.active = nil

        guard !urls.isEmpty else {
            report("Picker returned 0 files.")
            return
        }

        if copyMode {
            // Apple docs require moving/copying `asCopy: true` URLs out of tmp before returning
            let imported = urls.compactMap { Self.persistImportedCopy(from: $0, onEvent: report) }
            guard !imported.isEmpty else {
                report("Picker copied file, but saving into app cache failed.")
                return
            }
            report("Imported \(imported.map(\.lastPathComponent).joined(separator: ", "))")
            pick(imported)
        } else {
            report("Selected \(urls.map(\.lastPathComponent).joined(separator: ", "))")
            pick(urls)
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        let report = onEvent
        Self.active = nil
        if !didFinishPick {
            report("Picker cancelled")
        }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        let report = onEvent
        Self.active = nil
        if !didFinishPick {
            report("Picker dismissed")
        }
    }

    private static func persistImportedCopy(from src: URL, onEvent: (String) -> Void) -> URL? {
        let fm = FileManager.default
        guard let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            return src
        }
        let dir = caches.appendingPathComponent("SmoothFrameImported", isDirectory: true)
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            let name = src.lastPathComponent.isEmpty ? "video-\(Int(Date().timeIntervalSince1970)).mkv" : src.lastPathComponent
            let dest = dir.appendingPathComponent(name)
            try? fm.removeItem(at: dest)
            do {
                try fm.moveItem(at: src, to: dest)
            } catch {
                try fm.copyItem(at: src, to: dest)
            }
            return dest
        } catch {
            onEvent("Cache save error: \(error.localizedDescription)")
            return fm.isReadableFile(atPath: src.path) ? src : nil
        }
    }

    private static func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
        let keyWindow = scenes
            .first(where: { $0.activationState == .foregroundActive })?
            .windows.first(where: { $0.isKeyWindow })
            ?? scenes.flatMap(\.windows).first(where: { $0.isKeyWindow })
            ?? scenes.flatMap(\.windows).first

        var top = keyWindow?.rootViewController
        while let presented = top?.presentedViewController {
            top = presented
        }
        return top
    }
}
