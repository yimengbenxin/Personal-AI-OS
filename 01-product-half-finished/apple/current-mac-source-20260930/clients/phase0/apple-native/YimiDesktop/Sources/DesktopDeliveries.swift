import Foundation

extension DesktopAppModel {
    /// Core's submissionDelivery is the one delivery authority for this session's rows.
    func updateDeliveries(_ consumer: AssistantCentralTextConsumer) {
        let before = timeline
        for (id, prompt) in outgoing {
            guard let delivery = consumer.submissionDelivery(eventID: prompt.promptID) else { continue }
            guard var item = timeline.first(where: { $0.id == id }) else { continue }
            let before = item
            item.setSubmissionDelivery(delivery, processedID: consumer.submissionProcessedID(eventID: prompt.promptID))
            if item != before { conversation.timeline.upsert(item) }
            if delivery == .accepted { outgoing[id] = nil }
            guard item != before, consumer.voiceTurn.eventID == prompt.promptID else { continue }
            switch delivery {
            case .accepted: voiceFeedback = "已发给依米"
            case .rejected: voiceFeedback = Self.voiceNotSent
            case .unconfirmed: voiceFeedback = Self.voiceUnconfirmed
            case .queued: voiceFeedback = "排队中 · 她处理完上一句就发"
            case .pending: break
            }
        }
        conversation.timeline.settleTypedSends(consumer, excluding: Set(outbox.map { $0.prompt.promptID }))
        let next = conversation.timeline.chatItems
        if next != before { timeline = next; persistConversation() }
    }
}
