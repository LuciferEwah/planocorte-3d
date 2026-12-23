import Foundation
import RoomPlan
import simd

enum PlanoCorteExporter {
    static func exportUSDZ(_ room: CapturedRoom) throws -> URL {
        let url = temporaryFileURL(pathExtension: "usdz")
        try room.export(to: url)
        return url
    }

    static func exportJSON(_ room: CapturedRoom) throws -> URL {
        let project = try makeProjectState(from: room)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(project)
        let url = temporaryFileURL(pathExtension: "json")
        try data.write(to: url, options: .atomic)
        return url
    }

    private enum ExportError: LocalizedError {
        case notEnoughWalls

        var errorDescription: String? {
            "RoomPlan no entregó suficientes muros para construir una habitación."
        }
    }

    private enum OpeningKind: String, Codable {
        case door
        case window
    }

    private struct Point2D: Codable {
        let x: Double
        let y: Double
    }

    private struct WallOpening: Codable {
        let id: String
        let wallIndex: Int
        let kind: OpeningKind
        let offsetMm: Double
        let widthMm: Double
        let heightMm: Double
        let sillHeightMm: Double
    }

    private struct RoomConfig: Codable {
        let name: String
        let vertices: [Point2D]
        let ceilingHeightMm: Double
        let wallThicknessMm: Double
        let openings: [WallOpening]
    }

    private struct Model: Codable {}

    private struct SheetSpec: Codable {
        var id = "custom"
        var name = "Plancha Personalizada"
        var widthMm = 2440.0
        var heightMm = 1220.0
        var kerfMm = 3.0
        var trimMm = 10.0
    }

    private struct ProjectState: Codable {
        var version = 2
        let room: RoomConfig
        var models: [Model] = []
        var activeSheetId = "melamina-1830x2500"
        var customSheet = SheetSpec()
        var allowRotation = true
        var cutDoneMap: [String: Bool] = [:]
        var optimizerAlgorithm = "maxrects"
        var respectGrain = true
        var trimMm = 0.0
        var sheetPrice = 0.0
        var currencySymbol = "$"
    }

    private struct WallSegment {
        let id: UUID
        var start: SIMD2<Double>
        var end: SIMD2<Double>
        let heightMm: Double
        let thicknessMm: Double

        var lengthMm: Double {
            simd_distance(start, end)
        }

        func reversed() -> WallSegment {
            WallSegment(
                id: id,
                start: end,
                end: start,
                heightMm: heightMm,
                thicknessMm: thicknessMm
            )
        }
    }

