import AppKit

let iconPath = CommandLine.arguments[1]
let diskImage = CommandLine.arguments[2]
guard let icon = NSImage(contentsOfFile: iconPath),
      NSWorkspace.shared.setIcon(icon, forFile: diskImage, options: []) else {
    fputs("Failed to set Finder icon from \(iconPath) on \(diskImage)\n", stderr)
    exit(1)
}
