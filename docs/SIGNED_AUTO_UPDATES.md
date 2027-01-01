# Signed Automatic Application Updates (macOS)

MacVector implements a **fail-closed macOS update pipeline** across the Electron desktop shell (`electron/updater.cjs`, `electron/main.cjs`, `electron/preload.cjs`), the packaging script (`scripts/build_macos_app.sh`), the update manifest generator (`scripts/generate_update_manifest.cjs`), and GitHub Actions (`.github/workflows/build-macos.yml`).

---

## 1. Fail-Closed Update Verification Model

Every update check, download, and install handoff enforces six independent invariants before any binary is staged or handed to the user:

1. **Developer ID Signature Gate**
   - On startup and before each update check, MacVector verifies its own `.app` bundle via `codesign --verify --deep --strict` and inspects `codesign -dv --verbose=4` for a `Developer ID Application:` authority.
   - Development runs, ad-hoc signed builds, and unsigned CI artifacts are reported honestly as `unsigned_build` (or `dev_build`).
2. **Strict HTTPS Origin Allowlist (Including Redirects)**
   - Metadata and archive downloads are restricted to HTTPS URLs on:
     - `https://github.com/engbatuhanarslan/mac-vector/...`
     - `https://api.github.com/repos/engbatuhanarslan/mac-vector/...`
     - `https://objects.githubusercontent.com/...`
     - `https://release-assets.githubusercontent.com/...`
   - Plain HTTP, non-allowlisted hosts, embedded credentials, non-default ports, path traversal (`..`, `%2e%2e`, `%2f`, `\`), and HTTP 3xx redirects to disallowed origins are rejected.
3. **Strict Semantic Version Guard**
   - Candidate versions must parse as valid SemVer 2.0.0 and be strictly greater than the running version (`isNewerSemver(candidate, current)`). Downgrades, equal versions, and malformed strings are rejected.
4. **Strict Architecture Matching (`arm64` vs `x64`)**
   - Apple Silicon (`arm64`) builds only accept `latest-mac-arm64.yml` / `arm64` archives; Intel (`x64`) builds only accept `latest-mac-x64.yml` / `x64` archives. Cross-architecture updates fail closed.
5. **SHA-512 Integrity Verification**
   - Downloaded archives are verified in constant time against the SHA-512 digest published in `latest-mac-<arch>.yml`.
   - Any checksum mismatch immediately deletes the staged file and aborts. The digest is verified again immediately before install handoff.
6. **Explicit User Confirmation**
   - MacVector never downloads or restarts silently during an active CAN measurement, cyclic TX, or logging session.
   - Triggering **MacVector → Check for Updates…** displays native macOS dialogs showing the current version, architecture, signing status, and release notes summary, requiring explicit confirmation before downloading and again before quitting to install.

---

## 2. Why Unsigned Builds Disable Auto-Install

Unsigned and ad-hoc macOS builds cannot cryptographically prove publisher identity to macOS Gatekeeper or Squirrel/Sparkle-style updaters. Allowing in-place replacement on unsigned builds would create a privilege/integrity risk and break reproducibly on Gatekeeper-enforced hosts.

On unsigned or development builds:
- `autoInstallAllowed` is strictly `false` and `downloadUpdate()` / `installUpdate()` reject fail-closed.
- **Read-only release checking still works**: users can check whether a newer release exists on GitHub Releases and open `https://github.com/engbatuhanarslan/mac-vector/releases` in their browser to download manually.

---

## 3. Required GitHub Actions Secrets for Signed & Notarized Releases

Configure these repository secrets in **GitHub → Settings → Secrets and variables → Actions**:

| Secret | Purpose |
| --- | --- |
| `CSC_LINK` | Base64-encoded `.p12` Developer ID Application certificate (or file path on self-hosted runners). |
| `CSC_KEY_PASSWORD` | Password protecting the `.p12` certificate in `CSC_LINK`. |
| `APPLE_ID` | Apple Developer account email used with `xcrun notarytool`. |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password generated at [appleid.apple.com](https://appleid.apple.com) for notarization. |
| `APPLE_TEAM_ID` | 10-character Apple Developer Team ID. |

### Unsigned Fallback Behavior (Normal CI / PRs)
- When `CSC_LINK` or `CSC_KEY_PASSWORD` is absent (e.g., standard `feature/**`, `main`, or PR runs), `scripts/build_macos_app.sh` automatically sets `CSC_IDENTITY_AUTO_DISCOVERY=false` and `-c.mac.identity=null`. `scripts/adhoc_sign_mac.cjs` then signs the app ad hoc, because macOS reports a downloaded app without a valid signature as damaged.
- Both `macos-15` (`arm64`) and `macos-15-intel` (`x64`) CI jobs remain green without secrets and still produce `.app`, `.dmg`, `.zip`, `latest-mac-<arch>.yml`, and `SHA512SUMS-<arch>.txt` artifacts.

---

## 4. Cutting a Signed & Notarized `v*` Release

1. **Bump version** in `package.json` (and lockfile if needed), commit, and merge to `main`.
2. **Verify secrets** (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`) are present in GitHub Actions.
3. **Create and push a semantic version tag**:
   ```bash
   git tag -a v1.1.0 -m "MacVector v1.1.0"
   git push origin v1.1.0
   ```
4. **Monitor `.github/workflows/build-macos.yml`** for both architectures (`apple-silicon-arm64` and `intel-x86_64`):
   - `electron-builder` signs `MacVector.app` with `hardenedRuntime: true` and `electron/entitlements.mac.plist`.
   - `scripts/build_macos_app.sh` verifies `codesign --verify --deep --strict --verbose=2`, submits `.zip` and `.dmg` to `xcrun notarytool submit --wait`, staples tickets with `xcrun stapler staple`, re-zips the stapled `.app`, verifies Gatekeeper with `spctl --assess --type execute --verbose=2`, and generates `latest-mac-arm64.yml`, `latest-mac-x64.yml`, and `SHA512SUMS-*.txt`.
5. **Publish the GitHub Release** for tag `v1.1.0` attaching the uploaded artifacts from both matrix jobs:
   - `MacVector-1.1.0-arm64.dmg`, `MacVector-1.1.0-arm64.zip`, `latest-mac-arm64.yml`, `SHA512SUMS-arm64.txt`
   - `MacVector-1.1.0-x64.dmg`, `MacVector-1.1.0-x64.zip`, `latest-mac-x64.yml`, `SHA512SUMS-x64.txt`

> **Note on live signing verification:** End-to-end Apple Developer ID signing and notarization (`codesign`, `notarytool`, `stapler`, `spctl`) can only be verified live once the repository owner provisions the five Apple Developer secrets above.
