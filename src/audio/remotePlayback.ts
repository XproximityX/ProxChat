/**
 * Remote LiveKit playback gate. Tracks stay subscribed and are gated by volume: unsubscribing on every remote
 * mute/unmute renegotiated the peer connection on each push-to-talk and cut the first syllables.
 *
 * Pure module (no React Native imports): scripts/verify-audio-routing.ts drives it directly.
 */

export interface RemoteVolume {
  getVolume(): number;
  setVolume(volume: number): void;
}

export interface RemoteAudioPublication {
  readonly isMuted: boolean;
  readonly isDesired: boolean;
  setSubscribed(subscribed: boolean): void;
  setEnabled(enabled: boolean): void;
}

export interface RemoteAudioParticipant<P extends RemoteAudioPublication> {
  readonly identity: string;
  readonly audioTrackPublications: ReadonlyMap<string, P>;
}

export interface RemoteAudioRoom<P extends RemoteAudioPublication> {
  readonly state: string;
  readonly remoteParticipants: ReadonlyMap<string, RemoteAudioParticipant<P>>;
}

export interface ListeningChannel {
  readonly name: string;
  readonly isListening: boolean;
}

/** A talker LiveKit makes audible: the mesh drops its BLE copy of that voice. */
export interface AudibleTalker {
  channel: string;
  identity: string;
}

/**
 * Applies every channel's listen state to its room. Someone talking in two shared channels is played once.
 * `volumeOf` returns the playable track of a publication, or undefined while it has none.
 */
export function applyRemoteAudio<P extends RemoteAudioPublication>(
  channels: readonly ListeningChannel[],
  roomOf: (name: string) => RemoteAudioRoom<P> | undefined,
  volumeOf: (publication: P) => RemoteVolume | undefined,
): AudibleTalker[] {
  const playing = new Set<string>();
  const audible: AudibleTalker[] = [];
  for (const ch of channels) {
    const room = roomOf(ch.name);
    if (!room) continue;
    room.remoteParticipants.forEach((participant) => {
      const idKey = participant.identity.trim().toLowerCase();
      participant.audioTrackPublications.forEach((pub) => {
        if (!pub.isDesired) pub.setSubscribed(true);
        const live = !pub.isMuted;
        const play = ch.isListening && !(live && playing.has(idKey));
        if (play && live) playing.add(idKey);
        pub.setEnabled(ch.isListening);
        const track = volumeOf(pub);
        if (!track) return;
        const volume = play ? 1 : 0;
        if (track.getVolume() !== volume) track.setVolume(volume);
        if (live && room.state === 'connected') audible.push({ channel: ch.name, identity: participant.identity });
      });
    });
  }
  return audible;
}
