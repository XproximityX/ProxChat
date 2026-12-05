import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { SocialError, SocialState, socialRequest } from '../services/social';
import { LOCAL_TOKENS } from '../types/session';

const POLL_MS = 5000;

export type SocialWrite =
  | 'friends/add'
  | 'friends/remove'
  | 'block'
  | 'unblock'
  | 'party/invite'
  | 'party/accept'
  | 'party/leave'
  | 'channel-invite/dismiss';

/** Social state of the signed-in account: polled while the app is in front, and again when it returns there. */
export function useSocial(accountId: string, authToken: string, onAuthExpired: () => void) {
  const online = accountId !== '' && !LOCAL_TOKENS.includes(authToken);
  const [state, setState] = useState<SocialState | null>(null);
  /** Party invites hidden on this phone: the server has no way to decline one. */
  const [ignoredParties, setIgnoredParties] = useState<string[]>([]);
  /** Bumped by every request: only the answer to the latest one is shown. */
  const sequence = useRef(0);
  const writing = useRef(0);
  const expiredRef = useRef(onAuthExpired);
  expiredRef.current = onAuthExpired;

  useEffect(() => {
    sequence.current++;
    setState(null);
    setIgnoredParties([]);
  }, [accountId]);

  const guard = useCallback(async <T,>(request: () => Promise<T>): Promise<T> => {
    if (!online) throw new SocialError(0, 'No connection to the server.');
    try {
      return await request();
    } catch (err) {
      if (err instanceof SocialError && err.status === 401) expiredRef.current();
      throw err;
    }
  }, [online]);

  /** Fetches or changes the state; both are answered with all of it. */
  const send = useCallback(async (path: string, body?: object) => {
    const id = ++sequence.current;
    const next = await guard(() => socialRequest<SocialState>(authToken, path, body));
    if (id === sequence.current) setState((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, [authToken, guard]);

  const refresh = useCallback(async () => {
    // A poll sent during a write could answer with the state from before it.
    if (!online || writing.current > 0) return;
    // The next poll tries again.
    await send('state').catch(() => {});
  }, [online, send]);

  useEffect(() => {
    if (!online) return;
    refresh();
    const timer = setInterval(() => { if (AppState.currentState === 'active') refresh(); }, POLL_MS);
    const sub = AppState.addEventListener('change', (next) => { if (next === 'active') refresh(); });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [online, refresh]);

  /** Throws SocialError with the server's reason. */
  const write = useCallback(async (path: SocialWrite, body: object = {}) => {
    writing.current++;
    try {
      await send(path, body);
    } finally {
      writing.current--;
    }
  }, [send]);

  /** Resolves to the number of accounts invited. */
  const inviteToChannel = useCallback(async (target: string, channelName: string) => {
    const { invited } = await guard(() =>
      socialRequest<{ invited: string[] }>(authToken, 'channel-invite', { target, channelName }));
    return invited.length;
  }, [authToken, guard]);

  const ignoreParty = useCallback((partyId: string) => setIgnoredParties((prev) => [...prev, partyId]), []);

  return {
    online,
    friends: state?.friends ?? [],
    party: state?.party.current ?? null,
    partyInvites: (state?.party.incomingInvites ?? []).filter((i) => !ignoredParties.includes(i.partyId)),
    blocked: state?.blocked ?? [],
    channelInvites: (state?.channelInvites ?? []).filter((i) => i.expiresAt > Date.now()),
    refresh,
    write,
    inviteToChannel,
    ignoreParty,
  };
}

export type Social = ReturnType<typeof useSocial>;
