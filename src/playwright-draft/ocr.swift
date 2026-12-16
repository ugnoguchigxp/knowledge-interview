// 画像はローカルファイルから読み、OCR の結果だけを起動元に返す。
import Foundation
import Vision

struct Line: Encodable {
    let text: String
    let box: [CGFloat]
    let score: Float
}

func readImage(_ path: String) throws -> [Line] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    let supported = try request.supportedRecognitionLanguages()
    request.recognitionLanguages = ["ja-JP", "en-US"].filter { supported.contains($0) }
    try VNImageRequestHandler(url: URL(fileURLWithPath: path), options: [:]).perform([request])
    return (request.results ?? []).compactMap { observation in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let box = observation.boundingBox
        return Line(text: candidate.string, box: [box.minX, 1 - box.maxY, box.width, box.height], score: candidate.confidence)
    }
}

do {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    let paths = try JSONDecoder().decode([String].self, from: input)
    let results = try paths.map { path in try autoreleasepool { try readImage(path) } }
    FileHandle.standardOutput.write(try JSONEncoder().encode(results))
} catch {
    exit(1)
}
