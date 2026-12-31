import AetherLibavcodec
import AetherLibavformat
import AetherLibavutil
import AetherLibswresample
import AetherLibswscale
import Foundation

struct AudioTrackInfo: Identifiable, Equatable {
    let id: Int          // FFmpeg stream index
    let streamIndex: Int
    let codec: String
    let language: String
    let channels: Int
}

struct MediaMetadata {
    let width: Int
    let height: Int
    let duration: Double
    let fps: Double
    let videoCodec: String
    let audioCodec: String
    let audioTracks: [AudioTrackInfo]
    let activeAudioStreamIndex: Int
}

final class FFmpegDecoder {
    // Darwin C-macro equivalents not always bridged into Swift
    private static let avNoPts: Int64 = Int64.min
    private static let avTimeBase: Double = 1_000_000.0
    private static let avErrorEAgain: Int32 = -EAGAIN
    private static let avErrorEOF: Int32 = -(
        Int32(0x45) | (Int32(0x4F) << 8) | (Int32(0x46) << 16) | (Int32(0x20) << 24)
    )

    private var fmtCtx: UnsafeMutablePointer<AVFormatContext>?
    private var videoCodecCtx: UnsafeMutablePointer<AVCodecContext>?
    private var audioCodecCtx: UnsafeMutablePointer<AVCodecContext>?
    private var swsCtx: UnsafeMutablePointer<SwsContext>?
    private var swrCtx: OpaquePointer?

    private var videoStreamIdx: Int32 = -1
    private var audioStreamIdx: Int32 = -1
    private var videoTimeBase: Double = 1.0 / 90000.0
    private var audioTimeBase: Double = 1.0 / 48000.0

    private var width: Int = 0
    private var height: Int = 0
    private var duration: Double = 0
    private var nominalFps: Double = 24.0
    private var videoCodecName: String = ""
    private var audioCodecName: String = ""
    private var audioTracks: [AudioTrackInfo] = []

    private var bgraBuffer: [UInt8] = []
    private var leftAudioBuf: [Float] = []
    private var rightAudioBuf: [Float] = []
    private var lastVideoPts: Double = 0

    private let decodeQueue = DispatchQueue(label: "io.smoothframe.ffmpeg", qos: .userInteractive)
    private let stateLock = NSLock()
    private var isPlaying = false
    private var isClosed = false
    private var seekRequest: Double?
    private var pendingAudioTrack: Int?
    private var loopEnabled = true
    private var playbackRate: Double = 1.0

    var onVideoFrame: ((UnsafePointer<UInt8>, Int, Int, Int, Double, Bool) -> Void)?
    var onAudioSamples: ((UnsafePointer<Float>, UnsafePointer<Float>, Int, Double) -> Void)?
    var onEndReached: (() -> Void)?
    var currentMasterClock: (() -> Double?)?
    var pendingAudioBuffers: (() -> Int)?

    private var urlRef: URL?
    private var securityScoped = false
    private var tempCopyURL: URL?

    private static func ffmpegErrorString(_ code: Int32) -> String {
        var buf = [CChar](repeating: 0, count: 256)
        av_strerror(code, &buf, buf.count)
        return String(cString: buf)
    }

    private static func openLocalInput(path: String) -> (UnsafeMutablePointer<AVFormatContext>?, Int32) {
        var localCtx: UnsafeMutablePointer<AVFormatContext>?
        let prefixed = path.hasPrefix("file:") ? path : ("file:" + path)
        let ret = prefixed.withCString { cPath in
            avformat_open_input(&localCtx, cPath, nil, nil)
        }
        return (localCtx, ret)
    }

