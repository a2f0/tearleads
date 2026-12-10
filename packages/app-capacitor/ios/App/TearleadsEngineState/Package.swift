// swift-tools-version: 5.9

import PackageDescription

let package = Package(
    name: "TearleadsEngineState",
    platforms: [
        .iOS(.v16),
        .macOS(.v13)
    ],
    products: [
        .library(
            name: "TearleadsEngineState",
            targets: ["TearleadsEngineState"]
        )
    ],
    targets: [
        .target(name: "TearleadsEngineState"),
        .testTarget(
            name: "TearleadsEngineStateTests",
            dependencies: ["TearleadsEngineState"]
        )
    ],
    swiftLanguageVersions: [.v5]
)
