# Windows desktop viewer benchmark

Compares packaged **VEAcom Electron** against pinned **Weasis** on Windows using external screen capture, CRC-4 slice markers, OS-level `SendInput` events, and Win32 Job Object accounting.

## Design

- **Shared synthetic studies**: Reuses `tools/browser-bench/make-study.mjs` (`ct-300`, `ct-1000`), where every slice encodes its 12-bit index and CRC-4 checksum into a high-contrast marker band.
- **External measurement**: `WinBench.cs` launches each viewer inside a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), captures the screen via `BitBlt`, decodes the displayed slice index and adjacent tissue patch directly from pixels, and reads CPU time and private/working-set memory across all child processes in the Job Object (Electron main, renderer, GPU, and `veacom-core.exe` for VEAcom; `Weasis.exe` and its JVM for Weasis).
- **Real OS input**: Sends `MOUSEEVENTF_WHEEL` bursts at 30/s, 60/s, and 120/s and a 60 Hz left-button Window/Level drag via `SendInput` after calibrating slices per notch and scroll direction for each viewer.
- **Fairness and pooling**: Alternates viewer order randomly in every round, runs an A/A pair (`veacom` and `veacom-aa`) to bound the noise floor, and runs three parallel `windows-2022` runners in `.github/workflows/windows-bench.yml` whose results are pooled with bootstrap 95% confidence intervals.
- **Software rasterizer note**: GitHub-hosted Windows runners have no discrete GPU. VEAcom draws through Direct3D11 WARP while Weasis draws through Java2D/OpenCV CPU rendering.

## Running locally on Windows

```powershell
# 1. Build packaged VEAcom Electron (writes release\win-unpacked\VEAcom.exe;
#    electron-builder.smoke.cjs writes release-electron\win-unpacked\VEAcom Electron.exe)
pnpm run package

# 2. Download, SHA-256 verify, and install pinned Weasis
node tools/windows-bench/bench.mjs fetch --install

# 3. Run paired rounds
node tools/windows-bench/bench.mjs run `
  --veacom "release\win-unpacked\VEAcom.exe" `
  --viewers veacom,weasis --aa --studies ct-300 --rounds 5 --warmup 1 `
  --out bench-results

# 4. Generate Markdown and JSON report
node tools/windows-bench/bench.mjs report bench-results
```
