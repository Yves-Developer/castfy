// castfy-screen-recorder: records one display on macOS with ScreenCaptureKit,
// leaving out the windows of the app that started it (Castfy's record bar and
// countdown), and writes an H.264 mp4. macOS 12.3 and later.
//
// Why: Electron's content protection no longer keeps a window out of
// ScreenCaptureKit captures on macOS 15 and later; excluding the app in the
// capture's own content filter does.
//
// Usage:
//   castfy-screen-recorder --display <CGDirectDisplayID> --out <file.mp4>
//                          --width <px> --height <px> [--fps 30]
//                          [--exclude-pid <pid>]
//
// Reads commands from stdin, one per line: pause, resume, stop.
// Writes events to stdout, one JSON object per line:
//   {"event":"started","epochMs":...}   the first frame was written (video time 0)
//   {"event":"stopped","durationMs":...} the file is complete
//   {"event":"error","message":"..."}    then exits with status 1

import AVFoundation
import CoreMedia
import Foundation
import ScreenCaptureKit

// MARK: - Output

let outLock = NSLock()

func emit(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object),
    let line = String(data: data, encoding: .utf8)
  else { return }
  outLock.lock()
  FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
  outLock.unlock()
}

func fail(_ message: String) -> Never {
  emit(["event": "error", "message": message])
  exit(1)
}

// MARK: - Options

struct Options {
  var displayID: CGDirectDisplayID = 0
  var out = ""
  var width = 0
  var height = 0
  var fps = 30
  var excludePID: pid_t = 0
}

func parseOptions() -> Options {
  var options = Options()
  var args = Array(CommandLine.arguments.dropFirst())
  while !args.isEmpty {
    let key = args.removeFirst()
    guard !args.isEmpty else { fail("missing a value for \(key)") }
    let value = args.removeFirst()
    switch key {
    case "--display": options.displayID = CGDirectDisplayID(value) ?? 0
    case "--out": options.out = value
    case "--width": options.width = Int(value) ?? 0
    case "--height": options.height = Int(value) ?? 0
    case "--fps": options.fps = max(1, Int(value) ?? 30)
    case "--exclude-pid": options.excludePID = pid_t(value) ?? 0
    default: fail("unknown option \(key)")
    }
  }
  if options.out.isEmpty { fail("--out is required") }
  // H.264 wants even sizes.
  options.width -= options.width % 2
  options.height -= options.height % 2
  if options.width < 2 || options.height < 2 { fail("--width and --height are required") }
  return options
}

// MARK: - Recorder

@available(macOS 12.3, *)
final class Recorder: NSObject, SCStreamOutput, SCStreamDelegate {
  let options: Options
  private var stream: SCStream?
  private var writer: AVAssetWriter?
  private var input: AVAssetWriterInput?
  /// Frames arrive here; every bit of state below is only touched on it.
  private let queue = DispatchQueue(label: "app.castfy.screen-recorder")

  private var firstPTS: CMTime = .invalid
  /// Time taken out of the video by pauses.
  private var pausedTotal: CMTime = .zero
  private var paused = false
  /// Set at resume: the gap is measured on the next frame.
  private var resuming = false
  /// The last frame written, in video time, and the frame itself, to hold
  /// the picture until Stop when the screen does not change.
  private var lastTime: CMTime = .invalid
  private var lastFrame: CMSampleBuffer?
  private var stopping = false

  init(options: Options) {
    self.options = options
  }

  func start() async throws {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard
      let display = content.displays.first(where: { $0.displayID == options.displayID })
        ?? content.displays.first
    else {
      throw RecorderError.message("no display to record")
    }
    let excluded = content.applications.filter { $0.processID == options.excludePID }
    let filter = SCContentFilter(display: display, excludingApplications: excluded, exceptingWindows: [])

    let config = SCStreamConfiguration()
    config.width = options.width
    config.height = options.height
    config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(options.fps))
    config.showsCursor = true
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.queueDepth = 6

