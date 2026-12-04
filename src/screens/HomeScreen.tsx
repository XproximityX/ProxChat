import { AnimatedWorkBandBg } from '../components/AnimatedWorkBandBg';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Alert, Animated, View, Text, TextInput, TouchableOpacity, ScrollView, SafeAreaView, AppState, Modal, FlatList, Platform, Share, StatusBar } from 'react-native';
import { meshLogger, LogEntry } from '../mesh/meshDebugLogger';
import { meshAudioDiag, MeshAudioDiag, formatAudioDiag } from '../mesh/meshAudioDiag';
import { ChannelInfo, JoinResult, useMultiChannelLiveKit } from '../hooks/useMultiChannelLiveKit';
import { VadControls } from '../components/VadControls';
import { useMicTrim } from '../hooks/useMicTrim';
import { ChannelCard } from '../components/ChannelCard';
import { LoginScreen } from './LoginScreen';
import { VoiceLogo } from '../components/VoiceLogo';
import { useMeshRelay } from '../mesh/useMeshRelay';
import { WifiGatewayIcon, OfflineP2pIcon } from '../components/MeshIcons';
import { MiniHudView } from '../components/MiniHudView';
import { initLockScreenComms, syncLockScreenNotification, LockActionId } from '../services/lockScreenNotification';
import { API_BASE_URL } from '../config/serverEndpoints';
import { mergeParticipants } from '../utils/participants';
import { authRequest, AuthResult, readAccount, refreshBody, renewLease, touchClock, updateAccount } from '../services/account';
import { isLease, leaseMaxDevices, leaseTier } from '../services/lease';
import { AccountModal } from './AccountModal';
import { applyRevocationList, enforceRevocations, onSteppedDown } from '../services/revocation';
import { nodeId } from '../utils/identity';
import { accountTag } from '../mesh/pinTag';
import { requestAuthViaGateway } from '../mesh/MeshRelayManager';
import { useWanBridge } from '../mesh/useWanBridge';
import { useWanQuota } from '../hooks/useWanQuota';
import { useServerMemory } from '../hooks/useServerMemory';
import { BrowserJoinResult, ServerBrowser } from '../components/ServerBrowser';
import { VoiceServer, parseServers, roomLabel, serverNameOf } from '../services/servers';
import { LOCAL_TOKENS, FREE_CHANNELS, MAX_CUSTOM_CHANNELS, MAX_FREE_PER_CHANNEL, Session, isFreeChannel, utcDay } from '../types/session';

