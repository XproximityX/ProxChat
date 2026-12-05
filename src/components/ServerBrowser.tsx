import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, SafeAreaView, ScrollView, StatusBar, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  CATEGORIES,
  Category,
  HistoryEntry,
  MAIN,
  MAX_SERVERS_PER_USER,
  MAX_SUBCATEGORY_DEPTH,
  MAX_SUBCATEGORY_NAME,
  MAX_SERVER_NAME,
  MAX_SUBCHANNELS_PER_HUB,
  MAX_SUBCHANNELS_PER_SERVER,
  REGIONS,
  Region,
  SubCategory,
  Visibility,
  VoiceServer,
  createServer,
  createSubCategory,
  createSubChannel,
  lookupServer,
  roomLabel,
  serverKeyOf,
  serverNameOf,
  subNameOf,
} from '../services/servers';
import { LOCAL_TOKENS, Tier, isLocalChannel } from '../types/session';
import { utf8Length } from '../utils/identity';
import { localRegion } from '../utils/region';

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
  /** Folders, also empty ones. */
  subCategories: SubCategory[];
  /** Names of this account's own servers, listed or not; empty until the server has said. */
  ownedServers: string[];
  /** Those servers with all their sub-channels; empty if the server does not send them. */
  myServers: VoiceServer[];
  participantsOf: (room: string) => string[];
  /** False while the tree shown is a cached one. */
  online: boolean;
  history: HistoryEntry[];
  nearby: NearbyRoom[];
  /** Alpha and Bravo: BLE mesh only. */
  localRooms: NearbyRoom[];
  wanRemainingSec: number | null;
  joinedRooms: string[];
  countOf: (room: string, serverCount: number) => number;
  cachedPin: (room: string) => string;
  onJoin: (room: string, pin: string, hasPin: boolean) => Promise<BrowserJoinResult>;
  onTogglePin: (room: string, hasPin: boolean) => void;
  onPinUnlocked: (room: string, pin: string) => void;
  /** Resolves once the tree has been fetched again. */
  onRefresh: () => Promise<void>;
}

const lower = (s: string) => s.toLowerCase();
const RESERVED = 'Alpha and Bravo are local Bluetooth channels: choose another name.';
const isReserved = (name: string) => isLocalChannel(name.replace(/ {2,}/g, ' '));
/** True if `path` is `prefix` or lies below it. */
const startsWith = (path: string[], prefix: string[]) =>
  path.length >= prefix.length && prefix.every((p, i) => p.toLowerCase() === path[i].toLowerCase());
const validFolderName = (name: string) => name.trim().length >= 2 && !isReserved(name) && !/^#|[/:|·]/.test(name.trim());
const FOLDER_RULE = 'Sub-category names need 2-24 characters without / : | ·, and cannot be Alpha or Bravo.';

function ago(at: number) {
  if (!at) return 'not joined yet';
  const minutes = Math.floor((Date.now() - at) / 60000);
  if (minutes < 1) return 'just now';
  return minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
}

const Button: React.FC<{ label: string; onPress: () => void; color?: string; disabled?: boolean }> = ({ label, onPress, color = '#2563EB', disabled }) => (
  <TouchableOpacity disabled={disabled} onPress={onPress} style={[styles.button, { backgroundColor: disabled ? '#1F2430' : color }]}>
    <Text style={[styles.buttonText, disabled && { color: '#6B7280' }]}>{label}</Text>
  </TouchableOpacity>
);

