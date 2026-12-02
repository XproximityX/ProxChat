# ProxChat (formerly WorkBand) — Complete Project & Architecture Record

## 1. Brand, Domains & Monetization Strategy
- **App Name:** ProxChat (rebranded from WorkBand; technical IDs `ios.bundleIdentifier`, `android.package`, `NSBonjourServices`, and BLE UUIDs kept stable for signing and radio compatibility).
- **Domains:**
  - `ProxChat.co.nz` — Primary consumer brand, App Store / Google Play landing page, Pro subscriptions.
  - `ProxHub.co.nz` — Cloud Gateway (`GW:`) WebSocket/HTTP server & Fleet Manager web console.
  - `ProxNode.co.za` — Dedicated Pure Relay (`S8`) provisioning portal & regional expansion.
- **Pricing Tiers:**
  - **Free ($0):** Local offline P2P mesh (`BLE 1M`, `Coded PHY`, `iOS MC`) + **Free Pure Relay (`S8`) Mode** (no account/login required).
  - **ProxChat Pro ($1.99 / user / month — per user, not per device):** Cloud Gateway (`GW:`) bridging, multi-device login (up to 3 devices), 8 private PIN channels, VOD replay.
  - **ProxChat Fleet ($19.99 / month org base + $1.99 / user / month):** Fleet Manager web console, centralized channel/seat management, unlimited free `S8` relay kiosk devices.

## 2. Technical Architecture (`main` Branch)
- **Unified Wire Protocol (`MeshNearbyModule.swift` & `MeshNearbyModule.kt`):**
  - Pure BLE GATT + 8 kHz IMA-ADPCM voice (`50 pkt/s`, big-endian `prevSample` + `stepIndex`, zero Wi-Fi hotspot prompts).
  - Packet framing: `[type (0x01 hello / 0x02 voice) | ttl (maxTTL=8) | pid (4B) | flags | gwHops | sender | channel | body]`, 256-entry `pid` deduplication ring buffer, per-link 10-packet send queues.
  - Direct-neighbor `bestParent` guard (`getLinkInfo` / direct BLE or MC link required) to prevent multi-gateway silent drops.
- **Three-Tier Hybrid Transport:**
  1. **Android <-> Android:** Adaptive BLE Coded PHY (`PHY_OPTION_S8` 125 kbps max range when acting as a pure relay with no active channel; `PHY_OPTION_S2` 500 kbps when subscribed to a channel) + dual 1M/Coded advertisements with 4-byte `0xFFFF` node tag deduplication.
  2. **iOS <-> iOS:** Apple `MultipeerConnectivity` (`_workband-mesh._tcp`, one `MCSession` per peer, all callbacks serialized on `bleQueue`) with automatic background/lock-screen fallback to BLE `1M`.
  3. **iOS <-> Android:** Standard BLE `1M` PHY bridging iOS clusters into long-range Android Coded PHY chains.
- **JS Mesh Layer (`src/mesh/MeshRelayManager.ts`, `src/mesh/useMeshRelay.ts`):**
  - `Auto` / `GW:` / `P2P:` failover (`1500ms + 450ms` restart debounce) and `⋮` Diagnostics modal in `src/screens/HomeScreen.tsx`.

## 3. Virtual 32-Device Simulator & Stress Suite (`tools/mesh-sim/`)
- Interactive local simulator (`npm run sim` or `tools/mesh-sim/dist/extended-range.exe` on `http://127.0.0.1:3456`).
- Automated 6-scenario 32-device / 8-channel stress suite (`npm run sim:test`):
  1. Rolling Auto WAN Loss & Recovery: `100.0% PASS`
  2. High-Density Room (32 devices, 8 simultaneous channels): `98.8% PASS`
  3. Large-Area Sparse Terrain (3,200m, 8 channels): `99.3% PASS`
  4. Max Hop Boundary (`maxTTL = 8`): `N1-N8 PASS, N9 blocked`
  5. iOS Lock-Screen `MC -> BLE 1M` Failover: `96.0% PASS`
  6. Cascading Chaos Failover: `94.1% PASS`

## 4. Key Milestones & Git State
- **Active Branch:** `main` (all work stays on `main`; `extended-range` retired).
- **UI Baseline:** `1408717` WorkBand UI restored in `App.tsx` / `HomeScreen.tsx` and rebranded to **ProxChat**, with `⋮` Diagnostics modal tucked in top-right header.
- **Offline Zip Backups:** `C:\AI\Backup\Debug-Working.zip` and `C:\AI\Backup\Extended-Range-Sim.zip`.