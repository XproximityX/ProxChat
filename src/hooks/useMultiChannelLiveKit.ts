import { useState, useCallback, useEffect, useRef } from 'react';
import { Alert, NativeEventEmitter, NativeModules, PermissionsAndroid, Platform } from 'react-native';
import { AudioSession } from '@livekit/react-native';
import { Room, RoomEvent, Track, createLocalAudioTrack, LocalAudioTrack } from 'livekit-client';
import { ChannelState } from '../types/channel';
import { API_BASE_URL, LIVEKIT_WS_URL } from '../config/serverEndpoints';

interface HookProps {
  config: {
    serverIp: string;
    username: string;
    authToken: string;
    vadThreshold: number;
    noiseCancellation?: boolean;
    onRoomConnectionChange?: () => void;
  };
}

export type AudioRoute = 'speaker' | 'earpiece';

export const useMultiChannelLiveKit = ({ config }: HookProps) => {
  const [channels, setChannels] = useState<ChannelState[]>([]);
  const channelsRef = useRef<ChannelState[]>([]);
  channelsRef.current = channels;

  const [isSpeaking, setIsSpeaking] = useState(false);
  const [speakingUsers, setSpeakingUsers] = useState<Record<string, string[]>>({});
  const [audioRoute, setAudioRoute] = useState<AudioRoute>('speaker');
  const rooms = useRef<Map<string, Room>>(new Map());
  const offlineRooms = useRef<Set<string>>(new Set());
  const sharedMicTrackRef = useRef<LocalAudioTrack | null>(null);
  const remoteSpeakers = useRef<Map<string, Set<string>>>(new Map());
  const holdUntil = useRef<number>(0);
  const audioSessionStartedRef = useRef<boolean>(false);
  const onRoomConnectionChangeRef = useRef(config.onRoomConnectionChange);
  useEffect(() => { onRoomConnectionChangeRef.current = config.onRoomConnectionChange; });

  const ensureSharedMicTrack = useCallback(async (): Promise<LocalAudioTrack> => {
    if (!sharedMicTrackRef.current || sharedMicTrackRef.current.mediaStreamTrack.readyState === 'ended') {
      const created = await createLocalAudioTrack({
        echoCancellation: true,
        noiseSuppression: config.noiseCancellation ?? true,
        autoGainControl: true,
      });
      const raw = created.mediaStreamTrack as MediaStreamTrack & { _realStop?: () => void };
      if (!raw._realStop) {
        raw._realStop = raw.stop.bind(raw);
        raw.stop = () => {};
        try {
          Object.defineProperty(raw, 'enabled', { get: () => true, set: () => {}, configurable: true });
        } catch {}
      }
      sharedMicTrackRef.current = created;
    }
    return sharedMicTrackRef.current;
  }, [config.noiseCancellation]);

  const stopSharedMicTrack = useCallback(() => {
    if (sharedMicTrackRef.current) {
      const raw = sharedMicTrackRef.current.mediaStreamTrack as MediaStreamTrack & { _realStop?: () => void };
      raw._realStop?.();
      sharedMicTrackRef.current = null;
    }
  }, []);

  const applyAudioRoute = useCallback(async (route: AudioRoute) => {
    try {
      if (Platform.OS === 'android') {
        const preferredOutputList: ('bluetooth' | 'headset' | 'speaker' | 'earpiece')[] =
          route === 'speaker'
            ? ['bluetooth', 'headset', 'speaker', 'earpiece']
            : ['bluetooth', 'headset', 'earpiece', 'speaker'];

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
            preferredOutputList,
          },
        });

        const outputs = await AudioSession.getAudioOutputs().catch(() => [] as string[]);
        const hasExternal = outputs.some(o => o === 'bluetooth' || o === 'headset');
        if (hasExternal) {
          const targetExt = outputs.includes('bluetooth') ? 'bluetooth' : 'headset';
          await AudioSession.selectAudioOutput(targetExt).catch(() => {});
        } else {
          await AudioSession.selectAudioOutput(route).catch(() => {});
        }
      } else {
        await AudioSession.configureAudio({
          ios: {
            defaultOutput: route,
          },
        });
        const outputs = await AudioSession.getAudioOutputs().catch(() => [] as string[]);
        const hasExternal = outputs.some(o => o === 'bluetooth' || o === 'headset');
        if (!hasExternal) {
          await AudioSession.selectAudioOutput(route).catch(() => {});
        }
      }
    } catch {}
  }, []);

  const toggleAudioRoute = useCallback(async () => {
    const next: AudioRoute = audioRoute === 'speaker' ? 'earpiece' : 'speaker';
    setAudioRoute(next);
    await applyAudioRoute(next);
  }, [audioRoute, applyAudioRoute]);

  const toggleParticipants = useCallback((name: string) => {
    setChannels(prev =>
      prev.map(c => (c.name === name ? { ...c, showParticipants: !c.showParticipants } : c))
    );
  }, []);

  const leaveChannel = useCallback(
    async (name: string) => {
      const room = rooms.current.get(name);
      const wasOffline = offlineRooms.current.delete(name);
      if (room || wasOffline) {
        if (room) {
          await room.disconnect();
          rooms.current.delete(name);
        }
        remoteSpeakers.current.delete(name);
        setChannels(prev => prev.filter(c => c.name !== name));
        setSpeakingUsers(prev => {
          const next = { ...prev };
          delete next[name];
          return next;
        });
        if (rooms.current.size === 0 && offlineRooms.current.size === 0) {
          stopSharedMicTrack();
          await AudioSession.stopAudioSession();
          audioSessionStartedRef.current = false;
        }
      }
    },
    [stopSharedMicTrack]
  );

  const joinChannel = useCallback(
    async (rawName: string, mode: 'join' | 'create' = 'join', rawPin: string = ''): Promise<boolean> => {
      const name = rawName.trim();
      const pin = rawPin.trim();
      const user = config.username.trim();
      const ip = config.serverIp.trim();
      if (!name || !user || !ip || !config.authToken || rooms.current.has(name) || offlineRooms.current.has(name)) return false;

      try {
        const res = await fetch(`${API_BASE_URL}/token`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.authToken}`,
          },
          body: JSON.stringify({ roomName: name, mode, pin }),
        });
        const data = await res.json();
        if (!res.ok || !data.token) {
          if (require('react-native').AppState.currentState === 'active') Alert.alert('Channel Notice', data.error || 'Unable to connect to channel');
          return false;
        }

        await applyAudioRoute(audioRoute);
        if (!audioSessionStartedRef.current) {
          await AudioSession.startAudioSession();
          audioSessionStartedRef.current = true;
        }

        const room = new Room({
          audioCaptureDefaults: {
            autoGainControl: config.noiseCancellation ?? true,
            echoCancellation: config.noiseCancellation ?? true,
            noiseSuppression: config.noiseCancellation ?? true,
          },
        });
        const getMembers = () => [
          user,
          ...Array.from(room.remoteParticipants.values()).map(p => p.identity),
        ];
        const syncCount = () =>
          setChannels(prev =>
            prev.map(c =>
              c.name === name
                ? { ...c, memberCount: room.remoteParticipants.size + 1, activeSpeakers: getMembers() }
                : c
            )
          );

        room.on(RoomEvent.ParticipantConnected, syncCount);
        room.on(RoomEvent.ParticipantDisconnected, syncCount);
        room.on(RoomEvent.TrackMuted, () => setSpeakingUsers(prev => ({ ...prev })));
        room.on(RoomEvent.TrackUnmuted, () => setSpeakingUsers(prev => ({ ...prev })));
        room.on(RoomEvent.Disconnected, () => { onRoomConnectionChangeRef.current?.(); });
        room.on(RoomEvent.Reconnected, () => { onRoomConnectionChangeRef.current?.(); });
        room.on(RoomEvent.ActiveSpeakersChanged, speakers => {
          const activeRemotes = new Set(
            speakers.filter(p => p.identity !== user).map(p => p.identity)
          );
          remoteSpeakers.current.set(name, activeRemotes);
        });

        await room.connect(LIVEKIT_WS_URL, data.token);
        rooms.current.set(name, room);
        remoteSpeakers.current.set(name, new Set());

        setChannels(prev =>
          prev.some(c => c.name === name)
            ? prev
            : [
                ...prev,
                {
                  id: name,
                  name,
                  createdAt: new Date(),
                  memberCount: room.remoteParticipants.size + 1,
                  isMuted: true,
                  isListening: true,
                  activeSpeakers: getMembers(),
                  showParticipants: false,
                },
              ]
        );
        return true;
      } catch {
        await applyAudioRoute(audioRoute);
        if (!audioSessionStartedRef.current) {
          await AudioSession.startAudioSession();
          audioSessionStartedRef.current = true;
        }
        offlineRooms.current.add(name);
        remoteSpeakers.current.set(name, new Set());
        setChannels(prev =>
          prev.some(c => c.name === name)
            ? prev
            : [
                ...prev,
                {
                  id: name,
                  name,
                  createdAt: new Date(),
                  memberCount: 1,
                  isMuted: true,
                  isListening: true,
                  activeSpeakers: [user],
                  showParticipants: false,
                },
              ]
        );
        return true;
      }
    },
    [config, audioRoute, applyAudioRoute]
  );
  useEffect(() => {
    const activeAudioIdentities = new Set<string>();
    const selfId = config.username.trim().toLowerCase();

    for (const ch of channels) {
      const room = rooms.current.get(ch.name);
      if (!room) continue;
      room.remoteParticipants.forEach(participant => {
        const idKey = participant.identity.trim().toLowerCase();
        const isSelf = idKey === selfId;
        participant.audioTrackPublications.forEach(pub => {
          const isTrackLive = !pub.isMuted;
          const shouldPlay = ch.isListening && !isSelf && isTrackLive && !activeAudioIdentities.has(idKey);
          if (shouldPlay) {
            activeAudioIdentities.add(idKey);
          }
          if (pub.isSubscribed !== shouldPlay) {
            pub.setSubscribed(shouldPlay);
          }
        });
      });
    }
  }, [channels, speakingUsers, config.username]);

  const toggleListen = useCallback((name: string) => {
    setChannels(prev =>
      prev.map(c => (c.name === name ? { ...c, isListening: !c.isListening } : c))
    );
  }, []);

  const setRoomMicLive = useCallback(
    async (room: Room, live: boolean) => {
      let pub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
      if (!pub || !pub.track) {
        if (!live) return;
        const shared = await ensureSharedMicTrack();
        pub = await room.localParticipant.publishTrack(shared.mediaStreamTrack, {
          source: Track.Source.Microphone,
        });
      }

      if (live) {
        if (sharedMicTrackRef.current) {
          sharedMicTrackRef.current.mediaStreamTrack.enabled = true;
          await sharedMicTrackRef.current.unmute().catch(() => {});
        }
        if (pub?.isMuted) {
          await pub.unmute().catch(() => {});
        }
      }

      if (pub?.trackSid) {
        await fetch(`${API_BASE_URL}/mute-track`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.authToken}`,
          },
          body: JSON.stringify({
            roomName: room.name,
            trackSid: pub.trackSid,
            muted: !live,
          }),
        }).catch(() => {});
      }
    },
    [ensureSharedMicTrack, config.serverIp, config.authToken]
  );

  const toggleBroadcast = useCallback(
    async (name: string) => {
      const room = rooms.current.get(name);
      const isOffline = offlineRooms.current.has(name);
      const current = channelsRef.current.find(c => c.name === name);
      if ((!room && !isOffline) || !current) return;
      const nextMuted = !current.isMuted;
      if (!nextMuted) {
        if (Platform.OS === 'android') {
          await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
          await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT).catch(() => {});
        }
        await applyAudioRoute(audioRoute);
        if (!audioSessionStartedRef.current) {
          await AudioSession.startAudioSession();
          audioSessionStartedRef.current = true;
        }
        const isRoomConnected = room?.state === 'connected';
        if (isOffline || !isRoomConnected) await ensureSharedMicTrack();
      }
      const isRoomConnected = room?.state === 'connected';
      if (room && isRoomConnected) {
        await setRoomMicLive(room, !nextMuted).catch(() => {});
      } else if (sharedMicTrackRef.current) {
        sharedMicTrackRef.current.mediaStreamTrack.enabled = !nextMuted;
      }
      NativeModules.MeshNearbyModule?.setActiveMeshChannel?.(name, !nextMuted).catch(() => {});
      setChannels(prev =>
        prev.map(c => (c.name === name ? { ...c, isMuted: nextMuted } : c))
      );
    },
    [audioRoute, applyAudioRoute, setRoomMicLive]
  );

  useEffect(() => {
    const enabled = config.noiseCancellation ?? true;
    const mediaTrack = sharedMicTrackRef.current?.mediaStreamTrack;
    if (mediaTrack && typeof mediaTrack.applyConstraints === 'function') {
      mediaTrack
        .applyConstraints({
          noiseSuppression: enabled,
          echoCancellation: enabled,
          autoGainControl: enabled,
        })
        .catch(() => {});
    }
  }, [config.noiseCancellation]);

  // Android P2P speaking indicator: listen for native RMS events from MeshNearbyModule
  // when in offline/P2P mode (sharedMicTrack active but no LiveKit room stats available).
  useEffect(() => {
    if (!NativeModules.MeshNearbyModule) return;
    const emitter = new NativeEventEmitter(NativeModules.MeshNearbyModule);
    const sub = emitter.addListener('MeshAudioLevel', (evt: { rms?: number }) => {
      const rms = typeof evt.rms === 'number' ? evt.rms : 0;
      const minLevel = Math.max(0.012, config.vadThreshold * 0.015);
      if (rms >= minLevel) holdUntil.current = Date.now() + 550;
      const localGated = rms >= minLevel || Date.now() < holdUntil.current;
      if (!localGated) return;
      setIsSpeaking(true);
      const user = config.username.trim() || 'You';
      setSpeakingUsers(prev => {
        const next = { ...prev };
        for (const name of offlineRooms.current) {
          const ch = channelsRef.current.find(c => c.name === name);
          if (!ch || ch.isMuted) continue;
          if (!next[name]?.includes(user)) {
            next[name] = [...(next[name] ?? []), user];
          }
        }
        return next;
      });
    });
    return () => sub.remove();
  }, [config.vadThreshold, config.username]);

  useEffect(() => {
    const timer = setInterval(async () => {
      const minLevel = Math.max(0.01, config.vadThreshold * 0.2);
      let detectedLocalSpeech = false;

      for (const [name, room] of rooms.current.entries()) {
        const ch = channelsRef.current.find(c => c.name === name);
        if (!ch || ch.isMuted) continue;
        const pub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
        if (!pub || !pub.track?.sender) continue;
        const stats = await pub.track.sender.getStats().catch(() => null);
        if (!stats) continue;
        stats.forEach((report: { type?: string; kind?: string; audioLevel?: number }) => {
          if (
            (report.type === 'media-source' || report.type === 'track') &&
            report.kind === 'audio' &&
            typeof report.audioLevel === 'number' &&
            report.audioLevel >= minLevel
          ) {
            detectedLocalSpeech = true;
          }
        });
        if (detectedLocalSpeech) break;
      }

      if (detectedLocalSpeech) holdUntil.current = Date.now() + 550;
      const localGated = detectedLocalSpeech || Date.now() < holdUntil.current;
      setIsSpeaking(localGated);

      const user = config.username.trim() || 'You';
      const activeRemoteIds = new Set<string>();
      remoteSpeakers.current.forEach(set => set.forEach(id => activeRemoteIds.add(id)));

      const nextSpeaking: Record<string, string[]> = {};
      rooms.current.forEach((room, name) => {
        const list: string[] = [];
        const ch = channelsRef.current.find(c => c.name === name);
        if (localGated && ch && !ch.isMuted) list.push(user);

        room.remoteParticipants.forEach(p => {
          const hasLiveAudio = Array.from(p.audioTrackPublications.values()).some(pub => !pub.isMuted);
          const isSpeakingInRoom = remoteSpeakers.current.get(name)?.has(p.identity) ?? false;
          if (hasLiveAudio && (isSpeakingInRoom || activeRemoteIds.has(p.identity))) {
            if (!list.includes(p.identity)) list.push(p.identity);
          }
        });

        nextSpeaking[name] = list;
      });
      setSpeakingUsers(nextSpeaking);
    }, 150);
    return () => clearInterval(timer);
  }, [config.vadThreshold, config.username]);

  useEffect(
    () => () => {
      rooms.current.forEach(r => r.disconnect());
      rooms.current.clear();
      remoteSpeakers.current.clear();
      stopSharedMicTrack();
      AudioSession.stopAudioSession();
    },
    [stopSharedMicTrack]
  );

  const toggleAllListening = useCallback(() => {
    const anyListening = channelsRef.current.some(c => c.isListening);
    const target = !anyListening;
    setChannels(prev => prev.map(c => ({ ...c, isListening: target })));
  }, []);

  const toggleAllBroadcasting = useCallback(async () => {
    const anyBroadcasting = channelsRef.current.some(c => !c.isMuted);
    const targetMuted = anyBroadcasting;
    if (!targetMuted) {
      if (Platform.OS === 'android') {
        await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
        await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT).catch(() => {});
      }
      await applyAudioRoute(audioRoute);
        if (!audioSessionStartedRef.current) {
          await AudioSession.startAudioSession();
          audioSessionStartedRef.current = true;
        }
    }
    for (const c of channelsRef.current) {
      const room = rooms.current.get(c.name);
      if (room) {
        await setRoomMicLive(room, !targetMuted);
      }
    }
    setChannels(prev => prev.map(c => ({ ...c, isMuted: targetMuted })));
  }, [audioRoute, applyAudioRoute, setRoomMicLive]);

  return {
    channels,
    joinChannel,
    leaveChannel,
    toggleListen,
    toggleBroadcast,
    toggleAllListening,
    toggleAllBroadcasting,
    toggleParticipants,
    isSpeaking,
    speakingUsers,
    audioRoute,
    toggleAudioRoute,
  };
};



