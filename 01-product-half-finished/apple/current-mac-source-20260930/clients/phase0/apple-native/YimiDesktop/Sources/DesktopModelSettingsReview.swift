import SwiftUI

struct DesktopModelSettingsReviewView: View {
    @ObservedObject var model: AssistantModelSettingsModel
    let review: ModelSettingsReview

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Text("确认更改").font(.title2)
            Text(review.summary).font(.headline)
            ScrollView { ModelSettingsReviewDetails(review: review) }.frame(maxHeight: 260)
            if let error = model.error { Text(error).foregroundStyle(Yimi.danger).textSelection(.enabled) }
            HStack {
                Button("取消") { model.discardReview() }.keyboardShortcut(.cancelAction).disabled(model.busy)
                    .accessibilityIdentifier("modelSettings.review.cancel")
                Spacer()
                if model.busy { ProgressView().controlSize(.small) }
                Button("用 Touch ID 确认") { Task { await model.confirm(review) } }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("modelSettings.review.confirm")
                    .disabled(!model.canWrite || model.busy)
            }
        }.padding(24).frame(width: 480).tint(Yimi.klein).foregroundStyle(Yimi.ink).background(Yimi.paper)
            .interactiveDismissDisabled(model.busy)
    }
}
