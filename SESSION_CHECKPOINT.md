# WorkBand Session Checkpoint (2 Dec 2026)

## Current Git State
- **Active Working Branch:** `extended-range` (all ongoing work happens here)
- **Main Branch:** `main` (includes verified cross-platform BLE GATT + adaptive Coded PHY + iOS MultipeerConnectivity)
- **Offline Backups:** `C:\AI\Backup\Debug-Working.zip` & `C:\AI\Backup\Extended-Range-Sim.zip`

## Completed & Verified Features
1. **Cross-Platform Pure BLE GATT + 8 kHz IMA-ADPCM (`MeshNearbyModule.swift` & `MeshNearbyModule.kt`):**
   - Zero Wi-Fi hotspot prompts; unified binary framing (`0x01` hello, `0x02` voice, `maxTTL = 8`, 256-entry `pid` deduplication, big-endian `prevSample` + `stepIndex`).
   - Direct-neighbor `bestParent` guard (`getLinkInfo` / direct BLE/MC check) preventing multi-gateway silent packet drops.
2. **Three-Tier Hybrid Transport (`extended-range`):**
   - **Android <-> Android:** Adaptive BLE Coded PHY (`S8` 125 kbps max range when acting as pure relay with no active channel; `S2` 500 kbps when subscribed to a channel) + dual 1M/Coded ads with 4-byte `0xFFFF` node tag deduplication.
   - **iOS <-> iOS:** Apple `MultipeerConnectivity` (`workband-mesh`, one `MCSession` per peer, serialized on `bleQueue`) with automatic background/lock-screen fallback to BLE `1M`.
   - **iOS <-> Android:** Standard BLE `1M` PHY bridging iPhone clusters into long-range Android Coded PHY chains.
3. **Virtual 32-Device Mesh Simulator & Automated Stress Suite (`tools/mesh-sim/`):**
   - Standalone web UI (`npm run sim` or `tools/mesh-sim/dist/extended-range.exe` on `http://127.0.0.1:3456`).
   - Automated 6-scenario 32-device / 8-channel stress suite (`npm run sim:test`) — **all 6 scenarios PASS (94.1% – 100.0% delivery)**.

## Next Step After Reboot
- Polish the WorkBand mobile UI on `extended-range`:
  1. Collapse/hide the temporary debug log panel behind a toggleable Diagnostics drawer.
  2. Add clean visual status badges (Cloud `GW` vs. `Coded PHY` vs. `MC` vs. `BLE Mesh`, peer count, active channel).
  3. Add a dedicated **"Pure Relay Mode (Max Range S8)"** toggle for Android relay devices alongside a clean tactile PTT interface.