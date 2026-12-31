import Foundation
import QuartzCore
import SwiftUI

struct QueueEntry: Identifiable, Equatable {
    let id = UUID()
    let url: URL
    let name: String
}

@MainActor
final class PlayerController: ObservableObject {
    let metalEngine = MetalFlowEngine()
    private let demoRenderer = DemoSceneRenderer()
    private let audioEngine = AudioEngine()
    private var decoder: FFmpegDecoder?

    // Playback state
    @Published var isPlaying: Bool = true
    @Published var isDemo: Bool = true
    @Published var mediaTitle: String = "Motion Calibration Reel"
    @Published var currentTime: Double = 0
    @Published var duration: Double = 13.0
    @Published var videoWidth: Int = 1280
    @Published var videoHeight: Int = 720
    @Published var videoCodec: String = "CoreGraphics"
    @Published var audioCodec: String = "None"
    @Published var audioTracks: [AudioTrackInfo] = []
    @Published var activeAudioTrackIndex: Int = -1
    @Published var sourceFpsNominal: Double = 24.0
    @Published var errorMessage: String?
    @Published var isLoadingFile: Bool = false
    @Published var loadingMessage: String = "Opening stream…"
    @Published var statusToast: String?
    @Published var savedDocuments: [QueueEntry] = []
    private var scopedURLs: [URL: Bool] = [:]
    private var toastClearTask: Task<Void, Never>?

    let appVersion: String = {
        let v = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0.2"
        let b = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "3"
        return "v\(v) (b\(b))"
    }()

    // Controls
    @Published var mode: InterpolationMode = .flow {
        didSet { metalEngine.mode = mode }
    }
    @Published var quality: FlowQuality = .balanced {
        didSet { metalEngine.quality = quality }
    }
    @Published var targetFps: Int = 60 {
        didSet { metalEngine.mtkView?.preferredFramesPerSecond = targetFps }
    }
    @Published var playbackRate: Double = 1.0 {
        didSet {
            audioEngine.playbackRate = Float(playbackRate)
            decoder?.setPlaybackRate(playbackRate)
        }
    }
    @Published var strength: Double = 1.0 {
        didSet { metalEngine.strength = Float(strength) }
    }
    @Published var masking: Double = 0.55 {
        didSet { metalEngine.masking = Float(masking) }
    }
    @Published var sceneCutThreshold: Double = 0.18 {
        didSet { metalEngine.sceneCutThreshold = Float(sceneCutThreshold) }
    }
    @Published var dedupEnabled: Bool = true {
        didSet { metalEngine.dedupEnabled = dedupEnabled }
    }
    @Published var splitEnabled: Bool = false {
        didSet { metalEngine.splitEnabled = splitEnabled }
    }
    @Published var splitPos: Double = 0.5 {
        didSet { metalEngine.splitPos = Float(max(0.05, min(0.95, splitPos))) }
    }
    @Published var loopEnabled: Bool = true {
        didSet { decoder?.setLoop(loopEnabled) }
    }
    @Published var volume: Double = 0.85 {
        didSet { audioEngine.volume = Float(volume) }
    }
    @Published var isMuted: Bool = false {
        didSet { audioEngine.isMuted = isMuted }
    }

    // Demo settings
    @Published var demoSourceFps: Int = 24 {
        didSet {
            demoRenderer.sourceFps = demoSourceFps
            if isDemo {
                sourceFpsNominal = Double(demoSourceFps)
                let frame = demoRenderer.sample(force: true)
                metalEngine.resetCounters()
                metalEngine.ingestBGRA(bytes: frame.bytes, width: demoRenderer.width, height: demoRenderer.height, bytesPerRow: frame.bytesPerRow, reset: true, isDemo: true)
            }
        }
    }
    @Published var demoSceneMode: String = "auto" {
        didSet {
            demoRenderer.sceneMode = demoSceneMode
            if isDemo {
                if demoSceneMode == "pan" { demoRenderer.seek(0.2) }
                if demoSceneMode == "pendulum" { demoRenderer.seek(demoRenderer.duration * 0.5 + 0.2) }
                let frame = demoRenderer.sample(force: true)
                metalEngine.ingestBGRA(bytes: frame.bytes, width: demoRenderer.width, height: demoRenderer.height, bytesPerRow: frame.bytesPerRow, reset: true, isDemo: true)
            }
        }
    }

