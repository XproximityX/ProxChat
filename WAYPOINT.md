# Waypoint 2026-12-05: two-way audio and multi-channel UI baseline

Baseline commit: `37a6d1a` (Log LiveKit connection errors and harden mic handoff / audio session recovery).
Git tag: `waypoint-2026-12-05` (the commit that adds this file).
Taken before the Friends / Party / Channel Invite features.

## Verified working baseline

### Devices
Two-way audio and accurate channel participant counts on:
- Physical iOS: iPhone 11
- Physical Android: Huawei P30 Pro
- Android emulator (WAN only)

### Audio
- Explicit WebRTC/BLE mic handoff: `src/audio/micHandoff.ts` with Swift and Kotlin `setWebRtcCapture` (`plugins/native/`)
- `RestartEngine` mute mode on iOS
- `audioSession` startup ordering (`src/services/audioSession.ts`)
- Automated audio routing verification, 6 scenarios: `scripts/verify-audio-routing.ts`

### UI
- Multiple channels can be joined at once in the Server Browser
- Joined WAN channels appear in `Channels Nearby / Joined`
- Accurate T1 beacon user counts
- `• LIFETIME` header badge
- Debug/redeem UI and dead diagnostics removed
- Unified `#000000` OLED design tokens: `src/theme/tokens.ts`

## Checks run when this waypoint was written
- `npx tsc --noEmit`: no errors
- `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/verify-audio-routing.ts`: all 6 scenarios pass

The routing script models the native and WebRTC behaviour in Node; it does not run on a device. The device results above are the recorded baseline and were not re-tested for this file. `npx expo lint` was not run.

## Returning to this point
```
git switch -c restore-waypoint waypoint-2026-12-05
```
