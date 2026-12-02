import SwiftUI

struct YimiModelSettingsConfirmationSheet: View {
    @ObservedObject var model: AssistantModelSettingsModel

    var body: some View {
        NavigationStack {
            List {
                if let review = model.review {
                    Section { Text(review.summary).font(.headline) }
                    Section { ModelSettingsReviewDetails(review: review) }
                    if let error = model.error { Section { Text(error).foregroundStyle(Yimi.danger) } }
                    Section {
                        Button { Task { await model.confirm(review) } } label: {
                            Label(model.busy ? "正在确认" : "用 Face ID 确认更改", systemImage: "faceid")
                                .frame(maxWidth: .infinity, minHeight: 44)
                        }.disabled(model.busy || !model.canWrite)
                            .accessibilityIdentifier("modelSettings.review.confirm")
                    }
                }
            }
            .navigationTitle("确认更改").navigationBarTitleDisplayMode(.inline)
            .tint(Yimi.klein).scrollContentBackground(.hidden).background(Yimi.ground)
            .toolbar { ToolbarItem(placement: .cancellationAction) {
                Button("取消") { model.discardReview() }.disabled(model.busy)
                    .accessibilityIdentifier("modelSettings.review.cancel")
            } }
        }.interactiveDismissDisabled(model.busy)
    }
}
