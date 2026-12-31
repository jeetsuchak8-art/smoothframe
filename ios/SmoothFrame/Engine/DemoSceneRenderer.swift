import CoreGraphics
import Foundation

final class DemoSceneRenderer {
    let width = 1280
    let height = 720
    let duration: Double = 13.0
    var sourceFps: Int = 24
    var sceneMode: String = "auto" // "auto" | "pan" | "pendulum"
    var currentTime: Double = 0

    private var lastFrameIndex: Int = -1
    private var buffer: [UInt8]
    private let context: CGContext

    private struct Building {
        let x: CGFloat
        let w: CGFloat
        let h: CGFloat
        let cols: Int
        let rows: Int
        let seed: Double
    }

    private let buildings: [Building]
    private let stars: [(x: CGFloat, y: CGFloat, r: CGFloat, a: CGFloat)]

    init() {
        var bytes = [UInt8](repeating: 0, count: width * height * 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        guard let ctx = bytes.withUnsafeMutableBytes({ raw in
            CGContext(
                data: raw.baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: colorSpace,
                bitmapInfo: bitmapInfo
            )
        }) else {
            fatalError("Failed to create DemoSceneRenderer CGContext")
        }
        self.buffer = bytes
        self.context = ctx

        var built: [Building] = []
        var x: CGFloat = 0
        var i = 0
        while x < 1600 {
            let w = 52 + CGFloat(Int(DemoSceneRenderer.rand(Double(i) * 3.1 + 7) * 78))
            let h = 95 + CGFloat(Int(DemoSceneRenderer.rand(Double(i) * 5.7 + 19) * 195))
            let cols = max(2, Int((w - 16) / 14))
            let rows = max(3, Int((h - 24) / 20))
            built.append(Building(x: x, w: w, h: h, cols: cols, rows: rows, seed: Double(i) * 17.3))
            x += w + 12 + CGFloat(Int(DemoSceneRenderer.rand(Double(i) * 2.3 + 41) * 34))
            i += 1
        }
        self.buildings = built

        self.stars = (0..<52).map { idx in
            let d = Double(idx)
            return (
                x: CGFloat(DemoSceneRenderer.rand(d * 1.9 + 3) * 1280),
                y: CGFloat(DemoSceneRenderer.rand(d * 4.3 + 11) * 290),
                r: CGFloat(0.8 + DemoSceneRenderer.rand(d * 7.1 + 5) * 1.4),
                a: CGFloat(0.28 + DemoSceneRenderer.rand(d * 9.7 + 23) * 0.55)
            )
        }
    }

    private static func rand(_ seed: Double) -> Double {
        let x = sin(seed * 127.1 + 311.7) * 43758.5453123
        return x - floor(x)
    }

    func seek(_ seconds: Double) {
        currentTime = ((seconds.truncatingRemainder(dividingBy: duration)) + duration)
            .truncatingRemainder(dividingBy: duration)
        lastFrameIndex = -1
    }

    func sample(force: Bool = false) -> (isNewFrame: Bool, bytes: UnsafePointer<UInt8>, bytesPerRow: Int) {
        let idx = Int(floor(currentTime * Double(sourceFps)))
        if !force && idx == lastFrameIndex {
            return buffer.withUnsafeBufferPointer { (false, $0.baseAddress!, width * 4) }
        }
        lastFrameIndex = idx
        let t = (Double(idx) / Double(sourceFps)).truncatingRemainder(dividingBy: duration)

        let usePendulum = sceneMode == "pendulum" || (sceneMode == "auto" && t >= duration * 0.5)
        context.saveGState()
        // Flip CoreGraphics coordinate origin to top-left so BGRA matches Metal directly
        context.translateBy(x: 0, y: CGFloat(height))
        context.scaleBy(x: 1, y: -1)

        if usePendulum {
            drawPendulum(t: t)
        } else {
            drawHorizon(t: t)
        }
        context.restoreGState()

        return buffer.withUnsafeBufferPointer { (true, $0.baseAddress!, width * 4) }
    }

    private func drawHorizon(t: Double) {
        let W = CGFloat(width), H = CGFloat(height)
        let cs = CGColorSpaceCreateDeviceRGB()
        let colors = [
            CGColor(red: 0.051, green: 0.082, blue: 0.133, alpha: 1),
            CGColor(red: 0.090, green: 0.149, blue: 0.220, alpha: 1),
            CGColor(red: 0.349, green: 0.290, blue: 0.247, alpha: 1),
            CGColor(red: 0.086, green: 0.078, blue: 0.078, alpha: 1)
        ] as CFArray
        if let grad = CGGradient(colorsSpace: cs, colors: colors, locations: [0, 0.45, 0.84, 1]) {
            context.drawLinearGradient(grad, start: .zero, end: CGPoint(x: 0, y: H), options: [])
        }

        // Stars
        for s in stars {
            var sx = (s.x - CGFloat(t * 18)).truncatingRemainder(dividingBy: W)
            if sx < 0 { sx += W }
            context.setFillColor(red: 0.90, green: 0.93, blue: 0.98, alpha: s.a)
            context.fillEllipse(in: CGRect(x: sx - s.r, y: s.y - s.r, width: s.r * 2, height: s.r * 2))
        }

        // Sun disc + glow
        let sunX = 890 - CGFloat((t * 14).truncatingRemainder(dividingBy: 140))
        let sunY = 238 + CGFloat(sin(t * 0.55) * 8)
        context.setFillColor(red: 0.96, green: 0.77, blue: 0.44, alpha: 0.18)
        context.fillEllipse(in: CGRect(x: sunX - 110, y: sunY - 110, width: 220, height: 220))
        context.setFillColor(red: 0.976, green: 0.831, blue: 0.553, alpha: 1)
        context.fillEllipse(in: CGRect(x: sunX - 42, y: sunY - 42, width: 84, height: 84))

        // Far & mid horizon bands
        context.setFillColor(red: 0.106, green: 0.153, blue: 0.204, alpha: 1)
        context.fill(CGRect(x: 0, y: 392, width: W, height: H - 392))
        context.setFillColor(red: 0.075, green: 0.106, blue: 0.141, alpha: 1)
        context.fill(CGRect(x: 0, y: 468, width: W, height: H - 468))

        // Scrolling skyline
        let scrollCity = CGFloat((t * 230).truncatingRemainder(dividingBy: 1600))
        let groundY: CGFloat = 588
        for copy in -1...1 {
            for b in buildings {
                let bx = b.x + CGFloat(copy * 1600) - scrollCity
                if bx + b.w < -40 || bx > W + 40 { continue }
                let by = groundY - b.h
                context.setFillColor(red: 0.055, green: 0.075, blue: 0.098, alpha: 1)
                context.fill(CGRect(x: bx, y: by, width: b.w, height: b.h))
                context.setFillColor(red: 0.957, green: 0.769, blue: 0.463, alpha: 0.16)
                context.fill(CGRect(x: bx + b.w - 2, y: by, width: 2, height: b.h))

                let stepX = (b.w - 20) / CGFloat(b.cols)
                let stepY = (b.h - 28) / CGFloat(b.rows)
                for r in 0..<b.rows {
                    for c in 0..<b.cols {
                        let lit = DemoSceneRenderer.rand(b.seed + Double(r * 11) + Double(c) * 3.7)
                        if lit > 0.64 {
                            if lit > 0.88 {
                                context.setFillColor(red: 0.94, green: 0.745, blue: 0.404, alpha: 1)
                            } else {
                                context.setFillColor(red: 0.91, green: 0.80, blue: 0.60, alpha: 0.36)
                            }
                            context.fill(CGRect(
                                x: bx + 11 + CGFloat(c) * stepX,
                                y: by + 15 + CGFloat(r) * stepY,
                                width: max(4, stepX - 6),
                                height: max(6, stepY - 8)
                            ))
                        }
                    }
                }
            }
        }

        // Foreground rail deck
        context.setFillColor(red: 0.047, green: 0.055, blue: 0.067, alpha: 1)
        context.fill(CGRect(x: 0, y: groundY, width: W, height: H - groundY))

        // Fast light runner pod
        let podPhase = (t.truncatingRemainder(dividingBy: 3.2)) / 3.2
        let podX = -260 + CGFloat(podPhase) * (W + 520)
        let podY = groundY - 38
        context.setFillColor(red: 0.85, green: 0.875, blue: 0.90, alpha: 1)
        let podPath = CGPath(roundedRect: CGRect(x: podX, y: podY, width: 172, height: 28), cornerWidth: 8, cornerHeight: 8, transform: nil)
        context.addPath(podPath)
        context.fillPath()
        context.setFillColor(red: 0.898, green: 0.663, blue: 0.235, alpha: 1)
        context.fill(CGRect(x: podX + 158, y: podY + 13, width: 12, height: 6))

        // Orbiting spheres (tests smooth curved tracking)
        let cx: CGFloat = 270, cy: CGFloat = 225
        let ang = t * 1.9
        context.setStrokeColor(red: 0.91, green: 0.93, blue: 0.96, alpha: 0.16)
        context.setLineWidth(1.5)
        context.strokeEllipse(in: CGRect(x: cx - 108, y: cy - 108, width: 216, height: 216))

        let ox = cx + CGFloat(cos(ang)) * 108
        let oy = cy + CGFloat(sin(ang)) * 108
        context.setStrokeColor(red: 0.95, green: 0.96, blue: 0.97, alpha: 0.65)
        context.setLineWidth(2.5)
        context.move(to: CGPoint(x: cx, y: cy))
        context.addLine(to: CGPoint(x: ox, y: oy))
        context.strokePath()

        context.setFillColor(red: 0.898, green: 0.663, blue: 0.235, alpha: 1)
        context.fillEllipse(in: CGRect(x: ox - 22, y: oy - 22, width: 44, height: 44))

        let ox2 = cx + CGFloat(cos(-ang * 1.5 + 1.2)) * 62
        let oy2 = cy + CGFloat(sin(-ang * 1.5 + 1.2)) * 62
        context.setFillColor(red: 0.86, green: 0.89, blue: 0.93, alpha: 1)
        context.fillEllipse(in: CGRect(x: ox2 - 13, y: oy2 - 13, width: 26, height: 26))

        drawTicker(t: t, darkBg: true)
    }

    private func drawPendulum(t: Double) {
        let W = CGFloat(width), H = CGFloat(height)
        // Bright stone studio backdrop for strong scene-cut contrast
        context.setFillColor(red: 0.83, green: 0.81, blue: 0.77, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: W, height: H))

        // Diagonal moving light stripes
        context.setFillColor(red: 1, green: 0.99, blue: 0.96, alpha: 0.28)
        let shift = CGFloat((t * 140).truncatingRemainder(dividingBy: 220))
        var x: CGFloat = -220
        while x < W + 220 {
            context.beginPath()
            context.move(to: CGPoint(x: x + shift, y: 0))
            context.addLine(to: CGPoint(x: x + shift + 68, y: 0))
            context.addLine(to: CGPoint(x: x + shift - 110, y: H))
            context.addLine(to: CGPoint(x: x + shift - 178, y: H))
            context.closePath()
            context.fillPath()
            x += 220
        }

        // Opposite-direction sliding cards (occlusion stress test)
        let s1 = CGFloat((t * 255).truncatingRemainder(dividingBy: 190))
        let s2 = CGFloat((t * 215).truncatingRemainder(dividingBy: 190))
        for i in -1..<9 {
            if i % 2 == 0 {
                context.setFillColor(red: 0.106, green: 0.118, blue: 0.137, alpha: 1)
            } else {
                context.setFillColor(red: 0.722, green: 0.463, blue: 0.110, alpha: 1)
            }
            context.fill(CGRect(x: CGFloat(i * 190) + s1, y: 152, width: 108, height: 42))

            if i % 2 == 0 {
                context.setFillColor(red: 0.192, green: 0.216, blue: 0.251, alpha: 1)
            } else {
                context.setFillColor(red: 0.957, green: 0.941, blue: 0.910, alpha: 1)
            }
            context.fill(CGRect(x: W - (CGFloat(i * 190) + s2), y: 236, width: 118, height: 38))
        }

        // Dual swinging pendulums
        let pivots: [(x: CGFloat, len: CGFloat, phase: Double, speed: Double, gold: Bool)] = [
            (W * 0.34, 392, 0, 2.35, false),
            (W * 0.66, 360, .pi * 0.65, 2.85, true)
        ]
        for p in pivots {
            let sw = sin(t * p.speed + p.phase) * 0.66
            let bx = p.x + CGFloat(sin(sw)) * p.len
            let by: CGFloat = 58 + CGFloat(cos(sw)) * p.len

            context.setFillColor(red: 0.11, green: 0.09, blue: 0.07, alpha: 0.16)
            context.fillEllipse(in: CGRect(x: bx - 44, y: 549, width: 88, height: 22))

            context.setStrokeColor(red: 0.11, green: 0.12, blue: 0.13, alpha: 0.72)
            context.setLineWidth(3.5)
            context.move(to: CGPoint(x: p.x, y: 58))
            context.addLine(to: CGPoint(x: bx, y: by))
            context.strokePath()

            if p.gold {
                context.setFillColor(red: 0.71, green: 0.447, blue: 0.078, alpha: 1)
            } else {
                context.setFillColor(red: 0.09, green: 0.098, blue: 0.114, alpha: 1)
            }
            context.fillEllipse(in: CGRect(x: bx - 40, y: by - 40, width: 80, height: 80))

            context.setFillColor(red: 1, green: 1, blue: 1, alpha: 0.85)
            context.fillEllipse(in: CGRect(x: bx - 6, y: by - 6, width: 12, height: 12))
        }

        // Bouncing puck
        let px = W * 0.5 + CGFloat(sin(t * 2.1) * 280)
        let py = 516 - CGFloat(abs(sin(t * 3.8)) * 120)
        context.setFillColor(red: 0.09, green: 0.098, blue: 0.114, alpha: 1)
        context.fillEllipse(in: CGRect(x: px - 22, y: py - 22, width: 44, height: 44))
        context.setStrokeColor(red: 0.95, green: 0.93, blue: 0.89, alpha: 1)
        context.setLineWidth(3)
        context.strokeEllipse(in: CGRect(x: px - 12, y: py - 12, width: 24, height: 24))

        drawTicker(t: t, darkBg: false)
    }

    private func drawTicker(t: Double, darkBg: Bool) {
        let W = CGFloat(width), barY: CGFloat = 612
        context.setFillColor(red: darkBg ? 0.063 : 0.114, green: darkBg ? 0.075 : 0.122, blue: darkBg ? 0.094 : 0.137, alpha: 1)
        context.fill(CGRect(x: 0, y: barY, width: W, height: 78))

        let scroll = CGFloat((t * 280).truncatingRemainder(dividingBy: 84))
        var x: CGFloat = -84
        while x < W + 84 {
            context.setFillColor(red: 0.90, green: 0.67, blue: 0.24, alpha: 1)
            context.fill(CGRect(x: x + scroll, y: barY + 18, width: 18, height: 24))
            context.setFillColor(red: 0.94, green: 0.95, blue: 0.96, alpha: 0.30)
            context.fill(CGRect(x: x + scroll + 38, y: barY + 25, width: 28, height: 10))
            x += 84
        }
    }
}
