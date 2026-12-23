import AppKit
import SwiftUI
import DesktopKit

struct DesktopChatView: View {
    @ObservedObject var model: DesktopAppModel
    @Environment(\.openWindow) private var openWindow
    @Environment(\.desktopRendering) private var rendering
    @State private var dropTargeted = false
    @State private var expandedCalls: Set<String> = []
    @State private var scroll = YimiChatScrollState()
    @State private var viewportHeight: CGFloat = 0
    @State private var listMetrics = YimiChatScrollState.Metrics(top: 0, bottom: 0, viewport: 0)
    @State private var windowVisible = false
    @AppStorage("desktop.chatTextSize") private var chatTextSize = 14.0
    var body: some View {
        VStack(spacing: 0) {
            if model.connectionLabel == "这台电脑已解除配对" {
                VStack(spacing: 18) {
                    Image(systemName: "desktopcomputer.trianglebadge.exclamationmark").font(.system(size: 42)).foregroundStyle(Yimi.ink2)
                    Text("这台电脑已解除配对").font(.title2).fontWeight(.semibold)
                    Text("这台 Mac 上的对话副本已清除；活动记录、文件和文件夹设置仍保留。").foregroundStyle(Yimi.ink2).multilineTextAlignment(.center)
                    Button("重新添加这台电脑") { openWindow(id: "pairing") }.buttonStyle(.borderedProminent)
                }.padding(28).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
            if model.pause.paused || (!model.connected && !model.connectionLabel.isEmpty) {
                HStack {
                    Label(model.pause.paused ? "已暂停操作电脑 · 聊天照常" : model.connectionLabel,
                          systemImage: model.pause.paused ? "pause.circle" : "wifi.slash")
                    Spacer()
                    if model.pause.paused { Button("继续") { Task { await model.togglePause() } } }
                    else if !model.connected { Button("重新连接") { Task { await model.connect() } } }
                }.padding(12).background(Yimi.surface)
            }
            DesktopVoiceConfirmationCards(model: model)
            if let sharing = model.screenSharing {
                DesktopScreenSharingControls(sharing: sharing).padding(12).background(Yimi.surface)
            }
            HStack {
                Text(model.toolLockReason ?? (model.pause.paused ? "电脑操作 · 已暂停" : model.inFlight > 0 ? "电脑操作 · 进行中 · 可手动暂停" : "电脑操作 · 可手动暂停"))
                    .font(.caption).foregroundStyle(Yimi.ink2)
                    .accessibilityIdentifier("mac.operations.status")
                Spacer()
                Button(model.pause.paused ? "继续电脑操作" : "暂停电脑操作") { Task { await model.togglePause() } }
                    .accessibilityIdentifier("mac.operations.pause")
            }.padding(12)
            ForEach(model.errands) { errand in
                DesktopErrandStrip(errand: errand) { Task { await model.cancelErrand(errand.id) } }
            }
            ScrollViewReader { reader in
                let entries = model.chatEntries
                let viewport = viewportHeight
                DesktopContentScroll(spacing: 14, padding: EdgeInsets(top: 20, leading: 20, bottom: 20, trailing: 20)) {
                    VStack(alignment: .leading, spacing: 14) {
                        Button("查看更早的对话") { Task { await model.loadOlder() } }
                            .font(.caption).buttonStyle(.plain).foregroundStyle(Yimi.ink2)
                            .disabled(!model.canLoadOlder)
                        if entries.isEmpty {
                            Image("YimLockup").resizable().scaledToFit().frame(width: 180, height: 60)
                                .frame(maxWidth: .infinity).padding(.vertical, 40).accessibilityLabel("依米")
                        }
                        ForEach(entries) { entry in
                            switch entry {
                            case .message(let item):
                                DesktopMessageRow(item: item, textSize: chatTextSize, replyFinal: item.isFinalReply(consumer: model.central), retry: model.canRetry(item) ? { Task { await model.retry(item) } } : nil)
                                    .disabled(model.sending).id(entry.id)
                                    .onAppear { if !rendering { Task { await model.shown(item) } } }
                                    .onChange(of: item.text) { _, _ in if !rendering { Task { await model.shown(item) } } }
                            case .call(let section):
                                VStack(spacing: 0) {
                                    if !section.isFooterOnly {
                                        YimiCallSectionHeader(section: section, localDevice: "mac",
                                            live: model.call.isActive && model.call.id == section.callID && !section.continues && section.end == nil,
                                            start: model.timeline.first { $0.kind == .call && $0.callID == section.callID }?.date)
                                    }
                                    YimiCallSectionBody(section: section, expanded: Binding(
                                        get: { expandedCalls.contains(section.id) }, set: { value in
                                            if value { expandedCalls.insert(section.id) } else { expandedCalls.remove(section.id) }
                                        })) { Text($0.text).font(.system(size: chatTextSize)) }
                                }.id(entry.id)
                                    .onAppear { if !rendering { Task { for line in section.displayedLines(expanded: expandedCalls.contains(section.id)) { await model.shown(line) } } } }
                                    .onChange(of: section.lines) { _, _ in
                                        if !rendering { Task { for line in section.displayedLines(expanded: expandedCalls.contains(section.id)) { await model.shown(line) } } }
                                    }
                                    .onChange(of: expandedCalls.contains(section.id)) { _, _ in
                                        if !rendering { Task { for line in section.displayedLines(expanded: expandedCalls.contains(section.id)) { await model.shown(line) } } }
                                    }
                            case .activity(let activity, let collapsed):
                                DesktopActivityCard(activity: activity, collapsed: collapsed, windowVisible: windowVisible).id(entry.id)
                            case .file(let entry):
                                if let file = entry.reveal { DesktopFileResultCard(url: file) }
                            }
                        }
                        ForEach(model.payment.cards) { DesktopPaymentCard(payment: model.payment, card: $0) }
                        ForEach(model.externalCheckouts) { YimiExternalCheckoutCard(card: $0).frame(maxWidth: 420) }
                        ForEach(model.confirmations) { DesktopConfirmationCard(confirmation: $0) }
                        Color.clear.frame(height: 1).id("chat.bottom")
                    }
                    .onGeometryChange(for: YimiChatScrollState.Metrics.self) { content in
                        let frame = content.frame(in: .named("chat.viewport"))
                        return .init(top: frame.minY, bottom: frame.maxY, viewport: viewport)
                    } action: { metrics in
                        // This eager list moves at a constant size and viewport only when the owner scrolls it (a scroll
                        // to the bottom lands there): that move is the owner's gesture on this list.
                        let scrolled = abs(metrics.height - listMetrics.height) <= 1 && metrics.viewport == listMetrics.viewport
                        _ = scroll.update(metrics)
                        if scrolled { scroll.beginInteraction(); scroll.endInteraction() }
                        listMetrics = metrics
                    }
                }
                .coordinateSpace(.named("chat.viewport"))
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { viewportHeight = $0 }
                // Rows, streaming text, cards, confirmations and a banner under the list all change these two sizes: a list
                // that was at the bottom stays there, one the owner is reading does not move. A line sent from here always
                // shows.
                .onChange(of: listMetrics.height) { _, _ in followLatest(reader) }
                .onChange(of: viewportHeight) { _, _ in followLatest(reader) }
                .onChange(of: entries.last?.id) { _, _ in
                    if case .message(let item)? = entries.last, item.kind == .me, item.seq == nil {
                        scroll.showLatest(); reader.scrollTo("chat.bottom", anchor: .bottom)
                    }
                }
            }.background(Yimi.paper)
            if let error = model.error { Text(error).foregroundStyle(Yimi.danger).padding(8).textSelection(.enabled) }
            DesktopComposerView(model: model, composer: model.composer)
            }
        }
        .background(Yimi.ground).background(DesktopActivityWindowVisibility(visible: $windowVisible).allowsHitTesting(false)).foregroundStyle(Yimi.ink).tint(Yimi.klein)
        .frame(minWidth: 360, minHeight: 480)
        .navigationTitle("依米")
        .toolbar {
            ToolbarItem(placement: .principal) {
                DesktopIdentityHeader(model: model, showsConnection: false)
            }
            ToolbarItem {
                Button { openWindow(id: "call") } label: { Label("通话", systemImage: "phone") }
                    .accessibilityIdentifier("mac.call.open")
            }
            ToolbarItem { Button { openWindow(id: "activity") } label: { Label("活动", systemImage: "clock.arrow.circlepath") } }
        }
        .overlay(alignment: .top) { if dropTargeted { Text("松开，把文件交给依米").padding(12).background(Yimi.tint, in: Capsule()).padding() } }
        .onDrop(of: [.fileURL, .pdf, .image, .rtf, .html], isTargeted: $dropTargeted) { providers in
            guard model.connectionLabel != "这台电脑已解除配对" else { return false }
            return model.composer.receive(providers: providers)
        }
    }
}

