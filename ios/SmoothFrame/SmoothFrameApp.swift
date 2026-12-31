import SwiftUI

@main
struct SmoothFrameApp: App {
    @StateObject private var player = PlayerController()

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(player)
                .onOpenURL { url in
                    player.handleIncomingURLs([url])
                }
        }
    }
}
