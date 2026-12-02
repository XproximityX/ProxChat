import { NativeEventEmitter, NativeModules, PermissionsAndroid, Platform } from 'react-native';
import { API_BASE_URL } from '../config/serverEndpoints';
import { AuthResult, authenticate } from '../services/account';
import { parseTier } from '../types/session';
import { ControlDecoder, ControlMessage, encodeControl } from './meshControl';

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

/** Sends a type-0x03 message to the whole mesh, in parts if it does not fit one BLE packet. */
export function sendControl(msg: ControlMessage): Promise<boolean> {
  const parts = encodeControl(msg);
  if (!MeshNearbyModule?.sendControlMessage || parts.length === 0) return Promise.resolve(false);
  return Promise.all(parts.map((p) => MeshNearbyModule.sendControlMessage(p)))
    .then(() => true)
    .catch(() => false);
}

export function subscribeControl(handler: (msg: ControlMessage, sender: string) => void): () => void {
  if (!MeshNearbyModule) return () => {};
  const decoder = new ControlDecoder();
  const sub = new NativeEventEmitter(MeshNearbyModule).addListener(
    'MeshControlMessage',
    (evt: { sender?: string; json?: string }) => {
      const msg = decoder.push(evt.sender ?? '', evt.json ?? '');
      if (msg) handler(msg, evt.sender ?? '');
    },
  );
  return () => sub.remove();
}

const AUTH_RESEND_MS = 2500;

/** Login or sign-up through any nearby device that can reach the server. */
export async function requestAuthViaGateway(
  username: string,
  password: string,
  options: { register?: boolean; timeoutMs?: number } = {},
): Promise<AuthResult> {
  if (!MeshNearbyModule?.sendControlMessage) {
    return { ok: false, status: 0, error: 'No mesh control channel available' };
  }
  return new Promise((resolve) => {
    const reqId = Math.random().toString(36).slice(2, 12);
    const msg: ControlMessage = { type: 'AUTH_REQ', ...(options.register ? { register: true } : {}), reqId, username, password };
    const done = (result: AuthResult) => {
      clearTimeout(timeout);
      clearInterval(resend);
      unsubscribe();
      resolve(result);
    };
    const unsubscribe = subscribeControl((res) => {
      if (res.type !== 'AUTH_RES' || res.reqId !== reqId) return;
      const ok = res.ok === true && typeof res.token === 'string';
      // Status 0: that gateway lost its own WAN. Another one, or the next try, may still succeed.
      if (!ok && res.status === 0) return;
      done({
        ok,
        status: typeof res.status === 'number' ? res.status : ok ? 200 : 401,
        authToken: ok ? String(res.token) : undefined,
        username: typeof res.username === 'string' ? res.username : username,
        tier: parseTier(res.tier),
        wanRemainingSec: typeof res.wanRemainingSec === 'number' ? res.wanRemainingSec : null,
        error: typeof res.error === 'string' ? res.error : undefined,
      });
    });
    const timeout = setTimeout(() => done({ ok: false, status: 0, error: 'Gateway auth timeout' }), options.timeoutMs ?? 12000);
    // Mesh control packets are not acknowledged; gateways answer a repeated reqId from memory.
    const resend = setInterval(() => sendControl(msg), AUTH_RESEND_MS);
    sendControl(msg);
  });
}

/** Answers AUTH_REQ from nearby devices without WAN. */
export function startAuthGatewayProxy(): () => void {
  const answers = new Map<string, Promise<AuthResult>>();
  return subscribeControl(async (msg) => {
    const { type, reqId, username, password } = msg;
    if (type !== 'AUTH_REQ' || typeof reqId !== 'string' || typeof username !== 'string' || typeof password !== 'string') return;
    if (!reqId || !username || !password) return;
    let answer = answers.get(reqId);
    if (!answer) {
      answer = authenticate(username, password, msg.register === true);
      answers.set(reqId, answer);
      setTimeout(() => answers.delete(reqId), 60000);
    }
    const r = await answer;
    if (r.status === 0) answers.delete(reqId);
    sendControl(
      r.ok
        ? { type: 'AUTH_RES', reqId, ok: true, token: r.authToken, username: r.username, tier: r.tier, wanRemainingSec: r.wanRemainingSec }
        : { type: 'AUTH_RES', reqId, ok: false, status: r.status, error: r.error },
    );
  });
}