extension DesktopChatView {
    fileprivate func followLatest(_ reader: ScrollViewProxy) {
        if scroll.pinned { reader.scrollTo("chat.bottom", anchor: .bottom) }
    }
}

struct DesktopMessageRow: View {
    let item: YimiItem
    var textSize: Double = 14
    var replyFinal = false
    var retry: (() -> Void)? = nil
    var body: some View {
        let content = item.replyContent
        HStack(alignment: .top) {
            if item.kind == .me { Spacer(minLength: 70) }
            VStack(alignment: .leading, spacing: 8) {
                if !content.text.isEmpty {
                    Text(content.text).font(.system(size: textSize)).textSelection(.enabled)
                        .accessibilityIdentifier("yimi.message.\(item.kind.rawValue)#\(item.processedEventID ?? "unknown")#\(item.id)#\(replyFinal ? "final" : "partial")")
                }
                if let qr = content.qr {
                    Image(decorative: qr, scale: 1)
                        .interpolation(.none)
                        .resizable()
                        .scaledToFit()
                        .frame(width: 220, height: 220)
                        .padding(10)
                        .background(.white, in: RoundedRectangle(cornerRadius: 10))
                        .accessibilityLabel("依米发来的二维码")
                        .accessibilityIdentifier("desktop.message.qr")
                }
                ForEach(Array((item.attachments ?? []).enumerated()), id: \.offset) { _, file in
                    Label(file.name, systemImage: "doc").font(.callout).padding(7)
                        .background(.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
                }
                HStack {
                    Text(item.date, style: .time)
                    if let note = item.sourceNote(localDevice: "mac") { Label(note.text, systemImage: note.icon) }
                    if let status = item.deliveryStatus {
                        Text(status).accessibilityIdentifier(item.isQueued ? "desktop.message.queued" : "desktop.message.delivery")
                    }
                }.font(.caption2).foregroundStyle(item.kind == .me ? Yimi.ground : Yimi.ink2)
                if let retry {
                    Button(item.delivery == .unconfirmed ? "重发这段文字（如已送达会重复）" : item.via == "ptt" ? "重发这段文字" : "重试发送", action: retry)
                        .buttonStyle(.bordered).font(.caption)
                        .accessibilityIdentifier("desktop.message.retry")
                }
            }
            .padding(12).foregroundStyle(item.kind == .me ? Yimi.ground : Yimi.ink)
            .background(item.kind == .me ? Yimi.klein : Yimi.surface, in: DesktopBubbleShape(mine: item.kind == .me))
            .frame(maxWidth: 420, alignment: item.kind == .me ? .trailing : .leading)
            if item.kind != .me { Spacer(minLength: 70) }
        }
    }
}

struct DesktopErrandStrip: View {
    let errand: CentralErrand
    var stop: () -> Void
    private func display(at now: Date) -> YimiErrandDisplay {
        YimiErrandDisplay(app: errand.app, state: errand.state, step: errand.step, startedAt: errand.startedAt, now: now)
    }
    var body: some View {
        HStack(spacing: 12) {
            ProgressRing(progress: nil).scaleEffect(0.7).frame(width: 32, height: 32)
            VStack(alignment: .leading, spacing: 6) {
                Text(errand.title).fontWeight(.medium)
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text(display(at: context.date).detail).font(.caption.monospacedDigit()).foregroundStyle(Yimi.ink2)
                }
            }
            Spacer()
            if display(at: .now).stopping {
                Text("正在停下").font(.caption).foregroundStyle(Yimi.ink3)
            } else {
                Button("停下", role: .destructive, action: stop).buttonStyle(.plain).foregroundStyle(Yimi.danger)
            }
        }.padding(14).background(Yimi.surface)
    }
}

