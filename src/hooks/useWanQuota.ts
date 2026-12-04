import { useEffect, useRef, useState } from 'react';
import * as SecureStore from 'expo-secure-store';
import { API_BASE_URL } from '../config/serverEndpoints';
import { FREE_WAN_SEC, LOCAL_TOKENS, Session, parseTier, utcDay } from '../types/session';

const STORE_KEY = 'voice_wan_quota_v1';
const SYNC_MS = 30000;
/** The app was suspended for longer than this: no audio played, so do not charge for it. */
const MAX_STEP_SEC = 30;

interface Quota {
  user: string;
  day: string;
  remaining: number;
  /** Bridged seconds the server has not been told about yet. */
  pending: number;
}

/**
 * Daily WAN allowance of a free account. It runs while a pro gateway shares WAN on our channel, however many
 * gateways there are, and all the time on a pro channel. It is kept per user and UTC day so a restart or an offline day cannot refill it.
 * The server measures `direct` (LiveKit) time by itself; only BLE-bridged time is reported through /usage.
 */
export function useWanQuota(
  session: Session | null,
  bridged: boolean,
  direct: boolean,
  /** On a pro channel: every second there is charged, also over BLE alone. */
  guest: boolean,
  onTier: (tier: 'free' | 'pro', wanRemainingSec: number | null) => void,
  onAuthExpired: () => void,
): number | null {
  const user = session?.username ?? '';
  const tier = session?.tier;
  const [remaining, setRemaining] = useState<number | null>(null);
  const live = useRef({ bridged, direct, guest, token: '', onTier, onAuthExpired });
  live.current = { bridged, direct, guest, token: session?.authToken ?? '', onTier, onAuthExpired };
  const initial = session?.wanRemainingSec ?? null;

  useEffect(() => {
    setRemaining(tier === 'free' ? initial ?? FREE_WAN_SEC : null);
    if (!user || !tier || tier === 'relay') return;
    let stopped = false;
    let syncing = false;
    let lastTick = Date.now();
    let lastSync = 0;
    let lastSave = 0;
    let fraction = 0;
    const q: Quota = { user, day: utcDay(), remaining: initial ?? FREE_WAN_SEC, pending: 0 };
    const save = () => {
      lastSave = Date.now();
      return SecureStore.setItemAsync(STORE_KEY, JSON.stringify(q)).catch(() => {});
    };

    const sync = async () => {
      const { token } = live.current;
      if (syncing || LOCAL_TOKENS.includes(token)) return;
      syncing = true;
      lastSync = Date.now();
      const sent = q.pending;
      const day = q.day;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        const res = await fetch(`${API_BASE_URL}/usage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ seconds: sent }),
          signal: controller.signal,
        });
        if (res.status === 401 && !stopped && live.current.token === token) live.current.onAuthExpired();
        if (!res.ok) return;
        const data = await res.json();
        if (stopped || q.day !== day) return;
        q.pending -= sent;
        if (typeof data.wanRemainingSec === 'number') {
          // Another phone on the same account may have used more.
          q.remaining = Math.min(q.remaining, Math.max(0, data.wanRemainingSec - q.pending));
          setRemaining(q.remaining);
        }
        if (data.tier && parseTier(data.tier) !== tier) {
          live.current.onTier(parseTier(data.tier), typeof data.wanRemainingSec === 'number' ? data.wanRemainingSec : null);
        }
        if (tier === 'free') save();
      } catch {
        // Offline: the seconds stay pending.
      } finally {
        clearTimeout(timer);
        syncing = false;
      }
    };

    const tick = () => {
      const now = Date.now();
      const step = Math.min(MAX_STEP_SEC, Math.max(0, (now - lastTick) / 1000));
      lastTick = now;
      const active = tier === 'free' && (live.current.bridged || live.current.direct || live.current.guest);
      if (tier === 'free' && q.day !== utcDay()) {
        q.day = utcDay();
        q.remaining = FREE_WAN_SEC;
        q.pending = 0;
        setRemaining(q.remaining);
        save();
      }
      if (active && q.remaining > 0) {
        fraction += step;
        const whole = Math.min(q.remaining, Math.floor(fraction));
        fraction -= Math.floor(fraction);
        q.remaining -= whole;
        if (!live.current.direct) q.pending += whole;
        setRemaining(q.remaining);
        if (q.remaining === 0 || now - lastSave > 10000) save();
      }
      if (now - lastSync > (active || q.pending > 0 ? SYNC_MS : SYNC_MS * 2)) sync();
    };

    let timer: ReturnType<typeof setInterval> | null = null;
    (async () => {
      const raw = tier === 'free' ? await SecureStore.getItemAsync(STORE_KEY).catch(() => null) : null;
      if (stopped) return;
      try {
        const old: Quota | null = raw ? JSON.parse(raw) : null;
        if (old && old.user === user && old.day === q.day) {
          q.remaining = Math.min(q.remaining, old.remaining);
          q.pending = old.pending;
          setRemaining(q.remaining);
        }
      } catch {}
      lastTick = Date.now();
      timer = setInterval(tick, 1000);
    })();
    return () => {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        if (tier === 'free') save();
      }
    };
    // `initial` is only the starting value; a token refresh must not restart the countdown.
  }, [user, tier]);

  return remaining;
}
