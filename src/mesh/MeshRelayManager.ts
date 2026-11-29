import { PermissionsAndroid, Platform } from 'react-native';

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
    if (
      Number(Platform.Version) >= 33 &&
      (PermissionsAndroid.PERMISSIONS as Record<string, string>).NEARBY_WIFI_DEVICES
    ) {
      permissions.push(
        (PermissionsAndroid.PERMISSIONS as Record<string, string>).NEARBY_WIFI_DEVICES,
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

export async function checkServerReachability(serverIp: string): Promise<boolean> {
  if (!serverIp) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const cleanHost = serverIp.replace(/^https?:\/\//, '').split(':')[0];
    const res = await fetch(`http://${cleanHost}:3001/rooms?t=${Date.now()}`, {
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
