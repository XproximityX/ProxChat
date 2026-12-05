import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, SafeAreaView, ScrollView, StatusBar, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  CATEGORIES,
  Category,
  HistoryEntry,
  MAIN,
  MAX_SERVERS_PER_USER,
  MAX_FOLDERS_PER_SERVER,
  MAX_FOLDER_DEPTH,
  MAX_FOLDER_NAME,
  MAX_SERVER_NAME,
  MAX_SUBCHANNELS_PER_HUB,
  MAX_SUBCHANNELS_PER_SERVER,
  REGIONS,
  Region,
  Visibility,
  VoiceServer,
  createServer,
  createFolder,
  createSubChannel,
  lookupServer,
  roomLabel,
  serverKeyOf,
  serverNameOf,
  subNameOf,
} from '../services/servers';
import { LOCAL_TOKENS, Tier, isLocalChannel } from '../types/session';
import { utf8Length } from '../utils/identity';
import { matchesWire } from '../utils/participants';
import type { MeshPeer } from '../mesh/MeshRelayManager';
import { RadarRoom, RelayNodeScreen } from '../screens/RelayNodeScreen';
import { localRegion } from '../utils/region';
import { colors, hairline, radius, size, space, tabular } from '../theme/tokens';
import { AccountModal } from '../screens/AccountModal';
import { FolderBadge, SpeakerIcon, speakerState } from './TreeIcons';
import { UpgradeBanner } from './UpgradeBanner';

/** 'locked': a PIN is needed (or the one given was wrong). */
export type BrowserJoinResult = 'joined' | 'locked' | 'failed';

export interface NearbyRoom {
  name: string;
  hasPin: boolean;
  count: number;
}

interface Props {
  visible: boolean;
  onClose: () => void;
  tier: Tier;
  authToken: string;
  servers: VoiceServer[];
  /** Names of this account's own servers, listed or not; empty until the server has said. */
  ownedServers: string[];
  /** Those servers with all their sub-channels; empty if the server does not send them. */
  myServers: VoiceServer[];
  participantsOf: (room: string) => string[];
  /** Someone is transmitting in the room right now. */
  isTalking: (room: string) => boolean;
  /** For the account sheet that Upgrade to Pro opens here; resolves with what went wrong, or ''. */
  onDeleteAccount: () => Promise<string>;
  /** False while the tree shown is a cached one. */
  online: boolean;
  history: HistoryEntry[];
  nearby: NearbyRoom[];
  /** Alpha and Bravo: BLE mesh only. */
  localRooms: NearbyRoom[];
  wanRemainingSec: number | null;
  joinedRooms: string[];
  focusedRoom: string;
  onFocus: (room: string) => void;
  onLeave: (room: string) => void;
  countOf: (room: string, serverCount: number) => number;
  cachedPin: (room: string) => string;
  onJoin: (room: string, pin: string, hasPin: boolean) => Promise<BrowserJoinResult>;
  onTogglePin: (room: string, hasPin: boolean) => void;
  onPinUnlocked: (room: string, pin: string) => void;
  /** Resolves once the tree has been fetched again. */
  onRefresh: () => Promise<void>;
  /** For the Mesh Radar. */
  callsign: string;
  deviceTag?: string;
  meshPeers: readonly MeshPeer[];
  meshOn: boolean;
  serverReachable: boolean;
  carrying: string[];
  /** Every channel the server last listed. */
  listedRooms: readonly { name: string; hasPin: boolean }[];
}

const lower = (s: string) => s.toLowerCase();
const RESERVED = 'Alpha and Bravo are local Bluetooth channels: choose another name.';
const isReserved = (name: string) => isLocalChannel(name.replace(/ {2,}/g, ' '));
/** True if `path` is `prefix` or lies below it. */
const startsWith = (path: string[], prefix: string[]) =>
  path.length >= prefix.length && prefix.every((p, i) => p.toLowerCase() === path[i].toLowerCase());
const samePath = (a: string[], b: string[]) => a.length === b.length && startsWith(a, b);
const validFolderName = (name: string) => name.trim().length >= 2 && !isReserved(name) && !/^#|[/:|·]/.test(name.trim());
const FOLDER_RULE = 'Sub-category names need 2-24 characters without / : | ·, and cannot be Alpha or Bravo.';

function ago(at: number) {
  if (!at) return 'not joined yet';
  const minutes = Math.floor((Date.now() - at) / 60000);
  if (minutes < 1) return 'just now';
  return minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
}

const Button: React.FC<{ label: string; onPress: () => void; primary?: boolean; disabled?: boolean; grow?: boolean }> = ({ label, onPress, primary, disabled, grow }) => (
  <TouchableOpacity disabled={disabled} onPress={onPress} style={[styles.button, primary && styles.buttonPrimary, grow && { flex: 1 }, disabled && styles.buttonDisabled]}>
    <Text style={[styles.buttonText, disabled && { color: colors.textDim }]}>{label}</Text>
  </TouchableOpacity>
);

/** The compact create button of a server, category or sub-category row. */
const Plus: React.FC<{ onPress: () => void; disabled?: boolean; accessibilityLabel: string }> = ({ onPress, disabled, accessibilityLabel }) => (
  <TouchableOpacity disabled={disabled} onPress={onPress} hitSlop={8} style={[styles.plus, disabled && { opacity: 0.35 }]} accessibilityRole="button" accessibilityLabel={accessibilityLabel}>
    <Text style={styles.plusText}>+</Text>
  </TouchableOpacity>
);

