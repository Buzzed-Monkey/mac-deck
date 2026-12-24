// Prints the words spoken in a WAV file, using macOS 26's on-device speech model.
// Arguments: a locale such as en-US, and the file. macOS downloads a missing model once.
import AVFoundation
import Speech

@main struct Transcribe {
  static func main() async throws {
    let args = CommandLine.arguments
    let transcriber = SpeechTranscriber(locale: Locale(identifier: args[1]), preset: .transcription)
    if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
      try await request.downloadAndInstall()
    }
    let audio = try AVAudioFile(forReading: URL(fileURLWithPath: args[2]))
    async let text = transcriber.results.reduce(into: "") { $0 += String($1.text.characters) }
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    if let last = try await analyzer.analyzeSequence(from: audio) {
      try await analyzer.finalizeAndFinish(through: last)
    } else {
      await analyzer.cancelAndFinishNow()
    }
    print(try await text)
  }
}
