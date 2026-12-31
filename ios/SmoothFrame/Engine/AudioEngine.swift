import AVFoundation
import Foundation

final class AudioEngine {
    private let engine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private let timePitch = AVAudioUnitTimePitch()
    private let format: AVAudioFormat
    private let lock = NSLock()

    private var baseMediaTime: Double = 0
    private var scheduledFrames: AVAudioFramePosition = 0
    private var queuedBuffers: Int = 0
    private var isStarted = false

    let sampleRate: Double = 48_000
    let channels: AVAudioChannelCount = 2

    var volume: Float = 0.85 {
        didSet { updateGain() }
    }

    var isMuted: Bool = false {
        didSet { updateGain() }
    }

    var playbackRate: Float = 1.0 {
        didSet {
            timePitch.rate = max(0.25, min(2.0, playbackRate))
        }
    }

    init() {
        self.format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sampleRate,
            channels: channels,
            interleaved: false
        )!
        configureSession()
        engine.attach(playerNode)
        engine.attach(timePitch)
        engine.connect(playerNode, to: timePitch, format: format)
        engine.connect(timePitch, to: engine.mainMixerNode, format: format)
        updateGain()
    }

    private func configureSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .moviePlayback, options: [])
            try session.setActive(true)
        } catch {
            // Keep playback working silently if audio session fails in restricted context
        }
    }

    private func updateGain() {
        engine.mainMixerNode.outputVolume = isMuted ? 0 : max(0, min(1, volume))
    }

    func prepareForPlayback(startTime: Double) {
        lock.lock()
        baseMediaTime = max(0, startTime)
        scheduledFrames = 0
        queuedBuffers = 0
        lock.unlock()

        if !isStarted {
            do {
                try engine.start()
                isStarted = true
            } catch {
                return
            }
        }
        playerNode.stop()
        playerNode.play()
    }

    func pause() {
        playerNode.pause()
    }

    func resume() {
        if !isStarted {
            try? engine.start()
            isStarted = engine.isRunning
        }
        if !playerNode.isPlaying {
            playerNode.play()
        }
    }

    func stop() {
        playerNode.stop()
        lock.lock()
        scheduledFrames = 0
        queuedBuffers = 0
        lock.unlock()
    }

    var pendingBufferCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return queuedBuffers
    }

    func currentMediaTime() -> Double? {
        guard isStarted,
              playerNode.isPlaying,
              let nodeTime = playerNode.lastRenderTime,
              nodeTime.isSampleTimeValid,
              let playerTime = playerNode.playerTime(forNodeTime: nodeTime)
        else {
            return nil
        }
        lock.lock()
        let base = baseMediaTime
        lock.unlock()
        return base + Double(playerTime.sampleTime) / sampleRate
    }

    func enqueuePlanarFloat32(left: UnsafePointer<Float>, right: UnsafePointer<Float>, frameCount: Int, pts: Double) {
        guard frameCount > 0 else { return }
        guard let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frameCount)) else {
            return
        }
        pcm.frameLength = AVAudioFrameCount(frameCount)

        if let chData = pcm.floatChannelData {
            chData[0].update(from: left, count: frameCount)
            chData[1].update(from: right, count: frameCount)
        }

        lock.lock()
        if scheduledFrames == 0 {
            baseMediaTime = max(0, pts)
        }
        scheduledFrames += AVAudioFramePosition(frameCount)
        queuedBuffers += 1
        lock.unlock()

        playerNode.scheduleBuffer(pcm) { [weak self] in
            guard let self else { return }
            self.lock.lock()
            self.queuedBuffers = max(0, self.queuedBuffers - 1)
            self.lock.unlock()
        }
    }

    deinit {
        playerNode.stop()
        engine.stop()
    }
}
