import SwiftUI
import UniformTypeIdentifiers

struct ContentView: View {
    @EnvironmentObject private var player: PlayerController
    @State private var showControls = true
    @State private var showInspector = false
    @State private var showQueue = false
    @State private var scrubValue: Double = 0
    @State private var isDraggingScrubber = false

    private let accent = Color(red: 0.898, green: 0.663, blue: 0.235) // #e5a93c
    private let bg = Color(red: 0.043, green: 0.047, blue: 0.055)
    private let surface = Color(red: 0.075, green: 0.082, blue: 0.094)

    var body: some View {
        ZStack {
            Color(red: 0.024, green: 0.027, blue: 0.031).ignoresSafeArea()

            // Full-bleed Metal Optical Flow Stage
            MetalPlayerView(engine: player.metalEngine, targetFps: player.targetFps)
                .ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        showControls.toggle()
                    }
                }
                .gesture(
                    DragGesture(minimumDistance: 12)
                        .onChanged { value in
                            guard player.splitEnabled else { return }
                            let w = max(1, UIScreen.main.bounds.width)
                            player.splitPos = Double(max(0.05, min(0.95, value.location.x / w)))
                        }
                )

            // Split Comparison corner labels
            if player.splitEnabled {
                VStack {
                    HStack {
                        labelBadge("Original · \(Int(round(player.sourceFpsNominal))) fps", isAccent: false)
                        Spacer()
                        labelBadge("\(player.mode.label) · \(player.targetFps) fps", isAccent: true)
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, showControls ? 64 : 16)
                    Spacer()
                }
                .allowsHitTesting(false)
            }

            // Subtitle Overlay (.srt / .vtt)
            if !player.activeSubtitleText.isEmpty {
                VStack {
                    Spacer()
                    Text(player.activeSubtitleText)
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundColor(.white)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                        .background(Color.black.opacity(0.76))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                        .padding(.horizontal, 24)
                        .padding(.bottom, showControls ? 132 : 34)
                }
                .allowsHitTesting(false)
            }

            // Overlay HUD (Top + Bottom Transport)
            if showControls {
                VStack(spacing: 0) {
                    topBar
                    Spacer()
                    bottomTransport
                }
                .transition(.opacity)
            }

            // Diagnostic Status Toast (picker & open feedback)
            if let toast = player.statusToast {
                VStack {
                    HStack(spacing: 8) {
                        Image(systemName: "info.circle.fill")
                            .font(.caption)
                            .foregroundColor(accent)
                        Text(toast)
                            .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                            .foregroundColor(.white)
                            .lineLimit(2)
                        Button {
                            player.statusToast = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2)
                                .foregroundColor(.white.opacity(0.65))
                                .padding(2)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(Color.black.opacity(0.84))
                    .overlay(Capsule().stroke(accent.opacity(0.45), lineWidth: 1))
                    .clipShape(Capsule())
                    .padding(.horizontal, 16)
                    .padding(.top, showControls ? 66 : 16)
                    Spacer()
                }
                .zIndex(95)
            }

            // Loading Spinner
            if player.isLoadingFile {
                ProgressView(player.loadingMessage)
                    .tint(accent)
                    .foregroundColor(.white)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)
                    .background(.ultraThinMaterial)
                    .clipShape(Capsule())
                    .zIndex(90)
            }

