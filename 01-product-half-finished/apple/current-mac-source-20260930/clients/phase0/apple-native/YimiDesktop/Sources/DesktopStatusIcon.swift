import AppKit
import Combine
import SwiftUI

@MainActor private final class DesktopStatusLabels: ObservableObject {
    struct Value: Equatable { let compact: String; let accessibility: String }
    @Published private(set) var value: Value
    private var observation: AnyCancellable?

    init(model: DesktopAppModel) {
        func labels(_ model: DesktopAppModel) -> Value {
            Value(compact: model.voiceStatus.compactTitle, accessibility: model.voiceStatusTitle)
        }
        value = labels(model)
        observation = model.objectWillChange.receive(on: DispatchQueue.main)
            .compactMap { [weak model] _ in model.map(labels) }
            .removeDuplicates()
            .sink { [weak self] next in if self?.value != next { self?.value = next } }
    }
}

struct DesktopStatusIcon: View {
    @StateObject private var labels: DesktopStatusLabels
    init(model: DesktopAppModel) { _labels = StateObject(wrappedValue: DesktopStatusLabels(model: model)) }
    var body: some View {
        HStack(spacing: 4) {
            Image(nsImage: Self.symbol)
            Text("依米 · " + labels.value.compact)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("依米 · " + labels.value.accessibility)
        .accessibilityIdentifier("desktop.voice.menu-bar")
    }
    static let symbol: NSImage = {
        let image = NSImage(size: NSSize(width: 16, height: 16), flipped: false) { _ in
            NSImage(named: "YimMenuBar")!.draw(in: NSRect(x: 0, y: 0, width: 16, height: 16))
            return true
        }
        image.isTemplate = true; return image
    }()
}