    private static func temporaryFileURL(pathExtension: String) -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("PlanoCorte-\(UUID().uuidString)")
            .appendingPathExtension(pathExtension)
    }

    private static func makeProjectState(from room: CapturedRoom) throws -> ProjectState {
        let unorderedWalls = room.walls.map(makeWallSegment).filter { $0.lengthMm > 1 }
        guard unorderedWalls.count >= 3 else { throw ExportError.notEnoughWalls }

        let walls = orderWallSegments(unorderedWalls)
        let rawVertices = walls.map(\.start)
        let minX = rawVertices.map(\.x).min() ?? 0
        let minY = rawVertices.map(\.y).min() ?? 0
        let vertices = rawVertices.map {
            Point2D(x: ($0.x - minX).rounded(), y: ($0.y - minY).rounded())
        }

        let ceilingHeightMm = max(1500, walls.map(\.heightMm).max() ?? 2400)
        let measuredThicknesses = walls.map(\.thicknessMm).filter { $0 > 0 }
        let averageThickness = measuredThicknesses.isEmpty
            ? 120
            : measuredThicknesses.reduce(0, +) / Double(measuredThicknesses.count)

        let roomConfig = RoomConfig(
            name: "Habitación RoomPlan",
            vertices: vertices,
            ceilingHeightMm: ceilingHeightMm.rounded(),
            wallThicknessMm: max(50, averageThickness).rounded(),
            openings: makeOpenings(room: room, walls: walls)
        )
        return ProjectState(room: roomConfig)
    }

    private static func makeWallSegment(from wall: CapturedRoom.Surface) -> WallSegment {
        let center = projectedCenter(of: wall)
        let localXAxis = wall.transform.columns.0
        let planarAxis = SIMD2<Double>(Double(localXAxis.x), Double(localXAxis.z))
        let direction = simd_length(planarAxis) > 0.0001
            ? simd_normalize(planarAxis)
            : SIMD2<Double>(1, 0)
        let halfLength = Double(wall.dimensions.x) * 500
        let offset = direction * halfLength

        return WallSegment(
            id: wall.identifier,
            start: center - offset,
            end: center + offset,
            heightMm: Double(wall.dimensions.y) * 1000,
            thicknessMm: Double(wall.dimensions.z) * 1000
        )
    }

    private static func orderWallSegments(_ segments: [WallSegment]) -> [WallSegment] {
        var remaining = Array(segments.dropFirst())
        var ordered = [segments[0]]

        while !remaining.isEmpty {
            let currentEnd = ordered[ordered.count - 1].end
            var bestIndex = 0
            var bestReversed = false
            var bestDistance = Double.infinity

            for (index, candidate) in remaining.enumerated() {
                let forwardDistance = simd_distance(currentEnd, candidate.start)
                if forwardDistance < bestDistance {
                    bestDistance = forwardDistance
                    bestIndex = index
                    bestReversed = false
                }

                let reverseDistance = simd_distance(currentEnd, candidate.end)
                if reverseDistance < bestDistance {
                    bestDistance = reverseDistance
                    bestIndex = index
                    bestReversed = true
                }
            }

            let next = remaining.remove(at: bestIndex)
            ordered.append(bestReversed ? next.reversed() : next)
        }

        return ordered
    }

    private static func makeOpenings(room: CapturedRoom, walls: [WallSegment]) -> [WallOpening] {
        let doors = room.doors.map { (surface: $0, kind: OpeningKind.door) }
        let windows = room.windows.map { (surface: $0, kind: OpeningKind.window) }
        let floorY = room.walls.map {
            Double($0.transform.columns.3.y - $0.dimensions.y / 2)
        }.min() ?? 0

        return (doors + windows).compactMap { item in
            guard let wallIndex = nearestWallIndex(to: item.surface, walls: walls) else { return nil }
            let wall = walls[wallIndex]
            let wallVector = wall.end - wall.start
            let direction = simd_normalize(wallVector)
            let center = projectedCenter(of: item.surface)
            let projectedCenterMm = simd_dot(center - wall.start, direction)
            let measuredWidthMm = max(1, Double(item.surface.dimensions.x) * 1000)
            let widthMm = min(measuredWidthMm, wall.lengthMm)
            let maximumOffset = max(0, wall.lengthMm - widthMm)
            let offsetMm = min(max(0, projectedCenterMm - widthMm / 2), maximumOffset)
            let heightMm = max(1, Double(item.surface.dimensions.y) * 1000)
            let centerY = Double(item.surface.transform.columns.3.y)
            let sillHeightMm = item.kind == .door
                ? 0
                : max(0, (centerY - floorY) * 1000 - heightMm / 2)

            return WallOpening(
                id: "\(item.kind.rawValue)-\(item.surface.identifier.uuidString)",
                wallIndex: wallIndex,
                kind: item.kind,
                offsetMm: offsetMm.rounded(),
                widthMm: widthMm.rounded(),
                heightMm: heightMm.rounded(),
                sillHeightMm: sillHeightMm.rounded()
            )
        }
    }

    private static func nearestWallIndex(
        to surface: CapturedRoom.Surface,
        walls: [WallSegment]
    ) -> Int? {
        if let parentIdentifier = surface.parentIdentifier,
           let parentIndex = walls.firstIndex(where: { $0.id == parentIdentifier }) {
            return parentIndex
        }

        let center = projectedCenter(of: surface)
        return walls.indices.min { first, second in
            distance(from: center, to: walls[first]) < distance(from: center, to: walls[second])
        }
    }

    private static func projectedCenter(of surface: CapturedRoom.Surface) -> SIMD2<Double> {
        let position = surface.transform.columns.3
        return SIMD2<Double>(Double(position.x), Double(position.z))
    }

    private static func distance(from point: SIMD2<Double>, to wall: WallSegment) -> Double {
        let wallVector = wall.end - wall.start
        let lengthSquared = simd_length_squared(wallVector)
        guard lengthSquared > 0 else { return simd_distance(point, wall.start) }
        let projection = simd_dot(point - wall.start, wallVector) / lengthSquared
        let t = min(max(0, projection), 1)
        return simd_distance(point, wall.start + wallVector * t)
    }
}