    func open(
        url: URL,
        manageSecurityScope: Bool = true,
        onStatus: ((String) -> Void)? = nil
    ) throws -> MediaMetadata {
        close()
        isClosed = false
        urlRef = url
        if manageSecurityScope {
            securityScoped = url.startAccessingSecurityScopedResource()
        } else {
            securityScoped = false
        }

        onStatus?("Opening \(url.lastPathComponent)…")

        var ctx: UnsafeMutablePointer<AVFormatContext>?
        var openRet: Int32 = -1

        // Fast path: open directly in place with zero copy
        if FileManager.default.isReadableFile(atPath: url.path) {
            let direct = FFmpegDecoder.openLocalInput(path: url.path)
            ctx = direct.0
            openRet = direct.1
        }

        // Coordinated path: materializes iCloud Drive / File Provider items and retries
        if ctx == nil || openRet < 0 {
            onStatus?("Accessing file from Files…")
            var coordError: NSError?
            var copyError: Error?
            var copiedDest: URL?
            let coordinator = NSFileCoordinator(filePresenter: nil)

            coordinator.coordinate(readingItemAt: url, options: [], error: &coordError) { readableURL in
                let coordinated = FFmpegDecoder.openLocalInput(path: readableURL.path)
                if coordinated.1 >= 0, let opened = coordinated.0 {
                    ctx = opened
                    openRet = coordinated.1
                    return
                }
                openRet = coordinated.1

                // Final fallback: copy into app cache while coordinated so FFmpeg reads a local container path
                onStatus?("Importing \(readableURL.lastPathComponent)…")
                do {
                    let fm = FileManager.default
                    let cacheDir = fm.urls(for: .cachesDirectory, in: .userDomainMask).first!
                        .appendingPathComponent("SmoothFrameMedia", isDirectory: true)
                    try? fm.removeItem(at: cacheDir)
                    try fm.createDirectory(at: cacheDir, withIntermediateDirectories: true)
                    let safeName = readableURL.lastPathComponent.isEmpty ? "video.mkv" : readableURL.lastPathComponent
                    let dest = cacheDir.appendingPathComponent(safeName)
                    try fm.copyItem(at: readableURL, to: dest)
                    copiedDest = dest
                } catch {
                    copyError = error
                }
            }

            if ctx == nil, let dest = copiedDest {
                self.tempCopyURL = dest
                let localCopy = FFmpegDecoder.openLocalInput(path: dest.path)
                ctx = localCopy.0
                openRet = localCopy.1
            }

            if ctx == nil || openRet < 0 {
                let ffMsg = FFmpegDecoder.ffmpegErrorString(openRet)
                var details: [String] = ["Could not open \(url.lastPathComponent): \(ffMsg) (\(openRet))."]
                if let ce = coordError { details.append("Files: \(ce.localizedDescription)") }
                if let cp = copyError { details.append("Copy: \(cp.localizedDescription)") }
                throw NSError(
                    domain: "SmoothFrameFFmpeg",
                    code: Int(openRet),
                    userInfo: [NSLocalizedDescriptionKey: details.joined(separator: " ")]
                )
            }
        }

        guard let fmt = ctx else {
            throw NSError(
                domain: "SmoothFrameFFmpeg",
                code: Int(openRet),
                userInfo: [NSLocalizedDescriptionKey: "Could not open \(url.lastPathComponent) (FFmpeg error \(openRet))."]
            )
        }
        self.fmtCtx = fmt

        let infoRet = avformat_find_stream_info(fmt, nil)
        guard infoRet >= 0 else {
            throw NSError(
                domain: "SmoothFrameFFmpeg",
                code: Int(infoRet),
                userInfo: [NSLocalizedDescriptionKey: "Could not read stream info: \(FFmpegDecoder.ffmpegErrorString(infoRet)) (\(infoRet))."]
            )
        }

        // Find primary video stream
        let vIdx = av_find_best_stream(fmt, AVMEDIA_TYPE_VIDEO, -1, -1, nil, 0)
        guard vIdx >= 0, let streams = fmt.pointee.streams, let vStream = streams[Int(vIdx)] else {
            throw NSError(
                domain: "SmoothFrameFFmpeg",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "No video track found in this file."]
            )
        }
        self.videoStreamIdx = vIdx
        self.videoTimeBase = av_q2d(vStream.pointee.time_base)

        let avgFps = av_q2d(vStream.pointee.avg_frame_rate)
        let rFps = av_q2d(vStream.pointee.r_frame_rate)
        if avgFps.isFinite && avgFps > 1 && avgFps < 240 {
            self.nominalFps = avgFps
        } else if rFps.isFinite && rFps > 1 && rFps < 240 {
            self.nominalFps = rFps
        } else {
            self.nominalFps = 24.0
        }

