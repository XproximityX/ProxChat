import { useState, useCallback, useEffect, useRef } from 'react';
import { Alert, AppState, NativeEventEmitter, NativeModules, PermissionsAndroid, Platform } from 'react-native';
import { DisconnectReason, RemoteAudioTrack, Room, RoomEvent, Track } from 'livekit-client';
import { ChannelState } from '../types/channel';
import { API_BASE_URL, LIVEKIT_WS_URL } from '../config/serverEndpoints';
import { applyAudioRoute, AudioRoute, holdAudioSession, releaseAudioSession } from '../services/audioSession';
import { LOCAL_TOKENS, MAX_CUSTOM_CHANNELS, Tier, isFreeChannel } from '../types/session';
import { displayIdentity, matchesWire } from '../utils/participants';

export type { AudioRoute };

interface HookProps {
  config: {
    serverIp: string;
    username: string;
    authToken: string;
    tier: Tier;
    /** False keeps every channel on the BLE mesh: always for relays, for free users unless a pro gateway shares WAN. */
    wanAllowed: boolean;
    vadThreshold: number;
    noiseCancellation?: boolean;
    onRoomConnectionChange?: () => void;
    /** The server no longer knows our token (restart or expiry) while channels are waiting to reconnect. */
    onAuthExpired?: () => void;
    /** Mesh bridge packets received in one of our channels. */
    onMeshData?: (channel: string, payload: Uint8Array, topic?: string, identity?: string) => void;
  };
}

/** A channel the user is in, independent of whether LiveKit is currently connected for it. */
interface Membership {
  pin: string;
  mode: 'join' | 'create';
  connecting: boolean;
  /** Set when the server removed us on purpose: reconnecting would fight it (e.g. same login on two phones). */
  blocked: boolean;
  /** Server refusals that can clear up by themselves (channel full, minutes used up) are retried after this time. */
  retryAt: number;
}

class TokenError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const RECOVERY_INTERVAL_MS = 4000;
/** Talker indicator for voice played from the BLE mesh: native reports at most every 100 ms per talker. */
const BLE_SPEAKER_HOLD_MS = 300;
const WAN_PROXY_SPEAKER_HOLD_MS = 550;
const TOKEN_TIMEOUT_MS = 6000;
const REFUSED_RETRY_MS = 60000;
const FATAL_DISCONNECTS: (DisconnectReason | undefined)[] = [
  DisconnectReason.DUPLICATE_IDENTITY,
  DisconnectReason.PARTICIPANT_REMOVED,
  DisconnectReason.ROOM_DELETED,
];

const sameSpeaking = (a: Record<string, string[]>, b: Record<string, string[]>) => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(k => b[k] && a[k].length === b[k].length && a[k].every((v, i) => v === b[k][i]))
  );
};