struct DesktopBubbleShape: Shape {
    let mine: Bool
    func path(in rect: CGRect) -> Path {
        UnevenRoundedRectangle(topLeadingRadius: 20, bottomLeadingRadius: mine ? 20 : 6,
                               bottomTrailingRadius: mine ? 6 : 20, topTrailingRadius: 20, style: .continuous).path(in: rect)
    }
}

struct DesktopFileResultCard: View {
    let url: URL
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "doc.fill").font(.title2).foregroundStyle(Yimi.klein)
            VStack(alignment: .leading, spacing: 5) {
                Text(url.lastPathComponent).fontWeight(.medium)
                Text("已保存 · " + url.deletingLastPathComponent().path).font(.caption).foregroundStyle(Yimi.ink2).lineLimit(1)
                Button("在访达中显示") { NSWorkspace.shared.activateFileViewerSelecting([url]) }.font(.callout)
            }
            Spacer(minLength: 0)
            Image(systemName: "arrow.down.doc").foregroundStyle(Yimi.ink3).accessibilityHidden(true)
        }.padding(14).frame(maxWidth: 420, alignment: .leading)
            .background(Yimi.surface, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Yimi.hair))
            .onDrag { NSItemProvider(object: url as NSURL) }
            .accessibilityHint("可以把文件拖到访达")
    }
}
