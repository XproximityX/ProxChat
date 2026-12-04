import { useCallback, useEffect, useRef, useState } from 'react';
import {
  HistoryEntry,
  PinCache,
  keepEntry,
  loadHistory,
  loadPins,
  pinCacheKey,
  saveHistory,
  savePins,
  withJoin,
  withPinToggled,
} from '../services/servers';

/** Joined/pinned channels and unlocked server PINs of `user`, kept across restarts. */
export function useServerMemory(user: string) {
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const historyRef = useRef<HistoryEntry[]>([]);
  const pinsRef = useRef<PinCache>({});
  // Changes wait for the load, so that an early one cannot overwrite what is stored.
  const loaded = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    historyRef.current = [];
    setHistory([]);
    if (!user) return;
    loaded.current = Promise.all([loadHistory(user), loadPins()]).then(([entries, pins]) => {
      historyRef.current = entries;
      pinsRef.current = pins;
      setHistory(entries);
    });
  }, [user]);

  const change = useCallback((fn: (entries: HistoryEntry[]) => HistoryEntry[]) => {
    if (!user) return;
    loaded.current.then(() => {
      historyRef.current = fn(historyRef.current);
      setHistory(historyRef.current);
      saveHistory(user, historyRef.current);
    });
  }, [user]);

  /** The PIN that unlocked this room's server, or ''. */
  const pinOf = useCallback((room: string) => pinsRef.current[pinCacheKey(user, room)] ?? '', [user]);

  const setPin = useCallback((room: string, pin: string) => {
    if (!user) return;
    loaded.current.then(() => {
      const key = pinCacheKey(user, room);
      if ((pinsRef.current[key] ?? '') === pin) return;
      const { [key]: _old, ...rest } = pinsRef.current;
      pinsRef.current = pin ? { ...rest, [key]: pin } : rest;
      savePins(pinsRef.current);
    });
  }, [user]);

  const recordJoin = useCallback((room: string, pin: string) => {
    if (pin) setPin(room, pin);
    change((entries) => withJoin(entries, room, pin.length > 0));
  }, [change, setPin]);

  const togglePin = useCallback(
    (room: string, hasPin: boolean) => change((entries) => withPinToggled(entries, room, hasPin)),
    [change],
  );

  return {
    /** Filtered on every render, so that entries expire without a restart. */
    history: history.filter((e) => keepEntry(e)),
    recordJoin,
    togglePin,
    pinOf,
    setPin,
  };
}
