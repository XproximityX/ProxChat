import { AnimatedWorkBandBg } from '../components/AnimatedWorkBandBg';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Alert, Animated, StyleSheet, View, Text, TextInput, TouchableOpacity, ScrollView, SafeAreaView, AppState } from 'react-native';
import { ChannelInfo, JoinResult, useMultiChannelLiveKit } from '../hooks/useMultiChannelLiveKit';
import { VadControls } from '../components/VadControls';
import { ChannelCard } from '../components/ChannelCard';
import { LoginScreen } from './LoginScreen';
import { RelayNodeScreen } from './RelayNodeScreen';
import { VoiceLogo } from '../components/VoiceLogo';
import { useMeshRelay } from '../mesh/useMeshRelay';
import { meshTarget } from '../audio/meshTarget';
import { WifiGatewayIcon, OfflineP2pIcon, MicIcon, PeopleIcon } from '../components/MeshIcons';
import { InviteSheet } from '../components/InviteSheet';
import { SocialModal } from './SocialModal';
import { useSocial } from '../hooks/useSocial';
import { ChannelInvite } from '../services/social';
import { MiniHudView } from '../components/MiniHudView';
import { initLockScreenComms, syncLockScreenNotification, LockActionId } from '../services/lockScreenNotification';
import { API_BASE_URL } from '../config/serverEndpoints';
import { mergeParticipants } from '../utils/participants';
import { authRequest, AuthResult, readAccount, refreshBody, renewLease, touchClock, updateAccount } from '../services/account';
import { isLease, isLifetime, leaseMaxDevices, leaseTier } from '../services/lease';
import { AccountModal } from './AccountModal';
import { applyRevocationList, enforceRevocations, onSteppedDown } from '../services/revocation';
import { nodeId } from '../utils/identity';
import { accountTag } from '../mesh/pinTag';
import { requestAuthViaGateway } from '../mesh/MeshRelayManager';
import { useWanBridge } from '../mesh/useWanBridge';
import { useWanQuota } from '../hooks/useWanQuota';
import { useServerMemory } from '../hooks/useServerMemory';
import { BrowserJoinResult, ServerBrowser } from '../components/ServerBrowser';
import { MAIN, VoiceServer, parseServers, roomLabel, serverNameOf, subNameOf } from '../services/servers';
import { colors, hairline, radius, size, space, tabular } from '../theme/tokens';
import { useHeartbeat } from '../hooks/useHeartbeat';
import { UpgradeBanner } from '../components/UpgradeBanner';
import { configureStore } from '../services/storePurchase';
import { eraseLocalData, forgetQuota, requestAccountDeletion } from '../services/accountDeletion';
import { LOCAL_TOKENS, LOCAL_CHANNELS, MAX_FREE_PER_CHANNEL, Session, isLocalChannel, utcDay } from '../types/session';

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
  /** Someone connected there is transmitting. */
  isSpeaking?: boolean;
}

/** Server participant lists older than this no longer count (WAN lost): mesh and LiveKit take over. */
const SERVER_ROSTER_TTL_MS = 10000;
const SERVER_TREE_CACHE_KEY = 'voice_cached_server_tree_v1';
/** Per account: another one signing in on this phone must not see them. */
const myServersCacheKey = (user: string) => `voice_cached_my_servers_v1:${user.toLowerCase()}`;
/** Short title of a channel: its own name, or the server's for a server's Main channel. */
const channelTitle = (room: string) => (subNameOf(room) === MAIN ? serverNameOf(room) : subNameOf(room));
/** A gateway / P2P header pill: gold when that mode is on, green when standing by, grey when the mesh is off. */
const meshTone = (off: boolean, active: boolean) =>
  off ? { bg: colors.surface2, border: colors.borderStrong, fg: colors.textDim }
    : active ? { bg: colors.warnSoft, border: colors.warn, fg: colors.warnText }
      : { bg: colors.successSoft, border: colors.success, fg: colors.successText };