    // Subtitles & queue
    @Published var subtitleCues: [SubtitleCue] = []
    @Published var subtitleFileName: String = ""
    @Published var subtitlesEnabled: Bool = true
    @Published var activeSubtitleText: String = ""
    @Published var queue: [QueueEntry] = []
    @Published var queueIndex: Int = -1

    // Telemetry
    @Published var telemetry = TelemetrySnapshot()

    private var lastTickWall: Double = CACurrentMediaTime()
    private var lastUiTimeUpdate: Double = 0
    private var lastDecoderPts: Double = 0
    private var isScrubbing: Bool = false

    init() {
        let frame = demoRenderer.sample(force: true)
        metalEngine.ingestBGRA(bytes: frame.bytes, width: demoRenderer.width, height: demoRenderer.height, bytesPerRow: frame.bytesPerRow, reset: true, isDemo: true)

        metalEngine.onTick = { [weak self] now in
            guard let self else { return }
            Task { @MainActor in
                self.handleTick(now: now)
            }
        }
        metalEngine.onTelemetry = { [weak self] snap in
            guard let self else { return }
            Task { @MainActor in
                self.telemetry = snap
            }
        }
    }

    private func handleTick(now: Double) {
        let dt = min(0.1, max(0, now - lastTickWall))
        lastTickWall = now

        if isDemo {
            if isPlaying && !isScrubbing {
                demoRenderer.currentTime = (demoRenderer.currentTime + dt * playbackRate)
                    .truncatingRemainder(dividingBy: demoRenderer.duration)
            }
            let sample = demoRenderer.sample(force: false)
            if sample.isNewFrame {
                metalEngine.ingestBGRA(bytes: sample.bytes, width: demoRenderer.width, height: demoRenderer.height, bytesPerRow: sample.bytesPerRow, reset: false, isDemo: true)
            }
            if !isScrubbing && now - lastUiTimeUpdate > 0.04 {
                lastUiTimeUpdate = now
                currentTime = demoRenderer.currentTime
                updateActiveSubtitle()
            }
        } else if !isScrubbing && now - lastUiTimeUpdate > 0.05 {
            lastUiTimeUpdate = now
            let t = audioEngine.currentMediaTime() ?? lastDecoderPts
            currentTime = duration > 0 ? min(duration, max(0, t)) : max(0, t)
            updateActiveSubtitle()
        }
    }

    private func updateActiveSubtitle() {
        guard subtitlesEnabled, !subtitleCues.isEmpty else {
            if !activeSubtitleText.isEmpty { activeSubtitleText = "" }
            return
        }
        let cue = SubtitleParser.activeCue(in: subtitleCues, at: currentTime)
        if cue != activeSubtitleText { activeSubtitleText = cue }
    }

    func togglePlay() {
        setPlaying(!isPlaying)
    }

    func setPlaying(_ playing: Bool) {
        isPlaying = playing
        metalEngine.isPlaying = playing
        lastTickWall = CACurrentMediaTime()
        if !isDemo {
            decoder?.setPlaying(playing)
            if playing {
                audioEngine.resume()
            } else {
                audioEngine.pause()
            }
        }
    }

    func beginScrub() {
        isScrubbing = true
    }

    func endScrub(at target: Double) {
        isScrubbing = false
        seek(to: target)
    }

    func seek(to seconds: Double) {
        let clamped = max(0, duration > 0 ? min(duration, seconds) : seconds)
        currentTime = clamped
        if isDemo {
            demoRenderer.seek(clamped)
            let frame = demoRenderer.sample(force: true)
            metalEngine.ingestBGRA(bytes: frame.bytes, width: demoRenderer.width, height: demoRenderer.height, bytesPerRow: frame.bytesPerRow, reset: true, isDemo: true)
        } else {
            lastDecoderPts = clamped
            audioEngine.prepareForPlayback(startTime: clamped)
            decoder?.seek(to: clamped)
        }
        updateActiveSubtitle()
    }

    func stepFrame(direction: Double) {
        setPlaying(false)
        let fps = max(10, min(120, sourceFpsNominal))
        seek(to: currentTime + (direction >= 0 ? 1.0 : -1.0) / fps)
    }

