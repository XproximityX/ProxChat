import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, SafeAreaView, ScrollView, StatusBar, StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  CATEGORIES,
  Category,
  HistoryEntry,
  MAIN,
  MAX_SERVERS_PER_USER,
  MAX_SERVER_NAME,
  MAX_SUBCHANNELS_PER_SERVER,
  Visibility,
  VoiceServer,
  createServer,
  createSubChannel,
  lookupServer,
  roomLabel,
  serverNameOf,
  subNameOf,
} from '../services/servers';
import { LOCAL_TOKENS, Tier, isFreeChannel } from '../types/session';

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
  /** False while the tree shown is a cached one. */
  online: boolean;
  history: HistoryEntry[];
  nearby: NearbyRoom[];
  /** Alpha and Bravo, for T1 FREE and relays. */
  freeRooms: NearbyRoom[];
  wanRemainingSec: number | null;
  joinedRooms: string[];
  countOf: (room: string, serverCount: number) => number;
  cachedPin: (room: string) => string;
  onJoin: (room: string, pin: string, hasPin: boolean) => Promise<BrowserJoinResult>;
  onTogglePin: (room: string, hasPin: boolean) => void;
  onPinUnlocked: (room: string, pin: string) => void;
  onRefresh: () => void;
}

const lower = (s: string) => s.toLowerCase();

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
  const [openCategories, setOpenCategories] = useState<Record<string, boolean>>({});
  const [openServers, setOpenServers] = useState<Record<string, boolean>>({});
  const [found, setFound] = useState<VoiceServer | null>(null);
  /** Channel waiting for its PIN; `at` is the row the field appears under. */
  const [pinFor, setPinFor] = useState<{ room: string; at: string } | null>(null);
  const [pin, setPin] = useState('');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCategory, setNewCategory] = useState<Category>('General');
  const [newVisibility, setNewVisibility] = useState<Visibility>('public');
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

  const openCreate = () => {
    setNewName('');
    setNewCategory('General');
    setNewVisibility('public');
    setNewPin('');
    setSubFor(null);
    setMessage('');
    setCreating(true);
  };

  const closeCreate = () => {
    setCreating(false);
    setMessage('');
  };

  const submitServer = () => request(async () => {
    const server = await createServer(authToken, { name: newName, category: newCategory, visibility: newVisibility, pin: newPin });
    const room = server.name;
    if (newPin) props.onPinUnlocked(room, newPin);
    setCreating(false);
    setOpenServers((o) => ({ ...o, [server.id]: true }));
    await props.onJoin(room, newPin, server.hasPin);
    props.onRefresh();
  });

  const submitSubChannel = (server: VoiceServer) => request(async () => {
    const serverPin = server.hasPin ? cachedPin(server.name) || subPin.trim() : '';
    const updated = await createSubChannel(authToken, server.id, subName, serverPin);
    if (serverPin) props.onPinUnlocked(server.name, serverPin);
    setSubFor(null);
    setSubName('');
    setSubPin('');
    setFound((f) => (f?.id === updated.id ? updated : f));
    const added = updated.subChannels[updated.subChannels.length - 1];
    await props.onJoin(added.roomKey, serverPin, updated.hasPin);
    props.onRefresh();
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
          <Field style={{ flex: 1 }} placeholder="PIN (4)" keyboardType="number-pad" secureTextEntry autoFocus value={pin} onChangeText={setPin} />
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
            {names.length > 0 && <Text style={styles.people}>● {names.join(', ')}</Text>}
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

  /** "+ Add Sub-Channel (X/8)", which turns into its form. */
  const addSubRow = (s: VoiceServer, key: string, depth: number) => {
    const full = s.subChannelCount >= MAX_SUBCHANNELS_PER_SERVER;
    const needsPin = s.hasPin && !cachedPin(s.name);
    if (subFor === key && !full) {
      return (
        <View style={[styles.formCard, { marginLeft: depth * INDENT }]}>
          <Field placeholder="Sub-channel name" maxLength={24} value={subName} onChangeText={setSubName} autoFocus />
          {needsPin && <Field placeholder="Server PIN" keyboardType="number-pad" secureTextEntry value={subPin} onChangeText={setSubPin} />}
          {message !== '' && <Text style={styles.error}>{message}</Text>}
          <View style={styles.formRow}>
            <Button label="Add" color="#047857" disabled={busy || subName.trim().length < 2 || (needsPin && !subPin.trim())} onPress={() => submitSubChannel(s)} />
            <Button label="Cancel" color="#1F2430" onPress={() => { setSubFor(null); setMessage(''); }} />
          </View>
        </View>
      );
    }
    return (
      <TouchableOpacity
        disabled={full}
        onPress={() => { setSubFor(key); setSubName(''); setSubPin(''); setMessage(''); }}
        style={[styles.node, styles.action, { paddingLeft: depth * INDENT }]}
      >
        <Text style={[styles.actionText, full && { color: '#6B7280' }]}>
          + Add Sub-Channel ({s.subChannelCount}/{MAX_SUBCHANNELS_PER_SERVER})
        </Text>
      </TouchableOpacity>
    );
  };

  /** A server with its channels, open until closed. */
  const serverNode = (s: VoiceServer, scope: string, depth = 0) => {
    const key = `${scope}:${s.id}`;
    const open = q.length > 0 || (openServers[s.id] ?? true);
    return (
      <View key={key}>
        {serverLine(
          s.name,
          open,
          () => setOpenServers((o) => ({ ...o, [s.id]: !open })),
          depth,
          `${serverUsers(s)} online${s.visibility === 'unlisted' ? ' · unlisted' : ''}`,
          s.hasPin,
          star(s.name, s.hasPin),
        )}
        {open && s.subChannels.map((c) => channelRow({
          room: c.roomKey,
          label: c.name,
          hasPin: s.hasPin,
          at: `${key}:${c.id}`,
          count: countOf(c.roomKey, c.activeCount),
          depth: depth + 1,
          extra: c.name === MAIN ? undefined : star(c.roomKey, s.hasPin),
        }))}
        {open && addSubRow(s, key, depth + 1)}
      </View>
    );
  };

  const q = lower(query.trim());
  /** A server whose name matches shows all its channels, otherwise only the matching ones. */
  const matching = (s: VoiceServer): VoiceServer | null => {
    if (!q || lower(s.name).includes(q) || lower(s.category).includes(q)) return s;
    const subs = s.subChannels.filter((c) => lower(c.name).includes(q) || lower(c.roomKey).includes(q));
    return subs.length > 0 ? { ...s, subChannels: subs } : null;
  };

  const ownedNames = new Set(props.ownedServers.map(lower));
  // A server without `myServers` only gives the names: take what the public tree has of them.
  const mine = (props.myServers.length > 0 ? props.myServers : servers.filter((s) => ownedNames.has(lower(s.name))))
    .filter((s) => !isFreeChannel(s.name));
  const mineNames = new Set(mine.map((s) => lower(s.name)));
  /** Servers of their own already shown above are left out below. */
  const community = servers
    .filter((s) => !isFreeChannel(s.name) && !mineNames.has(lower(s.name)))
    .map(matching)
    .filter((s): s is VoiceServer => s !== null);

  /** Remembered channels grouped by server: pinned first, then the latest. */
  const recent = new Map<string, HistoryEntry[]>();
  for (const e of [...props.history].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastJoinedAt - a.lastJoinedAt)) {
    const key = lower(serverNameOf(e.room));
    if (isFreeChannel(serverNameOf(e.room)) || mineNames.has(key) || (q && !lower(e.room).includes(q))) continue;
    recent.set(key, [...(recent.get(key) ?? []), e]);
  }

  const recentNode = (key: string, entries: HistoryEntry[]) => {
    const name = serverNameOf(entries[0].room);
    const open = q.length > 0 || !closedRecent[key];
    const listed = servers.find((s) => lower(s.name) === key);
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
  const quickAccess = (
    <View style={styles.quick}>
      <Text style={styles.sectionTitle}>QUICK ACCESS</Text>
      {props.freeRooms.map((r) => {
        const server = isPro ? servers.find((s) => lower(s.name) === lower(r.name)) : undefined;
        return (
          <View key={r.name}>
            {channelRow({ room: r.name, label: r.name, hasPin: false, at: `free:${r.name}`, count: r.count, detail: '(Default)' })}
            {server?.subChannels.filter((c) => c.name !== MAIN).map((c) => channelRow({
              room: c.roomKey, label: c.name, hasPin: false, at: `free:${c.id}`, count: countOf(c.roomKey, c.activeCount), depth: 1,
            }))}
          </View>
        );
      })}
    </View>
  );

  const nearby = props.nearby.filter((n) => !q || lower(n.name).includes(q));
  const nearbySection = (
    <Section title="NEARBY BLE MESH">
      {nearby.map((n) => channelRow({ room: n.name, label: roomLabel(n.name), hasPin: n.hasPin, at: `near:${n.name}`, count: n.count, detail: 'in BLE range' }))}
      {nearby.length === 0 && <Text style={styles.empty}>No channels detected nearby.</Text>}
    </Section>
  );

  const badPin = newPin.length > 0 && !/^\d{4}$/.test(newPin);
  const createModal = (
    <Modal visible={creating} transparent animationType="fade" onRequestClose={closeCreate}>
      <KeyboardAvoidingView style={styles.backdrop} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <View style={styles.card}>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 18, gap: 12 }}>
            <Text style={styles.heading}>New Server</Text>
            <Text style={styles.label}>Server name</Text>
            <Field placeholder="e.g. Dig Crew" maxLength={MAX_SERVER_NAME} value={newName} onChangeText={setNewName} />
            <Text style={styles.label}>Category</Text>
            <View style={styles.chips}>
              {CATEGORIES.map((c) => (
                <TouchableOpacity key={c} onPress={() => setNewCategory(c)} style={[styles.chip, newCategory === c && styles.chipOn]} accessibilityState={{ selected: newCategory === c }}>
                  <Text style={styles.chipText}>{c}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <View style={styles.toggleRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.label}>Unlisted</Text>
                <Text style={styles.empty}>
                  {newVisibility === 'public' ? 'Off: public, everyone can browse to it.' : 'On: found only by its exact name.'}
                </Text>
              </View>
              <Switch accessibilityLabel="Unlisted" value={newVisibility === 'unlisted'} onValueChange={(on) => setNewVisibility(on ? 'unlisted' : 'public')} />
            </View>
            <Text style={styles.label}>4-Digit PIN (Optional — leave blank for open)</Text>
            <Field placeholder="Blank = open" keyboardType="number-pad" maxLength={4} secureTextEntry value={newPin} onChangeText={setNewPin} />
            {badPin && <Text style={styles.error}>The PIN needs 4 digits.</Text>}
            {message !== '' && <Text style={styles.error}>{message}</Text>}
            <View style={[styles.formRow, { justifyContent: 'flex-end' }]}>
              <Button label="Cancel" color="#1F2430" onPress={closeCreate} />
              <Button label="Create Server" color="#047857" disabled={busy || newName.trim().length < 2 || badPin} onPress={submitServer} />
            </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={props.onClose}>
      <SafeAreaView style={styles.screen}>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.header}>
            <Text style={[styles.heading, { flex: 1 }]}>Servers</Text>
            {isPro && <Button label="+ New Server" color="#047857" disabled={atServerLimit} onPress={openCreate} />}
            <Button label="Close" color="#1F2430" onPress={props.onClose} />
          </View>
          {quickAccess}
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.tree}>
            {!isPro ? (
              <>
                {nearbySection}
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
                {!creating && subFor === null && message !== '' && <Text style={styles.error}>{message}</Text>}
                {mine.length > 0 && (
                  <Section title={`MY SERVER (${Math.max(owned, mine.length)}/${MAX_SERVERS_PER_USER})`}>{mine.map((s) => serverNode(s, 'mine'))}</Section>
                )}

                <Section title="PINNED & RECENT (72H)">
                  {Array.from(recent, ([key, entries]) => recentNode(key, entries))}
                  {recent.size === 0 && <Text style={styles.empty}>Channels you join stay here for 72 hours. Star one to keep it.</Text>}
                </Section>

                {nearbySection}

                <Section title={props.online ? 'COMMUNITY SERVERS' : 'COMMUNITY SERVERS (OFFLINE COPY)'}>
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
                  {found && serverNode(found, 'found')}
                  {CATEGORIES.map((category) => {
                    const inCategory = community.filter((s) => s.category === category);
                    if (q && inCategory.length === 0) return null;
                    const open = q.length > 0 || (openCategories[category] ?? inCategory.length > 0);
                    const online = inCategory.reduce((sum, s) => sum + serverUsers(s), 0);
                    return (
                      <View key={category}>
                        <TouchableOpacity onPress={() => setOpenCategories((o) => ({ ...o, [category]: !open }))} style={styles.category} accessibilityState={{ expanded: open }}>
                          <Text style={styles.categoryText}>{open ? '▾' : '▸'} {category}</Text>
                          <Text style={styles.detail}>
                            {inCategory.length} server{inCategory.length === 1 ? '' : 's'} · {online} online
                          </Text>
                        </TouchableOpacity>
                        {open && inCategory.map((s) => serverNode(s, 'tree', 1))}
                      </View>
                    );
                  })}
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

const INDENT = 18;

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000000', paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight ?? 24 : 0 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 12 },
  heading: { color: '#FFFFFF', fontSize: 19, fontWeight: '800' },
  quick: { paddingHorizontal: 14, paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: '#21262D' },
  tree: { padding: 14, gap: 18, paddingBottom: 48 },
  sectionTitle: { color: '#9CA3AF', fontSize: 12, fontWeight: '700', letterSpacing: 0.5, marginBottom: 2 },
  category: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8, minHeight: 40, borderBottomWidth: 1, borderBottomColor: '#161B22' },
  categoryText: { color: '#93C5FD', fontSize: 14, fontWeight: '700', flexShrink: 1 },
  node: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40, borderRadius: 6 },
  nodeJoined: { backgroundColor: '#07210F' },
  nodeMain: { flex: 1, minWidth: 0, minHeight: 40, justifyContent: 'center', paddingVertical: 5 },
  nodeLine: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  caret: { color: '#9CA3AF', fontSize: 13, width: 12 },
  serverName: { color: '#FFFFFF', fontSize: 15, fontWeight: '700', flexShrink: 1 },
  hash: { color: '#6B7280', fontSize: 15, fontWeight: '700', width: 12 },
  channelName: { color: '#E5E7EB', fontSize: 14, fontWeight: '600', flexShrink: 1 },
  lock: { fontSize: 11 },
  detail: { color: '#6B7280', fontSize: 11 },
  people: { color: '#86EFAC', fontSize: 12, marginLeft: 18, marginTop: 2 },
  count: { color: '#9CA3AF', fontSize: 11 },
  star: { minWidth: 36, minHeight: 40, alignItems: 'center', justifyContent: 'center' },
  joinedText: { color: '#4ADE80' },
  joinedTag: { color: '#4ADE80', fontSize: 10, fontWeight: '800' },
  action: { paddingVertical: 4 },
  actionText: { color: '#60A5FA', fontSize: 13, fontWeight: '600', marginLeft: 18 },
  formCard: { backgroundColor: '#000000', borderWidth: 1, borderColor: '#F59E0B', borderRadius: 10, padding: 12, gap: 10, marginVertical: 4 },
  formTitle: { color: '#FCD34D', fontSize: 13, fontWeight: '700' },
  formRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', justifyContent: 'center', padding: 18 },
  card: { maxHeight: '100%', backgroundColor: '#000000', borderWidth: 1, borderColor: '#30363D', borderRadius: 14, overflow: 'hidden' },
  label: { color: '#E5E7EB', fontSize: 13, fontWeight: '700' },
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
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
