import RoomPlan
import SwiftUI
import UIKit

struct RoomScannerView: View {
    @State private var isScanning = true
    @State private var capturedRoom: CapturedRoom?
    @State private var jsonURL: URL?
    @State private var usdzURL: URL?
    @State private var errorMessage: String?

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            RoomCaptureViewRepresentable(
                isScanning: $isScanning,
                onRoomCaptured: handleRoomCaptured,
                onError: handleError
            )
            .ignoresSafeArea()

            VStack(spacing: 16) {
                Text(isScanning ? "Recorre la habitación y apunta a cada muro, puerta y ventana." : "Escaneo finalizado")
                    .font(.headline)
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.center)
                    .padding()
                    .background(.black.opacity(0.65), in: RoundedRectangle(cornerRadius: 12))

                Spacer()

                if let capturedRoom {
                    VStack(spacing: 12) {
                        Text("\(capturedRoom.walls.count) muros · \(capturedRoom.doors.count) puertas · \(capturedRoom.windows.count) ventanas")
                            .font(.subheadline)

                        if let jsonURL {
                            ShareLink(item: jsonURL) {
                                Label("Compartir JSON para PlanoCorte", systemImage: "square.and.arrow.up")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                        }

                        if let usdzURL {
                            ShareLink(item: usdzURL) {
                                Label("Compartir escaneo USDZ", systemImage: "cube")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    .padding()
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .padding()
                        .background(.white, in: RoundedRectangle(cornerRadius: 12))
                }

                if isScanning {
                    Button("Finalizar escaneo") {
                        isScanning = false
                    }
                    .buttonStyle(.borderedProminent)
                } else {
                    Button("Escanear de nuevo") {
                        capturedRoom = nil
                        jsonURL = nil
                        usdzURL = nil
                        errorMessage = nil
                        isScanning = true
                    }
                    .buttonStyle(.borderedProminent)
                }
            }
            .padding()
        }
    }

    private func handleRoomCaptured(_ room: CapturedRoom) {
        capturedRoom = room
        isScanning = false
        errorMessage = nil

        do {
            jsonURL = try PlanoCorteExporter.exportJSON(room)
            usdzURL = try PlanoCorteExporter.exportUSDZ(room)
        } catch {
            errorMessage = "No se pudieron exportar los archivos: \(error.localizedDescription)"
        }
    }

    private func handleError(_ error: Error) {
        isScanning = false
        errorMessage = error.localizedDescription
    }
}

private struct RoomCaptureViewRepresentable: UIViewRepresentable {
    @Binding var isScanning: Bool
    let onRoomCaptured: (CapturedRoom) -> Void
    let onError: (Error) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(isScanning: isScanning, onRoomCaptured: onRoomCaptured, onError: onError)
    }

    func makeUIView(context: Context) -> RoomCaptureView {
        let captureView = RoomCaptureView(frame: .zero)
        captureView.captureSession.delegate = context.coordinator
        if isScanning {
            captureView.captureSession.run(configuration: RoomCaptureSession.Configuration())
        }
        return captureView
    }

    func updateUIView(_ uiView: RoomCaptureView, context: Context) {
        guard context.coordinator.isScanning != isScanning else { return }
        context.coordinator.isScanning = isScanning

        if isScanning {
            uiView.captureSession.run(configuration: RoomCaptureSession.Configuration())
        } else {
            uiView.captureSession.stop()
        }
    }

    static func dismantleUIView(_ uiView: RoomCaptureView, coordinator: Coordinator) {
        uiView.captureSession.stop()
        uiView.captureSession.delegate = nil
    }

    final class Coordinator: NSObject, RoomCaptureSessionDelegate {
        var isScanning: Bool
        let onRoomCaptured: (CapturedRoom) -> Void
        let onError: (Error) -> Void

        init(
            isScanning: Bool,
            onRoomCaptured: @escaping (CapturedRoom) -> Void,
            onError: @escaping (Error) -> Void
        ) {
            self.isScanning = isScanning
            self.onRoomCaptured = onRoomCaptured
            self.onError = onError
        }

        func captureSession(
            _ session: RoomCaptureSession,
            shouldPresent roomDataForProcessing: CapturedRoomData,
            error: Error?
        ) -> Bool {
            guard error == nil else {
                DispatchQueue.main.async {
                    self.onError(error!)
                }
                return false
            }
            return true
        }

        func captureSession(
            _ session: RoomCaptureSession,
            didPresent roomResult: CapturedRoom,
            error: Error?
        ) {
            DispatchQueue.main.async {
                if let error {
                    self.onError(error)
                } else {
                    self.onRoomCaptured(roomResult)
                }
            }
        }
    }
}
