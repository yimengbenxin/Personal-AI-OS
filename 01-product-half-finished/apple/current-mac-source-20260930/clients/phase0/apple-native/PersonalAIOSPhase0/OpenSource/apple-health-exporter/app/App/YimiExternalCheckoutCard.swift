import CoreImage
import SwiftUI

struct YimiExternalCheckoutCard: View {
    let card: CentralExternalCheckout
    @Environment(\.openURL) private var openURL
    private static let qrContext = CIContext()

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("付款链接", systemImage: "creditcard").font(.headline)
            Text(card.merchant).font(.subheadline)
            Text("¥" + AssistantPayment.amount(card.amount.value)).font(.title2.weight(.semibold)).monospacedDigit()
            Text("订单 \(card.order_id)").font(.caption).foregroundStyle(Yimi.ink2)
            Text(card.payment_status == .paid ? "已付款" : card.payment_status == .unpaid ? "未付款" : "付款状态不明")
                .font(.subheadline).foregroundStyle(card.payment_status == .paid ? Yimi.ok : Yimi.ink2)
            if card.payment_status == .unknown {
                Text("先确认是否已付").font(.caption).foregroundStyle(Yimi.ink2)
            }
            if card.payment_status != .paid {
                if let link = card.payment_url, let url = URL(string: link) {
                    if card.payment_status == .unpaid {
                        Button("打开链接付款") { openURL(url) }.buttonStyle(.borderedProminent)
                    } else {
                        Button("打开链接付款") { openURL(url) }.buttonStyle(.bordered)
                    }
                } else if let text = card.qr_url,
                          let image = CIFilter(name: "CIQRCodeGenerator", parameters: ["inputMessage": Data(text.utf8)])?.outputImage,
                          let qr = Self.qrContext.createCGImage(image, from: image.extent) {
                    Image(decorative: qr, scale: 1).interpolation(.none).resizable().scaledToFit().frame(width: 180, height: 180)
                        .accessibilityLabel("付款二维码")
                } else {
                    Text("付款链接或二维码无法显示").font(.caption).foregroundStyle(Yimi.ink2)
                }
            }
        }
        .padding(18).frame(maxWidth: .infinity, alignment: .leading)
        .background(Yimi.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Yimi.hair, lineWidth: 1))
    }
}
