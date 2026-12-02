import AppKit
import SwiftUI

/// The same display component as the phone; width only changes how many items are visible.
struct DesktopActivityCard: View {
    let activity: ActivityPresentation
    let collapsed: Bool
    var windowVisible = true
    @State private var visible = false
    @Environment(\.scenePhase) private var scenePhase
    var body: some View {
        ViewThatFits(in: .horizontal) {
            YimiActivityCard(activity: activity, collapsed: collapsed, wide: true, clockActive: visible && windowVisible && scenePhase != .background).frame(width: 560)
            YimiActivityCard(activity: activity, collapsed: collapsed, clockActive: visible && windowVisible && scenePhase != .background)
        }.frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: Bool.self) { geometry in
                let frame = geometry.frame(in: .scrollView(axis: .vertical))
                let bounds = geometry.bounds(of: .scrollView(axis: .vertical)) ?? .zero
                return frame.intersects(CGRect(origin: .zero, size: bounds.size))
            } action: { visible = $0 }
            .onDisappear { visible = false }
    }
}

struct DesktopActivityWindowVisibility: NSViewRepresentable {
    @Binding var visible: Bool
    func makeNSView(context: Context) -> Observer {
        let view = Observer()
        view.changed = { value in if visible != value { visible = value } }
        return view
    }
    func updateNSView(_ view: Observer, context: Context) {}

    final class Observer: NSView {
        var changed: (Bool) -> Void = { _ in }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            NotificationCenter.default.removeObserver(self, name: NSWindow.didChangeOcclusionStateNotification, object: nil)
            if let window {
                NotificationCenter.default.addObserver(self, selector: #selector(report), name: NSWindow.didChangeOcclusionStateNotification, object: window)
            }
            report()
        }
        @objc private func report() {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.changed(self.window?.occlusionState.contains(.visible) == true)
            }
        }
    }
}
