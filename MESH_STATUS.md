# BLE Mesh Voice — Verified Milestone

**Branch:** `mesh-debug`
**Status:** Verified working on physical iOS devices (two-way PTT voice over pure BLE GATT).

## Verified Working Features
- **Transport:** Pure BLE GATT (`writeWithoutResponse` + `notify`) with multi-hop TTL flooding (`0x01` hello/control, `0x02` voice) and packet ID deduplication.
- **Audio Pipeline (iOS `MeshNearbyModule.swift`):**
  - 48 kHz -> 8 kHz box-filter anti-aliasing decimation (`floatChannelData` & `int16ChannelData`).
  - Stateless per-packet 8 kHz IMA-ADPCM encoding/decoding (`prevSample: Int16`, `stepIndex: UInt8` 3-byte header).
  - Pre-warmed `AVAudioEngine` + `Float32` `AVAudioPlayerNode` with 40 ms silence primer and `.speaker` output override.
- **React Native Bridge & State (`MeshNearbyModule.m`, `useMeshRelay.ts`):**
  - Aligned `setActiveMeshChannel:tx:resolve:reject:` bridge selector.
  - 450 ms restart debounce to prevent simultaneous `Auto -> P2P` BLE teardown races.