        guard let vParams = vStream.pointee.codecpar else {
            throw NSError(domain: "SmoothFrameFFmpeg", code: -2, userInfo: [NSLocalizedDescriptionKey: "Missing video codec parameters."])
        }
        guard let vCodec = avcodec_find_decoder(vParams.pointee.codec_id) else {
            throw NSError(domain: "SmoothFrameFFmpeg", code: -3, userInfo: [NSLocalizedDescriptionKey: "No decoder available for this video codec."])
        }
        guard let vCtx = avcodec_alloc_context3(vCodec) else {
            throw NSError(domain: "SmoothFrameFFmpeg", code: -4, userInfo: [NSLocalizedDescriptionKey: "Failed to allocate video decoder context."])
        }
        avcodec_parameters_to_context(vCtx, vParams)
        vCtx.pointee.thread_count = 0 // auto multi-threading
        guard avcodec_open2(vCtx, vCodec, nil) >= 0 else {
            var tmp: UnsafeMutablePointer<AVCodecContext>? = vCtx
            avcodec_free_context(&tmp)
            throw NSError(domain: "SmoothFrameFFmpeg", code: -5, userInfo: [NSLocalizedDescriptionKey: "Failed to open video decoder."])
        }
        self.videoCodecCtx = vCtx
        self.width = max(2, Int(vCtx.pointee.width))
        self.height = max(2, Int(vCtx.pointee.height))
        if let namePtr = avcodec_get_name(vParams.pointee.codec_id) {
            self.videoCodecName = String(cString: namePtr).uppercased()
        }

        // Reusable tight BGRA pixel buffer
        self.bgraBuffer = [UInt8](repeating: 0, count: width * height * 4)

        // Enumerate all audio tracks
        var tracks: [AudioTrackInfo] = []
        let nbStreams = Int(fmt.pointee.nb_streams)
        for i in 0..<nbStreams {
            guard let st = streams[i], let par = st.pointee.codecpar else { continue }
            if par.pointee.codec_type == AVMEDIA_TYPE_AUDIO {
                let cName = avcodec_get_name(par.pointee.codec_id).map { String(cString: $0).uppercased() } ?? "AUDIO"
                var lang = "und"
                if let tag = av_dict_get(st.pointee.metadata, "language", nil, 0),
                   let val = tag.pointee.value {
                    lang = String(cString: val).uppercased()
                }
                let ch = Int(par.pointee.ch_layout.nb_channels)
                tracks.append(AudioTrackInfo(id: i, streamIndex: i, codec: cName, language: lang, channels: ch))
            }
        }
        self.audioTracks = tracks

        // Open best audio stream if present
        let aIdx = av_find_best_stream(fmt, AVMEDIA_TYPE_AUDIO, -1, vIdx, nil, 0)
        if aIdx >= 0 {
            try? openAudioStream(index: Int(aIdx))
        }

        if fmt.pointee.duration != FFmpegDecoder.avNoPts && fmt.pointee.duration > 0 {
            self.duration = Double(fmt.pointee.duration) / FFmpegDecoder.avTimeBase
        } else if vStream.pointee.duration > 0 {
            self.duration = Double(vStream.pointee.duration) * videoTimeBase
        } else {
            self.duration = 0
        }

        // Start background decode loop (stays idle when paused)
        decodeQueue.async { [weak self] in
            self?.runLoop()
        }