export const useMultiChannelLiveKit = ({ config }: HookProps) => {
  const [channels, setChannels] = useState<ChannelState[]>([]);
  const channelsRef = useRef<ChannelState[]>([]);
  // The ref is written first so async mic work always sees the latest intent, not the last render.
  const updateChannels = useCallback((fn: (prev: ChannelState[]) => ChannelState[]) => {
    channelsRef.current = fn(channelsRef.current);
    setChannels(channelsRef.current);
  }, []);

  const [isSpeaking, setIsSpeaking] = useState(false);
  const [speakingUsers, setSpeakingUsers] = useState<Record<string, string[]>>({});
  const [wanAudible, setWanAudible] = useState<string[]>([]);
  const [audioRoute, setAudioRoute] = useState<AudioRoute>('speaker');
  const audioRouteRef = useRef<AudioRoute>('speaker');

  /** Live LiveKit rooms only. A closed room is removed at once so nothing is ever routed to a dead session. */
  const rooms = useRef<Map<string, Room>>(new Map());
  const memberships = useRef<Map<string, Membership>>(new Map());
  const remoteSpeakers = useRef<Map<string, Set<string>>>(new Map());
  const micSyncing = useRef<Set<Room>>(new Set());
  const micDirty = useRef<Set<Room>>(new Set());
  const holdUntil = useRef<number>(0);
  const configRef = useRef(config);
  configRef.current = config;

  /** Users heard through a WAN proxy: they have no LiveKit track to read a speaking state from. */
  const meshSpeakers = useRef<Map<string, number>>(new Map());
  const markMeshSpeaker = useCallback((channel: string, username: string) => {
    meshSpeakers.current.set(`${channel}|${username}`, Date.now() + WAN_PROXY_SPEAKER_HOLD_MS);
  }, []);

  const canUseWan = useCallback(
    () => configRef.current.wanAllowed && !LOCAL_TOKENS.includes(configRef.current.authToken),
    []
  );
  const getRoom = useCallback((name: string) => rooms.current.get(name), []);
  const getPin = useCallback((name: string) => memberships.current.get(name)?.pin ?? '', []);

  const isRoomLive = useCallback((name: string) => rooms.current.get(name)?.state === 'connected', []);

  const ensureAudioSession = useCallback(() => holdAudioSession('channels'), []);

  const toggleAudioRoute = useCallback(async () => {
    const next: AudioRoute = audioRouteRef.current === 'speaker' ? 'earpiece' : 'speaker';
    audioRouteRef.current = next;
    setAudioRoute(next);
    await applyAudioRoute(next);
  }, []);

  const toggleParticipants = useCallback((name: string) => {
    updateChannels(prev =>
      prev.map(c => (c.name === name ? { ...c, showParticipants: !c.showParticipants } : c))
    );
  }, [updateChannels]);

  const syncMembers = useCallback((name: string) => {
    const room = rooms.current.get(name);
    const self = configRef.current.username.trim();
    const members = [self, ...Array.from(room?.remoteParticipants.values() ?? []).map(p => displayIdentity(p.identity))];
    updateChannels(prev =>
      prev.map(c => (c.name === name ? { ...c, memberCount: members.length, activeSpeakers: members } : c))
    );
  }, [updateChannels]);

  /**
   * Remote playback gate. Tracks stay subscribed and are gated by volume: unsubscribing on every remote
   * mute/unmute renegotiated the peer connection on each push-to-talk and cut the first syllables.
   */
  const syncRemoteAudio = useCallback(() => {
    const playing = new Set<string>();
    const audible: string[] = [];
    for (const ch of channelsRef.current) {
      const room = rooms.current.get(ch.name);
      if (!room) continue;
      room.remoteParticipants.forEach(participant => {
        const idKey = participant.identity.trim().toLowerCase();
        participant.audioTrackPublications.forEach(pub => {
          if (!pub.isDesired) pub.setSubscribed(true);
          const live = !pub.isMuted;
          // Someone talking in two shared channels is played once.
          const play = ch.isListening && !(live && playing.has(idKey));
          if (play && live) playing.add(idKey);
          pub.setEnabled(ch.isListening);
          const track = pub.track;
          if (track instanceof RemoteAudioTrack) {
            const volume = play ? 1 : 0;
            if (track.getVolume() !== volume) track.setVolume(volume);
            if (live && room.state === 'connected') audible.push(`${ch.name}|${participant.identity}`);
          }
        });
      });
    }
    setWanAudible(prev => (prev.join('\n') === audible.join('\n') ? prev : audible));
  }, []);

  useEffect(() => { syncRemoteAudio(); }, [channels, syncRemoteAudio]);

  /** Drives the room's mic to the channel's current mute state; overlapping calls collapse into one loop. */
  const syncMic = useCallback(async (name: string) => {
    const room = rooms.current.get(name);
    if (!room) return;
    // Keyed by room: a publish stuck in a dying room must not block the mic of its replacement.
    micDirty.current.add(room);
    if (micSyncing.current.has(room)) return;
    micSyncing.current.add(room);
    try {
      while (micDirty.current.delete(room)) {
        const ch = channelsRef.current.find(c => c.name === name);
        if (!ch || rooms.current.get(name) !== room || room.state !== 'connected') break;
        // Each room owns its track, so muting one channel cannot silence another and no server round trip
        // (whose late reply could re-mute a live mic) is involved.
        const ns = configRef.current.noiseCancellation ?? true;
        await room.localParticipant.setMicrophoneEnabled(!ch.isMuted, {
          echoCancellation: true,
          noiseSuppression: ns,
          autoGainControl: ns,
        });
      }
    } catch {
      // Retried by the recovery timer and on reconnect.
    } finally {
      micSyncing.current.delete(room);
      micDirty.current.delete(room);
    }
  }, []);

  /** Throws TokenError for a server refusal, anything else for "WAN not usable right now". */
  const connectRoom = useCallback(
    async (name: string, mode: 'join' | 'create'): Promise<void> => {
      const member = memberships.current.get(name);
      if (!member || member.connecting || rooms.current.has(name)) return;
      member.connecting = true;
      let room: Room | null = null;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
        let token: string;
        try {
          const res = await fetch(`${API_BASE_URL}/token`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${configRef.current.authToken}`,
            },
            body: JSON.stringify({ roomName: name, mode, pin: member.pin }),
            signal: controller.signal,
          });
          const data = await res.json();
          if (!res.ok || !data.token) throw new TokenError(res.status, data.error || 'Unable to connect to channel');
          token = data.token;
        } finally {
          clearTimeout(timer);
        }

        await ensureAudioSession();
        const ns = configRef.current.noiseCancellation ?? true;
        const created = new Room({
          audioCaptureDefaults: { autoGainControl: ns, echoCancellation: true, noiseSuppression: ns },
        });
        room = created;
        const notify = () => configRef.current.onRoomConnectionChange?.();
        const refresh = () => {
          if (rooms.current.get(name) !== created) return;
          syncMembers(name);
          syncRemoteAudio();
        };
        created
          .on(RoomEvent.ParticipantConnected, refresh)
          .on(RoomEvent.ParticipantDisconnected, refresh)
          .on(RoomEvent.ConnectionStateChanged, refresh)
          .on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
            if (rooms.current.get(name) === created) {
              configRef.current.onMeshData?.(name, payload, topic, participant?.identity);
            }
          })
          .on(RoomEvent.TrackPublished, syncRemoteAudio)
          .on(RoomEvent.TrackSubscribed, syncRemoteAudio)
          .on(RoomEvent.TrackUnsubscribed, syncRemoteAudio)
          .on(RoomEvent.TrackMuted, syncRemoteAudio)
          .on(RoomEvent.TrackUnmuted, syncRemoteAudio)
          .on(RoomEvent.Reconnected, () => { refresh(); syncMic(name); notify(); })
          .on(RoomEvent.Disconnected, reason => {
            if (rooms.current.get(name) === created) {
              rooms.current.delete(name);
              remoteSpeakers.current.delete(name);
              const m = memberships.current.get(name);
              if (m && FATAL_DISCONNECTS.includes(reason)) m.blocked = true;
              syncMembers(name);
              syncRemoteAudio();
            }
            notify();
          })
          .on(RoomEvent.ActiveSpeakersChanged, speakers => {
            remoteSpeakers.current.set(
              name,
              new Set(speakers.filter(p => !p.isLocal).map(p => p.identity))
            );
          });

        await created.connect(LIVEKIT_WS_URL, token);
        if (memberships.current.get(name) !== member || !canUseWan()) {
          // The user left, or lost WAN access, while we were connecting.
          await created.disconnect();
          return;
        }
        rooms.current.set(name, created);
        remoteSpeakers.current.set(name, new Set());
        refresh();
        syncMic(name);
      } catch (err) {
        room?.disconnect().catch(() => {});
        throw err;
      } finally {
        member.connecting = false;
      }
    },
    [canUseWan, ensureAudioSession, syncMembers, syncMic, syncRemoteAudio]
  );

  const leaveChannel = useCallback(
    async (name: string) => {
      if (!memberships.current.delete(name)) return;
      const room = rooms.current.get(name);
      rooms.current.delete(name);
      remoteSpeakers.current.delete(name);
      updateChannels(prev => prev.filter(c => c.name !== name));
      setSpeakingUsers(prev => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
      await room?.disconnect().catch(() => {});
      if (memberships.current.size === 0) await releaseAudioSession('channels');
    },
    [updateChannels]
  );

  const joinChannel = useCallback(
    async (rawName: string, mode: 'join' | 'create' = 'join', rawPin: string = ''): Promise<boolean> => {
      const name = rawName.trim();
      const { username, serverIp, authToken } = configRef.current;
      // The server treats names case-insensitively: a second spelling would kick our own first connection.
      const joined = Array.from(memberships.current.keys()).some(n => n.toLowerCase() === name.toLowerCase());
      if (!name || !username.trim() || !serverIp.trim() || !authToken || joined) return false;

      const { tier } = configRef.current;
      const names = Array.from(memberships.current.keys());
      let refusal = '';
      if (tier !== 'pro') {
        if (mode === 'create' || !isFreeChannel(name)) refusal = 'Alpha and Bravo are available without ProxChat Pro.';
        else if (names.length > 0) refusal = `Leave ${names[0]} first: one channel at a time without ProxChat Pro.`;
      } else if (!isFreeChannel(name) && names.filter(n => !isFreeChannel(n)).length >= MAX_CUSTOM_CHANNELS) {
        refusal = `You are already in ${MAX_CUSTOM_CHANNELS} custom channels.`;
      }
      if (refusal) {
        Alert.alert('Channel Notice', refusal);
        return false;
      }

      const member: Membership = { pin: rawPin.trim(), mode, connecting: false, blocked: false, retryAt: 0 };
      memberships.current.set(name, member);
      if (canUseWan()) {
        try {
          await connectRoom(name, mode);
        } catch (err) {
          if (err instanceof TokenError) {
            if (memberships.current.get(name) === member) memberships.current.delete(name);
            if (AppState.currentState === 'active') Alert.alert('Channel Notice', err.message);
            return false;
          }
          // WAN unusable: continue over the mesh; the recovery timer moves the channel to LiveKit later.
        }
      }
      if (memberships.current.get(name) !== member) return false;
      await ensureAudioSession();
      updateChannels(prev =>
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
                activeSpeakers: [username.trim()],
                showParticipants: false,
              },
            ]
      );
      syncMembers(name);
      return true;
    },
    [canUseWan, connectRoom, ensureAudioSession, syncMembers, updateChannels]
  );

  // Recovery: rejoin channels whose LiveKit room is gone and re-assert the mic state on live ones.
  const recoveringRef = useRef(false);
  const recover = useCallback(async () => {
    if (recoveringRef.current) return;
    recoveringRef.current = true;
    try {
      for (const ch of channelsRef.current) {
        const member = memberships.current.get(ch.name);
        if (!member) continue;
        const room = rooms.current.get(ch.name);
        if (room) {
          if (room.state === 'connected' && room.localParticipant.isMicrophoneEnabled === ch.isMuted) {
            syncMic(ch.name);
          }
          continue;
        }
        if (member.blocked || member.connecting || !canUseWan() || Date.now() < member.retryAt) continue;
        try {
          await connectRoom(ch.name, 'join');
        } catch (err) {
          if (!(err instanceof TokenError)) return; // still offline
          if (err.status === 404) {
            // Channels are permanent now: only finish our own offline "Create", never revive a deleted channel.
            if (member.mode === 'create') await connectRoom(ch.name, 'create').catch(() => {});
            member.retryAt = Date.now() + REFUSED_RETRY_MS;
          } else if (err.status === 403) {
            if (configRef.current.tier === 'free') member.retryAt = Date.now() + REFUSED_RETRY_MS;
            else member.blocked = true;
          }
          else if (err.status === 401) {
            configRef.current.onAuthExpired?.();
            return;
          }
        }
      }
    } finally {
      recoveringRef.current = false;
    }
  }, [canUseWan, connectRoom, syncMic]);

  useEffect(() => {
    if (!config.wanAllowed) {
      // Back to pure BLE: the channel stays joined, only its LiveKit connection goes.
      rooms.current.forEach(room => room.disconnect().catch(() => {}));
    }
    recover(); // immediately after a token refresh or once WAN is allowed
    const timer = setInterval(recover, RECOVERY_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [recover, config.authToken, config.wanAllowed]);

  const toggleListen = useCallback((name: string) => {
    updateChannels(prev =>
      prev.map(c => (c.name === name ? { ...c, isListening: !c.isListening } : c))
    );
  }, [updateChannels]);

  const prepareMic = useCallback(async () => {
    if (Platform.OS === 'android') {
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO).catch(() => {});
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT).catch(() => {});
    }
    await ensureAudioSession();
  }, [ensureAudioSession]);

  const toggleBroadcast = useCallback(
    async (name: string) => {
      const current = channelsRef.current.find(c => c.name === name);
      if (!current) return;
      const nextMuted = !current.isMuted;
      if (!nextMuted) await prepareMic();
      // State drives both transports: syncMic for LiveKit, useMeshRelay for the native mesh.
      updateChannels(prev => prev.map(c => (c.name === name ? { ...c, isMuted: nextMuted } : c)));
      await syncMic(name);
    },
    [prepareMic, syncMic, updateChannels]
  );

  const toggleAllListening = useCallback(() => {
    const target = !channelsRef.current.some(c => c.isListening);
    updateChannels(prev => prev.map(c => ({ ...c, isListening: target })));
  }, [updateChannels]);

  const toggleAllBroadcasting = useCallback(async () => {
    const targetMuted = channelsRef.current.some(c => !c.isMuted);
    if (!targetMuted) await prepareMic();
    updateChannels(prev => prev.map(c => ({ ...c, isMuted: targetMuted })));
    await Promise.all(channelsRef.current.map(c => syncMic(c.name)));
  }, [prepareMic, syncMic, updateChannels]);

  // Mesh speaking indicator: native RMS events while a channel has no LiveKit stats to read.
  useEffect(() => {
    if (!NativeModules.MeshNearbyModule) return;
    const emitter = new NativeEventEmitter(NativeModules.MeshNearbyModule);
    const sub = emitter.addListener('MeshAudioLevel', (evt: { rms?: number }) => {
      const rms = typeof evt.rms === 'number' ? evt.rms : 0;
      if (rms < Math.max(0.012, configRef.current.vadThreshold * 0.015)) return;
      if (channelsRef.current.some(c => !c.isMuted && !isRoomLive(c.name))) {
        holdUntil.current = Date.now() + 550;
      }
    });
    return () => sub.remove();
  }, [isRoomLive]);

  /** Recomputes who is talking in each channel; called by the 150 ms poll and at once on BLE talk-spurt edges. */
  const publishSpeaking = useCallback(() => {
    const now = Date.now();
    const localGated = now < holdUntil.current;
    setIsSpeaking(localGated);

    const user = configRef.current.username.trim() || 'You';
    const activeRemoteIds = new Set<string>();
    remoteSpeakers.current.forEach(set => set.forEach(id => activeRemoteIds.add(id)));
    // Pruned here, not per channel: with no channel joined expired entries were never removed.
    meshSpeakers.current.forEach((until, key) => {
      if (now >= until) meshSpeakers.current.delete(key);
    });

    const nextSpeaking: Record<string, string[]> = {};
    for (const ch of channelsRef.current) {
      const list: string[] = [];
      if (localGated && !ch.isMuted) list.push(user);
      rooms.current.get(ch.name)?.remoteParticipants.forEach(p => {
        const hasLiveAudio = Array.from(p.audioTrackPublications.values()).some(pub => !pub.isMuted);
        if (hasLiveAudio && activeRemoteIds.has(p.identity) && !list.includes(p.identity)) list.push(p.identity);
      });
      meshSpeakers.current.forEach((_until, key) => {
        if (!key.startsWith(`${ch.name}|`)) return;
        const who = key.slice(ch.name.length + 1);
        if (!list.includes(who)) list.push(who);
      });
      nextSpeaking[ch.name] = list;
    }
    // A new object every 150 ms re-rendered the whole screen and reposted the notification 7x per second.
    setSpeakingUsers(prev => (sameSpeaking(prev, nextSpeaking) ? prev : nextSpeaking));
  }, []);

  // BLE playback indicator: native reports every voice frame it accepted for playback (both platforms, throttled to
  // one event per talker per 100 ms). Shown like a LiveKit talker and cleared ~300 ms after the last frame.
  useEffect(() => {
    if (!NativeModules.MeshNearbyModule) return;
    const emitter = new NativeEventEmitter(NativeModules.MeshNearbyModule);
    let decay: ReturnType<typeof setTimeout> | null = null;
    const sub = emitter.addListener('MeshRxVoice', (evt: { sender?: string; channel?: string }) => {
      const raw = evt?.channel ?? '';
      const ch = channelsRef.current.find(c => matchesWire(raw, raw, c.name));
      const who = (evt?.sender ?? '').replace(/^(GW|P2P):/, '');
      if (!ch || !who) return;
      const key = `${ch.name}|${who}`;
      const now = Date.now();
      const rising = (meshSpeakers.current.get(key) ?? 0) <= now;
      meshSpeakers.current.set(key, Math.max(meshSpeakers.current.get(key) ?? 0, now + BLE_SPEAKER_HOLD_MS));
      if (rising) publishSpeaking();
      if (decay) clearTimeout(decay);
      decay = setTimeout(() => { decay = null; publishSpeaking(); }, BLE_SPEAKER_HOLD_MS + 20);
    });
    return () => {
      sub.remove();
      if (decay) clearTimeout(decay);
    };
  }, [publishSpeaking]);

  useEffect(() => {
    let busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const minLevel = Math.max(0.01, config.vadThreshold * 0.2);
        for (const [name, room] of Array.from(rooms.current.entries())) {
          const ch = channelsRef.current.find(c => c.name === name);
          if (!ch || ch.isMuted) continue;
          const sender = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track?.sender;
          if (!sender) continue;
          const stats = await sender.getStats().catch(() => null);
          if (!stats) continue;
          let speech = false;
          stats.forEach((report: { type?: string; kind?: string; audioLevel?: number }) => {
            if (
              (report.type === 'media-source' || report.type === 'track') &&
              report.kind === 'audio' &&
              typeof report.audioLevel === 'number' &&
              report.audioLevel >= minLevel
            ) {
              speech = true;
            }
          });
          if (speech) {
            holdUntil.current = Date.now() + 550;
            break;
          }
        }

        publishSpeaking();
      } finally {
        busy = false;
      }
    }, 150);
    return () => clearInterval(timer);
  }, [config.vadThreshold, publishSpeaking]);

  useEffect(
    () => () => {
      memberships.current.clear();
      const open = Array.from(rooms.current.values());
      rooms.current.clear();
      remoteSpeakers.current.clear();
      open.forEach(r => r.disconnect().catch(() => {}));
      releaseAudioSession('channels');
    },
    []
  );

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
    wanAudible,
    audioRoute,
    toggleAudioRoute,
    getRoom,
    getPin,
    markMeshSpeaker,
    /** Reconnect channels without a live room now instead of at the next recovery tick. */
    reconnectNow: recover,
  };
};