    let url = URL(fileURLWithPath: options.out)
    try? FileManager.default.removeItem(at: url)
    let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
    let pixels = Double(options.width * options.height)
    let settings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: options.width,
      AVVideoHeightKey: options.height,
      AVVideoCompressionPropertiesKey: [
        // About 4 bits a pixel a second at 30 fps: sharp text, sane files.
        AVVideoAverageBitRateKey: Int(min(40_000_000, max(6_000_000, pixels * 4))),
        AVVideoExpectedSourceFrameRateKey: options.fps,
        AVVideoMaxKeyFrameIntervalKey: options.fps * 2,
        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
      ],
    ]
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    input.expectsMediaDataInRealTime = true
    guard writer.canAdd(input) else { throw RecorderError.message("cannot write the video") }
    writer.add(input)
    guard writer.startWriting() else {
      throw RecorderError.message(writer.error?.localizedDescription ?? "cannot write the video")
    }
    writer.startSession(atSourceTime: .zero)
    self.writer = writer
    self.input = input

    let stream = SCStream(filter: filter, configuration: config, delegate: self)
    try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
    self.stream = stream
    try await stream.startCapture()
  }

  func pause() {
    queue.async {
      guard !self.paused else { return }
      self.paused = true
    }
  }

  func resume() {
    queue.async {
      guard self.paused else { return }
      self.paused = false
      self.resuming = true
    }
  }

  func stop() async {
    queue.sync { self.stopping = true }
    if let stream = stream {
      try? await stream.stopCapture()
    }
    let duration: CMTime = queue.sync {
      // The screen may not have changed since the last frame: hold it to Stop.
      if !self.paused, let frame = self.lastFrame, self.firstPTS.isValid {
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        let end = CMTimeSubtract(CMTimeSubtract(now, self.firstPTS), self.pausedTotal)
        if CMTimeCompare(end, self.lastTime) > 0 { self.append(frame, at: end) }
      }
      return self.lastTime.isValid ? self.lastTime : .zero
    }
    guard let writer = writer, let input = input else {
      emit(["event": "stopped", "durationMs": 0])
      return
    }
    input.markAsFinished()
    await writer.finishWriting()
    if writer.status == .failed {
      fail(writer.error?.localizedDescription ?? "the video could not be finished")
    }
    emit(["event": "stopped", "durationMs": Int(CMTimeGetSeconds(duration) * 1000)])
  }

  // MARK: SCStreamOutput

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, sampleBuffer.isValid, !stopping, !paused else { return }
    // Only frames with a picture; idle ones only say nothing changed.
    guard
      let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
        as? [[SCStreamFrameInfo: Any]],
      let rawStatus = attachments.first?[.status] as? Int,
      let status = SCFrameStatus(rawValue: rawStatus),
      status == .complete
    else { return }

    let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    if !firstPTS.isValid {
      firstPTS = pts
      emit(["event": "started", "epochMs": Int(Date().timeIntervalSince1970 * 1000)])
    }
    if resuming {
      // The time since the last frame before the pause is taken out, less
      // one frame, so the video runs on without a jump.
      resuming = false
      let frame = CMTime(value: 1, timescale: CMTimeScale(options.fps))
      let expected = CMTimeAdd(lastTime.isValid ? lastTime : .zero, frame)
      let actual = CMTimeSubtract(CMTimeSubtract(pts, firstPTS), pausedTotal)
      if CMTimeCompare(actual, expected) > 0 {
        pausedTotal = CMTimeAdd(pausedTotal, CMTimeSubtract(actual, expected))
      }
    }
    let time = CMTimeSubtract(CMTimeSubtract(pts, firstPTS), pausedTotal)
    append(sampleBuffer, at: time)
    lastFrame = sampleBuffer
  }

  /// Writes a frame at a video time, after the last one.
  private func append(_ sampleBuffer: CMSampleBuffer, at time: CMTime) {
    guard let input = input, input.isReadyForMoreMediaData else { return }
    if lastTime.isValid && CMTimeCompare(time, lastTime) <= 0 { return }
    var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: time, decodeTimeStamp: .invalid)
    var retimed: CMSampleBuffer?
    let status = CMSampleBufferCreateCopyWithNewTiming(
      allocator: kCFAllocatorDefault,
      sampleBuffer: sampleBuffer,
      sampleTimingEntryCount: 1,
      sampleTimingArray: &timing,
      sampleBufferOut: &retimed
    )
    guard status == noErr, let frame = retimed else { return }
    if input.append(frame) { lastTime = time }
  }

  // MARK: SCStreamDelegate

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    if stopping { return }
    fail("the screen recording stopped: \(error.localizedDescription)")
  }
}

enum RecorderError: LocalizedError {
  case message(String)
  var errorDescription: String? {
    switch self {
    case .message(let text): return text
    }
  }
}

// MARK: - Main

guard #available(macOS 12.3, *) else {
  fail("needs macOS 12.3 or later")
}

let options = parseOptions()
let recorder = Recorder(options: options)

Task {
  do {
    try await recorder.start()
  } catch {
    fail(error.localizedDescription)
  }
}

// Commands from Castfy. Stdin closing (Castfy quit) stops the recording too.
Thread.detachNewThread {
  var stopped = false
  while let line = readLine() {
    switch line.trimmingCharacters(in: .whitespacesAndNewlines) {
    case "pause": recorder.pause()
    case "resume": recorder.resume()
    case "stop":
      stopped = true
    default: break
    }
    if stopped { break }
  }
  Task {
    await recorder.stop()
    exit(0)
  }
}

dispatchMain()
