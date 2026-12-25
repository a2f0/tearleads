// swift-tools-version: 5.9

import PackageDescription

let package = Package(
    name: "BackgroundAudioState",
    platforms: [
        .iOS(.v16),
        .macOS(.v13)
    ],
    products: [
        .library(
            name: "BackgroundAudioState",
            targets: ["BackgroundAudioState"]
        )
    ],
    targets: [
        .target(name: "BackgroundAudioState"),
        .testTarget(
            name: "BackgroundAudioStateTests",
            dependencies: ["BackgroundAudioState"]
        )
    ],
    swiftLanguageVersions: [.v5]
)
