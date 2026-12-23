import AppKit
import ScreenCaptureKit
import VideoToolbox
import CoreImage

final class SkyScreenStreamCapture: NSObject, SkyScreenCapturePort, SCStreamDelegate, SCStreamOutput, @unchecked Sendable {
    private let queue = DispatchQueue(label: "ai.yimi.sky.frames")
    private let context = CIContext()
    private var stream: SCStream?
    private var capturedTarget: SkyCapturedTarget?
    private var encoder: VTCompressionSession?
    private var output: AsyncThrowingStream<SkyScreenFrame, Error>.Continuation?

    private func selectWindow(in windows: [SCWindow], bundleID: String) -> SCWindow? {
        SkyCapturedTarget.largestWindow(in: windows.filter {
            $0.owningApplication?.bundleIdentifier == bundleID && $0.windowLayer == 0
        }, frame: \.frame)
    }

    func start(targetApp: String?) async throws -> AsyncThrowingStream<SkyScreenFrame, Error> {
        guard CGPreflightScreenCaptureAccess() else { throw SkyFailure.screen }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let filter: SCContentFilter, target: SkyCapturedTarget?
        if let targetApp, !targetApp.isEmpty, let win = selectWindow(in: content.windows, bundleID: targetApp) {
            filter = SCContentFilter(desktopIndependentWindow: win)
            target = SkyCapturedTarget(bundleID: targetApp, windowID: Int(win.windowID))
        } else {
            guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else { throw SkyFailure.capture }
            let excluded = content.applications.filter { $0.processID == getpid() }
            filter = SCContentFilter(display: display, excludingApplications: excluded, exceptingWindows: [])
            target = nil
        }
        let config = SCStreamConfiguration()
        config.width = SkyFramePacingPolicy.width
        config.height = SkyFramePacingPolicy.height
        config.preservesAspectRatio = false
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.minimumFrameInterval = CMTime(value: 1, timescale: 4)
        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        let status = VTCompressionSessionCreate(allocator: nil, width: Int32(config.width), height: Int32(config.height),
            codecType: kCMVideoCodecType_H264, encoderSpecification: nil, imageBufferAttributes: nil,
            compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &encoder)
        guard status == noErr, let encoder,
              VTSessionSetProperties(encoder, propertyDictionary: [
                kVTCompressionPropertyKey_RealTime: true, kVTCompressionPropertyKey_AllowFrameReordering: false,
                kVTCompressionPropertyKey_MaxKeyFrameInterval: 8, kVTCompressionPropertyKey_AverageBitRate: 300_000
              ] as CFDictionary) == noErr else { throw SkyFailure.capture }
        let (frames, sink) = AsyncThrowingStream<SkyScreenFrame, Error>.makeStream()
        queue.sync {
            output = sink
            self.stream = stream
            capturedTarget = target
        }
        try await stream.startCapture()
        return frames
    }

    func focusTarget(_ bundleID: String) async {
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
              let win = selectWindow(in: content.windows, bundleID: bundleID) else { return }
        let next = SkyCapturedTarget(bundleID: bundleID, windowID: Int(win.windowID))
        guard let stream = queue.sync(execute: { capturedTarget == next ? nil : self.stream }),
              (try? await stream.updateContentFilter(SCContentFilter(desktopIndependentWindow: win))) != nil else { return }
        queue.sync {
            if self.stream === stream { capturedTarget = next }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        queue.async { if stream === self.stream { self.output?.finish(throwing: SkyFailure.capture) } }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard stream === self.stream, let encoder, let output, let pixel = sample.imageBuffer,
              let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              info[.status] as? Int == SCFrameStatus.complete.rawValue else { return }
        let target = self.capturedTarget
        let image = CIImage(cvPixelBuffer: pixel)
        var jpeg: Data?
        for quality in [0.65, 0.45, 0.25, 0.12, 0.02] {
            let options = [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): quality]
            if let data = context.jpegRepresentation(of: image, colorSpace: CGColorSpaceCreateDeviceRGB(), options: options),
               data.count <= SkyFramePacingPolicy.maxBytes { jpeg = data; break }
        }
        guard let jpeg else { output.finish(throwing: SkyFailure.capture); return }
        let status = VTCompressionSessionEncodeFrame(encoder, imageBuffer: pixel,
            presentationTimeStamp: sample.presentationTimeStamp, duration: .invalid,
            frameProperties: nil, infoFlagsOut: nil) { status, _, sample in
                guard status == noErr, let sample, let format = sample.formatDescription, let block = sample.dataBuffer
                else { output.finish(throwing: SkyFailure.capture); return }
                let start = Data([0, 0, 0, 1])
                var annex = Data()
                let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
                if attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool != true {
                    for index in 0...1 {
                        var pointer: UnsafePointer<UInt8>?, size = 0
                        guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: index,
                            parameterSetPointerOut: &pointer, parameterSetSizeOut: &size, parameterSetCountOut: nil,
                            nalUnitHeaderLengthOut: nil) == noErr, let pointer else {
                            output.finish(throwing: SkyFailure.capture); return
                        }
                        annex.append(start)
                        annex.append(pointer, count: size)
                    }
                }
                guard var bytes = try? block.dataBytes() else { output.finish(throwing: SkyFailure.capture); return }
                var offset = 0
                while offset < bytes.count {
                    let size = bytes.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self).bigEndian }
                    bytes.replaceSubrange(offset..<(offset + 4), with: start)
                    offset += 4 + Int(size)
                }
                annex.append(bytes)
                output.yield(SkyScreenFrame(jpeg: jpeg, h264: annex, target: target))
            }
        if status != noErr { output.finish(throwing: SkyFailure.capture) }
    }

    func stop() async {
        let active = queue.sync { stream }
        try? await active?.stopCapture()
        queue.sync {
            if let encoder {
                VTCompressionSessionCompleteFrames(encoder, untilPresentationTimeStamp: .invalid)
                VTCompressionSessionInvalidate(encoder)
            }
            encoder = nil
            stream = nil
            capturedTarget = nil
            output?.finish()
            output = nil
        }
    }
}
