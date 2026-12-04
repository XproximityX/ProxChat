import { useCallback, useEffect, useState } from 'react';
import { NativeModules } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

const STORE_KEY = 'voice_mic_trim_db_v1';
export const MIC_TRIM_LIMIT_DB = 8;

/** Persisted offset on the automatic mic gate threshold: positive is more sensitive, 0 is fully automatic. */
export function useMicTrim() {
  const [trimDb, setTrimDb] = useState(0);
  const apply = useCallback((db: number) => {
    setTrimDb(db);
    NativeModules.MeshNearbyModule?.setMicSensitivityTrim?.(db);
  }, []);

  useEffect(() => {
    AsyncStorage.getItem(STORE_KEY).then((raw) => {
      const db = Number(raw);
      if (raw && Number.isFinite(db) && Math.abs(db) <= MIC_TRIM_LIMIT_DB) apply(db);
    }).catch(() => {});
  }, [apply]);

  const change = useCallback((db: number) => {
    apply(db);
    AsyncStorage.setItem(STORE_KEY, String(db)).catch(() => {});
  }, [apply]);

  return [trimDb, change] as const;
}