const Field: React.FC<React.ComponentProps<typeof TextInput>> = (props) => (
  <TextInput placeholderTextColor="#6B7280" autoCorrect={false} {...props} style={[styles.input, props.style]} />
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
  /** Where the new server goes: existing or typed folders under the category. */
  const [newPath, setNewPath] = useState<string[]>([]);
  const [newFolder, setNewFolder] = useState('');
  /** Folder (or category, with an empty path) that is getting a sub-category. */
  const [folderFor, setFolderFor] = useState<SubCategory | null>(null);
  const [folderName, setFolderName] = useState('');
  /** Recent servers are open unless closed here. */
  const [closedRecent, setClosedRecent] = useState<Record<string, boolean>>({});
  const [newPin, setNewPin] = useState('');
  const [subFor, setSubFor] = useState<string | null>(null);
  const [subName, setSubName] = useState('');
  const [subPin, setSubPin] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (visible) return;
    setQuery('');
    setFound(null);
    setPinFor(null);
    setCreating(false);
    setSubFor(null);
    setFolderFor(null);
    setMessage('');
  }, [visible]);

  const joined = new Set(joinedRooms.map(lower));

  const join = async (room: string, hasPin: boolean, at: string, typed?: string) => {
    if (busy || joined.has(lower(room))) return;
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

  const openCreate = (at?: SubCategory) => {
    setNewName('');
    setNewRegion(at?.region ?? homeRegion);
    setNewCategory(at?.category ?? 'Public');
    setNewPath(at?.path ?? []);
    setNewFolder('');
    setNewVisibility('listed');
    setNewPin('');
    setSubFor(null);
    setFolderFor(null);
    setMessage('');
    setCreating(true);
  };

  const closeCreate = () => {
    setCreating(false);
    setMessage('');
  };

  const nodeKey = (region: Region, category?: Category, path: string[] = []) =>
    [region, category ?? '', ...path].join('/').toLowerCase();

  /** Opens the region, category and every folder down to `path`. */
  const reveal = (region: Region, category: Category, path: string[]) =>
    setOpenRegions((o) => {
      const next = { ...o, [nodeKey(region)]: true, [nodeKey(region, category)]: true };
      path.forEach((_, i) => { next[nodeKey(region, category, path.slice(0, i + 1))] = true; });
      return next;
    });

  const submitServer = () => request(async () => {
    const path = newFolder.trim() ? [...newPath, newFolder.trim()] : newPath;
    const server = await createServer(authToken, { name: newName, region: newRegion, category: newCategory, subCategories: path, visibility: newVisibility, pin: newPin });
    const room = server.name;
    if (newPin) props.onPinUnlocked(room, newPin);
    setCreating(false);
    setOpenServers((o) => ({ ...o, [server.id]: true }));
    reveal(server.region, server.category, server.subCategories);
    await props.onRefresh();
    await props.onJoin(room, newPin, server.hasPin);
  });

  const submitFolder = (parent: SubCategory) => request(async () => {
    const path = [...parent.path, folderName.trim()];
    await createSubCategory(authToken, { ...parent, path });
    setFolderFor(null);
    setFolderName('');
    reveal(parent.region, parent.category, path);
    await props.onRefresh();
  });

  const submitSubChannel = (server: VoiceServer) => request(async () => {
    const serverPin = server.hasPin ? cachedPin(server.name) || subPin.trim() : '';
    const updated = await createSubChannel(authToken, server.id, subName, serverPin);
    if (serverPin) props.onPinUnlocked(server.name, serverPin);
    setSubFor(null);
    setSubName('');
    setSubPin('');
    setFound((f) => (f?.id === updated.id ? updated : f));
    await props.onRefresh();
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
          <Button label="Join" disabled={!pin.trim() || busy} onPress={() => join(pinFor.room, true, at, pin.trim())} />
          <Button label="Cancel" color="#1F2430" onPress={() => setPinFor(null)} />
        </View>
      </View>
    ) : null;

  const star = (room: string, hasPin: boolean) => {
    const on = props.history.some((e) => e.pinned && lower(e.room) === lower(room));
    return (
      <TouchableOpacity onPress={() => props.onTogglePin(room, hasPin)} style={styles.star} accessibilityLabel={on ? `Unpin ${room}` : `Pin ${room}`}>
        <Text style={{ color: on ? '#FBBF24' : '#4B5563', fontSize: 17 }}>{on ? '★' : '☆'}</Text>
      </TouchableOpacity>
    );
  };

  /** A "# channel" line, one tap to join, with the callsigns of who is inside underneath. */
  const channelRow = (
    { room, label, hasPin, at, count, depth = 0, detail, extra }:
    { room: string; label: string; hasPin: boolean; at: string; count: number; depth?: number; detail?: string; extra?: React.ReactNode },
  ) => {
    const isJoined = joined.has(lower(room));
    const names = participantsOf(room);
    const online = Math.max(count, names.length);
    return (
      <View key={at}>
        <View style={[styles.node, { paddingLeft: depth * INDENT }, isJoined && styles.nodeJoined]}>
          <TouchableOpacity disabled={isJoined} onPress={() => join(room, hasPin, at)} style={styles.nodeMain}>
            <View style={styles.nodeLine}>
              <Text style={[styles.hash, isJoined && styles.joinedText]}>#</Text>
              <Text numberOfLines={1} style={[styles.channelName, isJoined && styles.joinedText]}>{label}</Text>
              {hasPin && <Text style={styles.lock}>🔒</Text>}
              {detail !== undefined && <Text numberOfLines={1} style={styles.detail}>{detail}</Text>}
            </View>
            {names.map((n) => <Text key={n} numberOfLines={1} style={styles.people}>● {n}</Text>)}
          </TouchableOpacity>
          {isJoined && <Text style={styles.joinedTag}>JOINED</Text>}
          {online > 0 && <Text style={styles.count}>{online} online</Text>}
          {extra ?? <View style={styles.star} />}
        </View>
        {pinRow(at)}
      </View>
    );
  };

  const usersIn = (room: string, serverCount: number) => Math.max(countOf(room, serverCount), participantsOf(room).length);
  const serverUsers = (s: VoiceServer) => s.subChannels.reduce((sum, c) => sum + usersIn(c.roomKey, c.activeCount), 0);

  /** The expandable line of a server; its channels go underneath. */
  const serverLine = (name: string, open: boolean, onPress: () => void, depth: number, detail: string, hasPin: boolean, extra?: React.ReactNode) => (
    <View style={[styles.node, { paddingLeft: depth * INDENT }]}>
      <TouchableOpacity onPress={onPress} style={styles.nodeMain} accessibilityState={{ expanded: open }}>
        <View style={styles.nodeLine}>
          <Text style={styles.caret}>{open ? '▾' : '▸'}</Text>
          <Text numberOfLines={1} style={styles.serverName}>{name}</Text>
          {hasPin && <Text style={styles.lock}>🔒</Text>}
          <Text numberOfLines={1} style={styles.detail}>{detail}</Text>
        </View>
      </TouchableOpacity>
      {extra}
    </View>
  );

  const addSubForm = (s: VoiceServer, depth: number) => {
    const needsPin = s.hasPin && !cachedPin(s.name);
    const reserved = isReserved(subName);
    return (
      <View style={[styles.formCard, { marginLeft: depth * INDENT }]}>
        <Field placeholder="Sub-channel name" maxLength={24} value={subName} onChangeText={setSubName} />
        {needsPin && <Field placeholder="Server PIN" keyboardType="number-pad" secureTextEntry value={subPin} onChangeText={setSubPin} />}
        {(reserved || message !== '') && <Text style={styles.error}>{reserved ? RESERVED : message}</Text>}
        <View style={styles.formRow}>
          <Button label="Add" color="#047857" disabled={busy || reserved || subName.trim().length < 2 || (needsPin && !subPin.trim())} onPress={() => submitSubChannel(s)} />
          <Button label="Cancel" color="#1F2430" onPress={() => { setSubFor(null); setMessage(''); }} />
        </View>
      </View>
    );
  };

  /** A server with its channels. Unless opened or closed by hand, open while someone (or we) are on it. */
  const serverNode = (s: VoiceServer, scope: string, depth = 0, openByDefault = false, title = s.name) => {
    const key = `${scope}:${s.id}`;
    const users = serverUsers(s);
    const active = users > 0 || s.subChannels.some((c) => joined.has(lower(c.roomKey)));
    const open = q.length > 0 || (openServers[s.id] ?? (openByDefault || active));
    const full = s.subChannelCount >= (s.isLandingHub ? MAX_SUBCHANNELS_PER_HUB : MAX_SUBCHANNELS_PER_SERVER);
    const addChannel = () => {
      setOpenServers((o) => ({ ...o, [s.id]: true }));
      setSubFor(key);
      setFolderFor(null);
      setSubName('');
      setSubPin('');
      setMessage('');
    };
    return (
      <View key={key}>
        {serverLine(
          title,
          open,
          () => setOpenServers((o) => ({ ...o, [s.id]: !open })),
          depth,
          [s.isLandingHub ? '' : s.visibility === 'unlisted' ? 'Unlisted' : 'Listed', users > 0 ? `${users} online` : ''].filter(Boolean).join(' · '),
          s.hasPin,
          <>
            <TouchableOpacity disabled={full} onPress={addChannel} style={[styles.addButton, full && { opacity: 0.4 }]} accessibilityLabel={`Add a sub-channel to ${s.name}`}>
              <Text style={styles.addText}>+ Ch</Text>
            </TouchableOpacity>
            {s.isLandingHub ? <View style={styles.star} /> : star(s.name, s.hasPin)}
          </>,
        )}
        {open && s.subChannels.map((c) => channelRow({
          room: c.roomKey,
          label: c.name,
          hasPin: s.hasPin,
          at: `${key}:${c.id}`,
          count: countOf(c.roomKey, c.activeCount),
          depth: depth + 1,
          extra: c.name === MAIN && !s.isLandingHub ? undefined : star(c.roomKey, s.hasPin),
        }))}
        {open && subFor === key && !full && addSubForm(s, depth + 1)}
      </View>
    );
  };

  const q = lower(query.trim());
  /** A server whose name matches shows all its channels, otherwise only the matching ones. */
  const matching = (s: VoiceServer): VoiceServer | null => {
    if (!q || [serverKeyOf(s), s.category, ...s.subCategories].some((v) => lower(v).includes(q))) return s;
    const subs = s.subChannels.filter((c) => lower(c.name).includes(q) || lower(c.roomKey).includes(q));
    return subs.length > 0 ? { ...s, subChannels: subs } : null;
  };

  const ownedNames = new Set(props.ownedServers.map(lower));
  // A server without `myServers` only gives the names: take what the public tree has of them.
  const mine = props.myServers.length > 0
    ? props.myServers
    : servers.filter((s) => !s.isLandingHub && ownedNames.has(lower(s.name)));
  const mineNames = new Set(mine.map((s) => lower(s.name)));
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
      <View key={key}>
        {serverLine(name, open, () => setClosedRecent((o) => ({ ...o, [key]: open })), 0,
          entries.some((e) => e.pinned) ? 'pinned' : ago(entries[0].lastJoinedAt), hasPin)}
        {open && entries.map((e) => channelRow({
          room: e.room,
          label: subNameOf(e.room),
          hasPin: e.hasPin,
          at: `recent:${e.room}`,
          count: countOf(e.room, listed?.subChannels.find((c) => lower(c.roomKey) === lower(e.room))?.activeCount ?? 0),
          depth: 1,
          extra: star(e.room, e.hasPin),
        }))}
      </View>
    );
  };

  /** Alpha and Bravo stay above the scrolling tree, one tap away. */
  const localSection = (
    <View style={styles.quick}>
      <Text style={styles.sectionTitle}>LOCAL CHANNELS (BLUETOOTH MESH ONLY)</Text>
      {props.localRooms.map((r) => {
        const isJoined = joined.has(lower(r.name));
        return (
          <TouchableOpacity key={r.name} disabled={isJoined} onPress={() => join(r.name, false, `local:${r.name}`)} style={[styles.node, isJoined && styles.nodeJoined]}>
            <Text style={[styles.hash, isJoined && styles.joinedText]}>#</Text>
            <Text numberOfLines={1} style={[styles.channelName, { flex: 1 }, isJoined && styles.joinedText]}>{roomLabel(r.name)}</Text>
            {isJoined && <Text style={styles.joinedTag}>JOINED</Text>}
            {r.count > 0 && <Text style={styles.count}>{r.count} online</Text>}
            <Text style={styles.bleBadge}>BLE</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );

  const folderForm = (at: SubCategory, depth: number) => {
    if (folderFor === null || nodeKey(folderFor.region, folderFor.category, folderFor.path) !== nodeKey(at.region, at.category, at.path)) return null;
    const invalid = folderName.trim().length >= 2 && !validFolderName(folderName);
    return (
      <View style={[styles.formCard, { marginLeft: depth * INDENT }]}>
        <Field placeholder={`Sub-category (level ${at.path.length + 1} of ${MAX_SUBCATEGORY_DEPTH})`} maxLength={MAX_SUBCATEGORY_NAME} value={folderName} onChangeText={setFolderName} />
        {(invalid || message !== '') && <Text style={styles.error}>{invalid ? FOLDER_RULE : message}</Text>}
        <View style={styles.formRow}>
          <Button label="Add" color="#047857" disabled={busy || !validFolderName(folderName)} onPress={() => submitFolder(at)} />
          <Button label="Cancel" color="#1F2430" onPress={() => { setFolderFor(null); setMessage(''); }} />
        </View>
      </View>
    );
  };

  /** A category (empty path) or sub-category with its folders, then its own servers. */
  const folderNode = (at: SubCategory, inCategory: VoiceServer[], depth: number): React.ReactNode => {
    const { region, category, path } = at;
    const key = nodeKey(region, category, path);
    const below = inCategory.filter((s) => startsWith(s.subCategories, path));
    const folders = props.subCategories.filter((f) => f.region === region && f.category === category && startsWith(f.path, path));
    // An unlisted server's folders are not in the folder list: take them from the server too.
    const names = new Map<string, string>();
    for (const p of [...folders.map((f) => f.path), ...below.map((s) => s.subCategories)]) {
      if (p.length > path.length) names.set(lower(p[path.length]), names.get(lower(p[path.length])) ?? p[path.length]);
    }
    const children = Array.from(names.values())
      .sort((a, b) => a.localeCompare(b))
      .map((name) => folderNode({ region, category, path: [...path, name] }, inCategory, depth + 1))
      .filter(Boolean);
    const here = below.filter((s) => s.subCategories.length === path.length);
    // Landing servers first.
    const listed = [...here.filter((s) => s.isLandingHub), ...here.filter((s) => !s.isLandingHub)]
      .map(matching)
      .filter((s): s is VoiceServer => s !== null);
    const label = path.length > 0 ? path[path.length - 1] : category;
    if (q && children.length === 0 && listed.length === 0 && !(path.length > 0 && lower(label).includes(q))) return null;
    const users = below.reduce((sum, s) => sum + serverUsers(s), 0);
    const active = users > 0 || below.some((s) => s.subChannels.some((c) => joined.has(lower(c.roomKey))));
    const open = q.length > 0 || (openRegions[key] ?? (path.length === 0 || active));
    const addFolder = () => {
      reveal(region, category, path);
      setFolderFor(at);
      setFolderName('');
      setSubFor(null);
      setMessage('');
    };
    return (
      <View key={key}>
        <View style={[styles.node, { paddingLeft: depth * INDENT }]}>
          <TouchableOpacity onPress={() => setOpenRegions((o) => ({ ...o, [key]: !open }))} style={styles.nodeMain} accessibilityState={{ expanded: open }}>
            <View style={styles.nodeLine}>
              <Text style={styles.caret}>{open ? '▾' : '▸'}</Text>
              <Text numberOfLines={1} style={path.length > 0 ? styles.folderName : styles.categoryName}>{label}</Text>
              {users > 0 && <Text style={styles.detail}>{users} online</Text>}
            </View>
          </TouchableOpacity>
          {path.length < MAX_SUBCATEGORY_DEPTH && (
            <TouchableOpacity onPress={addFolder} style={styles.addButton} accessibilityLabel={`Add a sub-category to ${label}`}>
              <Text style={styles.addText}>+ Sub-Category</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity disabled={atServerLimit} onPress={() => openCreate(at)} style={[styles.addButton, atServerLimit && { opacity: 0.4 }]} accessibilityLabel={`New server in ${label}`}>
            <Text style={styles.addText}>+ Srv</Text>
          </TouchableOpacity>
        </View>
        {folderForm(at, depth + 1)}
        {open && children}
        {open && listed.map((s) => serverNode(s, 'tree', depth + 1, false, s.isLandingHub ? 'Landing Hub' : s.name))}
      </View>
    );
  };

  const regionNode = (region: Region) => {
    const inRegion = servers.filter((s) => s.region === region);
    const categories = inRegion.length === 0 ? [] : CATEGORIES
      .map((category) => folderNode({ region, category, path: [] }, inRegion.filter((s) => s.category === category), 1))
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
        {open && categories}
        {open && inRegion.length === 0 && <Text style={styles.empty}>Connect to the server to load this region.</Text>}
      </View>
    );
  };

  const nearby = props.nearby.filter((n) => !q || lower(n.name).includes(q));
  const nearbySection = (
    <Section title="NEARBY BLE MESH">
      {nearby.map((n) => channelRow({ room: n.name, label: roomLabel(n.name), hasPin: n.hasPin, at: `near:${n.name}`, count: n.count, detail: 'in BLE range' }))}
      {nearby.length === 0 && <Text style={styles.empty}>No channels detected nearby.</Text>}
    </Section>
  );

  const badPin = newPin.length > 0 && !/^\d{4}$/.test(newPin);
  const reservedName = isReserved(newName);
  const longName = utf8Length(newName.trim()) > MAX_SERVER_NAME;
  const chip = (label: string, on: boolean, onPress: () => void) => (
    <TouchableOpacity key={label} onPress={onPress} style={[styles.chip, on && styles.chipOn]} accessibilityState={{ selected: on }}>
      <Text style={styles.chipText}>{label}</Text>
    </TouchableOpacity>
  );
  const childFolders = Array.from(new Set(
    props.subCategories
      .filter((f) => f.region === newRegion && f.category === newCategory && f.path.length > newPath.length && startsWith(f.path, newPath))
      .map((f) => f.path[newPath.length]),
  ));
  const badFolder = newFolder.trim().length > 0 && !validFolderName(newFolder);
  const pickPlace = (region: Region, category: Category) => {
    setNewRegion(region);
    setNewCategory(category);
    setNewPath([]);
    setNewFolder('');
  };
  const createModal = (
    <Modal visible={creating} transparent animationType="fade" onRequestClose={closeCreate}>
      {/* Top-anchored and never resized for the keyboard: KeyboardAvoidingView here made Android open and close it in a loop. */}
      <View style={styles.backdrop}>
        <ScrollView keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets contentContainerStyle={styles.backdropContent}>
          <View style={styles.card}>
            <Text style={styles.heading}>New Server</Text>
            <Text style={styles.label}>Region</Text>
            <View style={styles.chips}>{REGIONS.map((r) => chip(r, newRegion === r, () => pickPlace(r, newCategory)))}</View>
            <Text style={styles.label}>Category</Text>
            <View style={styles.chips}>{CATEGORIES.map((c) => chip(c, newCategory === c, () => pickPlace(newRegion, c)))}</View>
            <Text style={styles.label}>Sub-Category (Optional — up to {MAX_SUBCATEGORY_DEPTH} levels)</Text>
            <Text style={styles.empty}>{[newCategory, ...newPath].join(' › ')}</Text>
            <View style={styles.chips}>
              {newPath.length > 0 && chip('‹ Up', false, () => { setNewPath(newPath.slice(0, -1)); setNewFolder(''); })}
              {childFolders.map((name) => chip(name, false, () => { setNewPath([...newPath, name]); setNewFolder(''); }))}
            </View>
            {newPath.length < MAX_SUBCATEGORY_DEPTH && (
              <Field placeholder="Or type a new one" maxLength={MAX_SUBCATEGORY_NAME} value={newFolder} onChangeText={setNewFolder} />
            )}
            {badFolder && <Text style={styles.error}>{FOLDER_RULE}</Text>}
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
            <View style={[styles.formRow, { justifyContent: 'flex-end' }]}>
              <Button label="Cancel" color="#1F2430" onPress={closeCreate} />
              <Button label="Create Server" color="#047857" disabled={busy || newName.trim().length < 2 || reservedName || longName || badPin || badFolder} onPress={submitServer} />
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
            {isPro && <Button label="+ New Server" color="#047857" disabled={atServerLimit} onPress={() => openCreate()} />}
            <Button label="Close" color="#1F2430" onPress={props.onClose} />
          </View>
          {localSection}
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.tree}>
            {nearbySection}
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
                {!creating && subFor === null && folderFor === null && message !== '' && <Text style={styles.error}>{message}</Text>}
                {mine.length > 0 && (
                  <Section title={`MY SERVER (${Math.max(owned, mine.length)}/${MAX_SERVERS_PER_USER})`}>{mine.map((s) => serverNode(s, 'mine', 0, true))}</Section>
                )}

                <Section title="PINNED & RECENT (72H)">
                  {Array.from(recent, ([key, entries]) => recentNode(key, entries))}
                  {recent.size === 0 && <Text style={styles.empty}>Channels you join stay here for 72 hours. Star one to keep it.</Text>}
                </Section>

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
                    {q.length > 0 && <Button label="Look up" color="#1F2430" disabled={busy} onPress={search} />}
                  </View>
                  {found && serverNode(found, 'found', 0, true)}
                  {REGIONS.map(regionNode)}
                </Section>
              </>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
        {createModal}
      </SafeAreaView>
    </Modal>
  );
};

const INDENT = 12;

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000000', paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight ?? 24 : 0 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 12 },
  heading: { color: '#FFFFFF', fontSize: 19, fontWeight: '800' },
  quick: { paddingHorizontal: 14, paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: '#21262D' },
  tree: { padding: 14, gap: 18, paddingBottom: 48 },
  sectionTitle: { color: '#9CA3AF', fontSize: 12, fontWeight: '700', letterSpacing: 0.5, marginBottom: 2 },
  region: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8, minHeight: 40, borderBottomWidth: 1, borderBottomColor: '#161B22' },
  regionText: { color: '#93C5FD', fontSize: 14, fontWeight: '700', flexShrink: 1 },
  node: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40, borderRadius: 6 },
  nodeJoined: { backgroundColor: '#07210F' },
  nodeMain: { flex: 1, minWidth: 0, minHeight: 40, justifyContent: 'center', paddingVertical: 5 },
  nodeLine: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  caret: { color: '#9CA3AF', fontSize: 13, width: 12 },
  serverName: { color: '#FFFFFF', fontSize: 15, fontWeight: '700', flexShrink: 1 },
  categoryName: { color: '#E5E7EB', fontSize: 14, fontWeight: '700', flexShrink: 1 },
  folderName: { color: '#FCD34D', fontSize: 14, fontWeight: '600', flexShrink: 1 },
  hash: { color: '#6B7280', fontSize: 15, fontWeight: '700', width: 12 },
  channelName: { color: '#E5E7EB', fontSize: 14, fontWeight: '600', flexShrink: 1 },
  lock: { fontSize: 11 },
  detail: { color: '#6B7280', fontSize: 11 },
  people: { color: '#86EFAC', fontSize: 12, marginLeft: 18, marginTop: 2 },
  count: { color: '#9CA3AF', fontSize: 11 },
  star: { minWidth: 36, minHeight: 40, alignItems: 'center', justifyContent: 'center' },
  joinedText: { color: '#4ADE80' },
  joinedTag: { color: '#4ADE80', fontSize: 10, fontWeight: '800' },
  addButton: { borderWidth: 1, borderColor: '#1E3A8A', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 5 },
  addText: { color: '#60A5FA', fontSize: 11, fontWeight: '700' },
  bleBadge: { color: '#93C5FD', fontSize: 10, fontWeight: '800', borderWidth: 1, borderColor: '#1E3A8A', borderRadius: 4, paddingHorizontal: 5, paddingVertical: 2 },
  formCard: { backgroundColor: '#000000', borderWidth: 1, borderColor: '#F59E0B', borderRadius: 10, padding: 12, gap: 10, marginVertical: 4 },
  formTitle: { color: '#FCD34D', fontSize: 13, fontWeight: '700' },
  formRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.85)' },
  backdropContent: { paddingHorizontal: 18, paddingTop: Platform.OS === 'ios' ? 60 : (StatusBar.currentHeight ?? 24) + 12, paddingBottom: 48 },
  card: { backgroundColor: '#000000', borderWidth: 1, borderColor: '#30363D', borderRadius: 14, padding: 18, gap: 12 },
  label: { color: '#E5E7EB', fontSize: 13, fontWeight: '700' },
  input: { backgroundColor: '#000000', color: '#FFFFFF', paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, borderWidth: 1, borderColor: '#2A303E', fontSize: 15 },
  button: { paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  buttonText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: '#2A303E' },
  chipOn: { borderColor: '#3B82F6', backgroundColor: '#1E3A8A' },
  chipText: { color: '#E5E7EB', fontSize: 12 },
  empty: { color: '#6B7280', fontSize: 12 },
  error: { color: '#FCA5A5', fontSize: 12 },
});