/** A choice in the inline menu that + opens, and the Leave button. */
const Pill: React.FC<{ label: string; onPress: () => void; disabled?: boolean; accessibilityLabel: string }> = ({ label, onPress, disabled, accessibilityLabel }) => (
  <TouchableOpacity disabled={disabled} onPress={onPress} hitSlop={4} style={[styles.pill, disabled && { opacity: 0.4 }]} accessibilityLabel={accessibilityLabel}>
    <Text style={styles.pillText}>{label}</Text>
  </TouchableOpacity>
);

/** Children of a tree row, indented along a guide line. */
const Branch: React.FC<{ children: React.ReactNode }> = ({ children }) => <View style={styles.branch}>{children}</View>;

const Field: React.FC<React.ComponentProps<typeof TextInput>> = (props) => (
  <TextInput placeholderTextColor={colors.textDim} autoCorrect={false} {...props} style={[styles.input, props.style]} />
);

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <View>
    <Text style={styles.sectionTitle}>{title}</Text>
    {children}
  </View>
);

export const ServerBrowser: React.FC<Props> = (props) => {
  const { visible, tier, authToken, servers, joinedRooms, countOf, cachedPin, participantsOf } = props;
  const isPro = tier === 'pro';
  const owned = props.ownedServers.length;
  const atServerLimit = Math.max(owned, props.myServers.length) >= MAX_SERVERS_PER_USER;
  const [query, setQuery] = useState('');
  const [openRegions, setOpenRegions] = useState<Record<string, boolean>>({});
  const [homeRegion] = useState(localRegion);
  const [openServers, setOpenServers] = useState<Record<string, boolean>>({});
  const [found, setFound] = useState<VoiceServer | null>(null);
  /** Channel waiting for its PIN; `at` is the row the field appears under. */
  const [pinFor, setPinFor] = useState<{ room: string; at: string } | null>(null);
  const [pin, setPin] = useState('');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newRegion, setNewRegion] = useState<Region>(homeRegion);
  const [newCategory, setNewCategory] = useState<Category>('Public');
  const [newVisibility, setNewVisibility] = useState<Visibility>('listed');
  /** Recent servers are open unless closed here. */
  const [closedRecent, setClosedRecent] = useState<Record<string, boolean>>({});
  const [newPin, setNewPin] = useState('');
  /** The row whose + choice is open. */
  const [menu, setMenu] = useState<string | null>(null);
  /** The open "New Sub-Category" or "New Voice Channel" form: in which server row, and under which sub-category. */
  const [adding, setAdding] = useState<{ kind: 'folder' | 'channel'; at: string; path: string[] } | null>(null);
  const [addName, setAddName] = useState('');
  const [addPin, setAddPin] = useState('');
  /** Sub-categories are open unless closed here. */
  const [closedFolders, setClosedFolders] = useState<Record<string, boolean>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  /** Shown from inside this modal: iOS cannot present a second sibling modal over it. */
  const [showAccount, setShowAccount] = useState(false);
  const [showRadar, setShowRadar] = useState(false);
  /** The account sheet was opened by a Pro feature. */
  const [wantsUpgrade, setWantsUpgrade] = useState(false);

  useEffect(() => {
    if (visible) return;
    setShowAccount(false);
    setShowRadar(false);
    setQuery('');
    setFound(null);
    setPinFor(null);
    setCreating(false);
    setAdding(null);
    setMenu(null);
    setMessage('');
  }, [visible]);

  const joined = new Set(joinedRooms.map(lower));

  const join = async (room: string, hasPin: boolean, at: string, typed?: string) => {
    // Already in it: focus, never rejoin.
    if (joined.has(lower(room))) return props.onFocus(room);
    if (busy) return;
    const usePin = typed ?? cachedPin(room);
    const askPin = () => {
      setPinFor({ room, at });
      setPin('');
    };
    if (hasPin && !usePin) return askPin();
    setBusy(true);
    try {
      const result = await props.onJoin(room, usePin, hasPin);
      if (result === 'locked') askPin();
      else if (result === 'joined') setPinFor(null);
    } finally {
      setBusy(false);
    }
  };

  /** Runs a request that needs a live server session, showing what went wrong. */
  const request = async (work: () => Promise<void>) => {
    if (busy) return;
    setMessage('');
    if (LOCAL_TOKENS.includes(authToken)) return setMessage('No connection to the server.');
    setBusy(true);
    try {
      await work();
    } catch (err) {
      setMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const openCreate = (at?: { region: Region; category: Category }) => {
    setNewName('');
    setNewRegion(at?.region ?? homeRegion);
    setNewCategory(at?.category ?? 'Public');
    setNewVisibility('listed');
    setNewPin('');
    setAdding(null);
    setMessage('');
    setCreating(true);
  };

  const closeCreate = () => {
    setCreating(false);
    setMessage('');
  };

  const nodeKey = (region: Region, category?: Category) => `${region}/${category ?? ''}`.toLowerCase();

  const submitServer = () => request(async () => {
    const server = await createServer(authToken, { name: newName, region: newRegion, category: newCategory, visibility: newVisibility, pin: newPin });
    const room = server.name;
    if (newPin) props.onPinUnlocked(room, newPin);
    setCreating(false);
    setOpenServers((o) => ({ ...o, [server.id]: true }));
    setOpenRegions((o) => ({ ...o, [nodeKey(server.region)]: true, [nodeKey(server.region, server.category)]: true }));
    await props.onRefresh();
    await props.onJoin(room, newPin, server.hasPin);
  });

  const submitAdd = (server: VoiceServer) => request(async () => {
    if (!adding) return;
    const serverPin = server.hasPin ? cachedPin(server.name) || addPin.trim() : '';
    const updated = adding.kind === 'folder'
      ? await createFolder(authToken, server.id, addName.trim(), adding.path, serverPin)
      : await createSubChannel(authToken, server.id, addName.trim(), adding.path, serverPin);
    if (serverPin) props.onPinUnlocked(server.name, serverPin);
    setAdding(null);
    setFound((f) => (f?.id === updated.id ? updated : f));
    await props.onRefresh();
    if (adding.kind === 'folder') return;
    const added = updated.subChannels[updated.subChannels.length - 1];
    await props.onJoin(added.roomKey, serverPin, updated.hasPin);
  });

  const search = () => request(async () => {
    setFound(null);
    const server = await lookupServer(authToken, query);
    setOpenServers((o) => ({ ...o, [server.id]: true }));
    setFound(server);
  });

  const pinRow = (at: string) =>
    pinFor?.at === at && !joined.has(lower(pinFor.room)) ? (
      <View style={styles.formCard}>
        <Text style={styles.formTitle}>PIN for {roomLabel(pinFor.room)}</Text>
        <View style={styles.formRow}>
          <Field style={{ flex: 1 }} placeholder="PIN (4)" keyboardType="number-pad" secureTextEntry value={pin} onChangeText={setPin} />
          <Button label="Join" primary disabled={!pin.trim() || busy} onPress={() => join(pinFor.room, true, at, pin.trim())} />
          <Button label="Cancel" onPress={() => setPinFor(null)} />
        </View>
      </View>
    ) : null;

  const star = (room: string, hasPin: boolean) => {
    const on = props.history.some((e) => e.pinned && lower(e.room) === lower(room));
    return (
      <TouchableOpacity onPress={() => props.onTogglePin(room, hasPin)} style={styles.star} accessibilityLabel={on ? `Unpin ${room}` : `Pin ${room}`}>
        <Text style={{ color: on ? colors.warnText : colors.textDim, fontSize: 17 }}>{on ? '★' : '☆'}</Text>
      </TouchableOpacity>
    );
  };

  /** JOINED badge and Leave pill of a channel we are in; the badge is blue on the focused one. */
  const joinedControls = (room: string) => (
    <>
      <Text style={[styles.joinedTag, lower(room) === lower(props.focusedRoom) && styles.focusedTag]}>JOINED</Text>
      <TouchableOpacity onPress={() => props.onLeave(room)} hitSlop={4} style={[styles.pill, styles.leavePill]} accessibilityLabel={`Leave ${roomLabel(room)}`}>
        <Text style={styles.leaveText}>Leave</Text>
      </TouchableOpacity>
    </>
  );

  /** Right-aligned count of an occupied channel, in the colour of its speaker. */
  const userCount = (users: number, talking: boolean) =>
    users > 0 ? (
      <Text style={[styles.count, { color: talking ? colors.success : colors.warn }]} accessibilityLabel={`${users} online`}>{users}</Text>
    ) : null;

  /** A voice channel line, one tap to join (or focus), with the callsigns of who is inside underneath. */
  const channelRow = (
    { room, label, hasPin, at, count, detail, extra }:
    { room: string; label: string; hasPin: boolean; at: string; count: number; detail?: string; extra?: React.ReactNode },
  ) => {
    const isJoined = joined.has(lower(room));
    const names = participantsOf(room);
    const online = Math.max(count, names.length);
    const talking = props.isTalking(room);
    return (
      <View key={at}>
        <View style={[styles.node, styles.voiceRow, isJoined && styles.nodeJoined]}>
          <TouchableOpacity onPress={() => join(room, hasPin, at)} style={styles.nodeMain}>
            <View style={styles.nodeLine}>
              <SpeakerIcon state={speakerState(talking, online)} />
              <Text numberOfLines={1} style={[styles.channelName, isJoined && styles.joinedText]}>{label}</Text>
              {hasPin && <Text style={styles.lock}>🔒</Text>}
              {detail !== undefined && <Text numberOfLines={1} style={styles.detail}>{detail}</Text>}
            </View>
            {names.map((n) => <Text key={n} numberOfLines={1} style={styles.people}>● {n}</Text>)}
          </TouchableOpacity>
          {isJoined && joinedControls(room)}
          {userCount(online, talking)}
          {extra ?? <View style={styles.star} />}
        </View>
        {pinRow(at)}
      </View>
    );
  };

  const usersIn = (room: string, serverCount: number) => Math.max(countOf(room, serverCount), participantsOf(room).length);
  const serverUsers = (s: VoiceServer) => s.subChannels.reduce((sum, c) => sum + usersIn(c.roomKey, c.activeCount), 0);

  /** The expandable line of a server; its channels go underneath. */
  const serverLine = (name: string, open: boolean, onPress: () => void, detail: string, hasPin: boolean, extra?: React.ReactNode) => (
    <View style={styles.node}>
      <TouchableOpacity onPress={onPress} style={styles.nodeMain} accessibilityState={{ expanded: open }}>
        <View style={styles.nodeLine}>
          <FolderBadge open={open} />
          <Text numberOfLines={1} style={styles.serverName}>{name}</Text>
          {hasPin && <Text style={styles.lock}>🔒</Text>}
          <Text numberOfLines={1} style={styles.detail}>{detail}</Text>
        </View>
      </TouchableOpacity>
      {extra}
    </View>
  );

  const openAdd = (kind: 'folder' | 'channel', at: string, path: string[]) => {
    setMenu(null);
    setAdding({ kind, at, path });
    setAddName('');
    setAddPin('');
    setMessage('');
  };

  const addForm = (s: VoiceServer) => {
    if (!adding) return null;
    const folder = adding.kind === 'folder';
    const needsPin = s.hasPin && !cachedPin(s.name);
    const name = addName.trim();
    const invalid = name.length >= 2 && (folder ? !validFolderName(name) : isReserved(name));
    return (
      <View style={styles.formCard}>
        <Text style={styles.formTitle}>{folder ? 'New Sub-Category' : 'New Voice Channel'} in {[s.name, ...adding.path].join(' › ')}</Text>
        <Field
          placeholder={folder ? `Sub-category name (level ${adding.path.length + 1} of ${MAX_FOLDER_DEPTH})` : 'Voice channel name'}
          maxLength={MAX_FOLDER_NAME}
          value={addName}
          onChangeText={setAddName}
        />
        {needsPin && <Field placeholder="Server PIN" keyboardType="number-pad" secureTextEntry value={addPin} onChangeText={setAddPin} />}
        {(invalid || message !== '') && <Text style={styles.error}>{invalid ? (folder ? FOLDER_RULE : RESERVED) : message}</Text>}
        <View style={styles.formRow}>
          <Button label={folder ? 'Create Sub-Category' : 'Create Voice Channel'} primary disabled={busy || invalid || name.length < 2 || (needsPin && !addPin.trim())} onPress={() => submitAdd(s)} />
          <Button label="Cancel" onPress={() => { setAdding(null); setMessage(''); }} />
        </View>
      </View>
    );
  };

  const channelsFull = (s: VoiceServer) => s.subChannelCount >= (s.isLandingHub ? MAX_SUBCHANNELS_PER_HUB : MAX_SUBCHANNELS_PER_SERVER);

  const menuKey = (at: string, path: string[]) => `${at}|${path.join('/')}`.toLowerCase();
  const foldersFull = (s: VoiceServer, path: string[]) => path.length >= MAX_FOLDER_DEPTH || s.folders.length >= MAX_FOLDERS_PER_SERVER;

  /** The + of a server (empty path) or of one of its sub-categories. */
  const addButton = (s: VoiceServer, at: string, path: string[]) => (
    <Plus
      disabled={foldersFull(s, path) && channelsFull(s)}
      onPress={() => {
        const key = menuKey(at, path);
        setAdding(null);
        setMessage('');
        setMenu((m) => (m === key ? null : key));
      }}
      accessibilityLabel={`Add to ${[s.name, ...path].join(' › ')}`}
    />
  );

  /** What that + offers. */
  const addMenu = (s: VoiceServer, at: string, path: string[]) =>
    menu === menuKey(at, path) ? (
      <View style={styles.actions}>
        {path.length < MAX_FOLDER_DEPTH && (
          <Pill label="New Sub-Category" disabled={foldersFull(s, path)} onPress={() => openAdd('folder', at, path)} accessibilityLabel={`New sub-category in ${[s.name, ...path].join(' › ')}`} />
        )}
        <Pill label="New Voice Channel" disabled={channelsFull(s)} onPress={() => openAdd('channel', at, path)} accessibilityLabel={`New voice channel in ${[s.name, ...path].join(' › ')}`} />
      </View>
    ) : null;

  /** What a server (empty path) or sub-category holds: its sub-categories, then its voice channels. */
  const folderContents = (s: VoiceServer, at: string, path: string[]): React.ReactNode => {
    const names = new Map<string, string>();
    for (const p of [...s.folders.map((f) => f.path), ...s.subChannels.map((c) => c.folderPath)]) {
      if (p.length > path.length && startsWith(p, path)) names.set(lower(p[path.length]), p[path.length]);
    }
    return (
      <>
        {Array.from(names.values()).sort((a, b) => a.localeCompare(b)).map((name) => {
          const child = [...path, name];
          const key = `${at}/${child.join('/')}`.toLowerCase();
          const open = q.length > 0 || !closedFolders[key];
          const users = s.subChannels.filter((c) => startsWith(c.folderPath, child))
            .reduce((sum, c) => sum + usersIn(c.roomKey, c.activeCount), 0);
          return (
            <View key={key}>
              <View style={styles.node}>
                <TouchableOpacity onPress={() => setClosedFolders((o) => ({ ...o, [key]: open }))} style={styles.nodeMain} accessibilityState={{ expanded: open }}>
                  <View style={styles.nodeLine}>
                    <FolderBadge open={open} />
                    <Text numberOfLines={1} style={styles.folderName}>{name}</Text>
                    {users > 0 && <Text style={styles.detail}>{users} online</Text>}
                  </View>
                </TouchableOpacity>
                {open && addButton(s, at, child)}
              </View>
              <Branch>
                {open && addMenu(s, at, child)}
                {adding?.at === at && samePath(adding.path, child) && addForm(s)}
                {open && folderContents(s, at, child)}
              </Branch>
            </View>
          );
        })}
        {s.subChannels.filter((c) => samePath(c.folderPath, path)).map((c) => channelRow({
          room: c.roomKey,
          label: c.name,
          hasPin: s.hasPin,
          at: `${at}:${c.id}`,
          count: countOf(c.roomKey, c.activeCount),
          extra: c.name === MAIN && !s.isLandingHub ? undefined : star(c.roomKey, s.hasPin),
        }))}
      </>
    );
  };

  /** A server with its tree. Unless opened or closed by hand, open while someone (or we) are on it. */
  const serverNode = (s: VoiceServer, scope: string, openByDefault = false, title = s.name) => {
    const key = `${scope}:${s.id}`;
    const users = serverUsers(s);
    const active = users > 0 || s.subChannels.some((c) => joined.has(lower(c.roomKey)));
    const open = q.length > 0 || (openServers[s.id] ?? (openByDefault || active));
    return (
      <View key={key} style={styles.serverCard}>
        {serverLine(
          title,
          open,
          () => setOpenServers((o) => ({ ...o, [s.id]: !open })),
          [s.isLandingHub ? '' : s.visibility === 'unlisted' ? 'Unlisted' : 'Listed', users > 0 ? `${users} online` : ''].filter(Boolean).join(' · '),
          s.hasPin,
          <>
            {open && addButton(s, key, [])}
            {s.isLandingHub ? <View style={styles.star} /> : star(s.name, s.hasPin)}
          </>,
        )}
        {open && (
          <Branch>
            {addMenu(s, key, [])}
            {adding?.at === key && adding.path.length === 0 && addForm(s)}
            {folderContents(s, key, [])}
          </Branch>
        )}
      </View>
    );
  };

  const q = lower(query.trim());
  /** A server whose name matches shows everything in it, otherwise only the matching sub-categories and channels. */
  const matching = (s: VoiceServer): VoiceServer | null => {
    const has = (v: string) => lower(v).includes(q);
    if (!q || [serverKeyOf(s), s.category].some(has)) return s;
    const subs = s.subChannels.filter((c) => has(c.name) || has(c.roomKey) || c.folderPath.some(has));
    const folders = s.folders.filter((f) => f.path.some(has));
    return subs.length > 0 || folders.length > 0 ? { ...s, subChannels: subs, folders } : null;
  };

  const ownedNames = new Set(props.ownedServers.map(lower));
  // A server without `myServers` only gives the names: take what the public tree has of them.
  const mine = props.myServers.length > 0
    ? props.myServers
    : servers.filter((s) => !s.isLandingHub && ownedNames.has(lower(s.name)));
  const mineNames = new Set(mine.map((s) => lower(s.name)));
  // Our own servers appear in their place in the tree even when unlisted.
  const mineIds = new Set(mine.map((s) => s.id));
  const treeServers = [...servers.filter((s) => !mineIds.has(s.id)), ...mine];
  const hubKeys = new Set(servers.filter((s) => s.isLandingHub).map((s) => lower(serverKeyOf(s))));

  /** Remembered channels grouped by server: pinned first, then the latest. */
  const recent = new Map<string, HistoryEntry[]>();
  for (const e of [...props.history].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastJoinedAt - a.lastJoinedAt)) {
    const key = lower(serverNameOf(e.room));
    // Landing servers are always listed under their region: only pinned channels of theirs are repeated here.
    if (isLocalChannel(e.room) || mineNames.has(key) || (hubKeys.has(key) && !e.pinned) || (q && !lower(e.room).includes(q))) continue;
    recent.set(key, [...(recent.get(key) ?? []), e]);
  }

  const recentNode = (key: string, entries: HistoryEntry[]) => {
    const name = serverNameOf(entries[0].room);
    const open = q.length > 0 || !closedRecent[key];
    const listed = servers.find((s) => lower(serverKeyOf(s)) === key);
    const hasPin = entries.some((e) => e.hasPin);
    return (
      <View key={key} style={styles.serverCard}>
        {serverLine(name, open, () => setClosedRecent((o) => ({ ...o, [key]: open })),
          entries.some((e) => e.pinned) ? 'pinned' : ago(entries[0].lastJoinedAt), hasPin)}
        {open && (
          <Branch>
            {entries.map((e) => channelRow({
              room: e.room,
              label: subNameOf(e.room),
              hasPin: e.hasPin,
              at: `recent:${e.room}`,
              count: countOf(e.room, listed?.subChannels.find((c) => lower(c.roomKey) === lower(e.room))?.activeCount ?? 0),
              extra: star(e.room, e.hasPin),
            }))}
          </Branch>
        )}
      </View>
    );
  };

  /** The full name behind a 24-byte mesh channel field, with whether it needs a PIN. */
  const resolveRoom = (wire: string): RadarRoom | null => {
    const known = [
      ...props.localRooms,
      ...props.nearby,
      ...treeServers.flatMap((s) => s.subChannels.map((c) => ({ name: c.roomKey, hasPin: s.hasPin }))),
      ...props.listedRooms,
      ...props.history.map((e) => ({ name: e.room, hasPin: e.hasPin })),
      ...joinedRooms.map((name) => ({ name, hasPin: false })),
    ];
    const hit = known.find((r) => lower(r.name) === lower(wire.trim())) ?? known.find((r) => matchesWire(wire, wire, r.name));
    if (hit) return { name: hit.name, hasPin: hit.hasPin };
    // A cut-off name that nothing explains cannot be joined.
    return utf8Length(wire) >= 24 ? null : { name: wire.trim(), hasPin: false };
  };

  const joinFromRadar = async (room: RadarRoom, typed: string): Promise<BrowserJoinResult> => {
    let result: BrowserJoinResult = 'joined';
    if (joined.has(lower(room.name))) props.onFocus(room.name);
    else {
      const usePin = typed || cachedPin(room.name);
      if (room.hasPin && !usePin) return 'locked';
      result = await props.onJoin(room.name, usePin, room.hasPin || Boolean(typed));
    }
    if (result === 'joined') {
      setShowRadar(false);
      // iOS cannot dismiss both modals in one step.
      setTimeout(props.onClose, Platform.OS === 'ios' ? 450 : 0);
    }
    return result;
  };

  const openUpgrade = () => {
    setWantsUpgrade(true);
    setShowAccount(true);
  };

  const radarTrigger = isPro ? (
    <TouchableOpacity onPress={() => setShowRadar(true)} accessibilityRole="button" style={styles.radar}>
      <Text style={styles.radarIcon}>◎</Text>
      <View style={{ flex: 1 }}>
        <Text style={styles.radarTitle}>Mesh Radar</Text>
        <Text style={styles.detail}>
          {props.meshOn ? `${props.meshPeers.length} peer${props.meshPeers.length === 1 ? '' : 's'} in range` : 'BLE mesh is off'}
        </Text>
      </View>
      <Text style={styles.radarIcon}>›</Text>
    </TouchableOpacity>
  ) : (
    <TouchableOpacity onPress={openUpgrade} accessibilityRole="button" accessibilityLabel="Mesh Radar, a Pro feature" style={styles.radarPreview}>
      <Text style={styles.radarPreviewText}>◎ Mesh Radar · PRO</Text>
    </TouchableOpacity>
  );

  /** Alpha and Bravo stay above the scrolling tree, one tap away. */
  const localSection = (
    <View style={styles.quick}>
      <Text style={styles.sectionTitle}>LOCAL CHANNELS (BLUETOOTH MESH ONLY)</Text>
      {props.localRooms.map((r) => {
        const isJoined = joined.has(lower(r.name));
        const talking = props.isTalking(r.name);
        return (
          <View key={r.name} style={[styles.node, styles.voiceRow, isJoined && styles.nodeJoined]}>
            <TouchableOpacity onPress={() => join(r.name, false, `local:${r.name}`)} style={[styles.nodeMain, styles.nodeLine]}>
              <SpeakerIcon state={speakerState(talking, r.count)} />
              <Text numberOfLines={1} style={[styles.channelName, isJoined && styles.joinedText]}>{roomLabel(r.name)}</Text>
            </TouchableOpacity>
            {isJoined && joinedControls(r.name)}
            {userCount(r.count, talking)}
            <Text style={styles.bleBadge}>BLE</Text>
          </View>
        );
      })}
    </View>
  );

  /** One of the four fixed categories: only servers go in it. */
  const categoryNode = (region: Region, category: Category, inCategory: VoiceServer[]) => {
    const key = nodeKey(region, category);
    // Landing servers first.
    const listed = [...inCategory.filter((s) => s.isLandingHub), ...inCategory.filter((s) => !s.isLandingHub)]
      .map(matching)
      .filter((s): s is VoiceServer => s !== null);
    if (q && listed.length === 0) return null;
    const users = inCategory.reduce((sum, s) => sum + serverUsers(s), 0);
    const open = q.length > 0 || (openRegions[key] ?? true);
    return (
      <View key={key}>
        <View style={styles.node}>
          <TouchableOpacity onPress={() => setOpenRegions((o) => ({ ...o, [key]: !open }))} style={styles.nodeMain} accessibilityState={{ expanded: open }}>
            <View style={styles.nodeLine}>
              <FolderBadge open={open} />
              <Text numberOfLines={1} style={styles.categoryName}>{category}</Text>
              {users > 0 && <Text style={styles.detail}>{users} online</Text>}
            </View>
          </TouchableOpacity>
          <Plus disabled={atServerLimit} onPress={() => openCreate({ region, category })} accessibilityLabel={`New server in ${region} ${category}`} />
        </View>
        {open && <Branch>{listed.map((s) => serverNode(s, 'tree', false, s.isLandingHub ? 'Landing Hub' : s.name))}</Branch>}
      </View>
    );
  };

  const regionNode = (region: Region) => {
    const inRegion = treeServers.filter((s) => s.region === region);
    const categories = inRegion.length === 0 ? [] : CATEGORIES
      .map((category) => categoryNode(region, category, inRegion.filter((s) => s.category === category)))
      .filter(Boolean);
    if (q && categories.length === 0) return null;
    const online = inRegion.reduce((sum, s) => sum + serverUsers(s), 0);
    const here = inRegion.some((s) => s.subChannels.some((c) => joined.has(lower(c.roomKey))));
    const key = nodeKey(region);
    const open = q.length > 0 || (openRegions[key] ?? (region === homeRegion || online > 0 || here));
    return (
      <View key={region}>
        <TouchableOpacity onPress={() => setOpenRegions((o) => ({ ...o, [key]: !open }))} style={styles.region} accessibilityState={{ expanded: open }}>
          <Text style={styles.regionText}>{open ? '▾' : '▸'} {region}</Text>
          {online > 0 && <Text style={styles.detail}>{online} online</Text>}
        </TouchableOpacity>
        {open && <Branch>{categories}</Branch>}
        {open && inRegion.length === 0 && <Text style={styles.empty}>Connect to the server to load this region.</Text>}
      </View>
    );
  };

  const nearby = props.nearby.filter((n) => !q || lower(n.name).includes(q));
  /** An empty section takes one line, so that the tree below sits higher. */
  const emptySection = (title: string, text: string) => (
    <View style={styles.emptyRow}>
      <Text style={styles.emptyTitle}>{title}</Text>
      <Text numberOfLines={1} style={[styles.empty, styles.emptyText]}>{text}</Text>
    </View>
  );
  const nearbySection = nearby.length === 0 ? emptySection('NEARBY BLE MESH', 'none detected') : (
    <Section title="NEARBY BLE MESH">
      {nearby.map((n) => channelRow({ room: n.name, label: roomLabel(n.name), hasPin: n.hasPin, at: `near:${n.name}`, count: n.count, detail: 'in BLE range' }))}
    </Section>
  );

  const badPin = newPin.length > 0 && !/^\d{4}$/.test(newPin);
  const reservedName = isReserved(newName);
  const longName = utf8Length(newName.trim()) > MAX_SERVER_NAME;
  const chip = (label: string, on: boolean, onPress: () => void, wide = false) => (
    <TouchableOpacity key={label} onPress={onPress} style={[styles.chip, wide && styles.chipWide, on && styles.chipOn]} accessibilityState={{ selected: on }}>
      <Text numberOfLines={1} adjustsFontSizeToFit style={styles.chipText}>{label}</Text>
    </TouchableOpacity>
  );
  const createModal = (
    <Modal visible={creating} transparent animationType="fade" onRequestClose={closeCreate}>
      {/* Top-anchored and never resized for the keyboard: KeyboardAvoidingView here made Android open and close it in a loop. */}
      <View style={styles.backdrop}>
        <ScrollView keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets contentContainerStyle={styles.backdropContent}>
          <View style={styles.card}>
            <Text style={styles.heading}>New Server</Text>
            <Text style={styles.label}>Region</Text>
            <View style={styles.chips}>{REGIONS.map((r) => chip(r, newRegion === r, () => setNewRegion(r)))}</View>
            <Text style={styles.label}>Category</Text>
            <View style={styles.chips}>{CATEGORIES.map((c) => chip(c, newCategory === c, () => setNewCategory(c), true))}</View>
            <Text style={styles.label}>Server name</Text>
            <Field placeholder="e.g. Dig Crew" maxLength={MAX_SERVER_NAME} value={newName} onChangeText={setNewName} />
            {reservedName && <Text style={styles.error}>{RESERVED}</Text>}
            {longName && <Text style={styles.error}>Too long for the mesh: {MAX_SERVER_NAME} bytes at most.</Text>}
            <Text style={styles.label}>Visibility</Text>
            <View style={styles.chips}>
              {chip('Listed', newVisibility === 'listed', () => setNewVisibility('listed'))}
              {chip('Unlisted', newVisibility === 'unlisted', () => setNewVisibility('unlisted'))}
            </View>
            <Text style={styles.empty}>
              {newVisibility === 'listed' ? 'Everyone can browse to it.' : 'Found only by its exact name.'}
            </Text>
            <Text style={styles.label}>4-Digit PIN (Optional — leave blank for open)</Text>
            <Field placeholder="Blank = open" keyboardType="number-pad" maxLength={4} secureTextEntry value={newPin} onChangeText={setNewPin} />
            {badPin && <Text style={styles.error}>The PIN needs 4 digits.</Text>}
            {message !== '' && <Text style={styles.error}>{message}</Text>}
            <View style={styles.formRow}>
              <Button label="Cancel" grow onPress={closeCreate} />
              <Button label="Create Server" grow primary disabled={busy || newName.trim().length < 2 || reservedName || longName || badPin} onPress={submitServer} />
            </View>
          </View>
        </ScrollView>
      </View>
    </Modal>
  );

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={props.onClose}>
      <SafeAreaView style={styles.screen}>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.header}>
            <Text style={[styles.heading, { flex: 1 }]}>Servers</Text>
            {isPro && <Button label="+ New Server" disabled={atServerLimit} onPress={() => openCreate()} />}
            {tier === 'free' && <UpgradeBanner onPress={openUpgrade} />}
            <Button label="Close" onPress={props.onClose} />
          </View>
          {localSection}
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.tree}>
            {nearbySection}
            {radarTrigger}
            {!isPro ? (
              <>
                {tier === 'free' && (
                  <Text style={styles.empty}>
                    {props.wanRemainingSec === null
                      ? '30 free WAN minutes per day. The BLE mesh is unlimited.'
                      : `${Math.ceil(props.wanRemainingSec / 60)} of 30 free WAN minutes left today. The BLE mesh is unlimited.`}
                  </Text>
                )}
              </>
            ) : (
              <>
                {!creating && adding === null && message !== '' && <Text style={styles.error}>{message}</Text>}
                {mine.length > 0 && (
                  <Section title={`MY SERVER (${Math.max(owned, mine.length)}/${MAX_SERVERS_PER_USER})`}>{mine.map((s) => serverNode(s, 'mine', true))}</Section>
                )}

                {recent.size === 0 ? emptySection('PINNED & RECENT (72H)', q ? 'no match' : 'join or star a channel') : (
                  <Section title="PINNED & RECENT (72H)">
                    {Array.from(recent, ([key, entries]) => recentNode(key, entries))}
                  </Section>
                )}

                <Section title={props.online ? 'GLOBAL REGIONS' : 'GLOBAL REGIONS (OFFLINE COPY)'}>
                  <View style={[styles.formRow, { marginBottom: 6 }]}>
                    <Field
                      style={{ flex: 1 }}
                      placeholder="Search or exact server name"
                      value={query}
                      onChangeText={(text) => { setQuery(text); setFound(null); setMessage(''); }}
                      returnKeyType="search"
                      onSubmitEditing={() => { if (q) search(); }}
                    />
                    {q.length > 0 && <Button label="Look up" disabled={busy} onPress={search} />}
                  </View>
                  {found && serverNode(found, 'found', true)}
                  {REGIONS.map(regionNode)}
                </Section>
              </>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
        {createModal}
        <Modal visible={showRadar && isPro} animationType="slide" onRequestClose={() => setShowRadar(false)}>
          <RelayNodeScreen
            label={props.callsign}
            deviceTag={props.deviceTag}
            peers={props.meshPeers}
            meshOn={props.meshOn}
            online={props.serverReachable}
            carrying={props.carrying}
            onExit={() => setShowRadar(false)}
            interactive={{
              rooms: [...props.localRooms, ...props.nearby],
              joinedRooms,
              resolve: resolveRoom,
              onJoin: joinFromRadar,
            }}
          />
        </Modal>
        <AccountModal
          visible={showAccount}
          tier={isPro ? 'pro' : 'free'}
          onClose={() => { setShowAccount(false); setWantsUpgrade(false); }}
          onDeleteAccount={props.onDeleteAccount}
          startUpgrade={wantsUpgrade}
        />
      </SafeAreaView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg, paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight ?? 24 : 0 },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.md },
  heading: { color: colors.text, fontSize: 19, fontWeight: '800' },
  quick: { paddingHorizontal: space.lg, paddingBottom: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.borderStrong },
  tree: { padding: space.lg, gap: space.md, paddingBottom: 48 },
  emptyRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm },
  emptyTitle: { color: colors.textMuted, fontSize: 12, fontWeight: '700', letterSpacing: 0.5 },
  emptyText: { flexShrink: 1 },
  sectionTitle: { color: colors.textMuted, fontSize: 12, fontWeight: '700', letterSpacing: 0.5, marginBottom: space.xs, ...tabular },
  region: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: space.sm, minHeight: 40, borderBottomWidth: hairline, borderBottomColor: colors.borderSubtle },
  regionText: { color: colors.accentText, fontSize: 14, fontWeight: '700', flexShrink: 1 },
  // 16 px per level: margin, the 1 px guide line (under the parent's chevron) and padding.
  branch: { marginLeft: 5, paddingLeft: 10, borderLeftWidth: 1, borderLeftColor: colors.rail },
  /** The only box of the tree: one around each server. */
  serverCard: { borderWidth: 1, borderColor: colors.borderSubtle, borderRadius: radius.md, paddingHorizontal: space.sm, paddingVertical: space.xs, marginVertical: space.xs },
  node: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 44 },
  voiceRow: { backgroundColor: colors.voiceSurface, borderRadius: radius.sm, marginVertical: 3, paddingLeft: space.sm },
  nodeJoined: { backgroundColor: colors.successSoft },
  nodeMain: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', paddingVertical: space.xs },
  nodeLine: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start', gap: space.xs },
  serverName: { color: colors.text, fontSize: 15, fontWeight: '700', flexShrink: 1 },
  categoryName: { color: colors.folderText, fontSize: 14, fontWeight: '600', flexShrink: 1 },
  folderName: { color: colors.folderText, fontSize: 13, fontWeight: '600', flexShrink: 1 },
  channelName: { color: colors.text, fontSize: 14, fontWeight: '600', flexShrink: 1 },
  lock: { fontSize: 11 },
  detail: { color: colors.textDim, fontSize: 11, ...tabular },
  people: { color: colors.successText, fontSize: 12, marginLeft: 26, marginTop: 2 },
  count: { minWidth: 16, textAlign: 'right', fontSize: 13, fontWeight: '800', ...tabular },
  plus: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  plusText: { color: colors.folder, fontSize: 20, lineHeight: 24, fontWeight: '600' },
  star: { minWidth: 32, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  joinedText: { color: colors.successText },
  joinedTag: { color: colors.successText, fontSize: 10, fontWeight: '800' },
  focusedTag: { color: colors.accentText },
  pill: { height: 30, justifyContent: 'center', paddingHorizontal: space.sm, borderRadius: radius.pill, borderWidth: hairline, borderColor: colors.borderStrong, backgroundColor: colors.surface2 },
  pillText: { color: colors.textSecondary, fontSize: 11, fontWeight: '600' },
  leavePill: { borderColor: colors.dangerBorder, backgroundColor: colors.dangerSoft },
  leaveText: { color: colors.dangerText, fontSize: 11, fontWeight: '700' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, paddingVertical: space.xs },
  radar: { flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: size.input, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.gold, backgroundColor: colors.bg },
  radarIcon: { color: colors.gold, fontSize: 20 },
  radarTitle: { color: colors.gold, fontSize: 14, fontWeight: '800' },
  radarPreview: { alignSelf: 'flex-start', height: size.compact, justifyContent: 'center', paddingHorizontal: space.md, borderRadius: radius.pill, borderWidth: hairline, borderColor: colors.borderStrong },
  radarPreviewText: { color: colors.textMuted, fontSize: 12, fontWeight: '700' },
  bleBadge: { color: colors.accentText, fontSize: 10, fontWeight: '800', paddingRight: space.sm },
  formCard: { backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.warn, borderRadius: radius.md, padding: space.md, gap: space.sm, marginVertical: space.xs },
  formTitle: { color: colors.warnText, fontSize: 13, fontWeight: '700' },
  formRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.85)' },
  backdropContent: { paddingHorizontal: space.lg, paddingTop: Platform.OS === 'ios' ? 60 : (StatusBar.currentHeight ?? 24) + 12, paddingBottom: 48 },
  card: { backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.borderStrong, borderRadius: radius.lg, padding: space.lg, gap: space.md },
  label: { color: colors.textSecondary, fontSize: 13, fontWeight: '700' },
  input: { backgroundColor: colors.bg, color: colors.text, paddingHorizontal: space.md, height: size.control, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.borderSubtle, fontSize: 15 },
  button: { height: size.control, paddingHorizontal: space.md, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center', borderWidth: hairline, borderColor: colors.borderStrong, backgroundColor: colors.surface2 },
  buttonPrimary: { backgroundColor: colors.accentFill, borderColor: colors.accent },
  buttonDisabled: { backgroundColor: colors.surface2, borderColor: colors.borderSubtle },
  buttonText: { color: colors.text, fontSize: 12, fontWeight: '700' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs },
  chip: { flex: 1, height: size.compact, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.xs, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.borderStrong, backgroundColor: colors.surface2 },
  chipWide: { flexBasis: '48%' },
  chipOn: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  chipText: { color: colors.textSecondary, fontSize: 12 },
  empty: { color: colors.textDim, fontSize: 12 },
  error: { color: colors.dangerText, fontSize: 12 },
});
