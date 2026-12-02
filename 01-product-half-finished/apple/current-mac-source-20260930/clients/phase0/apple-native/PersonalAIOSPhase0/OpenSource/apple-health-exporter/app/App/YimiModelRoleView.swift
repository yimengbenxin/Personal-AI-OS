import SwiftUI

struct YimiModelRoleView: View {
    @ObservedObject var model: AssistantModelSettingsModel
    let role: ModelSettingsRole
    let configureProvider: (ModelSettingsProvider) -> Void
    var body: some View {
        Form {
            ModelSettingsRoutePicker(model: model, role: role, configureProvider: configureProvider)
        }.navigationTitle(role.displayName).tint(Yimi.klein)
    }
}
