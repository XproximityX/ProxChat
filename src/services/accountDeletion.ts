/** In-app account deletion: the server erases the account, then this phone forgets it. */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { API_BASE_URL } from '../config/serverEndpoints';
import { QUOTA_STORE_KEY } from '../hooks/useWanQuota';
import { DEVICE_KEY, forgetAccount } from './account';
import { PINS_KEY } from './servers';

const TIMEOUT_MS = 15000;

export interface DeletionResult {
  deleted: boolean;
  /** HTTP status, or 0 when no answer came. */
  status: number;
  error: string;
}

export async function requestAccountDeletion(authToken: string): Promise<DeletionResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE_URL}/account`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authToken}` },
      signal: controller.signal,
    });
    // An older server answers an unknown route with HTML.
    const data = await res.json().catch(() => ({}));
    const deleted = res.ok && data.deleted === true;
    return {
      deleted,
      status: res.status,
      error: deleted ? '' : String(data.error ?? 'The server could not delete the account. Try again later.'),
    };
  } catch {
    return { deleted: false, status: 0, error: 'Could not confirm the deletion. Check your connection and try again.' };
  } finally {
    clearTimeout(timer);
  }
}

export const forgetQuota = () => SecureStore.deleteItemAsync(QUOTA_STORE_KEY).catch(() => {});

/**
 * Credentials, lease, device id, server PINs, quota, history and caches. The signed revocation list stays: it is
 * public data, and removing it would let a revoked offline key work again.
 */
export async function eraseLocalData() {
  await forgetAccount();
  await Promise.all([DEVICE_KEY, PINS_KEY].map((key) => SecureStore.deleteItemAsync(key).catch(() => {})));
  await forgetQuota();
  await AsyncStorage.clear().catch((err: Error) => console.warn(`Erase: ${err.message}`));
}
