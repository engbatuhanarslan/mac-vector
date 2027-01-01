const { execFileSync } = require("node:child_process");
const path = require("node:path");

// Electron's own signature no longer matches the bundle once the app is packed.
// macOS reports a downloaded app in that state as damaged, with no way to open it.
// An ad-hoc signature makes the bundle valid again, so a user can allow it in
// System Settings. Builds with a Developer ID certificate are signed after this hook.
module.exports = function afterPack({ appOutDir, electronPlatformName, packager }) {
  if (electronPlatformName !== "darwin" || process.platform !== "darwin") return;
  if (process.env.CSC_IDENTITY_AUTO_DISCOVERY !== "false") return;

  const app = path.join(appOutDir, `${packager.appInfo.productFilename}.app`);
  execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "inherit" });
};
