import { useCallback, useEffect, useState } from 'react';
import { NativeEventEmitter, NativeModules } from 'react-native';
import { checkServerReachability, MeshMode, MeshPeer, MeshState, requestMeshPermissions } from './MeshRelayManager';

const { MeshNearbyModule } = NativeModules;

export function useMeshRelay(serverIp: string, username: string, activeChannel: string = '', isMicLive: boolean = false, isListening: boolean = true) {
  const [manualOverride, setManualOverride] = useState<'auto' | 'gateway' | 'offline_p2p' | 'off'>('auto');
  const [isServerReachable, setIsServerReachable] = useState(true);
  const [peers, setPeers] = useState<MeshPeer[]>([]);
  const [loopback, setLoopback] = useState(false);

  useEffect(() => { requestMeshPermissions(); }, []);

  useEffect(() => {
    if (!MeshNearbyModule) return;
    const emitter = new NativeEventEmitter(MeshNearbyModule);
    const sub = emitter.addListener('MeshPeersChanged', (evt: { peers?: MeshPeer[] }) => {
      setPeers(Array.isArray(evt?.peers) ? evt.peers : []);
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const probe = async () => {
      const ok = await checkServerReachability(serverIp);
      if (!cancelled) setIsServerReachable(ok);
    };
    probe();
    const interval = setInterval(probe, 4000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [serverIp]);

  const gatewayEnabled = manualOverride === 'gateway' || (manualOverride === 'auto' && isServerReachable);
  const offlineP2pEnabled = manualOverride === 'offline_p2p' || (manualOverride === 'auto' && !isServerReachable);

  useEffect(() => {
    if (!MeshNearbyModule) return;
    if (manualOverride === 'off') { setPeers([]); MeshNearbyModule.stopMeshNode?.().catch(() => {}); return; }
    const endpointName = (gatewayEnabled && isServerReachable) ? `GW:${username || 'Host'}` : `P2P:${username || 'Node'}`;
    MeshNearbyModule.startMeshNode?.(endpointName, true, true).catch(() => {});
  }, [manualOverride, gatewayEnabled, offlineP2pEnabled, isServerReachable, username]);

  useEffect(() => {
    if (!MeshNearbyModule) return;
    MeshNearbyModule.setActiveMeshChannel?.(activeChannel, isMicLive && isListening).catch(() => {});
  }, [activeChannel, isMicLive, isListening]);

  const toggleGateway = useCallback(async () => {
    if (!(await requestMeshPermissions())) return;
    setManualOverride((prev) => (prev === 'gateway' ? 'auto' : 'gateway'));
  }, []);

  const toggleOfflineP2p = useCallback(async () => {
    if (!(await requestMeshPermissions())) return;
    setManualOverride((prev) => (prev === 'offline_p2p' ? 'auto' : 'offline_p2p'));
  }, []);

  let activeMode: MeshMode = 'idle';
  let statusText = '';
  const tag = manualOverride === 'auto' ? 'Auto' : 'Manual';
  const suffix = peers.length > 0 ? ` • ${peers.length} hop-peer(s)` : '';
  if (manualOverride === 'off') { statusText = 'BLE Mesh Off'; }
  else if (gatewayEnabled && isServerReachable) { activeMode = 'gateway'; statusText = `BLE Gateway [${tag}] (${username})${suffix || ' • Ready to bridge'}`; }
  else if (offlineP2pEnabled) { activeMode = 'offline_p2p'; statusText = `BLE Multi-Hop P2P [${tag}]${suffix || ' • Scanning BLE'}`; }
  else { activeMode = 'relay_client'; statusText = 'Gateway Waiting • BLE Mesh Active'; }

  const toggleLoopback = useCallback(async () => {
    if (!(await requestMeshPermissions())) return;
    const next = !loopback;
    setLoopback(next);
    MeshNearbyModule?.startLoopbackTest?.(next).catch(() => {});
  }, [loopback]);

  return { meshState: { gatewayEnabled, offlineP2pEnabled, isServerReachable, activeMode, peers, statusText } as MeshState, toggleGateway, toggleOfflineP2p, toggleLoopback, loopback };
}