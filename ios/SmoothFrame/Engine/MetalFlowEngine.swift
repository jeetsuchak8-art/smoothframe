import Foundation
import Metal
import MetalKit
import UIKit

enum InterpolationMode: Int, CaseIterable, Identifiable {
    case original = 0
    case blend = 1
    case flow = 2
    case vectors = 3

    var id: Int { rawValue }
    var label: String {
        switch self {
        case .original: return "Off"
        case .blend: return "Blend"
        case .flow: return "Flow"
        case .vectors: return "Vectors"
        }
    }
}

enum FlowQuality: String, CaseIterable, Identifiable {
    case fast
    case balanced
    case high

    var id: String { rawValue }
    var label: String { rawValue.capitalized }

    var baseMaxDim: Int {
        switch self {
        case .fast: return 128
        case .balanced: return 168
        case .high: return 224
        }
    }
    var levels: Int { self == .fast ? 2 : 3 }
    var coarseRadius: Int { self == .fast ? 2 : 3 }
    var refineRadius: Int { self == .fast ? 1 : 2 }
    var subpixel: Bool { self != .fast }
    var smoothPasses: Int { self == .high ? 2 : 1 }
}

private struct MatchParams {
    var hasCoarse: Int32
    var radius: Int32
    var subpixel: Int32
    var _pad: Float = 0
    var texelSize: SIMD2<Float>
    var coarseTexelSize: SIMD2<Float>
}

private struct SynthParams {
    var alpha: Float
    var mode: Int32
    var sceneCut: Int32
    var strength: Float
    var masking: Float
    var splitEnabled: Int32
    var splitPos: Float
    var _pad: Float = 0
    var viewportSize: SIMD2<Float>
    var contentOrigin: SIMD2<Float>
    var contentSize: SIMD2<Float>
}

struct TelemetrySnapshot {
    var outputFps: Double = 0
    var sourceFps: Double = 24
    var frameMs: Double = 16.7
    var flowMs: Double = 0
    var sceneCuts: Int = 0
    var dupsSkipped: Int = 0
    var flowGrid: String = "168 × 94"
    var history: [Double] = []
}

final class MetalFlowEngine: NSObject, MTKViewDelegate {
    let device: MTLDevice
    private let commandQueue: MTLCommandQueue
    private let downsamplePSO: MTLComputePipelineState
    private let diffPSO: MTLComputePipelineState
    private let matchPSO: MTLComputePipelineState
    private let smoothPSO: MTLComputePipelineState
    private let renderPSO: MTLRenderPipelineState

    private var texPrev: MTLTexture?
    private var texCurr: MTLTexture?
    private var texStage: MTLTexture?
    private let diffTex: MTLTexture
    private var diffReadback = [UInt8](repeating: 0, count: 16 * 9 * 4)

    private var prevPyramid: [MTLTexture] = []
    private var currPyramid: [MTLTexture] = []
    private var flowPyramid: [MTLTexture] = []
    private var flowSmoothA: MTLTexture?
    private var flowSmoothB: MTLTexture?
    private var activeFlowTex: MTLTexture?

    private let frameLock = NSLock()
    private var sourceWidth = 1280
    private var sourceHeight = 720
    private var flowWidth = 168
    private var flowHeight = 94
    private var hasFrames = false
    private var isSceneCut = false
    private var lastFrameArrival = CACurrentMediaTime()
    private var frameIntervals: [Double] = [1.0 / 24.0]
    private var estimatedPeriod: Double = 1.0 / 24.0

    // Runtime settings
    var quality: FlowQuality = .balanced {
        didSet {
            if quality != oldValue {
                frameLock.lock()
                rebuildPyramids()
                frameLock.unlock()
            }
        }
    }
    var mode: InterpolationMode = .flow
    var strength: Float = 1.0
    var masking: Float = 0.55
    var sceneCutThreshold: Float = 0.18
    var dedupEnabled: Bool = true
    var splitEnabled: Bool = false
    var splitPos: Float = 0.5
    var isPlaying: Bool = true