        return MediaMetadata(
            width: width,
            height: height,
            duration: duration,
            fps: nominalFps,
            videoCodec: videoCodecName,
            audioCodec: audioCodecName,
            audioTracks: audioTracks,
            activeAudioStreamIndex: Int(audioStreamIdx)
        )
    }

    private func openAudioStream(index: Int) throws {
        guard let fmt = fmtCtx, let streams = fmt.pointee.streams, index >= 0, index < Int(fmt.pointee.nb_streams),
              let aStream = streams[index], let aParams = aStream.pointee.codecpar
        else { return }

        // Close any previous audio decoder / resampler
        if audioCodecCtx != nil {
            avcodec_free_context(&audioCodecCtx)
        }
        if swrCtx != nil {
            swr_free(&swrCtx)
        }

        guard let aCodec = avcodec_find_decoder(aParams.pointee.codec_id),
              let aCtx = avcodec_alloc_context3(aCodec)
        else { return }

        avcodec_parameters_to_context(aCtx, aParams)
        guard avcodec_open2(aCtx, aCodec, nil) >= 0 else {
            var tmp: UnsafeMutablePointer<AVCodecContext>? = aCtx
            avcodec_free_context(&tmp)
            return
        }

        self.audioCodecCtx = aCtx
        self.audioStreamIdx = Int32(index)
        self.audioTimeBase = av_q2d(aStream.pointee.time_base)
        if let namePtr = avcodec_get_name(aParams.pointee.codec_id) {
            self.audioCodecName = String(cString: namePtr).uppercased()
        }

        // Configure FFmpeg 8.1 AVChannelLayout stereo Float32 planar resampler
        var outLayout = AVChannelLayout()
        av_channel_layout_default(&outLayout, 2)
        var inLayout = aCtx.pointee.ch_layout
        if inLayout.nb_channels <= 0 {
            av_channel_layout_default(&inLayout, 2)
        }

        var localSwr: OpaquePointer?
        let ret = swr_alloc_set_opts2(
            &localSwr,
            &outLayout,
            AV_SAMPLE_FMT_FLTP,
            48_000,
            &inLayout,
            aCtx.pointee.sample_fmt,
            max(8_000, aCtx.pointee.sample_rate),
            0,
            nil
        )
        av_channel_layout_uninit(&outLayout)
        if ret >= 0, let s = localSwr, swr_init(s) >= 0 {
            self.swrCtx = s
        }
    }

    func setPlaying(_ playing: Bool) {
        stateLock.lock()
        isPlaying = playing
        stateLock.unlock()
    }

    func setLoop(_ loop: Bool) {
        stateLock.lock()
        loopEnabled = loop
        stateLock.unlock()
    }

    func setPlaybackRate(_ rate: Double) {
        stateLock.lock()
        playbackRate = max(0.25, min(2.0, rate))
        stateLock.unlock()
    }

    func seek(to seconds: Double) {
        stateLock.lock()
        seekRequest = max(0, duration > 0 ? min(duration, seconds) : seconds)
        stateLock.unlock()
    }

    func selectAudioTrack(streamIndex: Int) {
        stateLock.lock()
        pendingAudioTrack = streamIndex
        stateLock.unlock()
    }

    private func runLoop() {
        guard let pkt = av_packet_alloc(), let frame = av_frame_alloc() else { return }
        defer {
            var p: UnsafeMutablePointer<AVPacket>? = pkt
            var f: UnsafeMutablePointer<AVFrame>? = frame
            av_packet_free(&p)
            av_frame_free(&f)
        }

        var wallBaseMedia: Double = 0
        var wallBaseNow: Double = CFAbsoluteTimeGetCurrent()
        var resetClock = true
        var needSingleFrameAfterSeek = true

        while true {
            stateLock.lock()
            let closed = isClosed
            let playing = isPlaying
            let loop = loopEnabled
            let rate = playbackRate
            let seekTarget = seekRequest
            seekRequest = nil
            let nextAudioIdx = pendingAudioTrack
            pendingAudioTrack = nil
            stateLock.unlock()

            if closed { break }

            if let aIdx = nextAudioIdx {
                try? openAudioStream(index: aIdx)
                seekInternal(seconds: lastVideoPts)
                resetClock = true
            }

            if let target = seekTarget {
                seekInternal(seconds: target)
                wallBaseMedia = target
                wallBaseNow = CFAbsoluteTimeGetCurrent()
                resetClock = true
                needSingleFrameAfterSeek = true
            }

            if !playing && !needSingleFrameAfterSeek {
                Thread.sleep(forTimeInterval: 0.015)
                resetClock = true
                continue
            }

            // Throttle ahead if audio queue already has plenty of buffered chunks
            if playing, let pending = pendingAudioBuffers?(), pending > 28 {
                Thread.sleep(forTimeInterval: 0.008)
                continue
            }

            guard let fmt = fmtCtx else { break }
            let readRet = av_read_frame(fmt, pkt)

            if readRet < 0 {
                if readRet == FFmpegDecoder.avErrorEOF {
                    if loop {
                        seekInternal(seconds: 0)
                        wallBaseMedia = 0
                        wallBaseNow = CFAbsoluteTimeGetCurrent()
                        resetClock = true
                        needSingleFrameAfterSeek = true
                        continue
                    } else {
                        stateLock.lock()
                        isPlaying = false
                        stateLock.unlock()
                        onEndReached?()
                        Thread.sleep(forTimeInterval: 0.02)
                        continue
                    }
                }
                Thread.sleep(forTimeInterval: 0.01)
                continue
            }

            let sIdx = pkt.pointee.stream_index
            defer { av_packet_unref(pkt) }

            if sIdx == videoStreamIdx, let vCtx = videoCodecCtx {
                if avcodec_send_packet(vCtx, pkt) >= 0 {
                    while true {
                        let r = avcodec_receive_frame(vCtx, frame)
                        if r == FFmpegDecoder.avErrorEAgain || r == FFmpegDecoder.avErrorEOF || r < 0 {
                            break
                        }

                        let rawPts = frame.pointee.best_effort_timestamp
                        let pts = (rawPts != FFmpegDecoder.avNoPts) ? Double(rawPts) * videoTimeBase : lastVideoPts + (1.0 / nominalFps)
                        lastVideoPts = pts

                        if resetClock {
                            wallBaseMedia = pts
                            wallBaseNow = CFAbsoluteTimeGetCurrent()
                            resetClock = false
                        }

                        // Pace video frame against master audio clock (or wall clock fallback)
                        if !needSingleFrameAfterSeek && playing {
                            while true {
                                stateLock.lock()
                                let abort = isClosed || !isPlaying || seekRequest != nil
                                stateLock.unlock()
                                if abort { break }

                                let nowMedia = currentMasterClock?() ?? (wallBaseMedia + (CFAbsoluteTimeGetCurrent() - wallBaseNow) * rate)
                                let ahead = pts - nowMedia
                                if ahead <= 0.008 { break }
                                Thread.sleep(forTimeInterval: min(0.03, ahead / max(0.25, rate)))
                            }
                        }

                        emitBGRAFrame(frame: frame, pts: pts, resetFlow: needSingleFrameAfterSeek)
                        needSingleFrameAfterSeek = false
                        av_frame_unref(frame)
                    }
                }
            } else if sIdx == audioStreamIdx, let aCtx = audioCodecCtx, playing {
                if avcodec_send_packet(aCtx, pkt) >= 0 {
                    while true {
                        let r = avcodec_receive_frame(aCtx, frame)
                        if r == FFmpegDecoder.avErrorEAgain || r == FFmpegDecoder.avErrorEOF || r < 0 {
                            break
                        }
                        emitAudioFrame(frame: frame)
                        av_frame_unref(frame)
                    }
                }
            }
        }
    }

    private func seekInternal(seconds: Double) {
        guard let fmt = fmtCtx else { return }
        let targetUs = Int64(max(0, seconds) * FFmpegDecoder.avTimeBase)
        av_seek_frame(fmt, -1, targetUs, AVSEEK_FLAG_BACKWARD)
        if let vCtx = videoCodecCtx { avcodec_flush_buffers(vCtx) }
        if let aCtx = audioCodecCtx { avcodec_flush_buffers(aCtx) }
        lastVideoPts = seconds
    }

    private func emitBGRAFrame(frame: UnsafeMutablePointer<AVFrame>, pts: Double, resetFlow: Bool) {
        let srcW = Int(frame.pointee.width)
        let srcH = Int(frame.pointee.height)
        guard srcW > 0, srcH > 0 else { return }

        if srcW != width || srcH != height || swsCtx == nil {
            if swsCtx != nil { sws_freeContext(swsCtx) }
            width = srcW
            height = srcH
            bgraBuffer = [UInt8](repeating: 0, count: width * height * 4)
            let fmt = AVPixelFormat(rawValue: frame.pointee.format)
            swsCtx = sws_getContext(
                Int32(srcW), Int32(srcH), fmt,
                Int32(width), Int32(height), AV_PIX_FMT_BGRA,
                Int32(SWS_BILINEAR.rawValue), nil, nil, nil
            )
        }
        guard let scaler = swsCtx else { return }

        let srcData: [UnsafePointer<UInt8>?] = [
            UnsafePointer(frame.pointee.data.0),
            UnsafePointer(frame.pointee.data.1),
            UnsafePointer(frame.pointee.data.2),
            UnsafePointer(frame.pointee.data.3)
        ]
        let srcLines: [Int32] = [
            frame.pointee.linesize.0,
            frame.pointee.linesize.1,
            frame.pointee.linesize.2,
            frame.pointee.linesize.3
        ]

        let stride = width * 4
        bgraBuffer.withUnsafeMutableBytes { dstRaw in
            guard let base = dstRaw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            let dstData: [UnsafeMutablePointer<UInt8>?] = [base, nil, nil, nil]
            let dstLines: [Int32] = [Int32(stride), 0, 0, 0]
            sws_scale(scaler, srcData, srcLines, 0, Int32(srcH), dstData, dstLines)
            onVideoFrame?(base, width, height, stride, pts, resetFlow)
        }
    }

    private func emitAudioFrame(frame: UnsafeMutablePointer<AVFrame>) {
        guard let resampler = swrCtx else { return }
        let inSamples = Int(frame.pointee.nb_samples)
        let inRate = max(8_000, Int(frame.pointee.sample_rate))
        let outCap = Int(swr_get_out_samples(resampler, Int32(inSamples))) + 64
        guard outCap > 0 else { return }

        if leftAudioBuf.count < outCap {
            leftAudioBuf = [Float](repeating: 0, count: outCap)
            rightAudioBuf = [Float](repeating: 0, count: outCap)
        }

        let rawPts = frame.pointee.best_effort_timestamp
        let pts = (rawPts != FFmpegDecoder.avNoPts) ? Double(rawPts) * audioTimeBase : lastVideoPts

        var converted: Int32 = 0
        leftAudioBuf.withUnsafeMutableBufferPointer { lBuf in
            rightAudioBuf.withUnsafeMutableBufferPointer { rBuf in
                let lPtr = UnsafeMutableRawPointer(lBuf.baseAddress!).assumingMemoryBound(to: UInt8.self)
                let rPtr = UnsafeMutableRawPointer(rBuf.baseAddress!).assumingMemoryBound(to: UInt8.self)
                var outPtrs: [UnsafeMutablePointer<UInt8>?] = [lPtr, rPtr]

                if let ext = frame.pointee.extended_data {
                    let nbCh = max(1, Int(frame.pointee.ch_layout.nb_channels))
                    var inPtrs: [UnsafePointer<UInt8>?] = []
                    inPtrs.reserveCapacity(nbCh)
                    for ch in 0..<min(nbCh, 8) {
                        inPtrs.append(UnsafePointer(ext[ch]))
                    }
                    converted = inPtrs.withUnsafeBufferPointer { inBuf in
                        outPtrs.withUnsafeMutableBufferPointer { outBuf in
                            swr_convert(resampler, outBuf.baseAddress, Int32(outCap), inBuf.baseAddress, Int32(inSamples))
                        }
                    }
                }

                if converted > 0 {
                    onAudioSamples?(lBuf.baseAddress!, rBuf.baseAddress!, Int(converted), pts)
                }
            }
        }
        _ = inRate
    }

    func close() {
        stateLock.lock()
        isClosed = true
        isPlaying = false
        stateLock.unlock()

        // Allow in-flight read loop to observe isClosed cleanly
        decodeQueue.sync {}

        if swsCtx != nil { sws_freeContext(swsCtx); swsCtx = nil }
        if swrCtx != nil { swr_free(&swrCtx); swrCtx = nil }
        if videoCodecCtx != nil { avcodec_free_context(&videoCodecCtx) }
        if audioCodecCtx != nil { avcodec_free_context(&audioCodecCtx) }
        if fmtCtx != nil { avformat_close_input(&fmtCtx) }

        if securityScoped, let url = urlRef {
            url.stopAccessingSecurityScopedResource()
            securityScoped = false
        }
        if let temp = tempCopyURL {
            try? FileManager.default.removeItem(at: temp)
            tempCopyURL = nil
        }
        urlRef = nil
        audioStreamIdx = -1
        videoStreamIdx = -1
        audioTracks = []
    }

    deinit {
        close()
    }
}
