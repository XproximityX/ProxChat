import { AnimatedWorkBandBg } from '../components/AnimatedWorkBandBg';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Alert, Animated, View, Text, TextInput, TouchableOpacity, ScrollView, SafeAreaView, AppState, Modal, FlatList, Platform, Share, StatusBar } from 'react-native';
import { meshLogger, LogEntry } from '../mesh/meshDebugLogger';
import { meshAudioDiag, MeshAudioDiag, formatAudioDiag } from '../mesh/meshAudioDiag';
import { useMultiChannelLiveKit } from '../hooks/useMultiChannelLiveKit';
import { VadControls } from '../components/VadControls';
import { ChannelCard } from '../components/ChannelCard';
import { LoginScreen } from './LoginScreen';
import { VoiceLogo } from '../components/VoiceLogo';
import { useMeshRelay } from '../mesh/useMeshRelay';
import { WifiGatewayIcon, OfflineP2pIcon } from '../components/MeshIcons';
import { MiniHudView } from '../components/MiniHudView';
import { initLockScreenComms, syncLockScreenNotification, LockActionId } from '../services/lockScreenNotification';
import { API_BASE_URL } from '../config/serverEndpoints';
import { mergeParticipants } from '../utils/participants';
import { authenticate } from '../services/account';
import { requestAuthViaGateway } from '../mesh/MeshRelayManager';
import { useWanBridge } from '../mesh/useWanBridge';
import { useWanQuota } from '../hooks/useWanQuota';
import { FREE_CHANNELS, MAX_CUSTOM_CHANNELS, MAX_FREE_PER_CHANNEL, Session, isFreeChannel, utcDay } from '../types/session';

const CREDS_STORE_KEY = 'voice_saved_credentials_v1';
const readCreds = async () => {
  const raw = await SecureStore.getItemAsync(CREDS_STORE_KEY).catch(() => null);
  return raw ? JSON.parse(raw) : null;
};
const updateCreds = async (changes: object) => {
  try {
    const creds = await readCreds();
    if (creds) await SecureStore.setItemAsync(CREDS_STORE_KEY, JSON.stringify({ ...creds, ...changes }));
  } catch {}
};

interface ServerRoom {
  name: string;
  numParticipants: number;
  participants: string[];
  hasPin: boolean;
  /** Free accounts connected through LiveKit. */
  freeCount?: number;
}

/** Server participant lists older than this no longer count (WAN lost): mesh and LiveKit take over. */
const SERVER_ROSTER_TTL_MS = 10000;

