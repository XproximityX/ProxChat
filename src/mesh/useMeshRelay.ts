import { useCallback, useEffect, useState } from 'react';
import { NativeEventEmitter, NativeModules } from 'react-native';
import {
  checkServerReachability,
  MeshMode,
  MeshPeer,
  MeshState,
  requestMeshPermissions,
} from './MeshRelayManager';

const { MeshNearbyModule } = NativeModules;

export function useMeshRelay(serverIp: string, username: string) {
  const [gatewayEnabled, setGatewayEnabled] = useState(false);
  const [offlineP2pEnabled, setOfflineP2pEnabled] = useState(false);
  const [isServerReachable, setIsServerReachable] = useState(true);
  const [peers, setPeers] = useState<MeshPeer[]>([]);
  const [loopback, setLoopback] = useState(false);

  // Listen to native Nearby Connections peer updates
  useEffect(() => {
    if (!MeshNearbyModule) return;
    const emitter = new NativeEventEmitter(MeshNearbyModule);
    const sub = emitter.addListener('MeshPeersChanged', (evt: { peers?: MeshPeer[] }) => {
      setPeers(Array.isArray(evt?.peers) ? evt.peers : []);
    });
    return () => sub.remove();
  }, []);

  // Probe server reachability while Gateway or Offline P2P is active
  useEffect(() => {
    if (!gatewayEnabled && !offlineP2pEnabled) {
      setIsServerReachable(true);
      return;
    }
    let cancelled = false;
    const probe = async () => {
      const ok = await checkServerReachability(serverIp);
      if (!cancelled) setIsServerReachable(ok);
    };
    probe();
    const interval = setInterval(probe, 8000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [gatewayEnabled, offlineP2pEnabled, serverIp]);

  // Drive native Wi-Fi Direct + BLE advertising/discovery based on toggles & connectivity
  useEffect(() => {
    if (!MeshNearbyModule) return;
    const isOnlineGateway = gatewayEnabled && isServerReachable;
    const isOfflineSearching = (offlineP2pEnabled && !isServerReachable) || (gatewayEnabled && !isServerReachable && offlineP2pEnabled);

    if (!isOnlineGateway && !isOfflineSearching) {
      MeshNearbyModule.stopMeshNode?.().catch(() => {});
      return;
    }

    const endpointName = isOnlineGateway ? `GW:${username || 'Host'}` : `P2P:${username || 'Node'}`;
    const advertise = isOnlineGateway || isOfflineSearching;
    const discover = isOfflineSearching;
    MeshNearbyModule.startMeshNode?.(endpointName, advertise, discover).catch(() => {});
  }, [gatewayEnabled, offlineP2pEnabled, isServerReachable, username]);

  const toggleGateway = useCallback(async () => {
    if (!gatewayEnabled) {
      const ok = await requestMeshPermissions();
      if (!ok) return;
      setGatewayEnabled(true);
    } else {
      setGatewayEnabled(false);
    }
  }, [gatewayEnabled]);

  const toggleOfflineP2p = useCallback(async () => {
    if (!offlineP2pEnabled) {
      const ok = await requestMeshPermissions();
      if (!ok) return;
      setOfflineP2pEnabled(true);
    } else {
      setOfflineP2pEnabled(false);
    }
  }, [offlineP2pEnabled]);

  let activeMode: MeshMode = 'idle';
  let statusText = '';
  const peerSuffix = peers.length > 0 ? ` • ${peers.length} peer(s) linked` : '';

  if (gatewayEnabled && isServerReachable) {
    activeMode = 'gateway';
    statusText = `Gateway Broadcasting (${username})${peerSuffix || ' • Ready for offline nodes'}`;
  } else if (offlineP2pEnabled && !isServerReachable) {
    activeMode = 'offline_p2p';
    statusText = `Offline Mesh Active${peerSuffix || ' • Scanning Wi-Fi Direct / BLE'}`;
  } else if (offlineP2pEnabled && isServerReachable) {
    activeMode = 'offline_p2p';
    statusText = 'Offline P2P Armed • Standby (Saving Battery)';
  } else if (gatewayEnabled && !isServerReachable) {
    activeMode = 'relay_client';
    statusText = 'Gateway Paused • Waiting for GSM / Server';
  }

  const state: MeshState = { gatewayEnabled, offlineP2pEnabled, isServerReachable, activeMode, peers, statusText };
  const toggleLoopback = useCallback(async () => {
    const ok = await requestMeshPermissions();
    if (!ok) return;
    const next = !loopback;
    setLoopback(next);
    MeshNearbyModule?.startLoopbackTest?.(next).catch(() => {});
  }, [loopback]);
  return { meshState: state, toggleGateway, toggleOfflineP2p, toggleLoopback, loopback };
}