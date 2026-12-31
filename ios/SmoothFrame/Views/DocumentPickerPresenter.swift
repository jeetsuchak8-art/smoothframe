import UIKit
import UniformTypeIdentifiers

/// Presents UIDocumentPickerViewController directly on the topmost UIViewController,
/// avoiding SwiftUI's dual-.fileImporter presentation and callback-drop bugs.
final class DocumentPickerPresenter: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private static var active: DocumentPickerPresenter?

    private let onPick: ([URL]) -> Void
    private let onCancel: () -> Void

    private init(onPick: @escaping ([URL]) -> Void, onCancel: @escaping () -> Void) {
        self.onPick = onPick
        self.onCancel = onCancel
    }

    static func present(
        contentTypes: [UTType],
        allowsMultipleSelection: Bool,
        onPick: @escaping ([URL]) -> Void,
        onCancel: @escaping () -> Void = {}
    ) {
        DispatchQueue.main.async {
            guard let presenter = topViewController() else {
                onCancel()
                return
            }

            let delegate = DocumentPickerPresenter(onPick: onPick, onCancel: onCancel)
            active = delegate

            let picker = UIDocumentPickerViewController(forOpeningContentTypes: contentTypes, asCopy: false)
            picker.delegate = delegate
            picker.allowsMultipleSelection = allowsMultipleSelection
            picker.shouldShowFileExtensions = true
            picker.modalPresentationStyle = .formSheet
            picker.presentationController?.delegate = delegate

            presenter.present(picker, animated: true)
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        let pick = onPick
        Self.active = nil
        pick(urls)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        let cancel = onCancel
        Self.active = nil
        cancel()
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        let cancel = onCancel
        Self.active = nil
        cancel()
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