    // Telemetry
    private var outputTimestamps: [Double] = []
    private var sourceTimestamps: [Double] = []
    private var frameHistory: [Double] = []
    private var lastRenderAt: Double = 0
    private var lastRenderMs: Double = 16.7
    private var lastFlowMs: Double = 0
    private var sceneCuts: Int = 0
    private var dupsSkipped: Int = 0
    private var lastTelemetryPush: Double = 0

    var onTick: ((Double) -> Void)?
    var onTelemetry: ((TelemetrySnapshot) -> Void)?
    weak var mtkView: MTKView?

    override init() {
        guard let dev = MTLCreateSystemDefaultDevice(),
              let queue = dev.makeCommandQueue(),
              let lib = dev.makeDefaultLibrary(),
              let downFn = lib.makeFunction(name: "downsampleKernel"),
              let diffFn = lib.makeFunction(name: "diffKernel"),
              let matchFn = lib.makeFunction(name: "blockMatchKernel"),
              let smoothFn = lib.makeFunction(name: "smoothFlowKernel"),
              let vertFn = lib.makeFunction(name: "vertexMain"),
              let fragFn = lib.makeFunction(name: "fragmentMain")
        else {
            fatalError("Metal device or OpticalFlow.metal shaders unavailable.")
        }

        self.device = dev
        self.commandQueue = queue
        self.downsamplePSO = try! dev.makeComputePipelineState(function: downFn)
        self.diffPSO = try! dev.makeComputePipelineState(function: diffFn)
        self.matchPSO = try! dev.makeComputePipelineState(function: matchFn)
        self.smoothPSO = try! dev.makeComputePipelineState(function: smoothFn)

        let rpd = MTLRenderPipelineDescriptor()
        rpd.vertexFunction = vertFn
        rpd.fragmentFunction = fragFn
        rpd.colorAttachments[0].pixelFormat = .bgra8Unorm
        self.renderPSO = try! dev.makeRenderPipelineState(descriptor: rpd)

        let diffDesc = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .rgba8Unorm, width: 16, height: 9, mipmapped: false
        )
        diffDesc.usage = [.shaderWrite, .shaderRead]
        diffDesc.storageMode = .shared
        self.diffTex = dev.makeTexture(descriptor: diffDesc)!

