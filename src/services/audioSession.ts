import { NativeModules, Platform } from 'react-native';
import {
  AudioDeviceModule,
  AudioEngineMuteMode,
  AudioSession,
  AppleAudioConfiguration,
  setupIOSAudioManagement,
} from '@livekit/react-native';

export type AudioRoute = 'speaker' | 'earpiece';

const { MeshNearbyModule } = NativeModules;

const appleConfig = (route: AudioRoute): AppleAudioConfiguration => ({
  audioCategory: 'playAndRecord',
  audioCategoryOptions:
    route === 'speaker'
      ? ['mixWithOthers', 'allowBluetooth', 'allowBluetoothA2DP', 'defaultToSpeaker']
      : ['mixWithOthers', 'allowBluetooth', 'allowBluetoothA2DP'],
  audioMode: route === 'speaker' ? 'videoChat' : 'voiceChat',
});

let muteModeSet = false;

/**
 * One AVAudioSession policy for both WebRTC and the native mesh engine, applied through LiveKit's RTCAudioSession.
 * The mesh never writes category, mode or options itself (plugins/native/MeshNearbyModule.swift, prepareSession).
 * LiveKit's default switches to the `playback` category when its mic stops and deactivates the session when
 * its engine stops; either one kills the mesh AVAudioEngine that shares the session.
 *
 * A muted LiveKit mic restarts WebRTC's engine without input instead of muting its voice-processing unit: a muted
 * unit stays allocated, and the mesh's own input for Alpha/Bravo next to it was silent. (It also drops the system
 * mute cue on every push-to-talk.)
 */
export function installIosAudioPolicy(route: AudioRoute): void {
  if (Platform.OS !== 'ios') return;
  const config = appleConfig(route);
  setupIOSAudioManagement(route === 'speaker', {
    recording: config,
    playout: config,
    deactivateOnStop: false,
  });
  if (!muteModeSet) {
    muteModeSet = true;
    AudioDeviceModule.setMuteMode(AudioEngineMuteMode.RestartEngine).catch((err: Error) =>
      console.error(`Audio: mute mode: ${err.message}`),
    );
  }
}

/**
 * Hands the hardware microphone between WebRTC and the native mesh (src/audio/micHandoff.ts). With `on` it resolves
 * only once the mesh has closed its own input, so WebRTC never opens a second one beside it.
 */
export async function setWebRtcCapture(on: boolean): Promise<void> {
  if (!MeshNearbyModule) return;
  await MeshNearbyModule.setWebRtcCapture(on);
}

let currentRoute: AudioRoute = 'speaker';
const holders = new Set<'channels' | 'mesh'>();

async function configureRoute(route: AudioRoute): Promise<void> {
  if (Platform.OS === 'ios') {
    installIosAudioPolicy(route);
    await AudioSession.setAppleAudioConfiguration(appleConfig(route));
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
}

/** Needs a started session: Android's AudioSwitch only exists, and lists outputs, once it was started. */
async function selectRoute(route: AudioRoute): Promise<void> {
  if (Platform.OS === 'ios') {
    // Clears any forced-speaker override so headsets and Bluetooth keep priority.
    await AudioSession.selectAudioOutput('default');
    return;
  }
  const outputs = await AudioSession.getAudioOutputs();
  const target = outputs.includes('bluetooth') ? 'bluetooth' : outputs.includes('headset') ? 'headset' : route;
  await AudioSession.selectAudioOutput(target);
}

/**
 * Keeps the audio session active until every holder has released it. On iOS the mesh holds it as long as it is on,
 * also with no LiveKit room at all: without an active session iOS suspends the app soon after it is backgrounded.
 */
export async function holdAudioSession(holder: 'channels' | 'mesh'): Promise<void> {
  const active = holders.size > 0;
  holders.add(holder);
  if (active) return;
  try {
    await configureRoute(currentRoute);
    await AudioSession.startAudioSession();
  } catch (err) {
    holders.delete(holder);
    console.error(`Audio: session start: ${(err as Error).message}`);
    return;
  }
  // The session runs from here on: an output that cannot be selected must not drop the hold, or it is never stopped.
  await selectRoute(currentRoute).catch((err: Error) => console.error(`Audio: route ${currentRoute}: ${err.message}`));
}

export async function releaseAudioSession(holder: 'channels' | 'mesh'): Promise<void> {
  if (!holders.delete(holder) || holders.size > 0) return;
  await AudioSession.stopAudioSession().catch((err: Error) => console.error(`Audio: session stop: ${err.message}`));
}

/** Call when the user changes route, never on mute/unmute: it restarts the audio route. */
export async function applyAudioRoute(route: AudioRoute): Promise<void> {
  currentRoute = route;
  try {
    await configureRoute(route);
    if (holders.size > 0) await selectRoute(route);
  } catch (err) {
    console.error(`Audio: route ${route}: ${(err as Error).message}`);
  }
}
