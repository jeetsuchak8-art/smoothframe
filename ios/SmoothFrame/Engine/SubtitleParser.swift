import Foundation

struct SubtitleCue: Identifiable {
    let id = UUID()
    let start: TimeInterval
    let end: TimeInterval
    let text: String
}

enum SubtitleParser {
    static func parse(_ raw: String) -> [SubtitleCue] {
        var text = raw
            .replacingOccurrences(of: "\u{FEFF}", with: "")
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")

        if text.hasPrefix("WEBVTT") {
            if let nl = text.range(of: "\n\n") {
                text = String(text[nl.upperBound...])
            }
        }

        let blocks = text.components(separatedBy: "\n\n")
        var cues: [SubtitleCue] = []
        cues.reserveCapacity(blocks.count)

        for block in blocks {
            let lines = block.components(separatedBy: "\n")
            guard let timingIdx = lines.firstIndex(where: { $0.contains("-->") }) else {
                continue
            }
            let parts = lines[timingIdx].components(separatedBy: "-->")
            guard parts.count >= 2 else { continue }

            let start = parseTimestamp(parts[0])
            let endToken = parts[1].trimmingCharacters(in: .whitespaces).components(separatedBy: " ").first ?? ""
            let end = parseTimestamp(endToken)
            guard let s = start, let e = end, e > s else { continue }

            let body = lines[(timingIdx + 1)...]
                .map(stripTags)
                .filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
                .joined(separator: "\n")

            if !body.isEmpty {
                cues.append(SubtitleCue(start: s, end: e, text: body))
            }
        }

        return cues.sorted { $0.start < $1.start }
    }

    static func activeCue(in cues: [SubtitleCue], at time: TimeInterval) -> String {
        guard !cues.isEmpty else { return "" }
        var lo = 0
        var hi = cues.count - 1
        while lo <= hi {
            let mid = (lo + hi) >> 1
            let cue = cues[mid]
            if time < cue.start {
                hi = mid - 1
            } else if time > cue.end {
                lo = mid + 1
            } else {
                return cue.text
            }
        }
        return ""
    }

    private static func parseTimestamp(_ raw: String) -> TimeInterval? {
        let cleaned = raw.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: ".")
        let parts = cleaned.split(separator: ":")
        if parts.count == 3,
           let h = Double(parts[0]),
           let m = Double(parts[1]),
           let s = Double(parts[2]) {
            return h * 3600 + m * 60 + s
        }
        if parts.count == 2,
           let m = Double(parts[0]),
           let s = Double(parts[1]) {
            return m * 60 + s
        }
        return nil
    }

    private static func stripTags(_ line: String) -> String {
        var out = line.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)
        out = out.replacingOccurrences(of: "\\{\\\\[^}]+\\}", with: "", options: .regularExpression)
        return out
    }
}