    func useDemoReel() {
        decoder?.close()
        decoder = nil
        audioEngine.stop()
        errorMessage = nil
        isDemo = true
        queueIndex = -1
        mediaTitle = "Motion Calibration Reel"
        videoWidth = demoRenderer.width
        videoHeight = demoRenderer.height
        duration = demoRenderer.duration
        sourceFpsNominal = Double(demoSourceFps)
        videoCodec = "CoreGraphics"
        audioCodec = "None"
        audioTracks = []
        activeAudioTrackIndex = -1
        metalEngine.resetCounters()
        let frame = demoRenderer.sample(force: true)
        metalEngine.ingestBGRA(bytes: frame.bytes, width: demoRenderer.width, height: demoRenderer.height, bytesPerRow: frame.bytesPerRow, reset: true, isDemo: true)
        setPlaying(true)
    }

    func recordStatus(_ message: String, autoClear: Bool = false) {
        statusToast = message
        toastClearTask?.cancel()
        if autoClear {
            toastClearTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                if !Task.isCancelled && self.statusToast == message {
                    self.statusToast = nil
                }
            }
        }
    }

    func refreshSavedDocuments() {
        let fm = FileManager.default
        guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first else {
            savedDocuments = []
            return
        }
        let exts: Set<String> = ["mkv", "mp4", "m4v", "mov", "avi", "webm", "ts", "m2ts", "wmv", "flv", "mpg", "mpeg", "ogv", "3gp"]
        var found: [QueueEntry] = []

        let dirs = [docs, docs.appendingPathComponent("Inbox", isDirectory: true)]
        for dir in dirs {
            guard let items = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
                options: [.skipsHiddenFiles]
            ) else { continue }
            for item in items {
                let isFile = (try? item.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) ?? false
                guard isFile, exts.contains(item.pathExtension.lowercased()) else { continue }
                found.append(QueueEntry(url: item, name: item.lastPathComponent))
            }
        }
        savedDocuments = found.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    func openLocalFile(_ url: URL) {
        errorMessage = nil
        if let existing = queue.firstIndex(where: { $0.url == url }) {
            playQueueItem(index: existing)
        } else {
            queue.append(QueueEntry(url: url, name: url.lastPathComponent))
            playQueueItem(index: queue.count - 1)
        }
    }

    func handleIncomingURLs(_ urls: [URL]) {
        guard !urls.isEmpty else {
            recordStatus("No files received from picker or Share Sheet.")
            return
        }
        var videoURLs: [URL] = []
        for url in urls {
            let ext = url.pathExtension.lowercased()
            if ext == "srt" || ext == "vtt" {
                loadSubtitle(url: url)
            } else {
                // Claim security-scoped access synchronously inside the picker / onOpenURL callback
                if scopedURLs[url] == nil {
                    scopedURLs[url] = url.startAccessingSecurityScopedResource()
                }
                videoURLs.append(url)
            }
        }
        guard !videoURLs.isEmpty else { return }
        let firstURL = videoURLs[0]
        let scope = scopedURLs[firstURL] ?? false
        let readable = FileManager.default.isReadableFile(atPath: firstURL.path)
        recordStatus("Opening \(firstURL.lastPathComponent) (scope=\(scope), read=\(readable))")
        let startIdx = queue.count
        for url in videoURLs {
            queue.append(QueueEntry(url: url, name: url.lastPathComponent))
        }
        playQueueItem(index: startIdx)
    }

    func loadSubtitle(url: URL) {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        do {
            let text = try String(contentsOf: url, encoding: .utf8)
            let parsed = SubtitleParser.parse(text)
            if parsed.isEmpty {
                errorMessage = "No valid SRT/VTT subtitle cues found in \(url.lastPathComponent)."
            } else {
                subtitleCues = parsed
                subtitleFileName = url.lastPathComponent
                subtitlesEnabled = true
                updateActiveSubtitle()
                recordStatus("Loaded \(parsed.count) subtitle cues", autoClear: true)
            }
        } catch {
            errorMessage = "Could not read subtitle file: \(error.localizedDescription)"
        }
    }

    func clearSubtitles() {
        subtitleCues = []
        subtitleFileName = ""
        activeSubtitleText = ""
    }

    func playQueueItem(index: Int) {
        guard index >= 0, index < queue.count else { return }
        queueIndex = index
        openVideo(url: queue[index].url)
    }

    func removeQueueItem(at offsets: IndexSet) {
        let currentId = (queueIndex >= 0 && queueIndex < queue.count) ? queue[queueIndex].id : nil
        let removedURLs = offsets.map { queue[$0].url }
        queue.remove(atOffsets: offsets)
        for url in removedURLs {
            if !queue.contains(where: { $0.url == url }), scopedURLs.removeValue(forKey: url) == true {
                url.stopAccessingSecurityScopedResource()
            }
        }
        if let cid = currentId, let newIdx = queue.firstIndex(where: { $0.id == cid }) {
            queueIndex = newIdx
        } else if !queue.isEmpty {
            playQueueItem(index: 0)
        } else {
            useDemoReel()
        }
    }

    func selectAudioTrack(_ streamIndex: Int) {
        activeAudioTrackIndex = streamIndex
        if let info = audioTracks.first(where: { $0.streamIndex == streamIndex }) {
            audioCodec = info.codec
        }
        audioEngine.prepareForPlayback(startTime: currentTime)
        decoder?.selectAudioTrack(streamIndex: streamIndex)
    }

    private func openVideo(url: URL) {
        errorMessage = nil
        loadingMessage = "Opening \(url.lastPathComponent)…"
        isLoadingFile = true
        decoder?.close()
        decoder = nil
        audioEngine.stop()

        let newDecoder = FFmpegDecoder()
        newDecoder.setLoop(loopEnabled)
        newDecoder.setPlaybackRate(playbackRate)
        newDecoder.currentMasterClock = { [weak self] in
            self?.audioEngine.currentMediaTime()
        }
        newDecoder.pendingAudioBuffers = { [weak self] in
            self?.audioEngine.pendingBufferCount ?? 0
        }
        newDecoder.onVideoFrame = { [weak self] ptr, w, h, stride, pts, reset in
            guard let self else { return }
            self.metalEngine.ingestBGRA(bytes: ptr, width: w, height: h, bytesPerRow: stride, reset: reset, isDemo: false)
            self.lastDecoderPts = pts
        }
        newDecoder.onAudioSamples = { [weak self] left, right, count, pts in
            self?.audioEngine.enqueuePlanarFloat32(left: left, right: right, frameCount: count, pts: pts)
        }
        newDecoder.onEndReached = { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                if self.queue.count > 1 && self.queueIndex >= 0 && self.queueIndex < self.queue.count - 1 {
                    self.playQueueItem(index: self.queueIndex + 1)
                } else {
                    self.setPlaying(false)
                }
            }
        }

        self.decoder = newDecoder
        let title = url.lastPathComponent

        Task.detached(priority: .userInitiated) {
            do {
                let meta = try newDecoder.open(
                    url: url,
                    manageSecurityScope: false,
                    onStatus: { [weak self] msg in
                        Task { @MainActor in
                            self?.loadingMessage = msg
                        }
                    }
                )
                await MainActor.run {
                    self.isLoadingFile = false
                    self.isDemo = false
                    self.mediaTitle = title
                    self.videoWidth = meta.width
                    self.videoHeight = meta.height
                    self.duration = meta.duration
                    self.sourceFpsNominal = meta.fps
                    self.videoCodec = meta.videoCodec
                    self.audioCodec = meta.audioCodec.isEmpty ? "None" : meta.audioCodec
                    self.audioTracks = meta.audioTracks
                    self.activeAudioTrackIndex = meta.activeAudioStreamIndex
                    self.currentTime = 0
                    self.lastDecoderPts = 0
                    self.metalEngine.resetCounters()
                    self.audioEngine.prepareForPlayback(startTime: 0)
                    newDecoder.setPlaying(true)
                    self.setPlaying(true)
                    self.recordStatus("Playing \(meta.width)×\(meta.height) \(meta.videoCodec)", autoClear: true)
                }
            } catch {
                await MainActor.run {
                    self.isLoadingFile = false
                    self.errorMessage = error.localizedDescription
                    self.recordStatus("Failed: \(title)")
                    newDecoder.close()
                    self.decoder = nil
                }
            }
        }
    }
}
