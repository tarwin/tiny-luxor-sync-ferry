// Render assets/icon.svg to assets/icon.png (1024x1024, transparent) with WebKit, so SVG filters render.
// Usage (from ferry/): swift scripts/render-icon.swift [in.svg] [out.png]
import AppKit
import WebKit

let args = CommandLine.arguments
let input = URL(fileURLWithPath: args.count > 1 ? args[1] : "assets/icon.svg")
let output = URL(fileURLWithPath: args.count > 2 ? args[2] : "assets/icon.png")
let size: CGFloat = 1024

final class Renderer: NSObject, WKNavigationDelegate {
  let web = WKWebView(frame: NSRect(x: 0, y: 0, width: size, height: size))
  func start() throws {
    let svg = try String(contentsOf: input, encoding: .utf8)
    web.setValue(false, forKey: "drawsBackground")
    web.navigationDelegate = self
    web.loadHTMLString("<html><body style='margin:0;background:transparent'>\(svg)</body></html>", baseURL: nil)
  }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
      let config = WKSnapshotConfiguration()
      config.rect = NSRect(x: 0, y: 0, width: size, height: size)
      config.snapshotWidth = NSNumber(value: Double(size) / Double(NSScreen.main?.backingScaleFactor ?? 2))
      webView.takeSnapshot(with: config) { image, error in
        guard let image else { print("snapshot failed: \(String(describing: error))"); exit(1) }
        // Redraw into an exact 1024px bitmap, whatever the screen scale.
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size), pixelsHigh: Int(size), bitsPerSample: 8,
                                   samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        rep.size = NSSize(width: size, height: size)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        image.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
        NSGraphicsContext.restoreGraphicsState()
        try! rep.representation(using: .png, properties: [:])!.write(to: output)
        print("wrote \(output.path)")
        exit(0)
      }
    }
  }
}

let app = NSApplication.shared
let renderer = Renderer()
try renderer.start()
app.run()
