import { useCallback, useEffect, useRef, useState } from 'react';
import { NativeEventEmitter, NativeModules } from 'react-native';
import { Room, RoomEvent } from 'livekit-client';
import { API_BASE_URL, LIVEKIT_WS_URL } from '../config/serverEndpoints';
import { sendControl, subscribeControl } from './MeshRelayManager';
import { meshLogger } from './meshDebugLogger';
import {
  applyRevocationList,
  currentList,
  enforceRevocations,
  flushAcks,
  pendingAcks,
  relayAck,
  revocationVersion,
} from '../services/revocation';
import { BridgeConfig, BridgeDeps, BridgeState, ProxyError, ProxyHandlers, WanBridge } from './WanBridge';

const { MeshNearbyModule } = NativeModules;

/** A LiveKit connection with no audio in either direction: only data packets pass through it. */
async function openProxy(token: string, channel: string, pin: string, on: ProxyHandlers) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  let data: { token?: string; username?: string; error?: string };
  try {
    const res = await fetch(`${API_BASE_URL}/proxy-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ t2AuthToken: token, roomName: channel, pin }),
      signal: controller.signal,
    });
    data = await res.json();
    if (!res.ok || !data.token) throw new ProxyError(res.status, data.error || 'Proxy refused');
  } finally {
    clearTimeout(timer);
  }
  const room = new Room();
  room
    .on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => on.onData(payload, topic))
    .on(RoomEvent.Disconnected, on.onClosed);
  try {
    await room.connect(LIVEKIT_WS_URL, data.token, { autoSubscribe: false });
  } catch (err) {
    room.disconnect().catch(() => {});
    throw err;
  }
  return { room, username: data.username ?? '' };
}

type HookDeps = Pick<BridgeDeps, 'getRoom' | 'getPin' | 'onProxyAuthNeeded' | 'onMeshSpeaker' | 'connectDirect' | 'onDuplicateAccount'>;

export function useWanBridge(config: BridgeConfig, hookDeps: HookDeps) {
  const [state, setState] = useState<BridgeState>({ proBridgeHere: false, carrier: null, carrying: [], nearby: [] });
  const depsRef = useRef(hookDeps);
  depsRef.current = hookDeps;
  const bridgeRef = useRef<WanBridge | null>(null);
  if (!bridgeRef.current) {
    bridgeRef.current = new WanBridge({
      native: {
        setWanBridge: (local, mesh, muteWan, noWan, flood) => {
          MeshNearbyModule?.setWanBridge?.(local, mesh, muteWan, noWan, flood).catch((e: Error) =>
            meshLogger.err('WanBridge', `setWanBridge err: ${e.message}`),
          );
        },
        injectWanVoice: (data, channel, play, flood) => MeshNearbyModule?.injectWanVoice?.(data, channel, play, flood),
        setMeshPins: (entries) => {
          MeshNearbyModule?.setMeshPins?.(entries).catch((e: Error) =>
            meshLogger.err('WanBridge', `setMeshPins err: ${e.message}`),
          );
        },
      },
      connectDirect: (channel) => depsRef.current.connectDirect?.(channel),
      send: (msg) => { sendControl(msg); },
      getRoom: (name) => depsRef.current.getRoom(name),
      getPin: (name) => depsRef.current.getPin(name),
      openProxy,
      onProxyAuthNeeded: () => depsRef.current.onProxyAuthNeeded(),
      onMeshSpeaker: (channel, username) => depsRef.current.onMeshSpeaker(channel, username),
      onDuplicateAccount: () => depsRef.current.onDuplicateAccount?.(),
      onState: setState,
      revocations: {
        version: revocationVersion,
        list: currentList,
        receive: (list) => { applyRevocationList(list); },
        pendingAcks,
        relayAck: (ack) => { relayAck(ack); },
      },
      log: (msg) => meshLogger.info('WanBridge', msg),
    });
  }
  const bridge = bridgeRef.current;

  useEffect(() => { bridge.configure(config); });

  useEffect(() => {
    const timer = setInterval(() => bridge.tick(), 1000);
    const unsubscribe = subscribeControl((msg, sender) => bridge.onControl(msg, sender));
    enforceRevocations(); // also loads the cached list
    const acks = setInterval(() => { flushAcks(); }, 30000);
    const tap = MeshNearbyModule
      ? new NativeEventEmitter(MeshNearbyModule).addListener(
          'MeshVoiceTap',
          (evt: { kind?: string; channel?: string; sender?: string; data?: string }) =>
            bridge.onTap({ kind: evt.kind ?? '', channel: evt.channel ?? '', sender: evt.sender ?? '', data: evt.data ?? '' }),
        )
      : null;
    return () => {
      clearInterval(timer);
      clearInterval(acks);
      unsubscribe();
      tap?.remove();
      bridge.dispose();
    };
  }, [bridge]);

  const onRoomData = useCallback(
    (channel: string, payload: Uint8Array, topic?: string, identity?: string) =>
      bridge.onRoomData(channel, payload, topic, identity),
    [bridge],
  );
  const freeDevicesOn = useCallback((channel: string) => bridge.freeDevicesOn(channel), [bridge]);

  return { ...state, onRoomData, freeDevicesOn };
}
