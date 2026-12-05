import { useEffect, useRef, useState } from 'react';
import { NativeModules } from 'react-native';
import type { MeshPeer } from './MeshRelayManager';

const { MeshNearbyModule } = NativeModules;
const POLL_MS = 500;

export interface RelayPeer {
  id: string;
  name: string;
  role: 'gateway' | 'peer';
  channel: string;
  /** Radio hops from this phone; 1 = direct neighbour. */
  hops: number;
  /** Of the last-hop radio link. Missing when the platform never measured it. */
  rssi?: number;
  /** When its latest packet arrived (ms epoch); missing without native stats. */
  seenAt?: number;
}

/** The latest packet passed on: from a BLE peer to the mesh or up to the gateway, or from WAN down to the mesh. */
export interface RelayEvent {
  seq: number;
  sender: string;
  via: 'ble' | 'up' | 'wan';
}

export interface RelayStats {
  peers: RelayPeer[];
  /** Packets passed on since this screen opened; null when the installed build cannot count them. */
  relayed: number | null;
  event: RelayEvent | null;
}

interface NativeStats {
  relayed: number;
  lastSender: string;
  lastVia: RelayEvent['via'];
  peers: (Omit<RelayPeer, 'seenAt'> & { ageMs: number })[];
}

/** Polls the native mesh while mounted. `fallback` (the peer events) serves builds without getMeshStats. */
export function useRelayStats(fallback: readonly MeshPeer[]): RelayStats {
  const [stats, setStats] = useState<RelayStats | null>(null);
  const baseRef = useRef<number | null>(null);
  const lastRef = useRef(0);

  useEffect(() => {
    if (!MeshNearbyModule?.getMeshStats) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const s: NativeStats = await MeshNearbyModule.getMeshStats();
        if (!active) return;
        const now = Date.now();
        if (baseRef.current === null) baseRef.current = lastRef.current = s.relayed;
        const moved = s.relayed > lastRef.current;
        lastRef.current = s.relayed;
        const relayed = s.relayed - baseRef.current;
        setStats((prev) => ({
          relayed,
          peers: s.peers.map(({ ageMs, ...p }) => ({ ...p, seenAt: now - ageMs })),
          event: moved ? { seq: relayed, sender: s.lastSender, via: s.lastVia } : prev?.event ?? null,
        }));
      } catch (e) {
        console.warn(`Relay stats: ${(e as Error).message}`);
      }
      if (active) timer = setTimeout(poll, POLL_MS);
    };
    poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  return stats ?? {
    relayed: null,
    event: null,
    peers: fallback.map((p) => ({ id: p.id, name: p.name, role: p.role, channel: p.channel ?? '', hops: 1, rssi: p.rssi })),
  };
}
