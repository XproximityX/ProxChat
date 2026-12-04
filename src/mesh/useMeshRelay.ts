import { useCallback, useEffect, useRef, useState } from 'react';
import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import {
  checkServerReachability,
  MeshMode,
  MeshPeer,
  MeshState,
  requestMeshPermissions,
  startAuthGatewayProxy,
} from './MeshRelayManager';
import { meshLogger } from './meshDebugLogger';
import { meshAudioDiag, MeshAudioDiag } from './meshAudioDiag';
import { holdAudioSession, releaseAudioSession } from '../services/audioSession';
import { callsignOf } from '../utils/identity';

const { MeshNearbyModule } = NativeModules;

export function useMeshRelay(
  serverIp: string,
  username: string,
  activeChannel: string = '',
  isMicLive: boolean = false,
  listenChannels: readonly string[] = [],
  wanAudible: readonly string[] = [],
  /** Only pro accounts bridge WAN. Everyone else stays a P2P node, or gateway routing would lead nowhere. */
  canBeGateway: boolean = true,
) {
  const [manualOverride, setManualOverride] =
    useState<'auto' | 'gateway' | 'offline_p2p' | 'off'>('auto');
  const [isServerReachable, setIsServerReachable] = useState(true);
  const [stableReachable, setStableReachable] = useState(true);
  const [peers, setPeers] = useState<MeshPeer[]>([]);
  const [loopback, setLoopback] = useState(false);
  const [statusVisible, setStatusVisible] = useState(false);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevAutoEventRef = useRef<string>('');
  const activeNodeNameRef = useRef<string>('');
  // Coalesces rapid GW <-> P2P flips (e.g. WAN blips) into one native role switch.
  const restartDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Read at call time: the debounced restart used to re-apply the mic state captured 450 ms earlier.
  const meshTxRef = useRef({ activeChannel, isMicLive });
  meshTxRef.current = { activeChannel, isMicLive };
  const peersSigRef = useRef('');
  const [txCount, setTxCount] = useState(0);
  const [rxCount, setRxCount] = useState(0);

  const showStatusFor = useCallback((ms: number) => {
    setStatusVisible(true);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => setStatusVisible(false), ms);
  }, []);

  useEffect(() => () => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    if (restartDebounceRef.current) clearTimeout(restartDebounceRef.current);
  }, []);

  useEffect(() => {
    requestMeshPermissions().then((g) => meshLogger.info('Perms', `Granted=${g}`));
  }, []);

  useEffect(() => {
    if (!MeshNearbyModule) { meshLogger.warn('Native', 'MeshNearbyModule is NULL'); return; }
    const emitter = new NativeEventEmitter(MeshNearbyModule);
    const subPeers = emitter.addListener('MeshPeersChanged', (evt: { peers?: MeshPeer[] }) => {
      const p = Array.isArray(evt?.peers) ? evt.peers : [];
      const sig = p.map((x) => `${x.id}|${x.role}|${x.channel ?? ''}`).sort().join('\n');
      if (sig === peersSigRef.current) return;
      peersSigRef.current = sig;
      setPeers(p);
      meshLogger.info('Peers', `Count=${p.length} [${p.map((x) => x.name).join(', ')}]`);
    });
    const subLog = emitter.addListener('MeshDebugLog', (evt: { level?: string; tag?: string; msg?: string }) => {
      meshLogger.log((evt?.level || 'BLE') as any, evt?.tag || 'Native', evt?.msg || '');
    });
    const subStat = emitter.addListener('MeshPacketStat', (evt: { dir?: string; count?: number }) => {
      const n = evt?.count ?? 1;
      if (evt?.dir === 'tx') setTxCount((c) => c + n);
      else if (evt?.dir === 'rx') setRxCount((c) => c + n);
    });
    // Kept outside React state: only the diagnostics sheet subscribes, so the home screen does not re-render 1x/s.
    const subDiag = emitter.addListener('MeshAudioDiag', (evt?: Partial<MeshAudioDiag>) => {
      if (evt?.platform) meshAudioDiag.set(evt as MeshAudioDiag);
    });
    return () => { subPeers.remove(); subLog.remove(); subStat.remove(); subDiag.remove(); };
  }, []);

  const forceReachabilityCheck = useCallback(async () => {
    const ok = await checkServerReachability(serverIp);
    setIsServerReachable(ok);
    setStableReachable(ok);
  }, [serverIp]);

  useEffect(() => {
    let cancelled = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const probe = async () => {
      const ok = await checkServerReachability(serverIp);
      if (cancelled) return;
      failures = ok ? 0 : failures + 1;
      // One slow /rooms reply is not an outage: confirm with a fast second probe before leaving the WAN.
      if (ok || failures >= 2) {
        setIsServerReachable(ok);
        setStableReachable(ok);
      }
      timer = setTimeout(probe, failures === 1 ? 300 : 2000);
    };
    probe();
    // Android pauses JS timers while another screen (the Wi-Fi settings, say) is in front, so the probe alone
    // would leave us a GW: without WAN. Native events still arrive.
    const network =
      Platform.OS === 'android' && MeshNearbyModule
        ? new NativeEventEmitter(MeshNearbyModule).addListener('MeshNetworkChanged', async (evt: { online?: boolean }) => {
            const ok = evt?.online === true && (await checkServerReachability(serverIp));
            // A new network may need a moment: let the regular probes judge a failure.
            if (cancelled || (evt?.online === true && !ok)) return;
            meshLogger.info('Network', ok ? 'Back online' : 'No network left');
            failures = ok ? 0 : 2;
            setIsServerReachable(ok);
            setStableReachable(ok);
          })
        : null;
    return () => {
      cancelled = true;
      network?.remove();
      if (timer) clearTimeout(timer);
    };
  }, [serverIp]);

  // A GW: node without WAN attracts upstream voice that leads nowhere, so a manual gateway also waits as P2P.
  const gatewayEnabled =
    canBeGateway && stableReachable && (manualOverride === 'gateway' || manualOverride === 'auto');
  const offlineP2pEnabled =
    manualOverride === 'offline_p2p' || (manualOverride !== 'off' && !gatewayEnabled);

  // Losing the WAN often means a radio was switched off: renew BLE advertising and scanning, whatever our role.
  useEffect(() => {
    if (Platform.OS !== 'android' || stableReachable) return;
    MeshNearbyModule?.restartMeshRadio?.().catch(() => {});
  }, [stableReachable]);

  // iOS suspends a backgrounded app that has no active audio session, and LiveKit only keeps one while online.
  const meshOn = manualOverride !== 'off';
  useEffect(() => {
    if (Platform.OS !== 'ios' || !meshOn) return;
    holdAudioSession('mesh');
    return () => { releaseAudioSession('mesh'); };
  }, [meshOn]);

  useEffect(() => {
    if (!MeshNearbyModule) return;
    if (manualOverride === 'off') {
      if (restartDebounceRef.current) clearTimeout(restartDebounceRef.current);
      setPeers([]);
      peersSigRef.current = '';
      activeNodeNameRef.current = '';
      meshLogger.warn('MeshRelay', 'Stopping node — Off');
      MeshNearbyModule.stopMeshNode?.().catch((e: Error) => meshLogger.err('MeshRelay', `stop err: ${e.message}`));
      return;
    }
    const endpointName = gatewayEnabled ? `GW:${username || 'Host'}` : `P2P:${username || 'Node'}`;
    // Cancel first: a pending switch must not fire after the state has already flipped back.
    if (restartDebounceRef.current) clearTimeout(restartDebounceRef.current);
    if (endpointName === activeNodeNameRef.current) return;
    const start = async () => {
      if (endpointName === activeNodeNameRef.current) return;
      activeNodeNameRef.current = endpointName;
      meshLogger.info('MeshRelay', `Starting node ${endpointName}`);
      try {
        // No stopMeshNode here: the native side switches GW <-> P2P in place and keeps BLE links and audio up.
        await MeshNearbyModule.startMeshNode?.(endpointName, true, true);
        const { activeChannel: ch, isMicLive: tx } = meshTxRef.current;
        await MeshNearbyModule.setActiveMeshChannel?.(ch, tx);
        meshLogger.info('MeshRelay', `Node ${endpointName} started`);
      } catch (e: any) {
        activeNodeNameRef.current = '';
        meshLogger.err('MeshRelay', `start err: ${e?.message || String(e)}`);
      }
    };
    // GW -> P2P on Android must not depend on a timer (see MeshNetworkChanged).
    if (Platform.OS === 'android' && !gatewayEnabled && activeNodeNameRef.current.startsWith('GW:')) start();
    else restartDebounceRef.current = setTimeout(start, 450);
  }, [manualOverride, gatewayEnabled, offlineP2pEnabled, stableReachable, username]);

  useEffect(() => {
    if (!MeshNearbyModule) return;
    // Mic and speaker are independent: muting playback must not stop transmission.
    meshLogger.info('MeshRelay', `setActiveChannel ch=${activeChannel} tx=${isMicLive}`);
    MeshNearbyModule.setActiveMeshChannel?.(activeChannel, isMicLive).catch(
      (e: Error) => meshLogger.err('MeshRelay', `setCh err: ${e.message}`),
    );
  }, [activeChannel, isMicLive]);

  // Per-channel listen gate, plus the talkers LiveKit already plays (the same voice over BLE would be an echo).
  const listenKey = listenChannels.join('\n');
  const wanKey = wanAudible.join('\n');
  useEffect(() => {
    MeshNearbyModule?.setMeshRxFilter?.(
      listenKey ? listenKey.split('\n') : [],
      wanKey ? wanKey.split('\n') : [],
    ).catch((e: Error) => meshLogger.err('MeshRelay', `rxFilter err: ${e.message}`));
  }, [listenKey, wanKey]);

  // Any device that reaches the server, whatever its tier, lets nearby offline phones sign in or sign up.
  const authProxyEnabled = stableReachable && manualOverride !== 'off';
  useEffect(() => {
    if (!authProxyEnabled) return;
    return startAuthGatewayProxy();
  }, [authProxyEnabled]);

  const toggleGateway = useCallback(async () => {
    if (!(await requestMeshPermissions())) return;
    setManualOverride((prev) => (prev === 'gateway' ? 'auto' : 'gateway'));
    showStatusFor(5000);
  }, [showStatusFor]);

  const toggleOfflineP2p = useCallback(async () => {
    if (!(await requestMeshPermissions())) return;
    setManualOverride((prev) => (prev === 'offline_p2p' ? 'auto' : 'offline_p2p'));
    showStatusFor(5000);
  }, [showStatusFor]);

  const forceMeshOff = useCallback(() => {
    setManualOverride('off');
    showStatusFor(5000);
  }, [showStatusFor]);

  const setAutoMode = useCallback(() => {
    setManualOverride('auto');
    showStatusFor(5000);
  }, [showStatusFor]);

  let activeMode: MeshMode = 'idle';
  let statusText = '';
  const tag = manualOverride === 'auto' ? 'Auto' : 'Manual';
  const suffix = peers.length > 0 ? ` - ${peers.length} hop-peer(s)` : '';
  if (manualOverride === 'off') {
    statusText = 'BLE Mesh Off (Long-Press)';
  } else if (gatewayEnabled) {
    activeMode = 'gateway';
    statusText = `BLE Gateway [${tag}] (${callsignOf(username)})${suffix || ' - Ready to bridge'}`;
  } else if (manualOverride === 'gateway' && canBeGateway) {
    activeMode = 'relay_client';
    statusText = 'Gateway Waiting - BLE Mesh Active';
  } else {
    activeMode = 'offline_p2p';
    statusText = `BLE Multi-Hop P2P [${tag}]${suffix || ' - Scanning BLE'}`;
  }

  useEffect(() => {
    if (manualOverride !== 'auto') { prevAutoEventRef.current = ''; return; }
    const autoSig = `${activeMode}:${peers.length > 0 ? 'connected' : 'idle'}`;
    if (prevAutoEventRef.current !== autoSig && activeMode !== 'idle') {
      prevAutoEventRef.current = autoSig;
      showStatusFor(15000);
    }
  }, [manualOverride, activeMode, peers.length, showStatusFor]);

  const toggleLoopback = useCallback(async () => {
    if (!(await requestMeshPermissions())) return;
    const next = !loopback;
    setLoopback(next);
    MeshNearbyModule?.startLoopbackTest?.(next).catch(() => {});
    showStatusFor(5000);
  }, [loopback, showStatusFor]);

  return {
    meshState: {
      manualOverride,
      gatewayEnabled,
      offlineP2pEnabled,
      isServerReachable,
      activeMode,
      peers,
      statusText,
      statusVisible,
    } as MeshState,
    toggleGateway,
    toggleOfflineP2p,
    forceMeshOff,
    setAutoMode,
    toggleLoopback,
    forceReachabilityCheck,
    loopback,
    txCount,
    rxCount,
  };
}
