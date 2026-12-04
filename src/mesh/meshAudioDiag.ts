/** Native mic/RX snapshot, sent once a second as MeshAudioDiag (both platforms). Counts are per second. */
export interface MeshAudioDiag {
  platform: 'ios' | 'android';
  /** iOS: off | output | input | input+aec, "(stopped)" when not running. Android: idle | webrtc | recorder … */
  engineState: string;
  /** Where transmitted samples come from: idle | tap | recorder | webrtc | webrtc-muted | none */
  source: string;
  /** Buffers from our own hardware input, and how many of them held anything but exact zeros. */
  micFramesCaptured: number;
  micLiveFrames: number;
  webRtcFrames: number;
  webRtcLiveFrames?: number;
  webRtcUsed?: number;
  micFramesTotal: number;
  /** Peak RMS (0..1) of the samples captured for transmission in the last second. */
  micRms: number;
  txFrames: number;
  /** Received voice frames above / below the speaking gate. */
  rxVoiced: number;
  rxSilent: number;
  permission?: string;
  session?: string;
  rebuilds?: number;
  error?: string;
}

type Listener = (d: MeshAudioDiag | null) => void;

let latest: MeshAudioDiag | null = null;
const listeners = new Set<Listener>();

export const meshAudioDiag = {
  set(d: MeshAudioDiag) {
    latest = d;
    listeners.forEach((fn) => fn(d));
  },
  subscribe(fn: Listener): () => void {
    listeners.add(fn);
    fn(latest);
    return () => {
      listeners.delete(fn);
    };
  },
};

/** Two compact lines for the Mesh Diagnostics header. */
export function formatAudioDiag(d: MeshAudioDiag | null): string[] {
  if (!d) return ['Audio: no native report yet'];
  const rms = (d.micRms ?? 0).toFixed(3);
  const rtc = d.webRtcLiveFrames !== undefined ? `${d.webRtcLiveFrames}/${d.webRtcFrames}` : `${d.webRtcUsed ?? 0}/${d.webRtcFrames}`;
  const mic =
    `Mic ${d.source} · ${d.engineState} · hw ${d.micLiveFrames}/${d.micFramesCaptured} live · ` +
    `rtc ${rtc} · rms ${rms} · tx ${d.txFrames}/s · total ${d.micFramesTotal}`;
  const extra = [
    `RX voiced ${d.rxVoiced} silent ${d.rxSilent}`,
    d.permission ? `perm ${d.permission}` : '',
    d.session ?? '',
    d.rebuilds !== undefined ? `rebuilds ${d.rebuilds}` : '',
    d.error ? `last: ${d.error}` : '',
  ].filter(Boolean);
  return [mic, extra.join(' · ')];
}