const LOGOUT_NOTICES: Record<string, string> = {
  device_limit: 'Logged out: device limit reached',
  account_removed: 'Logged out: this account no longer exists',
  sign_in: 'Logged out: your PIN was changed. Sign in again.',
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
const SERVER_TREE_CACHE_KEY = 'voice_cached_server_tree_v1';

export const HomeScreen: React.FC = () => {
  const [session, setSession] = useState<Session | null>(null);
  /** Why the server logged us out, shown on the PIN screen. */
  const [notice, setNotice] = useState('');
  const forceLogoutRef = useRef<(code: string) => void>(() => {});
  const [channelCode, setChannelCode] = useState('');
  const [channelPin, setChannelPin] = useState('');
  const [noiseCancellation, setNoiseCancellation] = useState(true);
  const [micTrimDb, setMicTrimDb] = useMicTrim();
  const [isFormExpanded, setIsFormExpanded] = useState(true);
  const [isVadExpanded, setIsVadExpanded] = useState(false);
  const [isMiniMode, setIsMiniMode] = useState(false);
  const [serverRooms, setServerRooms] = useState<ServerRoom[]>([]);
  const isFetchingRef = useRef(false);
  const [serverTree, setServerTree] = useState<VoiceServer[]>([]);
  const [showBrowser, setShowBrowser] = useState(false);
  const [rosterFresh, setRosterFresh] = useState(false);
  const rosterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (rosterTimerRef.current) clearTimeout(rosterTimerRef.current); }, []);
  const forceReachCheckRef = useRef<(() => void) | undefined>(undefined);
  const meshDataRef = useRef<((channel: string, payload: Uint8Array, topic?: string, identity?: string) => void) | undefined>(undefined);
  // A free account uses WAN only while a pro gateway shares it and today's minutes last.
  const [freeWan, setFreeWan] = useState(false);
  const [wanLeft, setWanLeft] = useState(true);
  // Pro channels a free account chose to enter on its minutes (lower-cased), and where it goes back to.
  const guestRef = useRef(new Set<string>());
  const freeHomeRef = useRef(FREE_CHANNELS[0]);
  const lookupRef = useRef<(name: string) => ChannelInfo | null>(() => null);
  /** PIN-protected channel waiting for its PIN. */
  const [pinPrompt, setPinPrompt] = useState<string | null>(null);
  const [promptPin, setPromptPin] = useState('');
  // Bumped on every tap on a PIN channel: autoFocus alone only fires when the field first appears.
  const [pinFocusRequest, setPinFocusRequest] = useState(0);
  const pinInputRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  useEffect(() => {
    if (!pinFocusRequest) return;
    const timer = setTimeout(() => {
      // Android keeps focus after the keyboard is dismissed; focusing again would not reopen it.
      pinInputRef.current?.blur();
      pinInputRef.current?.focus();
    }, 100);
    return () => clearTimeout(timer);
  }, [pinFocusRequest]);
  const tier = session?.tier ?? 'relay';
  const isPro = tier === 'pro';
  const memory = useServerMemory(session?.username ?? '');
  useEffect(() => { if (!session) setShowBrowser(false); }, [session]);
  /** The tier changed: server heartbeat, lease expiry or a duplicate nearby. */
  const applyTier = useCallback((newTier: 'free' | 'pro', wanRemainingSec: number | null) => {
    setSession((s) => (s && s.tier !== 'relay' && s.tier !== newTier ? { ...s, tier: newTier, wanRemainingSec } : s));
    updateAccount((a) => ({ ...a, wanRemainingSec, wanDay: utcDay() }));
  }, []);
  /** The plan's device limit, announced over BLE, follows the stored lease. */
  const syncDeviceLimit = useCallback(async () => {
    const account = await readAccount();
    if (!account) return;
    const maxDevices = leaseMaxDevices(account);
    setSession((s) => (s && s.tier !== 'relay' && s.maxDevices !== maxDevices ? { ...s, maxDevices } : s));
  }, []);
  /** A server session from a refresh, direct or through a gateway: adopt its token and lease. */
  const adoptRefresh = useCallback(async (r: AuthResult) => {
    if (r.ok && r.authToken && r.lease) {
      const tier = await renewLease(r.lease);
      const { authToken, lease, wanRemainingSec = null } = r;
      setSession((s) => (s && s.tier !== 'relay' ? { ...s, authToken, tier, wanRemainingSec, issuedAt: lease.issuedAt } : s));
      await syncDeviceLimit();
    } else if (r.status === 401 && r.code) {
      forceLogoutRef.current(r.code);
    }
  }, [syncDeviceLimit]);
  // A signed revocation list named our account, from the server or from a BLE neighbour.
  useEffect(() => onSteppedDown(async () => {
    const account = await readAccount();
    if (account && leaseTier(account) === 'free') applyTier('free', null);
    await syncDeviceLimit();
  }), [applyTier, syncDeviceLimit]);
  // The cached list also applies to an account that signs in after it arrived.
  const signedInAs = session?.accountId;
  useEffect(() => {
    if (signedInAs) enforceRevocations();
  }, [signedInAs]);
  // Offline the lease still runs out, and a clock set back still counts.
  const proSession = session?.tier === 'pro';
  useEffect(() => {
    if (!proSession) return;
    const timer = setInterval(async () => {
      const account = await touchClock();
      if (account && leaseTier(account) === 'free') applyTier('free', null);
    }, 30000);
    return () => clearInterval(timer);
  }, [proSession, applyTier]);
  // fetchServerRooms logs back in with the saved credentials for this marker token.
  const handleAuthExpired = () => setSession((s) => (s && s.tier !== 'relay' ? { ...s, authToken: 'offline-authenticated' } : s));
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showAccount, setShowAccount] = useState(false);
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
    isVerified,
    markMeshSpeaker,
    reconnectNow,
  } = useMultiChannelLiveKit({
    config: {
      serverIp: session?.serverIp ?? '10.0.2.2',
      username: session?.username ?? '',
      authToken: session?.authToken ?? '',
      tier,
      wanAllowed: isPro || (tier === 'free' && freeWan),
      wanLeft,
      lookupChannel: (name) => lookupRef.current(name),
      noiseCancellation,
      onRoomConnectionChange: () => forceReachCheckRef.current?.(),
      onAuthExpired: handleAuthExpired,
      onMeshData: (channel, payload, topic, identity) => meshDataRef.current?.(channel, payload, topic, identity),
    },
  });

  const activeMeshChannel = channels.find((c) => !c.isMuted)?.name ?? channels.at(0)?.name ?? '';
  const isMeshMicLive = channels.some((c) => !c.isMuted);
  const meshListenChannels = channels.filter((c) => c.isListening).map((c) => c.name);
  // The on-air name of this device; the callsign alone is what people see.
  const meshName = nodeId(session?.username ?? '', session?.deviceTag);
  const { meshState, toggleGateway, toggleOfflineP2p, forceMeshOff, toggleLoopback, forceReachabilityCheck } = useMeshRelay(
    session?.serverIp ?? '',
    meshName,
    activeMeshChannel,
    isMeshMicLive,
    meshListenChannels,
    wanAudible,
    isPro
  );
  forceReachCheckRef.current = forceReachabilityCheck;

  const proxyAuthBusyRef = useRef(false);
  const { proBridgeHere, carrier, carrying, nearby, onRoomData, freeDevicesOn } = useWanBridge(
    {
      username: meshName,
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
      advertise: channels.map((c) => c.name).filter(isVerified),
      account: session?.accountId && session.issuedAt
        ? { tag: accountTag(session.accountId), issuedAt: session.issuedAt, maxDevices: session.maxDevices ?? 1 }
        : null,
    },
    {
      getRoom,
      getPin,
      onMeshSpeaker: markMeshSpeaker,
      connectDirect: () => { reconnectNow(); },
      onDuplicateAccount: () => {
        updateAccount((a) => (a.demoted ? a : { ...a, demoted: true }));
        applyTier('free', null);
      },
      // Started offline from the stored lease: get a real session through a nearby device, then ask again.
      onProxyAuthNeeded: async () => {
        if (proxyAuthBusyRef.current) return;
        proxyAuthBusyRef.current = true;
        try {
          const account = await readAccount();
          if (!account || account.revoked) return;
          await adoptRefresh(await requestAuthViaGateway('refresh', await refreshBody(account)));
        } catch {
        } finally {
          proxyAuthBusyRef.current = false;
        }
      },
    }
  );
  meshDataRef.current = onRoomData;
  useEffect(() => {
    lookupRef.current = (name) => {
      const key = name.trim().toLowerCase();
      const listed = serverRooms.find((r) => r.name.toLowerCase() === key);
      const heard = nearby.find((n) => n.name.toLowerCase() === key);
      const server = serverTree.find((s) => s.subChannels.some((c) => c.roomKey.toLowerCase() === key));
      const inTree = server?.subChannels.find((c) => c.roomKey.toLowerCase() === key);
      const remembered = memory.history.find((e) => e.room.toLowerCase() === key);
      if (!listed && !heard && !inTree && !remembered) return null;
      return {
        name: listed?.name ?? inTree?.roomKey ?? heard?.name ?? remembered?.room ?? name,
        listed: Boolean(listed || inTree || remembered),
        listedHasPin: listed?.hasPin ?? server?.hasPin ?? remembered?.hasPin ?? false,
        tags: heard?.tags ?? [],
        remembered: !listed && !heard && !inTree,
        knownPin: memory.pinOf(name),
      };
    };
  }, [serverRooms, serverTree, nearby, memory]);

  // Every channel entered, however it was joined, goes into Pinned & Recent.
  const recordedRef = useRef(new Set<string>());
  useEffect(() => {
    for (const c of channels) {
      if (!recordedRef.current.has(c.name)) memory.recordJoin(c.name, getPin(c.name));
    }
    recordedRef.current = new Set(channels.map((c) => c.name));
  }, [channels, getPin, memory.recordJoin]);
  const guestChannel = tier === 'free' ? channels.find((c) => !isFreeChannel(c.name))?.name : undefined;

  const wanRemaining = useWanQuota(
    session,
    proBridgeHere,
    tier === 'free' && channels.some((c) => getRoom(c.name)?.state === 'connected'),
    guestChannel !== undefined,
    (newTier, wanRemainingSec) => applyTier(newTier, wanRemainingSec),
    handleAuthExpired
  );
  const hasWanLeft = wanRemaining === null || wanRemaining > 0;
  useEffect(() => {
    setWanLeft(hasWanLeft);
    setFreeWan(proBridgeHere && hasWanLeft);
  }, [proBridgeHere, hasWanLeft]);

  // The server changed this account to Free: keep one channel, Alpha, Bravo or one entered as a guest.
  useEffect(() => {
    if (tier !== 'free') return;
    const keep = channels.find((c) => isFreeChannel(c.name) || guestRef.current.has(c.name.toLowerCase()))?.name;
    for (const c of channels) if (c.name !== keep) leaveChannel(c.name);
    if (keep && isFreeChannel(keep)) freeHomeRef.current = keep;
  }, [tier, channels, leaveChannel]);

  // Minutes used up on a pro channel: back to Alpha or Bravo, which stay free.
  const evictingRef = useRef(false);
  useEffect(() => {
    if (wanRemaining !== 0 || !guestChannel || evictingRef.current) return;
    evictingRef.current = true;
    (async () => {
      try {
        await leaveChannel(guestChannel);
        await joinChannel(freeHomeRef.current, 'join', '');
        Alert.alert('Channel Notice', `Your 30 free WAN minutes are used up. Moved from ${guestChannel} to ${freeHomeRef.current}.`);
      } finally {
        evictingRef.current = false;
      }
    })();
  }, [wanRemaining, guestChannel, joinChannel, leaveChannel]);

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

  const loggingOutRef = useRef(false);
  forceLogoutRef.current = async (code: string) => {
    if (loggingOutRef.current) return;
    loggingOutRef.current = true;
    try {
      await updateAccount((a) => ({ ...a, locked: true, revoked: code }));
      setNotice(LOGOUT_NOTICES[code] ?? LOGOUT_NOTICES.sign_in);
      for (const ch of channels) await leaveChannel(ch.name);
      setIsMiniMode(false);
      setShowAccount(false);
      setServerRooms([]);
      setServerTree([]);
      setSession(null);
    } finally {
      loggingOutRef.current = false;
    }
  };

  const fetchServerRooms = useCallback(async () => {
    if (!session?.serverIp || isFetchingRef.current || session?.authToken === 'relay-only') return;
    isFetchingRef.current = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      // With our session token the server also reports the account's current tier.
      const sentToken = LOCAL_TOKENS.includes(session.authToken) ? '' : session.authToken;
      const res = await fetch(`${API_BASE_URL}/rooms?t=${Date.now()}`, {
        headers: {
          'Cache-Control': 'no-cache',
          Connection: 'close',
          ...(sentToken ? { Authorization: `Bearer ${sentToken}` } : {}),
        },
        signal: controller.signal,
      });
      const data = await res.json();
      if (res.ok && sentToken && data.loggedOut) {
        forceLogoutRef.current(String(data.loggedOut));
        return;
      }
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
        // Only a T2/T3 session is sent the tree.
        if (Array.isArray(data.servers)) {
          const tree = parseServers(data.servers);
          const json = JSON.stringify(tree);
          setServerTree((prev) => (JSON.stringify(prev) === json ? prev : tree));
          AsyncStorage.setItem(SERVER_TREE_CACHE_KEY, json).catch(() => {});
        }
        // Before the lease: one signed after the list stands.
        if (data.revocations) await applyRevocationList(data.revocations);
        if (sentToken && (data.tier === 'free' || data.tier === 'pro')) {
          const granted = isLease(data.lease) ? await renewLease(data.lease) : data.tier;
          if (isLease(data.lease)) await syncDeviceLimit();
          if (granted !== session.tier) {
            applyTier(granted, typeof data.wanRemainingSec === 'number' ? data.wanRemainingSec : null);
          }
        }
        if (rosterTimerRef.current) clearTimeout(rosterTimerRef.current);
        rosterTimerRef.current = setTimeout(() => setRosterFresh(false), SERVER_ROSTER_TTL_MS);
        await AsyncStorage.setItem('voice_cached_rooms_v1', JSON.stringify(mapped)).catch(() => {});
        if (session.authToken === 'offline-authenticated') {
          const account = await readAccount();
          if (account) await adoptRefresh(await authRequest('refresh', await refreshBody(account)));
        }
      }
    } catch {
    } finally {
      clearTimeout(timeout);
      isFetchingRef.current = false;
    }
  }, [session?.serverIp, session?.username, session?.authToken, session?.tier, applyTier, adoptRefresh, syncDeviceLimit]);

  useEffect(() => {
    if (!session?.serverIp) return;
    // Names for offline use only, and never over a live poll result.
    AsyncStorage.getItem('voice_cached_rooms_v1').then((raw) => {
      if (!raw) return;
      const cached: ServerRoom[] = JSON.parse(raw).map((r: ServerRoom) => ({ ...r, numParticipants: 0, participants: [] }));
      setServerRooms((prev) => (prev.length > 0 ? prev : cached));
    }).catch(() => {});
    AsyncStorage.getItem(SERVER_TREE_CACHE_KEY).then((raw) => {
      if (!raw) return;
      const cached = parseServers(JSON.parse(raw)).map((s) => ({ ...s, subChannels: s.subChannels.map((c) => ({ ...c, activeCount: 0 })) }));
      setServerTree((prev) => (prev.length > 0 ? prev : cached));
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
    return (
      <LoginScreen
        notice={notice}
        onLoginSuccess={(next) => { setNotice(''); setSession(next); }}
      />
    );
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
  // Alpha and Bravo are always offered, also offline. Pro channels heard over BLE are offered to free accounts
  // too; pro accounts also see the whole server list. A relay only gets Alpha and Bravo.
  const listedRooms = isPro ? serverRooms.filter((r) => !isFreeChannel(r.name)) : [];
  const nearbyRooms: ServerRoom[] = (tier === 'relay' ? [] : nearby)
    .filter((n) => !listedRooms.some((r) => r.name.toLowerCase() === n.name.toLowerCase()))
    .map((n) => ({ name: n.name, numParticipants: 0, participants: [], hasPin: n.tags.some((t) => t !== 0) }));
  const visibleRooms: ServerRoom[] = [
    ...FREE_CHANNELS.map((name) => serverRooms.find((r) => r.name.toLowerCase() === name.toLowerCase())
      ?? { name, numParticipants: 0, participants: [], hasPin: false }),
    ...listedRooms,
    ...nearbyRooms,
  ];
  const freeCountOn = (room: ServerRoom) =>
    Math.max(freeDevicesOn(room.name).length, rosterFresh ? room.freeCount ?? 0 : 0);
  const joinedNames = new Set(channels.map((c) => c.name.toLowerCase()));
  const isAllAudioMuted = channels.length > 0 && channels.every((c) => !c.isListening);
  const isAllMicsMuted = channels.length > 0 && channels.every((c) => c.isMuted);

  const handleAction = async (mode: 'join' | 'create', targetCode = channelCode, targetPin = channelPin): Promise<JoinResult> => {
    if (mode === 'create' && targetPin.trim() && !/^\d{4}$/.test(targetPin.trim())) {
      Alert.alert('Channel Notice', 'The PIN must be 4 digits, or leave it empty.');
      return 'failed';
    }
    const name = targetCode.trim();
    if (tier === 'free' && !isFreeChannel(name)) guestRef.current.add(name.toLowerCase());
    const result = await joinChannel(name, mode, targetPin);
    if (result === 'joined') {
      setChannelCode('');
      setChannelPin('');
      setPinPrompt(null);
      setPromptPin('');
      setIsFormExpanded(false);
      await fetchServerRooms();
    } else if (result === 'missing' && name.includes(' / ')) {
      // Sub-channels are added from the server browser, not created as channels.
      Alert.alert('Channel not found', `"${name}" no longer exists.`);
    } else if (result === 'missing') {
      // Join never creates: that takes a second, explicit tap.
      Alert.alert(
        'Channel not found',
        isPro ? `"${name}" does not exist. Create it?` : `"${name}" does not exist.`,
        isPro
          ? [{ text: 'Cancel', style: 'cancel' }, { text: 'Create Channel', onPress: () => { handleAction('create', name, targetPin); } }]
          : undefined,
      );
    } else if (result === 'badpin') {
      memory.setPin(name, '');
    }
    return result;
  };

  const handleSelectServerRoom = async (room: ServerRoom) => {
    if (joinedNames.has(room.name.toLowerCase())) return;
    if (tier === 'free' && freeCountOn(room) >= MAX_FREE_PER_CHANNEL) {
      Alert.alert('Channel Notice', `${room.name} already has ${MAX_FREE_PER_CHANNEL} Free devices.`);
      return;
    }
    const heard = nearby.find((n) => n.name.toLowerCase() === room.name.toLowerCase());
    const locked = room.hasPin || heard?.tags.some((t) => t !== 0);
    // A server unlocked before is not asked for its PIN again.
    const cached = locked ? memory.pinOf(room.name) : '';
    if (cached && (await handleAction('join', room.name, cached)) !== 'badpin') return;
    if (locked) {
      setPinPrompt(room.name);
      setPromptPin('');
      setPinFocusRequest((n) => n + 1);
    } else {
      setPinPrompt(null);
      await handleAction('join', room.name, '');
    }
  };

  const joinFromBrowser = async (room: string, pin: string, hasPin: boolean): Promise<BrowserJoinResult> => {
    const entry = visibleRooms.find((r) => r.name.toLowerCase() === room.toLowerCase());
    if (tier === 'free' && entry && freeCountOn(entry) >= MAX_FREE_PER_CHANNEL) {
      Alert.alert('Channel Notice', `${room} already has ${MAX_FREE_PER_CHANNEL} Free devices.`);
      return 'failed';
    }
    // Like TeamSpeak, moving within a server leaves the channel you were in (free accounts hold one anyway).
    const server = serverNameOf(room).toLowerCase();
    const siblings = channels.map((c) => c.name).filter((n) => serverNameOf(n).toLowerCase() === server);
    const result = await handleAction('join', room, hasPin ? pin : '');
    if (result === 'badpin') return 'locked';
    if (result !== 'joined') return 'failed';
    for (const name of siblings) await leaveChannel(name);
    return 'joined';
  };

  const handleLeave = async (name: string) => {
    await leaveChannel(name);
    await fetchServerRooms();
  };

  const handleLogout = async () => {
    for (const ch of channels) {
      await leaveChannel(ch.name);
    }
    await updateAccount((a) => ({ ...a, locked: true }));
    setServerRooms([]);
    setServerTree([]);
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
            <TouchableOpacity
              disabled={isRelayOnly}
              onPress={() => setShowAccount(true)}
              accessibilityLabel="Open Account"
              style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}
            >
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
                  @{session.username}{isRelayOnly ? '' : isPro ? ' • PRO ›' : ' • FREE ›'}
                </Text>
              </View>
            </TouchableOpacity>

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
          {tier === 'free' && (
            <TouchableOpacity
              onPress={() => setShowAccount(true)}
              style={{ backgroundColor: '#000000', borderWidth: 1, borderColor: '#2563EB', borderRadius: 10, paddingVertical: 9, alignItems: 'center' }}
            >
              <Text style={{ color: '#93C5FD', fontSize: 13, fontWeight: '800' }}>Upgrade to Pro</Text>
            </TouchableOpacity>
          )}
          {tier === 'free' && wanRemaining !== null && (
            <View style={{ backgroundColor: '#000000', borderWidth: 1, borderColor: wanRemaining > 0 ? '#3B82F6' : '#F59E0B', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 7 }}>
              <Text numberOfLines={1} style={{ color: wanRemaining > 0 ? '#93C5FD' : '#FCD34D', fontSize: 12, fontWeight: '700' }}>
                {wanRemaining > 0
                  ? guestChannel
                  ? `WAN: ${Math.ceil(wanRemaining / 60)}m left — in use on ${guestChannel}`
                  : `WAN: ${Math.ceil(wanRemaining / 60)}m left${proBridgeHere ? ' — shared by Pro gateway' : ' — BLE until a Pro gateway joins'}`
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
              onPress={() => setShowBrowser(true)}
              accessibilityLabel="Open Server Browser"
              style={{
                flex: 1,
                backgroundColor: '#1D4ED8',
                borderWidth: 1,
                borderColor: '#3B82F6',
                paddingVertical: 10,
                paddingHorizontal: 12,
                borderRadius: 10,
                alignItems: 'center',
              }}
            >
              <Text numberOfLines={1} style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>
                Servers
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => setIsVadExpanded((prev) => !prev)}
              accessibilityLabel="Toggle Audio and Microphone Settings"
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
              <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>⚙ VOD</Text>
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

          {activeMeshChannel !== '' && (
            <TouchableOpacity
              onPress={() => setShowBrowser(true)}
              style={{ backgroundColor: '#000000', borderWidth: 1, borderColor: '#22C55E', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 7 }}
            >
              <Text numberOfLines={1} style={{ color: '#4ADE80', fontSize: 12, fontWeight: '700' }}>
                {roomLabel(activeMeshChannel)}
              </Text>
            </TouchableOpacity>
          )}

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
                trimDb={micTrimDb}
                onChangeTrim={setMicTrimDb}
                micLive={isMeshMicLive}
                isSpeaking={isSpeaking}
                noiseCancellation={noiseCancellation}
                onToggleNoiseCancellation={() => setNoiseCancellation((prev) => !prev)}
                audioRoute={audioRoute}
                onToggleAudioRoute={toggleAudioRoute}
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

          {pinPrompt !== null && !joinedNames.has(pinPrompt.toLowerCase()) && (
            <View style={{ backgroundColor: '#000000', borderWidth: 1, borderColor: '#F59E0B', borderRadius: 10, padding: 12, gap: 10 }}>
              <Text numberOfLines={1} style={{ color: '#FCD34D', fontSize: 13, fontWeight: '700' }}>
                PIN for {pinPrompt}
              </Text>
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <TextInput
                  ref={pinInputRef}
                  style={{ flex: 1, backgroundColor: '#000000', color: '#FFFFFF', paddingHorizontal: 14, paddingVertical: 11, borderRadius: 10, borderWidth: 1, borderColor: '#2A303E', fontSize: 15 }}
                  placeholder="PIN (4)"
                  placeholderTextColor="#6B7280"
                  keyboardType="number-pad"
                  secureTextEntry
                  autoFocus
                  value={promptPin}
                  onChangeText={setPromptPin}
                />
                <TouchableOpacity
                  disabled={!promptPin.trim()}
                  onPress={() => handleAction('join', pinPrompt, promptPin)}
                  style={{ backgroundColor: promptPin.trim() ? '#2563EB' : '#252B37', paddingHorizontal: 18, borderRadius: 10, justifyContent: 'center' }}
                >
                  <Text style={{ color: promptPin.trim() ? '#FFFFFF' : '#6B7280', fontSize: 15, fontWeight: '700' }}>Join</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => setPinPrompt(null)} style={{ justifyContent: 'center', paddingHorizontal: 4 }}>
                  <Text style={{ color: '#9CA3AF', fontSize: 13, fontWeight: '600' }}>Cancel</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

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
                  <Text style={{ color: canSubmit ? '#FFFFFF' : '#6B7280', textAlign: 'center', fontSize: 15, fontWeight: '700' }}>Create Channel</Text>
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
                selfName={session.username.trim()}
                showParticipants={item.showParticipants}
                toggleParticipants={() => toggleParticipants(item.name)}
              />
            ))}
          </View>
        )}


      </ScrollView>
    </SafeAreaView>

    <ServerBrowser
      visible={showBrowser}
      onClose={() => setShowBrowser(false)}
      tier={tier}
      authToken={session.authToken}
      servers={serverTree}
      online={rosterFresh}
      history={memory.history}
      nearby={(tier === 'relay' ? [] : nearby).map((n) => ({
        name: n.name,
        hasPin: n.tags.some((t) => t !== 0),
        count: roomCount({ name: n.name, numParticipants: 0, participants: [], hasPin: false }),
      }))}
      freeRooms={visibleRooms.filter((r) => isFreeChannel(r.name)).map((r) => ({ name: r.name, hasPin: false, count: roomCount(r) }))}
      wanRemainingSec={wanRemaining}
      joinedRooms={channels.map((c) => c.name)}
      countOf={(name, serverCount) => roomCount({ name, numParticipants: serverCount, participants: [], hasPin: false })}
      cachedPin={memory.pinOf}
      onJoin={joinFromBrowser}
      onTogglePin={memory.togglePin}
      onPinUnlocked={memory.setPin}
      onRefresh={fetchServerRooms}
    />

    <AccountModal
      visible={showAccount && !isRelayOnly}
      tier={isPro ? 'pro' : 'free'}
      onClose={() => setShowAccount(false)}
      onUpgraded={(granted) => { applyTier(granted, null); syncDeviceLimit(); }}
    />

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