export const HomeScreen: React.FC = () => {
  const [session, setSession] = useState<Session | null>(null);
  /** Why the server logged us out, shown on the PIN screen. */
  const [notice, setNotice] = useState('');
  const forceLogoutRef = useRef<(code: string) => void>(() => {});
  /** Account deletion switched the mesh off: the next sign-in switches it back on. */
  const meshStoppedRef = useRef(false);
  const [vadThreshold, setVadThreshold] = useState(0.5);
  const [noiseCancellation, setNoiseCancellation] = useState(true);
  const [isVadExpanded, setIsVadExpanded] = useState(false);
  const [isMiniMode, setIsMiniMode] = useState(false);
  const [serverRooms, setServerRooms] = useState<ServerRoom[]>([]);
  const isFetchingRef = useRef(false);
  const [serverTree, setServerTree] = useState<VoiceServer[]>([]);
  const [ownedServers, setOwnedServers] = useState<string[]>([]);
  /** This account's servers with all their sub-channels, also unlisted and long-empty ones. */
  const [myServers, setMyServers] = useState<VoiceServer[]>([]);
  const [showBrowser, setShowBrowser] = useState(false);
  const [rosterFresh, setRosterFresh] = useState(false);
  const rosterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (rosterTimerRef.current) clearTimeout(rosterTimerRef.current); }, []);
  const forceReachCheckRef = useRef<(() => void) | undefined>(undefined);
  const meshDataRef = useRef<((channel: string, payload: Uint8Array, topic?: string, identity?: string) => void) | undefined>(undefined);
  // A free account uses WAN only on pro channels, while today's minutes last.
  const [wanLeft, setWanLeft] = useState(true);
  // Pro channels a free account chose to enter on its minutes (lower-cased), and where it goes back to.
  const guestRef = useRef(new Set<string>());
  const freeHomeRef = useRef(LOCAL_CHANNELS[0]);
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
  const [lifetime, setLifetime] = useState(false);
  const memory = useServerMemory(session?.username ?? '');
  useEffect(() => { if (!session) setShowBrowser(false); }, [session]);
  /** The tier changed: server heartbeat, lease expiry or a duplicate nearby. */
  const applyTier = useCallback((newTier: 'free' | 'pro', wanRemainingSec: number | null) => {
    setSession((s) => (s && s.tier !== 'relay' && s.tier !== newTier ? { ...s, tier: newTier, wanRemainingSec } : s));
    updateAccount((a) => ({ ...a, wanRemainingSec, wanDay: utcDay() }));
  }, []);
  /** The plan badge, and the device limit announced over BLE, follow the stored lease. */
  const syncPlan = useCallback(async () => {
    const account = await readAccount();
    if (!account) return;
    setLifetime(isLifetime(account));
    const maxDevices = leaseMaxDevices(account);
    setSession((s) => (s && s.tier !== 'relay' && s.maxDevices !== maxDevices ? { ...s, maxDevices } : s));
  }, []);
  /** A server session from a refresh, direct or through a gateway: adopt its token and lease. */
  const adoptRefresh = useCallback(async (r: AuthResult) => {
    if (r.ok && r.authToken && r.lease) {
      const tier = await renewLease(r.lease);
      const { authToken, lease, wanRemainingSec = null } = r;
      setSession((s) => (s && s.tier !== 'relay' ? { ...s, authToken, tier, wanRemainingSec, issuedAt: lease.issuedAt } : s));
      await syncPlan();
    } else if (r.status === 401 && r.code) {
      forceLogoutRef.current(r.code);
    }
  }, [syncPlan]);
  // Store purchases: renewals and unfinished purchases are verified while signed in, and applied without a new sign-in.
  const storeToken = session && session.tier !== 'relay' ? session.authToken : '';
  useEffect(() => configureStore({
    authToken: storeToken,
    onGranted: async () => {
      const account = await readAccount();
      if (account) applyTier(leaseTier(account), null);
      await syncPlan();
    },
  }), [storeToken, applyTier, syncPlan]);
  // A signed revocation list named our account, from the server or from a BLE neighbour.
  useEffect(() => onSteppedDown(async () => {
    const account = await readAccount();
    if (account && leaseTier(account) === 'free') applyTier('free', null);
    await syncPlan();
  }), [applyTier, syncPlan]);
  // The cached list also applies to an account that signs in after it arrived.
  const signedInAs = session?.accountId;
  useEffect(() => {
    if (signedInAs) enforceRevocations();
  }, [signedInAs]);
  useEffect(() => {
    if (signedInAs) syncPlan();
  }, [signedInAs, session?.tier, syncPlan]);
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
  const [showAccount, setShowAccount] = useState(false);
  const [showSocial, setShowSocial] = useState(false);
  /** Joined channel whose invite sheet is open. */
  const [inviteChannel, setInviteChannel] = useState<string | null>(null);
  /** Server-listed channels removed with Clear (lower-cased), until Refresh. */
  const [clearedRooms, setClearedRooms] = useState<string[]>([]);
  const social = useSocial(session?.accountId ?? '', session?.authToken ?? '', handleAuthExpired);
  useEffect(() => {
    if (session) return;
    setShowSocial(false);
    setInviteChannel(null);
    setClearedRooms([]);
  }, [session]);
  const {
    channels,
    joinChannel,
    leaveChannel,
    toggleListen,
    toggleBroadcast,
    startTalk,
    stopTalk,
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
      wanAllowed: isPro,
      wanLeft,
      lookupChannel: (name) => lookupRef.current(name),
      vadThreshold,
      noiseCancellation,
      onRoomConnectionChange: () => forceReachCheckRef.current?.(),
      onAuthExpired: handleAuthExpired,
      onMeshData: (channel, payload, topic, identity) => meshDataRef.current?.(channel, payload, topic, identity),
    },
  });

  /** The channel last joined or tapped; the first one if that was left. */
  const [focusedName, setFocusedName] = useState('');
  const {
    focused,
    activeChannel: activeMeshChannel,
    micLive: isMeshMicLive,
    listen: meshListenChannels,
  } = meshTarget(channels, focusedName);
  // The on-air name of this device; the callsign alone is what people see.
  const meshName = nodeId(session?.username ?? '', session?.deviceTag);
  const { meshState, toggleGateway, toggleOfflineP2p, forceMeshOff, setAutoMode, toggleLoopback, forceReachabilityCheck } = useMeshRelay(
    session?.serverIp ?? '',
    meshName,
    activeMeshChannel,
    isMeshMicLive,
    meshListenChannels,
    wanAudible,
    isPro
  );
  forceReachCheckRef.current = forceReachabilityCheck;

  // Single source for every user count on screen: LiveKit + fresh server roster + mesh peers, case-insensitive.
  const rosterFor = (name: string) =>
    rosterFresh ? serverRooms.find((r) => r.name.toLowerCase() === name.toLowerCase())?.participants ?? [] : [];
  const displayChannels = channels.map((c) => {
    const members = mergeParticipants(c.name, c.activeSpeakers, rosterFor(c.name), meshState.peers);
    return { ...c, activeSpeakers: members, memberCount: members.length };
  });
  /** Cloud rooms our own voice is going out on now, and those it went out on since the last poll. */
  const talkingNowRef = useRef<string[]>([]);
  const talkedRef = useRef(new Set<string>());
  useEffect(() => {
    const self = session?.username.trim() || 'You';
    talkingNowRef.current = Object.entries(speakingUsers)
      .filter(([name, who]) => !isLocalChannel(name) && who.includes(self))
      .map(([name]) => name);
    for (const name of talkingNowRef.current) talkedRef.current.add(name);
  }, [speakingUsers, session?.username]);
  const proxyAuthBusyRef = useRef(false);
  const { carrier, carrying, nearby, onRoomData, freeDevicesOn } = useWanBridge(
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
      advertise: displayChannels
        .filter((c) => isVerified(c.name))
        .map((c) => ({ name: c.name, count: c.memberCount })),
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
      // BLE only: nothing a server says about the name applies.
      if (isLocalChannel(name)) return null;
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
  const guestChannel = tier === 'free' ? channels.find((c) => !isLocalChannel(c.name))?.name : undefined;

  const wanRemaining = useWanQuota(
    session,
    tier === 'free' && channels.some((c) => getRoom(c.name)?.state === 'connected'),
    guestChannel !== undefined,
    (newTier, wanRemainingSec) => applyTier(newTier, wanRemainingSec),
    handleAuthExpired
  );
  const hasWanLeft = wanRemaining === null || wanRemaining > 0;
  useEffect(() => { setWanLeft(hasWanLeft); }, [hasWanLeft]);

  // The server changed this account to Free: keep one channel, Alpha, Bravo or one entered as a guest.
  useEffect(() => {
    if (tier !== 'free') return;
    const keep = channels.find((c) => isLocalChannel(c.name) || guestRef.current.has(c.name.toLowerCase()))?.name;
    for (const c of channels) if (c.name !== keep) leaveChannel(c.name);
    if (keep && isLocalChannel(keep)) freeHomeRef.current = keep;
  }, [tier, channels, leaveChannel]);

  // Minutes used up on a pro channel: back to local Alpha or Bravo, which cost nothing.
  const evictingRef = useRef(false);
  useEffect(() => {
    if (wanRemaining !== 0 || !guestChannel || evictingRef.current) return;
    evictingRef.current = true;
    (async () => {
      try {
        await leaveChannel(guestChannel);
        await joinChannel(freeHomeRef.current);
        Alert.alert('Channel Notice', `Your 30 free WAN minutes are used up. Moved from ${guestChannel} to ${freeHomeRef.current}.`);
      } finally {
        evictingRef.current = false;
      }
    })();
  }, [wanRemaining, guestChannel, joinChannel, leaveChannel]);

  const gwAutoActive = meshState.manualOverride === 'auto' && meshState.activeMode === 'gateway' && meshState.peers.length > 0;
  const p2pAutoActive = meshState.manualOverride === 'auto' && meshState.activeMode === 'offline_p2p' && meshState.peers.length > 0;
  const heartbeatScale = useHeartbeat(gwAutoActive || p2pAutoActive);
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
      setOwnedServers([]);
      setMyServers([]);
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
      const talked = Array.from(new Set([...talkedRef.current, ...talkingNowRef.current]));
      talkedRef.current.clear();
      const talking = sentToken ? talked.map((name) => `&talking=${encodeURIComponent(name)}`).join('') : '';
      const res = await fetch(`${API_BASE_URL}/rooms?t=${Date.now()}${talking}`, {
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
        // An older server still lists Alpha and Bravo: their cloud rosters do not apply to the local channels.
        const mapped = data.rooms.filter((r: { name?: string }) => !isLocalChannel(String(r.name ?? ''))).map((r: { name?: string; numParticipants?: number; participants?: unknown; hasPin?: boolean; freeCount?: number; isSpeaking?: boolean }): ServerRoom => ({
          name: String(r.name ?? ''),
          numParticipants: Number(r.numParticipants ?? 0),
          participants: Array.isArray(r.participants) ? r.participants.map(String) : [],
          hasPin: Boolean(r.hasPin),
          freeCount: Number(r.freeCount ?? 0),
          isSpeaking: Boolean(r.isSpeaking),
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
        if (Array.isArray(data.myServers)) {
          const mine = parseServers(data.myServers);
          setMyServers((prev) => (JSON.stringify(prev) === JSON.stringify(mine) ? prev : mine));
          AsyncStorage.setItem(myServersCacheKey(session.username), JSON.stringify(mine)).catch(() => {});
        }
        if (Array.isArray(data.ownedServers)) {
          const names: string[] = data.ownedServers.map(String);
          setOwnedServers((prev) => (JSON.stringify(prev) === JSON.stringify(names) ? prev : names));
        }
        // Before the lease: one signed after the list stands.
        if (data.revocations) await applyRevocationList(data.revocations);
        if (sentToken && (data.tier === 'free' || data.tier === 'pro')) {
          const granted = isLease(data.lease) ? await renewLease(data.lease) : data.tier;
          if (isLease(data.lease)) await syncPlan();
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
  }, [session?.serverIp, session?.username, session?.authToken, session?.tier, applyTier, adoptRefresh, syncPlan]);

  useEffect(() => {
    if (!session?.serverIp) return;
    // Names for offline use only, and never over a live poll result.
    AsyncStorage.getItem('voice_cached_rooms_v1').then((raw) => {
      if (!raw) return;
      const cached: ServerRoom[] = JSON.parse(raw).map((r: ServerRoom) => ({ ...r, numParticipants: 0, participants: [], isSpeaking: false }));
      setServerRooms((prev) => (prev.length > 0 ? prev : cached));
    }).catch(() => {});
    AsyncStorage.getItem(myServersCacheKey(session.username)).then((raw) => {
      if (!raw) return;
      const cached = parseServers(JSON.parse(raw)).map((s) => ({ ...s, subChannels: s.subChannels.map((c) => ({ ...c, activeCount: 0 })) }));
      setMyServers((prev) => (prev.length > 0 ? prev : cached));
    }).catch(() => {});
    AsyncStorage.getItem(SERVER_TREE_CACHE_KEY).then((raw) => {
      if (!raw) return;
      const cached = parseServers(JSON.parse(raw)).map((s) => ({ ...s, subChannels: s.subChannels.map((c) => ({ ...c, activeCount: 0 })) }));
      setServerTree((prev) => (prev.length > 0 ? prev : cached));
    }).catch(() => {});
  }, [session?.serverIp]);

  /** A poll already under way was sent before our change: wait for it, then ask again. */
  const refreshNow = useCallback(async () => {
    while (isFetchingRef.current) await new Promise((r) => setTimeout(r, 50));
    await fetchServerRooms();
  }, [fetchServerRooms]);
  useEffect(() => {
    if (showBrowser) refreshNow();
  }, [showBrowser]);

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

  const roomCount = (room: ServerRoom) => {
    const joined = displayChannels.find((c) => c.name.toLowerCase() === room.name.toLowerCase());
    // The advertised count includes users this phone cannot name: those on WAN or out of its BLE range.
    const advertised = nearby.find((n) => n.name.toLowerCase() === room.name.toLowerCase())?.count ?? 0;
    if (joined) return Math.max(joined.memberCount, advertised);
    const merged = mergeParticipants(room.name, [], rosterFor(room.name), meshState.peers).length;
    return Math.max(merged, advertised, rosterFresh ? room.numParticipants : 0);
  };

  if (!session) {
    return (
      <LoginScreen
        notice={notice}
        onLoginSuccess={(next) => {
          if (meshStoppedRef.current) {
            meshStoppedRef.current = false;
            setAutoMode();
          }
          // A relay is nothing without the mesh, so a mesh switched off by hand comes back on.
          if (next.authToken === 'relay-only') setAutoMode();
          setNotice('');
          setSession(next);
        }}
      />
    );
  }

  // A relay has no radio HUD: no channels, browser or PTT, only the node and its mesh.
  if (session.authToken === 'relay-only') {
    return (
      <RelayNodeScreen
        label={session.username}
        deviceTag={session.deviceTag}
        peers={meshState.peers}
        meshOn={meshState.manualOverride !== 'off'}
        online={meshState.isServerReachable}
        carrying={carrying}
        onExit={() => setSession(null)}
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
  // Alpha and Bravo are always offered, also offline. Pro channels heard over BLE are offered to free accounts
  // too; pro accounts also see the whole server list.
  const listedRooms = isPro
    ? serverRooms.filter((r) => !isLocalChannel(r.name) && !clearedRooms.includes(r.name.toLowerCase()))
    : [];
  const nearbyRooms: ServerRoom[] = (tier === 'relay' ? [] : nearby)
    .filter((n) => !listedRooms.some((r) => r.name.toLowerCase() === n.name.toLowerCase()))
    .map((n) => ({ name: n.name, numParticipants: 0, participants: [], hasPin: n.tags.some((t) => t !== 0) }));
  const joinedNames = new Set(channels.map((c) => c.name.toLowerCase()));
  // Joined WAN channels are always shown, whether or not the server list or a beacon names them.
  const joinedRoomList: ServerRoom[] = channels
    .filter((c) => !isLocalChannel(c.name))
    .map((c) => serverRooms.find((r) => r.name.toLowerCase() === c.name.toLowerCase())
      ?? { name: c.name, numParticipants: 0, participants: [], hasPin: false });
  const visibleRooms: ServerRoom[] = [
    ...LOCAL_CHANNELS.map((name) => ({ name, numParticipants: 0, participants: [], hasPin: false })),
    ...joinedRoomList,
    ...[...listedRooms, ...nearbyRooms].filter((r) => !joinedNames.has(r.name.toLowerCase())),
  ];
  const freeCountOn = (room: ServerRoom) =>
    Math.max(freeDevicesOn(room.name).length, rosterFresh ? room.freeCount ?? 0 : 0);
  const isAllAudioMuted = channels.length > 0 && channels.every((c) => !c.isListening);
  const isAllMicsMuted = channels.length > 0 && channels.every((c) => c.isMuted);

  /** A failed dismissal leaves the banner up, to be tapped again. */
  const dismissInvite = (invite: ChannelInvite) =>
    social.write('channel-invite/dismiss', { inviteId: invite.id }).catch((err: Error) => console.warn(`Invite: ${err.message}`));

  /** Joins only: servers and sub-channels are created in the server browser. */
  const enterChannel = async (target: string, targetPin: string): Promise<JoinResult> => {
    const name = target.trim();
    if (tier === 'free' && !isLocalChannel(name)) guestRef.current.add(name.toLowerCase());
    const result = await joinChannel(name, targetPin);
    if (result === 'joined') {
      setFocusedName(name);
      setPinPrompt(null);
      setPromptPin('');
      for (const invite of social.channelInvites) {
        if (invite.channelName.toLowerCase() === name.toLowerCase()) dismissInvite(invite);
      }
      await refreshNow();
    } else if (result === 'missing') {
      Alert.alert('Channel not found', `"${name}" does not exist.`);
    } else if (result === 'badpin') {
      memory.setPin(name, '');
    }
    return result;
  };

  /** A WAN channel we are connected to right now: the server only lets those send invites. */
  const canInviteTo = (name: string) =>
    social.online && !isLocalChannel(name) && getRoom(name)?.state === 'connected';

  /** Goes straight to the channel: an invite may name one that no list here shows. */
  const joinInvite = async (invite: ChannelInvite) => {
    const name = invite.channelName;
    const joined = channels.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (joined) {
      setFocusedName(joined.name);
      return dismissInvite(invite);
    }
    // A PIN channel not unlocked before asks for its PIN in the card below the channel list.
    if ((await enterChannel(name, memory.pinOf(name))) === 'badpin') {
      setPinPrompt(name);
      setPromptPin('');
      setPinFocusRequest((n) => n + 1);
    }
  };

  /** Drops listed channels that are not joined and not heard over BLE. Alpha and Bravo always stay. */
  const clearRooms = () => {
    const keep = new Set([...joinedNames, ...nearby.map((n) => n.name.toLowerCase())]);
    const gone = serverRooms.map((r) => r.name.toLowerCase()).filter((key) => !isLocalChannel(key) && !keep.has(key));
    setClearedRooms(gone);
    AsyncStorage.removeItem('voice_cached_rooms_v1').catch(() => {});
    if (pinPrompt !== null && gone.includes(pinPrompt.toLowerCase())) setPinPrompt(null);
    if (!joinedNames.has(focusedName.toLowerCase())) setFocusedName(channels[0]?.name ?? '');
  };

  const refreshRooms = () => {
    setClearedRooms([]);
    fetchServerRooms();
  };

  const handleSelectServerRoom = async (room: ServerRoom) => {
    if (joinedNames.has(room.name.toLowerCase())) {
      setFocusedName(room.name);
      if (canInviteTo(room.name)) setInviteChannel(room.name);
      return;
    }
    if (tier === 'free' && freeCountOn(room) >= MAX_FREE_PER_CHANNEL) {
      Alert.alert('Channel Notice', `${room.name} already has ${MAX_FREE_PER_CHANNEL} Free devices.`);
      return;
    }
    const heard = nearby.find((n) => n.name.toLowerCase() === room.name.toLowerCase());
    const locked = room.hasPin || heard?.tags.some((t) => t !== 0);
    // A server unlocked before is not asked for its PIN again.
    const cached = locked ? memory.pinOf(room.name) : '';
    if (cached && (await enterChannel(room.name, cached)) !== 'badpin') return;
    if (locked) {
      setPinPrompt(room.name);
      setPromptPin('');
      setPinFocusRequest((n) => n + 1);
    } else {
      setPinPrompt(null);
      await enterChannel(room.name, '');
    }
  };

  const joinFromBrowser = async (room: string, pin: string, hasPin: boolean): Promise<BrowserJoinResult> => {
    const entry = visibleRooms.find((r) => r.name.toLowerCase() === room.toLowerCase());
    if (tier === 'free' && entry && freeCountOn(entry) >= MAX_FREE_PER_CHANNEL) {
      Alert.alert('Channel Notice', `${room} already has ${MAX_FREE_PER_CHANNEL} Free devices.`);
      return 'failed';
    }
    // Pro accounts stay in their other channels; the hook limits free accounts to one.
    const result = await enterChannel(room, hasPin ? pin : '');
    if (result === 'badpin') return 'locked';
    return result === 'joined' ? 'joined' : 'failed';
  };

  /** Who is in a channel: LiveKit, the server roster and mesh peers. */
  const participantsOf = (name: string) =>
    displayChannels.find((c) => c.name.toLowerCase() === name.toLowerCase())?.activeSpeakers
      ?? mergeParticipants(name, [], rosterFor(name), meshState.peers);

  /** Our own LiveKit/mesh talkers first; for channels we are not in, what the server last said. */
  const isTalking = (name: string) => {
    const key = name.toLowerCase();
    return Object.entries(speakingUsers).some(([room, who]) => room.toLowerCase() === key && who.length > 0)
      || (rosterFresh && serverRooms.some((r) => r.name.toLowerCase() === key && r.isSpeaking === true));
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
    setOwnedServers([]);
    setMyServers([]);
    setSession(null);
  };

  /** Resolves with what went wrong, or '' once the account and everything about it on this phone is gone. */
  const deleteAccount = async (): Promise<string> => {
    if (!session || LOCAL_TOKENS.includes(session.authToken)) return 'Connect to the internet to delete your account.';
    if (loggingOutRef.current) return 'Already signing out.';
    // Holds back the forced logout that our own revoked session would trigger.
    loggingOutRef.current = true;
    let polling = false;
    try {
      const result = await requestAccountDeletion(session.authToken);
      if (!result.deleted) {
        if (result.status === 401) handleAuthExpired();
        return result.error;
      }
      setShowBrowser(false);
      setShowAccount(false);
      setShowSocial(false);
      setIsMiniMode(false);
      for (const ch of channels) await leaveChannel(ch.name).catch((e: Error) => console.warn(`Leave: ${e.message}`));
      forceMeshOff();
      meshStoppedRef.current = true;
      // A poll under way would write its caches back after we erased them.
      while (isFetchingRef.current) await new Promise((r) => setTimeout(r, 50));
      isFetchingRef.current = true;
      polling = true;
      await eraseLocalData();
      setServerRooms([]);
      setServerTree([]);
      setOwnedServers([]);
      setMyServers([]);
      setClearedRooms([]);
      setFocusedName('');
      setPinPrompt(null);
      setNotice('Your account was permanently deleted.');
      setSession(null);
      // The quota countdown saves once more as it stops.
      setTimeout(forgetQuota, 500);
      return '';
    } finally {
      if (polling) isFetchingRef.current = false;
      loggingOutRef.current = false;
    }
  };

  const meshOff = meshState.manualOverride === 'off';
  const gwTone = meshTone(meshOff, meshState.manualOverride === 'gateway' || gwAutoActive);
  const p2pTone = meshTone(meshOff, meshState.manualOverride === 'offline_p2p' || p2pAutoActive);
  const statusGood = meshState.gatewayEnabled && meshState.isServerReachable;

  /** Where a channel sits: region, category, server and sub-categories. */
  const channelPath = (room: string) => {
    if (isLocalChannel(room)) return 'Local · Bluetooth mesh';
    const key = room.toLowerCase();
    for (const server of [...myServers, ...serverTree]) {
      const sub = server.subChannels.find((c) => c.roomKey.toLowerCase() === key);
      if (sub) return [server.region, server.category, ...(server.isLandingHub ? [] : [server.name]), ...sub.folderPath].join(' › ');
    }
    return roomLabel(room);
  };

  const invitable = [focused?.name, ...channels.map((c) => c.name)]
    .find((name): name is string => name !== undefined && canInviteTo(name));
  const channelInvite = social.channelInvites[0];
  const hasPendingInvites = social.channelInvites.length > 0 || social.partyInvites.length > 0;

  return (
    <AnimatedWorkBandBg>
    <SafeAreaView style={styles.screen}>
      <ScrollView keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.header}>
          <TouchableOpacity
            onPress={() => setShowAccount(true)}
            accessibilityLabel="Open Account"
            style={styles.brand}
          >
            <VoiceLogo isActive={isSpeaking} size={36} />
            <View style={styles.brandText}>
              <Text numberOfLines={1} style={styles.title}>ProxChat</Text>
              <Text numberOfLines={1} style={styles.handle}>
                @{session.username}{isPro ? (lifetime ? ' • LIFETIME ›' : ' • PRO ›') : ' • FREE ›'}
              </Text>
            </View>
          </TouchableOpacity>

          <View style={styles.pills}>
            <Animated.View style={{ transform: [{ scale: gwAutoActive ? heartbeatScale : 1 }] }}>
              <TouchableOpacity onPress={toggleGateway} onLongPress={forceMeshOff} accessibilityLabel="Toggle Mesh Gateway Mode" style={[styles.statusPill, { backgroundColor: gwTone.bg, borderColor: gwTone.border }]}>
                <WifiGatewayIcon active={!meshOff} color={gwTone.fg} />
                <Text style={[styles.statusPillText, { color: gwTone.fg }]}>GW</Text>
              </TouchableOpacity>
            </Animated.View>
            <Animated.View style={{ transform: [{ scale: p2pAutoActive ? heartbeatScale : 1 }] }}>
              <TouchableOpacity onPress={toggleOfflineP2p} onLongPress={forceMeshOff} accessibilityLabel="Toggle Offline P2P Mode" style={[styles.statusPill, { backgroundColor: p2pTone.bg, borderColor: p2pTone.border }]}>
                <OfflineP2pIcon active={!meshOff} color={p2pTone.fg} />
                <Text style={[styles.statusPillText, { color: p2pTone.fg }]}>P2P</Text>
              </TouchableOpacity>
            </Animated.View>
            <TouchableOpacity onPress={handleLogout} style={[styles.statusPill, styles.exitPill]}>
              <Text style={[styles.statusPillText, { color: colors.dangerText }]}>Exit</Text>
            </TouchableOpacity>
          </View>
        </View>

        {tier === 'free' && (
          <UpgradeBanner onPress={() => setShowAccount(true)} />
        )}
        {tier === 'free' && wanRemaining !== null && (
          <View style={[styles.banner, { borderColor: wanRemaining > 0 ? colors.accent : colors.warn }]}>
            <Text numberOfLines={1} style={[styles.bannerText, { color: wanRemaining > 0 ? colors.accentText : colors.warnText }]}>
              {wanRemaining > 0
                ? guestChannel
                  ? `WAN: ${Math.ceil(wanRemaining / 60)}m left — in use on ${guestChannel}`
                  : `WAN: ${Math.ceil(wanRemaining / 60)}m left — for Pro channels heard nearby`
                : 'WAN: 0m left — BLE Only'}
            </Text>
          </View>
        )}
        {(carrier !== null || carrying.length > 0) && (
          <View style={[styles.banner, { borderColor: colors.success }]}>
            <Text numberOfLines={1} style={[styles.bannerText, { color: colors.successText }]}>
              {carrier !== null ? `WAN via ${carrier}` : `Sharing WAN with ${carrying.join(', ')}`}
            </Text>
          </View>
        )}

        {channelInvite && (
          <View style={styles.inviteBanner} accessibilityLiveRegion="polite">
            <Text numberOfLines={2} style={styles.inviteText}>
              {channelInvite.fromCallsign} invited you to {channelTitle(channelInvite.channelName)}
              {social.channelInvites.length > 1 ? ` (+${social.channelInvites.length - 1} more)` : ''}
            </Text>
            <TouchableOpacity onPress={() => joinInvite(channelInvite)} style={[styles.control, styles.controlPrimary]}>
              <Text style={styles.controlText}>Join</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => dismissInvite(channelInvite)} style={styles.cancel}>
              <Text style={styles.handle}>Dismiss</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Equal side slots keep Servers in the middle. */}
        <View style={styles.deckRow}>
          <View style={styles.deckSide}>
            <TouchableOpacity
              onPress={() => setIsVadExpanded((prev) => !prev)}
              accessibilityRole="button"
              accessibilityLabel="Toggle Audio and Microphone Settings"
              accessibilityState={{ expanded: isVadExpanded }}
              style={[styles.control, styles.iconControl, isVadExpanded && styles.controlLive, isSpeaking && styles.voxActive]}
            >
              <MicIcon color={isSpeaking ? colors.bg : isVadExpanded ? colors.successText : colors.text} />
            </TouchableOpacity>
            {channels.length > 0 && (
              <TouchableOpacity onPress={() => setIsMiniMode(true)} accessibilityLabel="Open Mini HUD" style={[styles.control, styles.iconControl]}>
                <Text style={[styles.controlText, { color: colors.accentText }]}>HUD</Text>
              </TouchableOpacity>
            )}
          </View>
          <TouchableOpacity onPress={() => setShowBrowser(true)} accessibilityLabel="Open Server Browser" style={[styles.control, styles.controlPrimary, styles.serversControl]}>
            <Text numberOfLines={1} style={styles.serversText}>Servers</Text>
          </TouchableOpacity>
          <View style={[styles.deckSide, styles.deckSideEnd]}>
            <TouchableOpacity
              onPress={() => setShowSocial(true)}
              accessibilityRole="button"
              accessibilityLabel={hasPendingInvites ? 'Open Friends and Party, invites pending' : 'Open Friends and Party'}
              style={[styles.control, styles.iconControl]}
            >
              <PeopleIcon color={colors.text} />
              {hasPendingInvites && <View style={styles.badgeDot} />}
            </TouchableOpacity>
          </View>
        </View>

        {meshState.statusVisible && Boolean(meshState.statusText) && (
          <View style={[styles.banner, statusGood
            ? { borderColor: colors.success, backgroundColor: colors.successSoft }
            : { borderColor: colors.warn, backgroundColor: colors.warnSoft }]}
          >
            <Text numberOfLines={1} style={[styles.bannerText, { color: statusGood ? colors.successText : colors.warnText }]}>
              {meshState.statusText}
            </Text>
          </View>
        )}
        {isVadExpanded && (
          <VadControls
            vadThreshold={vadThreshold}
            setVadThreshold={setVadThreshold}
            isSpeaking={isSpeaking}
            noiseCancellation={noiseCancellation}
            onToggleNoiseCancellation={() => setNoiseCancellation((prev) => !prev)}
            audioRoute={audioRoute}
            onToggleAudioRoute={toggleAudioRoute}
          />
        )}

        <View style={styles.panel}>
          <View style={styles.panelHeader}>
            <Text style={styles.sectionTitle}>
              {isPro ? `Channels Nearby / Joined (${visibleRooms.length})` : 'Channels Nearby / Joined'}
            </Text>
            <View style={styles.panelActions}>
              <TouchableOpacity onPress={refreshRooms} hitSlop={6}>
                <Text style={styles.link}>Refresh</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={clearRooms} hitSlop={6} accessibilityLabel="Clear unused channels">
                <Text style={styles.link}>Clear</Text>
              </TouchableOpacity>
            </View>
          </View>

          <View style={styles.rooms}>
            {visibleRooms.map((room) => {
              const key = room.name.toLowerCase();
              const isJoined = joinedNames.has(key);
              const isFocused = focused?.name.toLowerCase() === key;
              return (
                <TouchableOpacity
                  key={room.name}
                  onPress={() => handleSelectServerRoom(room)}
                  accessibilityState={{ selected: isFocused }}
                  style={[styles.room, room.hasPin && { borderColor: colors.warn }, isJoined && styles.roomJoined, isFocused && styles.roomFocused]}
                >
                  <Text numberOfLines={1} style={styles.roomName}>{isJoined ? channelTitle(room.name) : room.name}</Text>
                  <Text style={styles.roomCount}>({roomCount(room)})</Text>
                  {tier === 'free' && !isJoined && freeCountOn(room) >= MAX_FREE_PER_CHANNEL && (
                    <Text style={[styles.tag, { color: colors.warnText }]}>FULL</Text>
                  )}
                  {isJoined ? (
                    <Text style={[styles.tag, { color: colors.successText }]}>JOINED</Text>
                  ) : room.hasPin ? (
                    <Text style={[styles.tag, { color: colors.warnText }]}>PIN</Text>
                  ) : null}
                </TouchableOpacity>
              );
            })}
          </View>

          {pinPrompt !== null && !joinedNames.has(pinPrompt.toLowerCase()) && (
            <View style={styles.pinCard}>
              <Text numberOfLines={1} style={[styles.bannerText, { color: colors.warnText }]}>PIN for {pinPrompt}</Text>
              <View style={styles.deckRow}>
                <TextInput
                  ref={pinInputRef}
                  style={styles.pinInput}
                  placeholder="PIN (4)"
                  placeholderTextColor={colors.textDim}
                  keyboardType="number-pad"
                  secureTextEntry
                  autoFocus
                  value={promptPin}
                  onChangeText={setPromptPin}
                />
                <TouchableOpacity
                  disabled={!promptPin.trim()}
                  onPress={() => enterChannel(pinPrompt, promptPin)}
                  style={[styles.control, promptPin.trim() ? styles.controlPrimary : null]}
                >
                  <Text style={[styles.controlText, !promptPin.trim() && { color: colors.textDim }]}>Join</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => setPinPrompt(null)} style={styles.cancel}>
                  <Text style={styles.handle}>Cancel</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
        </View>

        {channels.length > 0 && (
          <View style={styles.deckRow}>
            <TouchableOpacity onPress={toggleAllListening} style={[styles.control, styles.controlGrow, isAllAudioMuted && styles.controlDanger]}>
              <Text style={[styles.controlText, isAllAudioMuted && { color: colors.dangerText }]}>
                {isAllAudioMuted ? 'Unmute All' : 'Mute All'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={toggleAllBroadcasting} style={[styles.control, styles.controlGrow, isAllMicsMuted ? styles.controlDanger : styles.controlLive]}>
              <Text style={[styles.controlText, { color: isAllMicsMuted ? colors.dangerText : colors.successText }]}>
                {isAllMicsMuted ? 'Unmute Mic' : 'Mute Mic'}
              </Text>
            </TouchableOpacity>
          </View>
        )}

        {channels.length > 0 && (
          <View style={styles.channelList}>
            <Text style={styles.sectionTitle}>CONNECTED CHANNELS ({channels.length})</Text>
            {displayChannels.map((item) => (
              <ChannelCard
                key={item.id}
                channelName={channelTitle(item.name)}
                subtitle={channelPath(item.name)}
                focused={focused?.name === item.name}
                onFocus={() => setFocusedName(item.name)}
                isListening={item.isListening}
                isBroadcasting={!item.isMuted}
                onToggleListen={() => toggleListen(item.name)}
                onToggleBroadcast={() => toggleBroadcast(item.name)}
                onTalkStart={() => startTalk(item.name)}
                onTalkEnd={() => stopTalk(item.name)}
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
      ownedServers={ownedServers}
      myServers={myServers}
      participantsOf={participantsOf}
      isTalking={isTalking}
      onDeleteAccount={deleteAccount}
      online={rosterFresh}
      history={memory.history}
      nearby={(tier === 'relay' ? [] : nearby).map((n) => ({
        name: n.name,
        hasPin: n.tags.some((t) => t !== 0),
        count: roomCount({ name: n.name, numParticipants: 0, participants: [], hasPin: false }),
      }))}
      localRooms={visibleRooms.filter((r) => isLocalChannel(r.name)).map((r) => ({ name: r.name, hasPin: false, count: roomCount(r) }))}
      wanRemainingSec={wanRemaining}
      joinedRooms={channels.map((c) => c.name)}
      focusedRoom={focused?.name ?? ''}
      onFocus={setFocusedName}
      onLeave={handleLeave}
      countOf={(name, serverCount) => roomCount({ name, numParticipants: serverCount, participants: [], hasPin: false })}
      cachedPin={memory.pinOf}
      onJoin={joinFromBrowser}
      onTogglePin={memory.togglePin}
      onPinUnlocked={memory.setPin}
      onRefresh={refreshNow}
      callsign={session.username}
      deviceTag={session.deviceTag}
      meshPeers={meshState.peers}
      meshOn={meshState.manualOverride !== 'off'}
      serverReachable={meshState.isServerReachable}
      carrying={carrying}
      listedRooms={serverRooms}
    />

    <SocialModal
      visible={showSocial}
      social={social}
      activeChannel={invitable ? { name: invitable, title: channelTitle(invitable) } : null}
      onClose={() => setShowSocial(false)}
    />

    <InviteSheet
      channel={inviteChannel !== null && joinedNames.has(inviteChannel.toLowerCase()) ? inviteChannel : null}
      title={channelTitle(inviteChannel ?? '')}
      social={social}
      onClose={() => setInviteChannel(null)}
    />

    <AccountModal
      visible={showAccount}
      tier={isPro ? 'pro' : 'free'}
      onClose={() => setShowAccount(false)}
      onDeleteAccount={deleteAccount}
    />

    </AnimatedWorkBandBg>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: 'transparent' },
  content: { paddingTop: 46, paddingHorizontal: space.lg, paddingBottom: 36, gap: space.md },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm },
  brand: { flexDirection: 'row', alignItems: 'center', gap: space.sm, flex: 1, minWidth: 0 },
  brandText: { flex: 1, minWidth: 0 },
  title: { color: colors.text, fontSize: 19, fontWeight: '700' },
  handle: { color: colors.textMuted, fontSize: 12, fontWeight: '600' },
  pills: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  statusPill: { height: size.compact, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.xs, paddingHorizontal: space.sm, borderRadius: radius.pill, borderWidth: 1 },
  statusPillText: { fontSize: 11, fontWeight: '700' },
  exitPill: { backgroundColor: colors.dangerSoft, borderColor: colors.dangerBorder },
  banner: { borderWidth: hairline, borderRadius: radius.sm, backgroundColor: colors.surface1, paddingHorizontal: space.md, paddingVertical: space.sm, alignItems: 'center' },
  bannerText: { fontSize: 12, fontWeight: '700', ...tabular },
  deckRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  control: { height: size.control, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.xs, paddingHorizontal: space.lg, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.borderStrong, backgroundColor: colors.surface2 },
  controlGrow: { flex: 1 },
  controlPrimary: { backgroundColor: colors.accentFill, borderColor: colors.accent },
  controlDanger: { backgroundColor: colors.dangerSoft, borderColor: colors.danger },
  controlLive: { backgroundColor: colors.successSoft, borderColor: colors.success },
  controlText: { color: colors.text, fontSize: 13, fontWeight: '700' },
  deckSide: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: space.sm },
  deckSideEnd: { justifyContent: 'flex-end' },
  iconControl: { width: size.control, paddingHorizontal: 0 },
  voxActive: { backgroundColor: colors.success, borderColor: colors.successText },
  serversControl: { height: size.input, minWidth: 128, paddingHorizontal: space.xl },
  serversText: { color: colors.text, fontSize: 15, fontWeight: '800' },
  badgeDot: { position: 'absolute', top: 6, right: 6, width: 9, height: 9, borderRadius: radius.pill, backgroundColor: colors.warn },
  inviteBanner: { flexDirection: 'row', alignItems: 'center', gap: space.sm, padding: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.accent, backgroundColor: colors.accentSoft },
  inviteText: { flex: 1, color: colors.text, fontSize: 13, fontWeight: '700', paddingLeft: space.xs },
  panelActions: { alignItems: 'flex-end', gap: space.md },
  panel: { backgroundColor: colors.surface1, borderRadius: radius.lg, padding: space.md, borderWidth: hairline, borderColor: colors.borderStrong, gap: space.md },
  panelHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  sectionTitle: { color: colors.textMuted, fontSize: 12, fontWeight: '700', letterSpacing: 0.5, ...tabular },
  link: { color: colors.accentText, fontSize: 12, fontWeight: '600' },
  rooms: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  room: { height: size.compact, maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingHorizontal: space.md, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.borderStrong, backgroundColor: colors.surface2 },
  roomJoined: { backgroundColor: colors.successSoft, borderColor: colors.borderStrong },
  roomFocused: { borderColor: colors.success },
  roomName: { color: colors.text, fontSize: 13, fontWeight: '600', flexShrink: 1 },
  roomCount: { color: colors.textMuted, fontSize: 12, ...tabular },
  tag: { fontSize: 10, fontWeight: '800' },
  pinCard: { borderWidth: hairline, borderColor: colors.warn, borderRadius: radius.md, padding: space.md, gap: space.sm },
  pinInput: { flex: 1, height: size.control, backgroundColor: colors.surface1, color: colors.text, paddingHorizontal: space.md, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.borderSubtle, fontSize: 15 },
  cancel: { height: size.control, justifyContent: 'center', paddingHorizontal: space.xs },
  channelList: { gap: space.sm },
});
