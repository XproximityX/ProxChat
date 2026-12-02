import { Platform } from 'react-native';
import { AudioSession, AppleAudioConfiguration, setupIOSAudioManagement } from '@livekit/react-native';

export type AudioRoute = 'speaker' | 'earpiece';

const appleConfig = (route: AudioRoute): AppleAudioConfiguration => ({
  audioCategory: 'playAndRecord',
  audioCategoryOptions:
    route === 'speaker'
      ? ['mixWithOthers', 'allowBluetooth', 'allowBluetoothA2DP', 'defaultToSpeaker']
      : ['mixWithOthers', 'allowBluetooth', 'allowBluetoothA2DP'],
  audioMode: route === 'speaker' ? 'videoChat' : 'voiceChat',
});

/**
 * One AVAudioSession policy for both WebRTC and the native mesh engine.
 * LiveKit's default switches to the `playback` category when its mic stops and deactivates the session when
 * its engine stops; either one kills the mesh AVAudioEngine that shares the session.
 */
export function installIosAudioPolicy(route: AudioRoute): void {
  if (Platform.OS !== 'ios') return;
  const config = appleConfig(route);
  setupIOSAudioManagement(route === 'speaker', {
    recording: config,
    playout: config,
    deactivateOnStop: false,
  });
}

let currentRoute: AudioRoute = 'speaker';
const holders = new Set<'channels' | 'mesh'>();

/**
 * Keeps the audio session active until every holder has released it. On iOS the mesh holds it as long as it is on,
 * also with no LiveKit room at all: without an active session iOS suspends the app soon after it is backgrounded.
 */
export async function holdAudioSession(holder: 'channels' | 'mesh'): Promise<void> {
  const active = holders.size > 0;
  holders.add(holder);
  if (active) return;
  await applyAudioRoute(currentRoute);
  try {
    await AudioSession.startAudioSession();
  } catch {
    holders.delete(holder);
  }
}

export async function releaseAudioSession(holder: 'channels' | 'mesh'): Promise<void> {
  if (!holders.delete(holder) || holders.size > 0) return;
  await AudioSession.stopAudioSession().catch(() => {});
}

/** Call when a session starts or the user changes route, never on mute/unmute: it restarts the audio route. */
export async function applyAudioRoute(route: AudioRoute): Promise<void> {
  currentRoute = route;
  try {
    if (Platform.OS === 'ios') {
      installIosAudioPolicy(route);
      await AudioSession.setAppleAudioConfiguration(appleConfig(route));
      // Clears any forced-speaker override so headsets and Bluetooth keep priority.
      await AudioSession.selectAudioOutput('default');
      return;
    }
    await AudioSession.configureAudio({
      android: {
        audioTypeOptions: {
          manageAudioFocus: true,
          audioMode: 'inCommunication',
          audioFocusMode: 'gain',
          audioStreamType: 'voiceCall',
          audioAttributesUsageType: 'voiceCommunication',
          audioAttributesContentType: 'speech',
        },
        preferredOutputList:
          route === 'speaker'
            ? ['bluetooth', 'headset', 'speaker', 'earpiece']
            : ['bluetooth', 'headset', 'earpiece', 'speaker'],
      },
    });
    const outputs = await AudioSession.getAudioOutputs().catch(() => [] as string[]);
    const target = outputs.includes('bluetooth') ? 'bluetooth' : outputs.includes('headset') ? 'headset' : route;
    await AudioSession.selectAudioOutput(target).catch(() => {});
  } catch {}
}
