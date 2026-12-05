/** Friends, party, blocking and channel invites: the /social/* routes of ProxNode-Server. */
import { API_BASE_URL } from '../config/serverEndpoints';

export interface SocialAccount {
  accountId: string;
  callsign: string;
}

export interface SocialProfile extends SocialAccount {
  tier: string;
  online: boolean;
}

export interface ChannelInvite {
  id: string;
  fromAccountId: string;
  fromCallsign: string;
  channelName: string;
  expiresAt: number;
}

export interface PartyInvite {
  partyId: string;
  leaderId: string;
  members: SocialProfile[];
}

export interface SocialState {
  friends: SocialProfile[];
  party: {
    current: {
      partyId: string;
      leaderId: string;
      members: SocialProfile[];
      pendingInvites: SocialAccount[];
    } | null;
    incomingInvites: PartyInvite[];
  };
  blocked: SocialAccount[];
  channelInvites: ChannelInvite[];
}

/** Channel invite target meaning everyone else in the caller's party. */
export const PARTY_TARGET = 'party';

const TIMEOUT_MS = 6000;

export class SocialError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function socialRequest<T>(authToken: string, path: string, body?: object): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  let data: T & { error?: string };
  try {
    res = await fetch(`${API_BASE_URL}/social/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        Authorization: `Bearer ${authToken}`,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    data = await res.json();
  } catch {
    throw new SocialError(0, 'No connection to the server.');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new SocialError(res.status, data.error || 'The server refused the request.');
  return data;
}