            // Error Banner (always above controls)
            if let err = player.errorMessage {
                VStack {
                    Spacer()
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundColor(Color(red: 0.886, green: 0.427, blue: 0.361))
                        Text(err)
                            .font(.caption)
                            .foregroundColor(.white)
                            .lineLimit(6)
                            .textSelection(.enabled)
                        Spacer(minLength: 4)
                        Button {
                            player.errorMessage = nil
                        } label: {
                            Image(systemName: "xmark")
                                .foregroundColor(.white.opacity(0.7))
                                .padding(4)
                        }
                    }
                    .padding(12)
                    .background(Color(red: 0.14, green: 0.06, blue: 0.06).opacity(0.95))
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .padding(.horizontal, 16)
                    .padding(.bottom, showControls ? 138 : 30)
                }
                .zIndex(100)
            }
        }
        .preferredColorScheme(.dark)
        .sheet(isPresented: $showInspector) {
            InspectorSheet(accent: accent, bg: bg, surface: surface, onPickSub: {
                showInspector = false
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                    openSubtitlePicker()
                }
            })
            .environmentObject(player)
        }
        .sheet(isPresented: $showQueue) {
            QueueSheet(accent: accent, bg: bg, onAdd: {
                showQueue = false
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                    openVideoPicker(asCopy: true, multiple: false)
                }
            })
            .environmentObject(player)
        }
    }

    private func openVideoPicker(asCopy: Bool, multiple: Bool) {
        DocumentPickerPresenter.present(
            contentTypes: [.item],
            allowsMultipleSelection: multiple,
            asCopy: asCopy,
            onPick: { urls in
                player.handleIncomingURLs(urls)
            },
            onEvent: { event in
                player.recordStatus(event, autoClear: event == "Picker cancelled" || event == "Picker dismissed")
            }
        )
    }

    private func openSubtitlePicker() {
        DocumentPickerPresenter.present(
            contentTypes: [.item],
            allowsMultipleSelection: false,
            asCopy: true,
            onPick: { urls in
                if let first = urls.first {
                    player.loadSubtitle(url: first)
                }
            },
            onEvent: { event in
                player.recordStatus(event, autoClear: event == "Picker cancelled" || event == "Picker dismissed")
            }
        )
    }

    private func labelBadge(_ text: String, isAccent: Bool) -> some View {
        Text(text)
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
            .foregroundColor(isAccent ? accent : .white)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Color.black.opacity(0.68))
            .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    private var topBar: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(player.mediaTitle)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundColor(.white)
                    .lineLimit(1)
                HStack(spacing: 6) {
                    Text("\(Int(round(player.sourceFpsNominal))) → \(player.mode == .original ? Int(round(player.sourceFpsNominal)) : player.targetFps) fps")
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .foregroundColor(accent)
                    Text("·")
                        .foregroundColor(.white.opacity(0.35))
                    Text("\(String(format: "%.0f", player.telemetry.outputFps)) live")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundColor(.white.opacity(0.65))
                    Text("·")
                        .foregroundColor(.white.opacity(0.35))
                    Text(player.appVersion)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundColor(.white.opacity(0.5))
                }
                .lineLimit(1)
                .minimumScaleFactor(0.75)
            }

            Spacer()

            Menu {
                Button {
                    openVideoPicker(asCopy: true, multiple: false)
                } label: {
                    Label("Import Copy (Recommended)", systemImage: "square.and.arrow.down")
                }
                Button {
                    openVideoPicker(asCopy: false, multiple: false)
                } label: {
                    Label("Open In-Place (Large Files)", systemImage: "doc")
                }
                Button {
                    openVideoPicker(asCopy: false, multiple: true)
                } label: {
                    Label("Add Multiple to Queue", systemImage: "plus.square.on.square")
                }
                Divider()
                Button {
                    showQueue = true
                } label: {
                    Label("SmoothFrame Folder (VLC-style)", systemImage: "folder")
                }
                Button {
                    openSubtitlePicker()
                } label: {
                    Label("Load Subtitles (.SRT / .VTT)", systemImage: "captions.bubble")
                }
            } label: {
                Label("Open", systemImage: "folder.badge.plus")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundColor(Color(red: 0.07, green: 0.05, blue: 0.02))
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .background(accent)
                    .clipShape(Capsule())
            }

            Button {
                showQueue = true
            } label: {
                Image(systemName: "list.bullet")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundColor(.white)
                    .frame(width: 34, height: 34)
                    .background(Color.white.opacity(0.12))
                    .clipShape(Circle())
            }

            Button {
                showInspector = true
            } label: {
                Image(systemName: "slider.horizontal.3")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundColor(accent)
                    .frame(width: 34, height: 34)
                    .background(accent.opacity(0.16))
                    .clipShape(Circle())
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(
            LinearGradient(colors: [Color.black.opacity(0.78), Color.black.opacity(0)], startPoint: .top, endPoint: .bottom)
        )
    }

    private var bottomTransport: some View {
        VStack(spacing: 8) {
            // Scrubber
            VStack(spacing: 2) {
                Slider(
                    value: Binding(
                        get: { isDraggingScrubber ? scrubValue : player.currentTime },
                        set: { newVal in
                            scrubValue = newVal
                            if !isDraggingScrubber {
                                player.beginScrub()
                                isDraggingScrubber = true
                            }
                        }
                    ),
                    in: 0...max(1, player.duration),
                    onEditingChanged: { editing in
                        if !editing && isDraggingScrubber {
                            isDraggingScrubber = false
                            player.endScrub(at: scrubValue)
                        }
                    }
                )
                .tint(accent)

                HStack {
                    Text(formatTime(isDraggingScrubber ? scrubValue : player.currentTime))
                    Spacer()
                    Text(formatTime(player.duration))
                }
                .font(.system(size: 11, design: .monospaced))
                .foregroundColor(.white.opacity(0.75))
            }

            // Primary Controls Row
            HStack(spacing: 12) {
                Button { player.stepFrame(direction: -1) } label: {
                    Image(systemName: "backward.frame.fill")
                        .font(.system(size: 16))
                        .foregroundColor(.white.opacity(0.9))
                }

                Button { player.togglePlay() } label: {
                    Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                        .font(.system(size: 20))
                        .foregroundColor(.white)
                        .frame(width: 42, height: 42)
                        .background(Color.white.opacity(0.16))
                        .clipShape(Circle())
                }

                Button { player.stepFrame(direction: 1) } label: {
                    Image(systemName: "forward.frame.fill")
                        .font(.system(size: 16))
                        .foregroundColor(.white.opacity(0.9))
                }

                Spacer(minLength: 4)

                // Quick Mode Picker
                HStack(spacing: 2) {
                    ForEach(InterpolationMode.allCases) { m in
                        Button {
                            player.mode = m
                        } label: {
                            Text(m.label)
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundColor(player.mode == m ? accent : .white.opacity(0.65))
                                .padding(.horizontal, 7)
                                .padding(.vertical, 6)
                                .background(player.mode == m ? Color.white.opacity(0.14) : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: 6))
                        }
                    }
                }
                .padding(2)
                .background(Color.black.opacity(0.45))
                .clipShape(RoundedRectangle(cornerRadius: 8))

                // Split Toggle
                Button {
                    player.splitEnabled.toggle()
                } label: {
                    Image(systemName: "rectangle.split.2x1")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundColor(player.splitEnabled ? accent : .white.opacity(0.8))
                        .frame(width: 32, height: 32)
                        .background(player.splitEnabled ? accent.opacity(0.18) : Color.clear)
                        .clipShape(RoundedRectangle(cornerRadius: 7))
                }

                // Target 60 / 120 ProMotion Toggle
                Button {
                    player.targetFps = (player.targetFps == 60) ? 120 : 60
                } label: {
                    Text("\(player.targetFps)")
                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                        .foregroundColor(player.targetFps == 120 ? accent : .white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 6)
                        .background(Color.white.opacity(0.12))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 16)
        .padding(.bottom, 12)
        .background(
            LinearGradient(colors: [Color.black.opacity(0), Color.black.opacity(0.86)], startPoint: .top, endPoint: .bottom)
        )
    }

    private func formatTime(_ sec: Double) -> String {
        guard sec.isFinite, sec >= 0 else { return "00:00.00" }
        let total = Int(sec)
        let hrs = total / 3600
        let mins = (total % 3600) / 60
        let secs = total % 60
        if hrs > 0 {
            return String(format: "%d:%02d:%02d", hrs, mins, secs)
        }
        let hundredths = Int((sec - Double(total)) * 100)
        return String(format: "%02d:%02d.%02d", mins, secs, hundredths)
    }
}