export const HomeScreen: React.FC = () => {
  const [session, setSession] = useState<Session | null>(null);
  const [channelCode, setChannelCode] = useState('');
  const [channelPin, setChannelPin] = useState('');
  const [vadThreshold, setVadThreshold] = useState(0.5);
  const [noiseCancellation, setNoiseCancellation] = useState(true);
  const [isFormExpanded, setIsFormExpanded] = useState(true);
  const [isVadExpanded, setIsVadExpanded] = useState(false);
  const [isMiniMode, setIsMiniMode] = useState(false);
  const [serverRooms, setServerRooms] = useState<ServerRoom[]>([]);
  const isFetchingRef = useRef(false);
  const [rosterFresh, setRosterFresh] = useState(false);
  const rosterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (rosterTimerRef.current) clearTimeout(rosterTimerRef.current); }, []);
  const forceReachCheckRef = useRef<(() => void) | undefined>(undefined);
  const meshDataRef = useRef<((channel: string, payload: Uint8Array, topic?: string, identity?: string) => void) | undefined>(undefined);
  // A free account uses WAN only while a pro gateway shares it and today's minutes last.
  const [freeWan, setFreeWan] = useState(false);
  const tier = session?.tier ?? 'relay';
  const isPro = tier === 'pro';
  // fetchServerRooms logs back in with the saved credentials for this marker token.
  const handleAuthExpired = () => setSession((s) => (s && s.tier !== 'relay' ? { ...s, authToken: 'offline-authenticated' } : s));
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [diagLogs, setDiagLogs] = useState<LogEntry[]>([]);
  const [audioDiag, setAudioDiag] = useState<MeshAudioDiag | null>(null);

  useEffect(() => {
    // Only while visible: every log line would otherwise re-render the whole screen.
    if (!showDiagnostics) return;
    const offLogs = meshLogger.subscribe((logs) => setDiagLogs(logs));
    const offAudio = meshAudioDiag.subscribe(setAudioDiag);
    return () => { offLogs(); offAudio(); };
  }, [showDiagnostics]);

  const {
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
    reconnectNow,
  } = useMultiChannelLiveKit({
    config: {
      serverIp: session?.serverIp ?? '10.0.2.2',
      username: session?.username ?? '',
      authToken: session?.authToken ?? '',
      tier,
      wanAllowed: isPro || (tier === 'free' && freeWan),
      vadThreshold,
      noiseCancellation,
      onRoomConnectionChange: () => forceReachCheckRef.current?.(),
      onAuthExpired: handleAuthExpired,
      onMeshData: (channel, payload, topic, identity) => meshDataRef.current?.(channel, payload, topic, identity),
    },
  });

  const activeMeshChannel = channels.find((c) => !c.isMuted)?.name ?? channels.at(0)?.name ?? '';
  const isMeshMicLive = channels.some((c) => !c.isMuted);
  const meshListenChannels = channels.filter((c) => c.isListening).map((c) => c.name);
  const { meshState, toggleGateway, toggleOfflineP2p, forceMeshOff, toggleLoopback, forceReachabilityCheck } = useMeshRelay(
    session?.serverIp ?? '',
    session?.username ?? '',
    activeMeshChannel,
    isMeshMicLive,
    meshListenChannels,
    wanAudible,
    isPro
  );
  forceReachCheckRef.current = forceReachabilityCheck;

  const proxyAuthBusyRef = useRef(false);
  const [wanLeft, setWanLeft] = useState(true);
  const { proBridgeHere, carrier, carrying, onRoomData, freeDevicesOn } = useWanBridge(
    {
      username: session?.username ?? '',
      tier: session ? tier : null,
      authToken: session?.authToken ?? '',
      channels: channels.map((c) => c.name),
      activeChannel: activeMeshChannel,
      micChannels: channels.filter((c) => !c.isMuted).map((c) => c.name),
      reachable: meshState.isServerReachable,
      meshOn: meshState.manualOverride !== 'off',
      isGateway: meshState.gatewayEnabled,
      peers: meshState.peers,
      wanLeft,
      pins: Object.fromEntries(channels.map((c) => [c.name, getPin(c.name)])),
    },
    {
      getRoom,
      getPin,
      onMeshSpeaker: markMeshSpeaker,
      connectDirect: () => { reconnectNow(); },
      // Started offline from cached credentials: get a real session through a nearby device, then ask again.
      onProxyAuthNeeded: async () => {
        if (proxyAuthBusyRef.current) return;
        proxyAuthBusyRef.current = true;
        try {
          const creds = await readCreds();
          if (!creds?.password) return;
          const r = await requestAuthViaGateway(creds.username, creds.password);
          const { ok, authToken, tier: newTier } = r;
          if (ok && authToken && newTier) {
            setSession((s) => (s && s.tier !== 'relay' ? { ...s, authToken, tier: newTier } : s));
          }
        } catch {
        } finally {
          proxyAuthBusyRef.current = false;
        }
      },
    }
  );
  meshDataRef.current = onRoomData;

  const wanRemaining = useWanQuota(
    session,
    proBridgeHere,
    tier === 'free' && channels.some((c) => getRoom(c.name)?.state === 'connected'),
    (newTier) => {
      setSession((s) => (s && s.tier !== 'relay' ? { ...s, tier: newTier } : s));
      updateCreds({ tier: newTier });
    },
    handleAuthExpired
  );
  const hasWanLeft = wanRemaining === null || wanRemaining > 0;
  useEffect(() => {
    setWanLeft(hasWanLeft);
    setFreeWan(proBridgeHere && hasWanLeft);
  }, [proBridgeHere, hasWanLeft]);

  // The server changed this account to Free: keep at most one of Alpha and Bravo.
  useEffect(() => {
    if (tier !== 'free') return;
    const keep = channels.find((c) => isFreeChannel(c.name))?.name;
    for (const c of channels) if (c.name !== keep) leaveChannel(c.name);
  }, [tier, channels, leaveChannel]);

  const gwAutoActive = meshState.manualOverride === 'auto' && meshState.activeMode === 'gateway' && meshState.peers.length > 0;
  const p2pAutoActive = meshState.manualOverride === 'auto' && meshState.activeMode === 'offline_p2p' && meshState.peers.length > 0;
  const heartbeatScale = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (!gwAutoActive && !p2pAutoActive) { heartbeatScale.setValue(1); return; }
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(heartbeatScale, { toValue: 1.12, duration: 140, useNativeDriver: true }),
      Animated.timing(heartbeatScale, { toValue: 1.0, duration: 120, useNativeDriver: true }),
      Animated.timing(heartbeatScale, { toValue: 1.09, duration: 140, useNativeDriver: true }),
      Animated.timing(heartbeatScale, { toValue: 1.0, duration: 750, useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [gwAutoActive, p2pAutoActive, heartbeatScale]);
  const actionsRef = useRef({
    toggleAllBroadcasting: () => {},
    toggleAllListening: () => {},
    toggleAudioRoute: () => {},
  });
  actionsRef.current = { toggleAllBroadcasting, toggleAllListening, toggleAudioRoute };

  useEffect(() => {
    let unsub = () => {};
    initLockScreenComms((action: LockActionId) => {
      if (action === 'TOGGLE_MIC') actionsRef.current.toggleAllBroadcasting();
      else if (action === 'TOGGLE_LISTEN') actionsRef.current.toggleAllListening();
      else if (action === 'TOGGLE_ROUTE') actionsRef.current.toggleAudioRoute();
    }).then((fn) => {
      unsub = fn;
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    const activeSpeakers = Array.from(new Set(Object.values(speakingUsers).flat()));
    syncLockScreenNotification({
      channelNames: channels.map((ch) => ch.name),
      activeSpeakers,
      isMicMuted: channels.length === 0 || channels.every((ch) => ch.isMuted),
      isAudioMuted: channels.length > 0 && channels.every((ch) => !ch.isListening),
      audioRoute,
    });
  }, [channels, speakingUsers, audioRoute]);

  const fetchServerRooms = useCallback(async () => {
    if (!session?.serverIp || isFetchingRef.current || session?.authToken === 'relay-only') return;
    isFetchingRef.current = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`${API_BASE_URL}/rooms?t=${Date.now()}`, {
        headers: { 'Cache-Control': 'no-cache', Connection: 'close' },
        signal: controller.signal,
      });
      const data = await res.json();
      if (res.ok && Array.isArray(data.rooms)) {
        const mapped = data.rooms.map((r: { name?: string; numParticipants?: number; participants?: unknown; hasPin?: boolean; freeCount?: number }): ServerRoom => ({
          name: String(r.name ?? ''),
          numParticipants: Number(r.numParticipants ?? 0),
          participants: Array.isArray(r.participants) ? r.participants.map(String) : [],
          hasPin: Boolean(r.hasPin),
          freeCount: Number(r.freeCount ?? 0),
        }));
        setServerRooms((prev) => (JSON.stringify(prev) === JSON.stringify(mapped) ? prev : mapped));
        setRosterFresh(true);
        if (rosterTimerRef.current) clearTimeout(rosterTimerRef.current);
        rosterTimerRef.current = setTimeout(() => setRosterFresh(false), SERVER_ROSTER_TTL_MS);
        await AsyncStorage.setItem('voice_cached_rooms_v1', JSON.stringify(mapped)).catch(() => {});
        if (session.authToken === 'offline-authenticated') {
          const creds = await readCreds();
          if (creds) {
            const r = await authenticate(creds.username, creds.password);
            if (r.ok && r.authToken) {
              const { authToken, tier: newTier = 'pro', wanRemainingSec = null } = r;
              setSession({ serverIp: session.serverIp, username: r.username || session.username, authToken, tier: newTier, wanRemainingSec });
              await updateCreds({ tier: newTier, wanRemainingSec, wanDay: utcDay() });
            } else if (r.status === 401 || r.status === 403) {
              await updateCreds({ authenticated: false });
              setSession(null);
            }
          }
        }
      }
    } catch {
    } finally {
      clearTimeout(timeout);
      isFetchingRef.current = false;
    }
  }, [session?.serverIp, session?.username, session?.authToken]);

  useEffect(() => {
    if (!session?.serverIp) return;
    // Names for offline use only, and never over a live poll result.
    AsyncStorage.getItem('voice_cached_rooms_v1').then((raw) => {
      if (!raw) return;
      const cached: ServerRoom[] = JSON.parse(raw).map((r: ServerRoom) => ({ ...r, numParticipants: 0, participants: [] }));
      setServerRooms((prev) => (prev.length > 0 ? prev : cached));
    }).catch(() => {});
  }, [session?.serverIp]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    const loop = async () => {
      while (active) {
        await fetchServerRooms();
        await new Promise((r) => setTimeout(r, 1500));
      }
    };
    loop();
    return () => { active = false; };
  }, [session, fetchServerRooms]);

  // Single source for every user count on screen: LiveKit + fresh server roster + mesh peers, case-insensitive.
  const rosterFor = (name: string) =>
    rosterFresh ? serverRooms.find((r) => r.name.toLowerCase() === name.toLowerCase())?.participants ?? [] : [];
  const displayChannels = channels.map((c) => {
    const members = mergeParticipants(c.name, c.activeSpeakers, rosterFor(c.name), meshState.peers);
    return { ...c, activeSpeakers: members, memberCount: members.length };
  });
  const roomCount = (room: ServerRoom) => {
    const joined = displayChannels.find((c) => c.name.toLowerCase() === room.name.toLowerCase());
    if (joined) return joined.memberCount;
    const merged = mergeParticipants(room.name, [], rosterFor(room.name), meshState.peers).length;
    return Math.max(merged, rosterFresh ? room.numParticipants : 0);
  };

  if (!session) {
    return <LoginScreen onLoginSuccess={setSession} />;
  }

  if (isMiniMode) {
    return (
      <MiniHudView
        username={session.username}
        channels={displayChannels}
        speakingUsers={speakingUsers}
        isSpeaking={isSpeaking}
        audioRoute={audioRoute}
        onToggleAudioRoute={toggleAudioRoute}
        onToggleAllListening={toggleAllListening}
        onToggleAllBroadcasting={toggleAllBroadcasting}
        onToggleChannelBroadcast={toggleBroadcast}
        onExitMini={() => setIsMiniMode(false)}
      />
    );
  }
  const canSubmit = channelCode.trim().length > 0;
  const showForm = isPro && (isFormExpanded || channels.length === 0);
  // Alpha and Bravo are always offered, also offline; they are all a relay or free account sees.
  const visibleRooms: ServerRoom[] = [
    ...FREE_CHANNELS.map((name) => serverRooms.find((r) => r.name.toLowerCase() === name.toLowerCase())
      ?? { name, numParticipants: 0, participants: [], hasPin: false }),
    ...(isPro ? serverRooms.filter((r) => !isFreeChannel(r.name)) : []),
  ];
  const freeCountOn = (room: ServerRoom) =>
    Math.max(freeDevicesOn(room.name).length, rosterFresh ? room.freeCount ?? 0 : 0);
  const joinedNames = new Set(channels.map((c) => c.name.toLowerCase()));
  const isAllAudioMuted = channels.length > 0 && channels.every((c) => !c.isListening);
  const isAllMicsMuted = channels.length > 0 && channels.every((c) => c.isMuted);

  const handleAction = async (mode: 'join' | 'create', targetCode = channelCode, targetPin = channelPin) => {
    if (mode === 'create' && targetPin.trim() && !/^\d{4}$/.test(targetPin.trim())) {
      Alert.alert('Channel Notice', 'The PIN must be 4 digits, or leave it empty.');
      return;
    }
    const ok = await joinChannel(targetCode, mode, targetPin);
    if (ok) {
      setChannelCode('');
      setChannelPin('');
      setIsFormExpanded(false);
      await fetchServerRooms();
    }
  };

  const handleSelectServerRoom = async (room: ServerRoom) => {
    if (joinedNames.has(room.name.toLowerCase())) return;
    if (!isPro) {
      if (tier === 'free' && freeCountOn(room) >= MAX_FREE_PER_CHANNEL) {
        Alert.alert('Channel Notice', `${room.name} already has ${MAX_FREE_PER_CHANNEL} Free devices.`);
        return;
      }
      for (const ch of channels) await leaveChannel(ch.name); // one channel at a time: tapping the other one switches
    }
    if (room.hasPin) {
      setChannelCode(room.name);
      setChannelPin('');
      setIsFormExpanded(true);
    } else {
      await handleAction('join', room.name, '');
    }
  };

  const handleLeave = async (name: string) => {
    await leaveChannel(name);
    await fetchServerRooms();
  };

  const handleLogout = async () => {
    for (const ch of channels) {
      await leaveChannel(ch.name);
    }
    await updateCreds({ authenticated: false });
    setServerRooms([]);
    setSession(null);
  };

  const handleCloseRelay = async () => {
    for (const ch of channels) await leaveChannel(ch.name);
    setServerRooms([]);
    setSession(null);
  };

  const isRelayOnly = session?.authToken === 'relay-only';

  return (
    <AnimatedWorkBandBg>
    <SafeAreaView style={{ flex: 1, backgroundColor: 'transparent' }}>
      <ScrollView keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingTop: 46, paddingHorizontal: 20, paddingBottom: 36, gap: 16 }}
        showsVerticalScrollIndicator={false}
      >
        <View style={{ gap: 12 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
              <VoiceLogo isActive={isSpeaking} size={36} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={{ color: '#FFFFFF', fontSize: 19, fontWeight: '700' }}
                >
                  ProxChat
                </Text>
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={{ color: '#9CA3AF', fontSize: 12, marginTop: 1 }}
                >
                  @{session.username}{isRelayOnly ? '' : isPro ? ' • PRO' : ' • FREE'}
                </Text>
              </View>
            </View>

            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
    {(() => {
    const isOff = meshState.manualOverride === 'off';
    const isGold = meshState.manualOverride === 'gateway' || gwAutoActive;
    const isGreen = !isOff && !isGold;
    const bg = isGold ? '#451A03' : isGreen ? '#064E3B' : '#1E2430';
    const bd = isGold ? '#F59E0B' : isGreen ? '#10B981' : '#323A4B';
    const fg = isGold ? '#FCD34D' : isGreen ? '#6EE7B7' : '#6B7280';
    return (
      <Animated.View style={{ transform: [{ scale: gwAutoActive ? heartbeatScale : 1 }] }}>
        <TouchableOpacity onPress={toggleGateway} onLongPress={forceMeshOff} accessibilityLabel="Toggle Mesh Gateway Mode" style={{ backgroundColor: bg, borderWidth: 1, borderColor: bd, paddingHorizontal: 9, paddingVertical: 8, borderRadius: 10, flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <WifiGatewayIcon active={!isOff} color={fg} />
          <Text style={{ color: fg, fontSize: 11, fontWeight: '700' }}>GW</Text>
        </TouchableOpacity>
      </Animated.View>
    );
  })()}

  {(() => {
    const isOff = meshState.manualOverride === 'off';
    const isGold = meshState.manualOverride === 'offline_p2p' || p2pAutoActive;
    const isGreen = !isOff && !isGold;
    const bg = isGold ? '#451A03' : isGreen ? '#064E3B' : '#1E2430';
    const bd = isGold ? '#F59E0B' : isGreen ? '#10B981' : '#323A4B';
    const fg = isGold ? '#FCD34D' : isGreen ? '#6EE7B7' : '#6B7280';
    return (
      <Animated.View style={{ transform: [{ scale: p2pAutoActive ? heartbeatScale : 1 }] }}>
        <TouchableOpacity onPress={toggleOfflineP2p} onLongPress={forceMeshOff} accessibilityLabel="Toggle Offline P2P Mode" style={{ backgroundColor: bg, borderWidth: 1, borderColor: bd, paddingHorizontal: 9, paddingVertical: 8, borderRadius: 10, flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <OfflineP2pIcon active={!isOff} color={fg} />
          <Text style={{ color: fg, fontSize: 11, fontWeight: '700' }}>P2P</Text>
        </TouchableOpacity>
      </Animated.View>
    );
  })()}
  {isRelayOnly ? (
    <TouchableOpacity
      onPress={handleCloseRelay}
      style={{
        backgroundColor: '#3F161A',
        borderWidth: 1,
        borderColor: '#7F1D1D',
        paddingHorizontal: 11,
        paddingVertical: 8,
        borderRadius: 10,
      }}
    >
      <Text style={{ color: '#FCA5A5', fontSize: 12, fontWeight: '700' }}>Close Relay</Text>
    </TouchableOpacity>
  ) : (
    <TouchableOpacity
      onPress={handleLogout}
      style={{
        backgroundColor: '#3F161A',
        borderWidth: 1,
        borderColor: '#7F1D1D',
        paddingHorizontal: 11,
        paddingVertical: 8,
        borderRadius: 10,
      }}
    >
      <Text style={{ color: '#FCA5A5', fontSize: 12, fontWeight: '700' }}>Exit</Text>
    </TouchableOpacity>
  )}
  <TouchableOpacity
    onPress={() => setShowDiagnostics(true)}
    accessibilityLabel="Open Mesh Diagnostics"
    style={{
      backgroundColor: '#1A1D26',
      borderWidth: 1,
      borderColor: '#2A2E3A',
      paddingHorizontal: 7,
      paddingVertical: 8,
      borderRadius: 10,
    }}
  >
    <Text style={{ color: '#3D4455', fontSize: 13, fontWeight: '700' }}>⋮</Text>
  </TouchableOpacity>
</View>
</View>
{isRelayOnly && (
            <View style={{ backgroundColor: '#7C2D12', borderWidth: 1, borderColor: '#F97316', borderRadius: 10, paddingHorizontal: 14, paddingVertical: 8, alignItems: 'center' }}>
              <Text style={{ color: '#FED7AA', fontSize: 13, fontWeight: '800', letterSpacing: 1 }}>
                RELAY ONLY MODE — {session.username}
              </Text>
            </View>
          )}
          {tier === 'free' && wanRemaining !== null && (
            <View style={{ backgroundColor: '#000000', borderWidth: 1, borderColor: wanRemaining > 0 ? '#3B82F6' : '#F59E0B', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 7 }}>
              <Text numberOfLines={1} style={{ color: wanRemaining > 0 ? '#93C5FD' : '#FCD34D', fontSize: 12, fontWeight: '700' }}>
                {wanRemaining > 0
                  ? `WAN: ${Math.ceil(wanRemaining / 60)}m left${proBridgeHere ? ' — shared by Pro gateway' : ' — BLE until a Pro gateway joins'}`
                  : 'WAN: 0m left — BLE Only'}
              </Text>
            </View>
          )}
          {(carrier !== null || carrying.length > 0) && (
            <View style={{ backgroundColor: '#000000', borderWidth: 1, borderColor: '#10B981', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 7 }}>
              <Text numberOfLines={1} style={{ color: '#6EE7B7', fontSize: 12, fontWeight: '700' }}>
                {carrier !== null ? `WAN via ${carrier}` : `Sharing WAN with ${carrying.join(', ')}`}
              </Text>
            </View>
          )}
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <TouchableOpacity
              onPress={toggleAudioRoute}
              style={{
                flex: 1,
                backgroundColor: audioRoute === 'speaker' ? '#1D4ED8' : '#1E2430',
                borderWidth: 1,
                borderColor: audioRoute === 'speaker' ? '#3B82F6' : '#323A4B',
                paddingVertical: 10,
                paddingHorizontal: 12,
                borderRadius: 10,
                alignItems: 'center',
              }}
            >
              <Text numberOfLines={1} style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>
                {audioRoute === 'speaker' ? 'Audio: Speaker' : 'Audio: Earpiece'}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => setIsVadExpanded((prev) => !prev)}
              accessibilityLabel="Toggle Microphone VAD Settings"
              style={{
                backgroundColor: isVadExpanded ? '#14532D' : '#1E2430',
                borderWidth: 1,
                borderColor: isVadExpanded ? '#22C55E' : isSpeaking ? '#22C55E' : '#323A4B',
                paddingVertical: 10,
                paddingHorizontal: 14,
                borderRadius: 10,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>VOD</Text>
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 3.5,
                  backgroundColor: isSpeaking ? '#22C55E' : '#6B7280',
                }}
              />
            </TouchableOpacity>

            {channels.length > 0 && (
              <TouchableOpacity
                onPress={() => setIsMiniMode(true)}
                style={{
                  backgroundColor: 'rgba(24, 32, 46, 0.84)',
                  borderWidth: 1,
                  borderColor: '#323A4B',
                  paddingVertical: 10,
                  paddingHorizontal: 14,
                  borderRadius: 10,
                  alignItems: 'center',
                }}
              >
                <Text numberOfLines={1} style={{ color: '#93C5FD', fontSize: 13, fontWeight: '700' }}>
                  Mini HUD
                </Text>
              </TouchableOpacity>
            )}
          </View>

          {meshState.statusVisible && Boolean(meshState.statusText) && (
  <View
    style={{
      backgroundColor: meshState.gatewayEnabled && meshState.isServerReachable ? '#064E3B' : '#292524',
      borderWidth: 1,
      borderColor: meshState.gatewayEnabled && meshState.isServerReachable ? '#10B981' : '#F59E0B',
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 7,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    }}
  >
    <Text
      numberOfLines={1}
      style={{
        color: meshState.gatewayEnabled && meshState.isServerReachable ? '#A7F3D0' : '#FDE68A',
        fontSize: 11,
        fontWeight: '600',
        flex: 1,
      }}
    >
      {meshState.statusText}
    </Text>
  </View>
)}
{isVadExpanded && (
            <View style={{ marginHorizontal: -16 }}>
              <VadControls
                vadThreshold={vadThreshold}
                setVadThreshold={setVadThreshold}
                isSpeaking={isSpeaking}
                noiseCancellation={noiseCancellation}
                onToggleNoiseCancellation={() => setNoiseCancellation((prev) => !prev)}
              />
            </View>
          )}
        </View>
        <View style={{ backgroundColor: '#161922', borderRadius: 16, padding: 16, borderWidth: 1, borderColor: '#262C3A', gap: 14 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '700', letterSpacing: 0.5 }}>
              {isPro ? `SERVER CHANNELS (${visibleRooms.length})` : 'CHANNELS'}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <TouchableOpacity onPress={fetchServerRooms}>
                <Text style={{ color: '#60A5FA', fontSize: 12, fontWeight: '600' }}>Refresh</Text>
              </TouchableOpacity>
              {isPro && channels.length > 0 && (
                <TouchableOpacity onPress={() => setIsFormExpanded((prev) => !prev)}>
                  <Text style={{ color: '#34D399', fontSize: 12, fontWeight: '700' }}>
                    {showForm ? 'Hide Form' : '+ New / Join'}
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          </View>

          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
            {visibleRooms.map((room) => {
              const isJoined = joinedNames.has(room.name.toLowerCase());
              return (
                <TouchableOpacity
                  key={room.name}
                  disabled={isJoined}
                  onPress={() => handleSelectServerRoom(room)}
                  style={{
                    backgroundColor: isJoined ? '#14532D' : '#222734',
                    paddingHorizontal: 13,
                    paddingVertical: 9,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: isJoined ? '#22C55E' : room.hasPin ? '#F59E0B' : '#3B82F6',
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 7,
                  }}
                >
                  <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '600' }}>{room.name}</Text>
                  <Text style={{ color: '#9CA3AF', fontSize: 12 }}>({roomCount(room)})</Text>
                  {tier === 'free' && !isJoined && freeCountOn(room) >= MAX_FREE_PER_CHANNEL && (
                    <Text style={{ color: '#FBBF24', fontSize: 10, fontWeight: '800' }}>FULL</Text>
                  )}
                  {isJoined ? (
                    <Text style={{ color: '#4ADE80', fontSize: 10, fontWeight: '800' }}>JOINED</Text>
                  ) : room.hasPin ? (
                    <Text style={{ color: '#FBBF24', fontSize: 10, fontWeight: '800' }}>PIN</Text>
                  ) : null}
                </TouchableOpacity>
              );
            })}
          </View>

          {showForm && (
            <View style={{ gap: 12, paddingTop: 4 }}>
              <Text style={{ color: '#6B7280', fontSize: 12 }}>
                Up to {MAX_CUSTOM_CHANNELS} custom channels, PIN optional
              </Text>
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <TextInput
                  style={{ flex: 2, backgroundColor: '#0D1016', color: '#FFFFFF', paddingHorizontal: 14, paddingVertical: 13, borderRadius: 10, borderWidth: 1, borderColor: '#2A303E', fontSize: 15 }}
                  placeholder="Channel name"
                  placeholderTextColor="#6B7280"
                  value={channelCode}
                  onChangeText={setChannelCode}
                />
                <TextInput
                  style={{ flex: 1, backgroundColor: '#0D1016', color: '#FFFFFF', paddingHorizontal: 14, paddingVertical: 13, borderRadius: 10, borderWidth: 1, borderColor: '#2A303E', fontSize: 15 }}
                  placeholder="PIN (4)"
                  placeholderTextColor="#6B7280"
                  keyboardType="number-pad"
                  secureTextEntry
                  value={channelPin}
                  onChangeText={setChannelPin}
                />
              </View>
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <TouchableOpacity
                  disabled={!canSubmit}
                  style={{ backgroundColor: canSubmit ? '#2563EB' : '#252B37', paddingVertical: 14, borderRadius: 10, flex: 1 }}
                  onPress={() => handleAction('join')}
                >
                  <Text style={{ color: canSubmit ? '#FFFFFF' : '#6B7280', textAlign: 'center', fontSize: 15, fontWeight: '700' }}>Join</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  disabled={!canSubmit}
                  style={{ backgroundColor: canSubmit ? '#10B981' : '#252B37', paddingVertical: 14, borderRadius: 10, flex: 1 }}
                  onPress={() => handleAction('create')}
                >
                  <Text style={{ color: canSubmit ? '#FFFFFF' : '#6B7280', textAlign: 'center', fontSize: 15, fontWeight: '700' }}>Create</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
        </View>

        {channels.length > 0 && (
          <View style={{ flexDirection: 'row', gap: 12 }}>
            <TouchableOpacity
              onPress={toggleAllListening}
              style={{ flex: 1, backgroundColor: isAllAudioMuted ? '#7F1D1D' : '#161922', borderWidth: 1.5, borderColor: isAllAudioMuted ? '#EF4444' : '#262C3A', paddingVertical: 15, borderRadius: 14, alignItems: 'center' }}
            >
              <Text style={{ color: isAllAudioMuted ? '#FCA5A5' : '#E5E7EB', fontSize: 14, fontWeight: '700' }}>
                {isAllAudioMuted ? 'Unmute All' : 'Mute All'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={toggleAllBroadcasting}
              style={{ flex: 1, backgroundColor: isAllMicsMuted ? '#7F1D1D' : '#14532D', borderWidth: 1.5, borderColor: isAllMicsMuted ? '#EF4444' : '#22C55E', paddingVertical: 15, borderRadius: 14, alignItems: 'center' }}
            >
              <Text style={{ color: isAllMicsMuted ? '#FCA5A5' : '#4ADE80', fontSize: 14, fontWeight: '700' }}>
                {isAllMicsMuted ? 'Unmute Mic' : 'Mute Mic'}
              </Text>
            </TouchableOpacity>
          </View>
        )}

        {channels.length > 0 && (
          <View>
            <Text style={{ color: '#9CA3AF', fontSize: 12, fontWeight: '700', letterSpacing: 0.5, marginBottom: 10 }}>
              CONNECTED CHANNELS ({channels.length})
            </Text>
            {displayChannels.map((item) => (
              <ChannelCard
                key={item.id}
                channelName={item.name}
                isConnected={true}
                isListening={item.isListening}
                isBroadcasting={!item.isMuted}
                onToggleListen={() => toggleListen(item.name)}
                onToggleBroadcast={() => toggleBroadcast(item.name)}
                onLeave={() => handleLeave(item.name)}
                participants={item.activeSpeakers}
                speakingParticipants={speakingUsers[item.name] ?? []}
                showParticipants={item.showParticipants}
                toggleParticipants={() => toggleParticipants(item.name)}
              />
            ))}
          </View>
        )}


      </ScrollView>
    </SafeAreaView>

    <Modal
      visible={showDiagnostics}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={() => setShowDiagnostics(false)}
    >
      <SafeAreaView style={{ flex: 1, backgroundColor: '#000000' }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 14, paddingTop: (Platform.OS === 'android' ? (StatusBar.currentHeight ?? 24) : 0) + 12, paddingBottom: 10, borderBottomWidth: 1, borderBottomColor: '#21262d' }}>
          <Text style={{ color: '#58a6ff', fontWeight: '700', fontSize: 14 }}>
            Mesh Diagnostics
          </Text>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <TouchableOpacity
              onPress={() => Share.share({ message: meshLogger.exportText() }).catch(() => {})}
              style={{ backgroundColor: '#21262d', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, borderWidth: 1, borderColor: '#30363d' }}
            >
              <Text style={{ color: '#c9d1d9', fontSize: 12 }}>Share</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => meshLogger.clear()}
              style={{ backgroundColor: '#21262d', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, borderWidth: 1, borderColor: '#30363d' }}
            >
              <Text style={{ color: '#c9d1d9', fontSize: 12 }}>Clear</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => setShowDiagnostics(false)}
              style={{ backgroundColor: '#21262d', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, borderWidth: 1, borderColor: '#30363d' }}
            >
              <Text style={{ color: '#f85149', fontSize: 12, fontWeight: '700' }}>✕</Text>
            </TouchableOpacity>
          </View>
        </View>
        <View style={{ paddingHorizontal: 14, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: '#21262d' }}>
          <Text style={{ color: '#8b949e', fontSize: 11 }}>
            Mode: {meshState.activeMode.toUpperCase()} · Override: {meshState.manualOverride} · Peers: {meshState.peers.length} · {Platform.OS.toUpperCase()}
          </Text>
          <Text style={{ color: '#8b949e', fontSize: 10, marginTop: 1 }} numberOfLines={1}>
            {meshState.statusText}
          </Text>
          {formatAudioDiag(audioDiag).map((line, i) => (
            <Text key={i} style={{ color: i === 0 ? '#56d364' : '#8b949e', fontSize: 10, marginTop: 1, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' }}>
              {line}
            </Text>
          ))}
        </View>
        <FlatList
          data={diagLogs}
          keyExtractor={(item) => item.id}
          style={{ flex: 1, paddingHorizontal: 10, paddingTop: 4 }}
          renderItem={({ item }) => {
            let color = '#8b949e';
            if (item.level === 'ERR') color = '#f85149';
            else if (item.level === 'BLE') color = '#79c0ff';
            else if (item.level === 'PKT') color = '#56d364';
            else if (item.level === 'WARN') color = '#e3b341';
            return (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginVertical: 1 }}>
                <Text style={{ color: '#484f58', fontSize: 10, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', marginRight: 4 }}>{item.timestamp}</Text>
                <Text style={{ color, fontSize: 10, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', fontWeight: 'bold', marginRight: 4 }}>[{item.level}][{item.tag}]</Text>
                <Text style={{ color, fontSize: 10, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', flex: 1 }}>{item.message}</Text>
              </View>
            );
          }}
        />
      </SafeAreaView>
    </Modal>

    </AnimatedWorkBandBg>
  );
};








