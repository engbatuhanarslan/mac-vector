const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { build } = require("../package.json");

// dmg.icon brands the mounted volume. Set Finder metadata on the final
// file separately, leaving its data fork and electron-builder hashes intact.
module.exports = function artifactBuildCompleted({ file }) {
  if (process.platform !== "darwin" || path.extname(file) !== ".dmg") return;

  execFileSync("/usr/bin/swift", [
    path.join(__dirname, "set_dmg_icon.swift"),
    path.resolve(__dirname, "..", build.dmg.icon),
    path.resolve(file),
  ], { stdio: "inherit" });
};
