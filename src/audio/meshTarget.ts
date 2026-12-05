/**
 * Which channel the native mesh transmits on, whether its mic is live and which channels it plays.
 *
 * Pure module (no React Native imports): scripts/verify-audio-routing.ts drives it directly.
 */

export interface MeshChannel {
  readonly name: string;
  readonly isMuted: boolean;
  readonly isListening: boolean;
}

export interface MeshTarget<T extends MeshChannel> {
  /** The channel last joined or tapped; the first one if that was left. */
  focused: T | undefined;
  activeChannel: string;
  micLive: boolean;
  listen: string[];
}

export function meshTarget<T extends MeshChannel>(channels: readonly T[], focusedName: string): MeshTarget<T> {
  const key = focusedName.toLowerCase();
  const focused = channels.find((c) => c.name.toLowerCase() === key) ?? channels.at(0);
  // A live mic decides where the mesh transmits; focus only chooses among several, or while all are muted.
  const active = focused && !focused.isMuted ? focused : channels.find((c) => !c.isMuted) ?? focused;
  return {
    focused,
    activeChannel: active?.name ?? '',
    micLive: channels.some((c) => !c.isMuted),
    listen: channels.filter((c) => c.isListening).map((c) => c.name),
  };
}
