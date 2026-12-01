# BLE Mesh Voice — Verified Cross-Platform Milestone

**Status:** Verified working on physical iOS and Android devices (cross-platform two-way PTT voice over pure BLE GATT).

## Verified Working Features
- **Cross-Platform Transport:** Pure BLE GATT (`writeWithoutResponse` + `notify`) with multi-hop TTL flooding (`0x01` hello/control, `0x02` voice), packet ID deduplication, and zero Wi-Fi hotspot prompts.
- **iOS (`plugins/native/MeshNearbyModule.swift` & `MeshNearbyModule.m`):**
  - 48 kHz -> 8 kHz box-filter anti-aliasing decimation (`floatChannelData` & `int16ChannelData`).
  - Stateless per-packet 8 kHz IMA-ADPCM encoding/decoding (`prevSample: Int16` big-endian, `stepIndex: UInt8` 3-byte header).
  - Pre-warmed `AVAudioEngine` + `Float32` `AVAudioPlayerNode` with 40 ms silence primer and `.speaker` output override.
- **Android (`plugins/native/MeshNearbyModule.kt`):**
  - Pure BLE GATT dual-role client/server with per-link write queues and single-threaded `HandlerThread` serialization.
  - 16 kHz -> 8 kHz low-pass anti-aliased capture and jitter-buffered `AudioTrack` loudspeaker playback with 40 ms silence priming.
  - Automatic post-connect BLE Coded PHY (`S2`) upgrade on supported Android 8.0+ hardware while staying 100% compatible with iOS on `1M` PHY.
- **React Native Layer (`useMeshRelay.ts`, `MeshRelayManager.ts`, `app.json`):**
  - Aligned native bridge selectors, 450 ms restart debounce, and clean BLE-only permissions (`NEARBY_WIFI_DEVICES` removed).