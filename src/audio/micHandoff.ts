/**
 * One owner of the hardware microphone at a time.
 *
 * While any LiveKit room captures, WebRTC owns the input and the native mesh reuses its samples for BLE. Otherwise the
 * mesh may open an input of its own (Alpha/Bravo, or a WAN channel carried over BLE only). Two inputs side by side do
 * not work: on iOS the second voice-processing unit stays silent, so the LiveKit track carried silence; on Android a
 * second AudioRecord at another rate restarts the input HAL and starves both on emulators.
 *
 * The mesh is told before a LiveKit mic opens, and the call resolves only once its own input is closed. It is told
 * again (by `sync`) after a mic closed or a room went away.
 *
 * Pure module (no React Native imports): scripts/verify-audio-routing.ts drives it directly.
 */

export interface MicRoom {
  readonly state: string;
  readonly localParticipant: {
    readonly isMicrophoneEnabled: boolean;
    setMicrophoneEnabled(enabled: boolean, options?: MicCaptureOptions): Promise<unknown>;
  };
}

export interface MicCaptureOptions {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

/** Native side of the handoff: resolves once the mesh no longer holds its own input (when `on`). */
export type SetWebRtcCapture = (on: boolean) => Promise<void>;

export class MicHandoff {
  /** Rooms between "mesh told" and "LiveKit mic enabled": `sync` must not hand the mic back meanwhile. */
  private opening = 0;
  private readonly native: SetWebRtcCapture;
  private readonly rooms: () => Iterable<MicRoom>;

  constructor(native: SetWebRtcCapture, rooms: () => Iterable<MicRoom>) {
    this.native = native;
    this.rooms = rooms;
  }

  /** True while WebRTC holds (or is about to hold) the hardware microphone. */
  get webRtcCapturing(): boolean {
    if (this.opening > 0) return true;
    for (const room of this.rooms()) {
      if (room.state === 'connected' && room.localParticipant.isMicrophoneEnabled) return true;
    }
    return false;
  }

  /** Opens or closes one room's LiveKit mic; opening waits until the mesh has released its own input. */
  async setRoomMic(room: MicRoom, enabled: boolean, options: MicCaptureOptions): Promise<void> {
    if (!enabled) {
      await room.localParticipant.setMicrophoneEnabled(false, options);
      return;
    }
    this.opening++;
    try {
      await this.native(true);
      await room.localParticipant.setMicrophoneEnabled(true, options);
    } finally {
      this.opening--;
    }
  }

  /** Re-states the owner after a mic closed or a room went away. */
  sync(): Promise<void> {
    return this.native(this.webRtcCapturing);
  }
}
