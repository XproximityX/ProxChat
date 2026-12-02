import { API_BASE_URL } from '../config/serverEndpoints';
import { parseTier } from '../types/session';

export interface AuthResult {
  ok: boolean;
  /** HTTP status, or 0 when the server could not be reached. */
  status: number;
  authToken?: string;
  username?: string;
  tier?: 'free' | 'pro';
  wanRemainingSec?: number | null;
  error?: string;
}

async function postAuth(path: string, username: string, password: string, timeoutMs: number): Promise<AuthResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      signal: controller.signal,
    });
    const data = await res.json();
    if (!res.ok || !data.authToken) {
      return { ok: false, status: res.status, error: data.error || 'Credentials rejected by server' };
    }
    return {
      ok: true,
      status: res.status,
      authToken: data.authToken,
      username: data.username || username,
      tier: parseTier(data.tier),
      wanRemainingSec: typeof data.wanRemainingSec === 'number' ? data.wanRemainingSec : null,
    };
  } catch {
    return { ok: false, status: 0, error: 'Server unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Login or sign-up. "Already taken" falls back to a login: after a lost reply, or when two gateways proxied the
 * same sign-up, the account is ours and the password proves it.
 */
export async function authenticate(
  username: string,
  password: string,
  register = false,
  timeoutMs = 6000,
): Promise<AuthResult> {
  const result = await postAuth(register ? '/register' : '/login', username, password, timeoutMs);
  if (register && result.status === 409) {
    const login = await postAuth('/login', username, password, timeoutMs);
    if (login.ok) return login;
  }
  return result;
}