private struct InspectorSheet: View {
    @EnvironmentObject private var player: PlayerController
    @Environment(\.dismiss) private var dismiss
    let accent: Color
    let bg: Color
    let surface: Color
    let onPickSub: () -> Void

    var body: some View {
        NavigationStack {
            List {
                // Live Telemetry
                Section("Live Telemetry · Metal GPU") {
                    LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
                        metricCell("Output", String(format: "%.1f", player.telemetry.outputFps), "fps", isAccent: true)
                        metricCell("Source", String(format: "%.1f", player.telemetry.sourceFps), "fps", isAccent: false)
                        metricCell("Frame Time", String(format: "%.1f", player.telemetry.frameMs), "ms", isAccent: false)
                        metricCell("Cuts Caught", "\(player.telemetry.sceneCuts)", "\(player.telemetry.dupsSkipped) dups", isAccent: false)
                    }
                    .padding(.vertical, 4)

                    SparklineView(values: player.telemetry.history, color: accent)
                        .frame(height: 36)
                }

                // Engine Settings
                Section("Interpolation Engine") {
                    Picker("Search Quality", selection: $player.quality) {
                        ForEach(FlowQuality.allCases) { q in
                            Text(q.label).tag(q)
                        }
                    }
                    .pickerStyle(.segmented)

                    Picker("Target FPS (ProMotion)", selection: $player.targetFps) {
                        Text("60 fps").tag(60)
                        Text("120 fps").tag(120)
                    }
                    .pickerStyle(.segmented)

                    VStack(alignment: .leading) {
                        HStack {
                            Text("Motion Strength")
                            Spacer()
                            Text("\(Int(round(player.strength * 100)))%").monospacedDigit().foregroundColor(.secondary)
                        }
                        Slider(value: $player.strength, in: 0...1, step: 0.05).tint(accent)
                    }

                    VStack(alignment: .leading) {
                        HStack {
                            Text("Artifact Masking")
                            Spacer()
                            Text(String(format: "%.2f", player.masking)).monospacedDigit().foregroundColor(.secondary)
                        }
                        Slider(value: $player.masking, in: 0...1, step: 0.05).tint(accent)
                    }

                    VStack(alignment: .leading) {
                        HStack {
                            Text("Scene-Cut Threshold")
                            Spacer()
                            Text(String(format: "%.2f", player.sceneCutThreshold)).monospacedDigit().foregroundColor(.secondary)
                        }
                        Slider(value: $player.sceneCutThreshold, in: 0.06...0.45, step: 0.01).tint(accent)
                    }

                    Toggle("Deduplicate Frames (Anime 2s/3s)", isOn: $player.dedupEnabled)
                        .tint(accent)
                }

                // Playback & Audio
                Section("Playback & Audio") {
                    Picker("Speed", selection: $player.playbackRate) {
                        Text("0.25×").tag(0.25)
                        Text("0.5×").tag(0.5)
                        Text("1.0×").tag(1.0)
                        Text("1.5×").tag(1.5)
                        Text("2.0×").tag(2.0)
                    }
                    Toggle("Loop Video", isOn: $player.loopEnabled).tint(accent)
                    Toggle("Mute Audio", isOn: $player.isMuted).tint(accent)

                    if player.audioTracks.count > 1 {
                        Picker("Audio Track", selection: Binding(
                            get: { player.activeAudioTrackIndex },
                            set: { player.selectAudioTrack($0) }
                        )) {
                            ForEach(player.audioTracks) { track in
                                Text("\(track.language) · \(track.codec) · \(track.channels)ch").tag(track.streamIndex)
                            }
                        }
                    }
                }

                // Subtitles
                Section("Subtitles (.SRT / .VTT)") {
                    Button("Load Subtitle File…", action: onPickSub)
                    if !player.subtitleCues.isEmpty {
                        Toggle("\(player.subtitleFileName) (\(player.subtitleCues.count))", isOn: $player.subtitlesEnabled)
                            .tint(accent)
                        Button("Clear Subtitles", role: .destructive) {
                            player.clearSubtitles()
                        }
                    }
                }

                // Demo Source Controls
                if player.isDemo {
                    Section("Demo Calibration Reel") {
                        Picker("Simulated Source FPS", selection: $player.demoSourceFps) {
                            Text("12").tag(12)
                            Text("15").tag(15)
                            Text("24").tag(24)
                            Text("30").tag(30)
                        }
                        .pickerStyle(.segmented)

                        Picker("Scene", selection: $player.demoSceneMode) {
                            Text("Auto").tag("auto")
                            Text("Horizon").tag("pan")
                            Text("Pendulum").tag("pendulum")
                        }
                        .pickerStyle(.segmented)
                    }
                } else {
                    Section {
                        Button("Return to Motion Calibration Reel") {
                            player.useDemoReel()
                            dismiss()
                        }
                    }
                }

                // Source Details
                Section("Source Details") {
                    detailRow("App Version", player.appVersion)
                    detailRow("Resolution", "\(player.videoWidth) × \(player.videoHeight)")
                    detailRow("Flow Grid", player.telemetry.flowGrid)
                    detailRow("Video Codec", player.videoCodec)
                    detailRow("Audio Codec", player.audioCodec)
                }
            }
            .scrollContentBackground(.hidden)
            .background(bg)
            .navigationTitle("SmoothFrame Controls")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.foregroundColor(accent)
                }
            }
        }
        .preferredColorScheme(.dark)
    }

    private func metricCell(_ title: String, _ val: String, _ unit: String, isAccent: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption2).foregroundColor(.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(val).font(.system(size: 18, weight: .bold, design: .monospaced))
                    .foregroundColor(isAccent ? accent : .white)
                Text(unit).font(.caption2).foregroundColor(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(surface)
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    private func detailRow(_ k: String, _ v: String) -> some View {
        HStack {
            Text(k).foregroundColor(.secondary)
            Spacer()
            Text(v).font(.system(size: 13, design: .monospaced))
        }
    }
}

private struct QueueSheet: View {
    @EnvironmentObject private var player: PlayerController
    @Environment(\.dismiss) private var dismiss
    let accent: Color
    let bg: Color
    let onAdd: () -> Void

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if player.savedDocuments.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("No videos in SmoothFrame folder yet")
                                .font(.subheadline)
                                .foregroundColor(.white)
                            Text("Like VLC: move or copy any MKV, MP4, AVI, MOV, WebM, or TS into Files → On My iPhone → SmoothFrame, then tap Refresh.")
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }
                        .padding(.vertical, 4)
                    } else {
                        ForEach(player.savedDocuments) { item in
                            Button {
                                player.openLocalFile(item.url)
                                dismiss()
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: "film")
                                        .foregroundColor(accent)
                                    Text(item.name)
                                        .lineLimit(1)
                                        .foregroundColor(.white)
                                    Spacer()
                                    Image(systemName: "play.circle.fill")
                                        .foregroundColor(accent)
                                }
                            }
                        }
                    }
                } header: {
                    HStack {
                        Text("On My iPhone · SmoothFrame")
                        Spacer()
                        Button("Refresh") {
                            player.refreshSavedDocuments()
                        }
                        .font(.caption)
                        .foregroundColor(accent)
                    }
                }

                Section("Playlist Queue") {
                    if player.queue.isEmpty {
                        Text("Tap + Import to pick a video from Files.")
                            .font(.caption)
                            .foregroundColor(.secondary)
                    } else {
                        ForEach(Array(player.queue.enumerated()), id: \.element.id) { idx, item in
                            Button {
                                player.playQueueItem(index: idx)
                                dismiss()
                            } label: {
                                HStack {
                                    Text(String(format: "%02d", idx + 1))
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundColor(idx == player.queueIndex ? accent : .secondary)
                                    Text(item.name)
                                        .lineLimit(1)
                                        .foregroundColor(idx == player.queueIndex ? accent : .white)
                                    Spacer()
                                    if idx == player.queueIndex {
                                        Image(systemName: "play.fill").font(.caption).foregroundColor(accent)
                                    }
                                }
                            }
                        }
                        .onDelete(perform: player.removeQueueItem)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(bg)
            .navigationTitle("Library & Queue")
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                player.refreshSavedDocuments()
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("+ Import", action: onAdd).foregroundColor(accent)
                }
            }
        }
        .preferredColorScheme(.dark)
    }
}

private struct SparklineView: View {
    let values: [Double]
    let color: Color

    var body: some View {
        GeometryReader { geo in
            let w = geo.size.width
            let h = geo.size.height
            let maxV = max(24.0, values.max() ?? 24.0)
            let step = w / CGFloat(max(1, values.count - 1))

            Path { p in
                guard values.count >= 2 else { return }
                for (i, v) in values.enumerated() {
                    let x = CGFloat(i) * step
                    let y = h - CGFloat(min(1.0, v / maxV)) * (h - 4) - 2
                    if i == 0 { p.move(to: CGPoint(x: x, y: y)) }
                    else { p.addLine(to: CGPoint(x: x, y: y)) }
                }
            }
            .stroke(color, style: StrokeStyle(lineWidth: 1.8, lineCap: .round, lineJoin: .round))
        }
    }
}
