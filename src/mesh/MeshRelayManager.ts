import { NativeEventEmitter, NativeModules, PermissionsAndroid, Platform } from 'react-native';
import { API_BASE_URL } from '../config/serverEndpoints';

const { MeshNearbyModule } = NativeModules;

export type MeshMode = 'idle' | 'gateway' | 'relay_client' | 'offline_p2p';

export interface MeshPeer {
  id: string;
  name: string;
  role: 'gateway' | 'peer';
  channel?: string;
  rssi?: number;
}

export interface MeshState {
  manualOverride: 'auto' | 'gateway' | 'offline_p2p' | 'off';
  statusVisible: boolean;
  gatewayEnabled: boolean;
  offlineP2pEnabled: boolean;
  isServerReachable: boolean;
  activeMode: MeshMode;
  peers: MeshPeer[];
  statusText: string;
}

export async function requestMeshPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  try {
    const permissions: string[] = [
      PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
      PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
    ];
    if (Number(Platform.Version) >= 31) {
      permissions.push(
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE,
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
      );
    }
    const granted = await PermissionsAndroid.requestMultiple(
      permissions as Parameters<typeof PermissionsAndroid.requestMultiple>[0],
    );
    return Object.values(granted).every(
      (res) =>
        res === PermissionsAndroid.RESULTS.GRANTED ||
        res === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN,
    );
  } catch {
    return false;
  }
}

export async function checkServerReachability(_serverIp: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(`${API_BASE_URL}/rooms?t=${Date.now()}`, {
      method: 'GET',
      signal: controller.signal,
    });
    clearTimeout(timer);
    return res.ok || res.status < 500;
  } catch {
    clearTimeout(timer);
    return false;
  }
}

export async function requestAuthViaGateway(
  username: string,
  password: string,
  timeoutMs = 8000,
): Promise<{ ok: boolean; token?: string; username?: string; error?: string }> {
  return new Promise((resolve) => {
    if (!MeshNearbyModule?.sendControlMessage) {
      resolve({ ok: false, error: 'No mesh control channel available' });
      return;
    }
    const reqId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    let settled = false;
    let sub: ReturnType<InstanceType<typeof NativeEventEmitter>['addListener']> | null = null;

    const done = (result: { ok: boolean; token?: string; username?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sub?.remove();
      resolve(result);
    };

    const timer = setTimeout(() => done({ ok: false, error: 'Gateway auth timeout' }), timeoutMs);

    const emitter = new NativeEventEmitter(MeshNearbyModule);
    sub = emitter.addListener('MeshControlMessage', (evt: { json?: string }) => {
      try {
        const msg = JSON.parse(evt.json ?? '{}');
        if (msg.type === 'AUTH_RES' && msg.reqId === reqId) {
          done({ ok: msg.ok === true, token: msg.token, username: msg.username, error: msg.error });
        }
      } catch {}
    });

    MeshNearbyModule.sendControlMessage(
      JSON.stringify({ type: 'AUTH_REQ', reqId, username, password }),
    ).catch(() => done({ ok: false, error: 'Failed to send auth request over mesh' }));
  });
}

export function startAuthGatewayProxy(): () => void {
  if (!MeshNearbyModule?.sendControlMessage) return () => {};
  const emitter = new NativeEventEmitter(MeshNearbyModule);
  const sub = emitter.addListener('MeshControlMessage', async (evt: { json?: string }) => {
    let reqId = '';
    try {
      const msg = JSON.parse(evt.json ?? '{}');
      if (msg.type !== 'AUTH_REQ' || !msg.reqId || !msg.username || !msg.password) return;
      reqId = msg.reqId;
      const { username, password } = msg;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        const res = await fetch(`${API_BASE_URL}/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
          signal: controller.signal,
        });
        clearTimeout(timer);
        const data = await res.json();
        const response = res.ok && data.authToken
          ? { type: 'AUTH_RES', reqId, ok: true, token: data.authToken, username: data.username || username }
          : { type: 'AUTH_RES', reqId, ok: false, error: data.error || 'Invalid credentials' };
        await MeshNearbyModule.sendControlMessage(JSON.stringify(response)).catch(() => {});
      } catch {
        clearTimeout(timer);
        await MeshNearbyModule.sendControlMessage(
          JSON.stringify({ type: 'AUTH_RES', reqId, ok: false, error: 'Gateway auth failed' }),
        ).catch(() => {});
      }
    } catch {}
  });
  return () => sub.remove();
}