        super.init()
        rebuildFrameTextures(width: sourceWidth, height: sourceHeight)
        rebuildPyramids()
    }

    private func makeTex(width: Int, height: Int, format: MTLPixelFormat, usage: MTLTextureUsage) -> MTLTexture {
        let desc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: format, width: max(1, width), height: max(1, height), mipmapped: false)
        desc.usage = usage
        desc.storageMode = .shared
        return device.makeTexture(descriptor: desc)!
    }

    private func rebuildFrameTextures(width: Int, height: Int) {
        texPrev = makeTex(width: width, height: height, format: .bgra8Unorm, usage: [.shaderRead])
        texCurr = makeTex(width: width, height: height, format: .bgra8Unorm, usage: [.shaderRead])
        texStage = makeTex(width: width, height: height, format: .bgra8Unorm, usage: [.shaderRead])
    }

    private func rebuildPyramids() {
        let aspect = max(0.25, min(4.0, Double(sourceWidth) / Double(max(1, sourceHeight))))
        var w = aspect >= 1 ? quality.baseMaxDim : max(24, Int(round(Double(quality.baseMaxDim) * aspect)))
        var h = aspect >= 1 ? max(24, Int(round(Double(w) / aspect))) : quality.baseMaxDim
        w = max(32, w + (w % 2))
        h = max(24, h + (h % 2))
        flowWidth = w
        flowHeight = h

        prevPyramid = []
        currPyramid = []
        flowPyramid = []
        for i in 0..<quality.levels {
            let lw = max(16, Int(round(Double(w) / pow(2.0, Double(i)))))
            let lh = max(12, Int(round(Double(h) / pow(2.0, Double(i)))))
            prevPyramid.append(makeTex(width: lw, height: lh, format: .rgba16Float, usage: [.shaderRead, .shaderWrite]))
            currPyramid.append(makeTex(width: lw, height: lh, format: .rgba16Float, usage: [.shaderRead, .shaderWrite]))
            flowPyramid.append(makeTex(width: lw, height: lh, format: .rgba16Float, usage: [.shaderRead, .shaderWrite]))
        }
        flowSmoothA = makeTex(width: w, height: h, format: .rgba16Float, usage: [.shaderRead, .shaderWrite])
        flowSmoothB = makeTex(width: w, height: h, format: .rgba16Float, usage: [.shaderRead, .shaderWrite])
        activeFlowTex = flowSmoothA
    }

    func resetCounters() {
        frameLock.lock()
        sceneCuts = 0
        dupsSkipped = 0
        sourceTimestamps = []
        outputTimestamps = []
        frameIntervals = [1.0 / 24.0]
        estimatedPeriod = 1.0 / 24.0
        frameLock.unlock()
    }

    func ingestBGRA(bytes: UnsafePointer<UInt8>, width: Int, height: Int, bytesPerRow: Int, reset: Bool, isDemo: Bool) {
        guard width > 0, height > 0 else { return }
        let now = CACurrentMediaTime()

        frameLock.lock()
        defer { frameLock.unlock() }

        let sizeChanged = width != sourceWidth || height != sourceHeight
        if sizeChanged {
            sourceWidth = width
            sourceHeight = height
            rebuildFrameTextures(width: width, height: height)
            rebuildPyramids()
        }

        let region = MTLRegionMake2D(0, 0, width, height)

        if reset || !hasFrames || sizeChanged {
            texPrev?.replace(region: region, mipmapLevel: 0, withBytes: bytes, bytesPerRow: bytesPerRow)
            texCurr?.replace(region: region, mipmapLevel: 0, withBytes: bytes, bytesPerRow: bytesPerRow)
            runPyramidAndFlow(rebuildPrev: true)
            hasFrames = true
            isSceneCut = false
            lastFrameArrival = now
            return
        }

        texStage?.replace(region: region, mipmapLevel: 0, withBytes: bytes, bytesPerRow: bytesPerRow)

        // Compute compact 16x9 MAD on GPU
        let mad = measureMad(prev: texCurr!, curr: texStage!)
        if !isDemo && dedupEnabled && mad < 0.0032 {
            dupsSkipped += 1
            return
        }

        // Rotate textures and pyramid arrays cleanly
        let oldPrev = texPrev
        texPrev = texCurr
        texCurr = texStage
        texStage = oldPrev

        let oldPyr = prevPyramid
        prevPyramid = currPyramid
        currPyramid = oldPyr

        isSceneCut = mad >= sceneCutThreshold
        if isSceneCut {
            sceneCuts += 1
            runPyramidOnly(src: texCurr!, target: currPyramid)
            lastFlowMs = 0
        } else {
            runPyramidAndFlow(rebuildPrev: false)
        }

        let dt = now - lastFrameArrival
        if dt > 0.006 && dt < 0.26 {
            frameIntervals.append(dt)
            if frameIntervals.count > 14 { frameIntervals.removeFirst() }
            let sorted = frameIntervals.sorted()
            estimatedPeriod = sorted[sorted.count / 2]
        }
        lastFrameArrival = now
        sourceTimestamps.append(now)
        let cut = now - 1.5
        while let first = sourceTimestamps.first, first < cut { sourceTimestamps.removeFirst() }
    }

    private func dispatch2D(_ encoder: MTLComputeCommandEncoder, pso: MTLComputePipelineState, width: Int, height: Int) {
        let tw = max(1, min(pso.threadExecutionWidth, 16))
        let th = max(1, min(pso.maxTotalThreadsPerThreadgroup / tw, 16))
        let threadsPerGroup = MTLSize(width: tw, height: th, depth: 1)
        let groups = MTLSize(width: (width + tw - 1) / tw, height: (height + th - 1) / th, depth: 1)
        encoder.dispatchThreadgroups(groups, threadsPerThreadgroup: threadsPerGroup)
    }

    private func measureMad(prev: MTLTexture, curr: MTLTexture) -> Float {
        guard let cb = commandQueue.makeCommandBuffer(),
              let enc = cb.makeComputeCommandEncoder() else { return 0 }
        enc.setComputePipelineState(diffPSO)
        enc.setTexture(prev, index: 0)
        enc.setTexture(curr, index: 1)
        enc.setTexture(diffTex, index: 2)
        dispatch2D(enc, pso: diffPSO, width: 16, height: 9)
        enc.endEncoding()
        cb.commit()
        cb.waitUntilCompleted()

        diffTex.getBytes(&diffReadback, bytesPerRow: 16 * 4, from: MTLRegionMake2D(0, 0, 16, 9), mipmapLevel: 0)
        var sum = 0
        for i in 0..<(16 * 9) { sum += Int(diffReadback[i * 4]) }
        return Float(sum) / Float(16 * 9 * 255)
    }

    private func runPyramidOnly(src: MTLTexture, target: [MTLTexture]) {
        guard let cb = commandQueue.makeCommandBuffer(),
              let enc = cb.makeComputeCommandEncoder() else { return }
        enc.setComputePipelineState(downsamplePSO)
        var input = src
        for lvl in target {
            enc.setTexture(input, index: 0)
            enc.setTexture(lvl, index: 1)
            dispatch2D(enc, pso: downsamplePSO, width: lvl.width, height: lvl.height)
            input = lvl
        }
        enc.endEncoding()
        cb.commit()
    }

    private func runPyramidAndFlow(rebuildPrev: Bool) {
        guard let texP = texPrev, let texC = texCurr,
              let smoothA = flowSmoothA, let smoothB = flowSmoothB,
              let cb = commandQueue.makeCommandBuffer(),
              let enc = cb.makeComputeCommandEncoder() else { return }

        let t0 = CACurrentMediaTime()

        // 1. Build downsampled pyramids
        enc.setComputePipelineState(downsamplePSO)
        if rebuildPrev {
            var inputP = texP
            for lvl in prevPyramid {
                enc.setTexture(inputP, index: 0)
                enc.setTexture(lvl, index: 1)
                dispatch2D(enc, pso: downsamplePSO, width: lvl.width, height: lvl.height)
                inputP = lvl
            }
        }
        var inputC = texC
        for lvl in currPyramid {
            enc.setTexture(inputC, index: 0)
            enc.setTexture(lvl, index: 1)
            dispatch2D(enc, pso: downsamplePSO, width: lvl.width, height: lvl.height)
            inputC = lvl
        }

        // 2. Coarse-to-fine symmetric block matching
        enc.setComputePipelineState(matchPSO)
        let levels = flowPyramid.count
        for i in stride(from: levels - 1, through: 0, by: -1) {
            let pLvl = prevPyramid[i]
            let cLvl = currPyramid[i]
            let outF = flowPyramid[i]
            let isCoarsest = (i == levels - 1)
            let isFinest = (i == 0)
            let coarseTex = isCoarsest ? smoothA : flowPyramid[i + 1]

            var mp = MatchParams(
                hasCoarse: isCoarsest ? 0 : 1,
                radius: Int32(isCoarsest ? quality.coarseRadius : quality.refineRadius),
                subpixel: (isFinest && quality.subpixel) ? 1 : 0,
                texelSize: SIMD2<Float>(1.0 / Float(pLvl.width), 1.0 / Float(pLvl.height)),
                coarseTexelSize: SIMD2<Float>(1.0 / Float(coarseTex.width), 1.0 / Float(coarseTex.height))
            )

            enc.setTexture(pLvl, index: 0)
            enc.setTexture(cLvl, index: 1)
            enc.setTexture(coarseTex, index: 2)
            enc.setTexture(outF, index: 3)
            enc.setBytes(&mp, length: MemoryLayout<MatchParams>.stride, index: 0)
            dispatch2D(enc, pso: matchPSO, width: outF.width, height: outF.height)
        }

        // 3. Edge-aware bilateral smoothing passes
        enc.setComputePipelineState(smoothPSO)
        var readTex = flowPyramid[0]
        var writeTex = smoothA
        for _ in 0..<quality.smoothPasses {
            enc.setTexture(readTex, index: 0)
            enc.setTexture(currPyramid[0], index: 1)
            enc.setTexture(writeTex, index: 2)
            dispatch2D(enc, pso: smoothPSO, width: writeTex.width, height: writeTex.height)
            readTex = writeTex
            writeTex = (writeTex === smoothA) ? smoothB : smoothA
        }

        activeFlowTex = readTex
        enc.endEncoding()
        cb.commit()
        lastFlowMs = (CACurrentMediaTime() - t0) * 1000.0
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

    func draw(in view: MTKView) {
        let now = CACurrentMediaTime()
        onTick?(now)

        guard let drawable = view.currentDrawable,
              let rpd = view.currentRenderPassDescriptor,
              let cb = commandQueue.makeCommandBuffer(),
              let enc = cb.makeRenderCommandEncoder(descriptor: rpd) else { return }

        frameLock.lock()
        let ready = hasFrames
        let pTex = texPrev
        let cTex = texCurr
        let fTex = activeFlowTex
        let srcW = sourceWidth
        let srcH = sourceHeight
        let cut = isSceneCut
        let alpha: Float = (!isPlaying || mode == .original)
            ? 1.0
            : Float(min(1.0, max(0.0, now - lastFrameArrival) / max(0.008, estimatedPeriod)))
        frameLock.unlock()

        if ready, let pT = pTex, let cT = cTex, let fT = fTex {
            let vw = Float(max(1, view.drawableSize.width))
            let vh = Float(max(1, view.drawableSize.height))
            let viewAspect = vw / vh
            let vidAspect = Float(srcW) / Float(max(1, srcH))
            var cw: Float = 1, ch: Float = 1
            if viewAspect > vidAspect {
                cw = vidAspect / viewAspect
            } else {
                ch = viewAspect / vidAspect
            }
            let origin = SIMD2<Float>((1 - cw) * 0.5, (1 - ch) * 0.5)

            var sp = SynthParams(
                alpha: alpha,
                mode: Int32(mode.rawValue),
                sceneCut: cut ? 1 : 0,
                strength: strength,
                masking: masking,
                splitEnabled: splitEnabled ? 1 : 0,
                splitPos: splitPos,
                viewportSize: SIMD2<Float>(vw, vh),
                contentOrigin: origin,
                contentSize: SIMD2<Float>(cw, ch)
            )

            enc.setRenderPipelineState(renderPSO)
            enc.setFragmentTexture(pT, index: 0)
            enc.setFragmentTexture(cT, index: 1)
            enc.setFragmentTexture(fT, index: 2)
            enc.setFragmentBytes(&sp, length: MemoryLayout<SynthParams>.stride, index: 0)
            enc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        }

        enc.endEncoding()
        cb.present(drawable)
        cb.commit()

        if isPlaying {
            if lastRenderAt > 0 {
                lastRenderMs = min(250, (now - lastRenderAt) * 1000.0)
            }
            lastRenderAt = now
            outputTimestamps.append(now)
            let cutoff = now - 1.5
            while let first = outputTimestamps.first, first < cutoff { outputTimestamps.removeFirst() }
            frameHistory.append(lastRenderMs)
            if frameHistory.count > 48 { frameHistory.removeFirst() }
        }

        if now - lastTelemetryPush > 0.2 {
            lastTelemetryPush = now
            let outFps = measureRate(outputTimestamps, now: now)
            frameLock.lock()
            let srcFps = measureRate(sourceTimestamps, now: now)
            let snap = TelemetrySnapshot(
                outputFps: isPlaying ? outFps : 0,
                sourceFps: srcFps > 0 ? srcFps : (1.0 / max(0.008, estimatedPeriod)),
                frameMs: lastRenderMs,
                flowMs: lastFlowMs,
                sceneCuts: sceneCuts,
                dupsSkipped: dupsSkipped,
                flowGrid: "\(flowWidth) × \(flowHeight)",
                history: frameHistory
            )
            frameLock.unlock()
            onTelemetry?(snap)
        }
    }

    private func measureRate(_ timestamps: [Double], now: Double) -> Double {
        guard timestamps.count >= 2, let first = timestamps.first else { return 0 }
        return Double(timestamps.count - 1) / max(0.25, now - first)
    }
}
