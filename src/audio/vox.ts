/**
 * Local speaking indicator ("VOX" dot). A channel whose voice goes through LiveKit reads WebRTC's own capture level,
 * so it works with or without the BLE mesh; a channel carried by the mesh only uses the native mesh level events.
 *
 * Pure module (no React Native imports): scripts/verify-audio-routing.ts drives it directly.
 */

/** How long the indicator stays lit after the last frame that counted as speech. */
export const SPEAKING_HOLD_MS = 550;

/** WebRTC `audioLevel` (linear, 1 = full scale) that counts as speech: 0.025 (-32 dBFS) at the Balanced preset. */
export const voxMinLevel = (vadThreshold: number) => 0.005 + vadThreshold * 0.04;

/** Native mesh RMS (MeshAudioLevel event) that counts as speech. */
export const meshLevelIsSpeech = (rms: number, vadThreshold: number) => rms >= Math.max(0.012, vadThreshold * 0.015);

export interface CaptureStatsReport {
  type?: string;
  kind?: string;
  audioLevel?: number;
}

export interface CaptureStats {
  forEach(callback: (report: CaptureStatsReport) => void): void;
}

/** True when an RTCRtpSender stats report shows the captured audio above the speech level. */
export function statsShowSpeech(stats: CaptureStats, minLevel: number): boolean {
  let speech = false;
  stats.forEach((report) => {
    if (
      (report.type === 'media-source' || report.type === 'track') &&
      report.kind === 'audio' &&
      typeof report.audioLevel === 'number' &&
      report.audioLevel >= minLevel
    ) {
      speech = true;
    }
  });
  return speech;
}
