import MetalKit
import SwiftUI

struct MetalPlayerView: UIViewRepresentable {
    let engine: MetalFlowEngine
    let targetFps: Int

    func makeUIView(context: Context) -> MTKView {
        let view = MTKView()
        view.device = engine.device
        view.colorPixelFormat = .bgra8Unorm
        view.clearColor = MTLClearColor(red: 0.024, green: 0.027, blue: 0.031, alpha: 1.0)
        view.framebufferOnly = true
        view.isPaused = false
        view.enableSetNeedsDisplay = false
        view.preferredFramesPerSecond = targetFps
        view.delegate = engine
        view.backgroundColor = UIColor(red: 0.024, green: 0.027, blue: 0.031, alpha: 1.0)
        engine.mtkView = view
        return view
    }

    func updateUIView(_ uiView: MTKView, context: Context) {
        if uiView.preferredFramesPerSecond != targetFps {
            uiView.preferredFramesPerSecond = targetFps
        }
    }
}
