import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, SafeAreaView, ScrollView, StatusBar, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  CATEGORIES,
  Category,
  HistoryEntry,
  MAIN,
  MAX_SERVERS_PER_USER,
  MAX_SUBCHANNELS_PER_SERVER,
  Visibility,
  VoiceServer,
  createServer,
  createSubChannel,
  lookupServer,
  roomLabel,
} from '../services/servers';
import { LOCAL_TOKENS, Tier } from '../types/session';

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
  <View style={{ gap: 6 }}>
    <Text style={styles.sectionTitle}>{title}</Text>
    {children}
  </View>
);

export const ServerBrowser: React.FC<Props> = (props) => {
  const { visible, tier, authToken, servers, joinedRooms, countOf, cachedPin } = props;
  const isPro = tier === 'pro';
  const owned = props.ownedServers.length;
  const atServerLimit = owned >= MAX_SERVERS_PER_USER;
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

  const submitServer = () => request(async () => {
    const server = await createServer(authToken, { name: newName, category: newCategory, visibility: newVisibility, pin: newPin });
    const room = server.name;
    if (newPin) props.onPinUnlocked(room, newPin);
    setCreating(false);
    setNewName('');
    setNewPin('');
    setOpenCategories((o) => ({ ...o, [server.category]: true }));
    setOpenServers((o) => ({ ...o, [server.id]: true }));
    // Unlisted servers never appear in the tree: keep it on screen.
    if (server.visibility === 'unlisted') setFound(server);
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
      <TouchableOpacity onPress={() => props.onTogglePin(room, hasPin)} hitSlop={8} accessibilityLabel={on ? `Unpin ${room}` : `Pin ${room}`}>
        <Text style={{ color: on ? '#FBBF24' : '#6B7280', fontSize: 18 }}>{on ? '★' : '☆'}</Text>
      </TouchableOpacity>
    );
  };

  /** A channel that is one tap to join. */
  const roomRow = (room: string, label: string, hasPin: boolean, at: string, detail: string, extra?: React.ReactNode, indent = 0) => {
    const isJoined = joined.has(lower(room));
    return (
      <View key={at}>
        <View style={[styles.row, { marginLeft: indent }, isJoined && styles.rowJoined]}>
          <TouchableOpacity disabled={isJoined} onPress={() => join(room, hasPin, at)} style={styles.rowMain}>
            <Text numberOfLines={1} style={styles.rowTitle}>{hasPin ? '🔒 ' : ''}{label}</Text>
            <Text numberOfLines={1} style={styles.rowDetail}>{detail}</Text>
          </TouchableOpacity>
          {isJoined && <Text style={styles.joinedTag}>JOINED</Text>}
          {extra}
        </View>
        {pinRow(at)}
      </View>
    );
  };

  const users = (n: number) => `${n} user${n === 1 ? '' : 's'}`;
  const serverUsers = (s: VoiceServer) => s.subChannels.reduce((sum, c) => sum + countOf(c.roomKey, c.activeCount), 0);

  const q = lower(query.trim());
  /** A server whose name matches shows all its channels, otherwise only the matching ones. */
  const matching = (s: VoiceServer): VoiceServer | null => {
    if (!q || lower(s.name).includes(q) || lower(s.category).includes(q)) return s;
    const subs = s.subChannels.filter((c) => lower(c.name).includes(q) || lower(c.roomKey).includes(q));
    return subs.length > 0 ? { ...s, subChannels: subs } : null;
  };
  const shown = servers.map(matching).filter((s): s is VoiceServer => s !== null);

  const serverRow = (s: VoiceServer, scope: string) => {
    const open = q.length > 0 || openServers[s.id] === true;
    const needsPin = s.hasPin && !cachedPin(s.name);
    const key = `${scope}:${s.id}`;
    const full = s.subChannelCount >= MAX_SUBCHANNELS_PER_SERVER;
    return (
      <View key={key} style={{ gap: 4 }}>
        <View style={styles.row}>
          <TouchableOpacity onPress={() => setOpenServers((o) => ({ ...o, [s.id]: !o[s.id] }))} style={styles.rowMain}>
            <Text numberOfLines={1} style={styles.rowTitle}>
              {open ? '▾' : '▸'} {s.hasPin ? (needsPin ? '🔒' : '🔓') : '🔓'} {s.name}
            </Text>
            <Text style={styles.rowDetail}>
              {s.subChannelCount} / {MAX_SUBCHANNELS_PER_SERVER} sub-channels · {users(serverUsers(s))} online{s.visibility === 'unlisted' ? ' · unlisted' : ''}
            </Text>
          </TouchableOpacity>
          {star(s.name, s.hasPin)}
          <Button
            label="+ Sub-Channel"
            color="#1F2430"
            disabled={full}
            onPress={() => {
              setSubFor(subFor === key ? null : key);
              setSubName('');
              setSubPin('');
              setMessage('');
              setOpenServers((o) => ({ ...o, [s.id]: true }));
            }}
          />
        </View>
        {subFor === key && !full && (
          <View style={styles.formCard}>
            <Field placeholder="Sub-channel name" maxLength={24} value={subName} onChangeText={setSubName} autoFocus />
            {needsPin && <Field placeholder="Server PIN" keyboardType="number-pad" secureTextEntry value={subPin} onChangeText={setSubPin} />}
            {message !== '' && <Text style={styles.error}>{message}</Text>}
            <View style={styles.formRow}>
              <Button label="Add" color="#047857" disabled={busy || subName.trim().length < 2 || (needsPin && !subPin.trim())} onPress={() => submitSubChannel(s)} />
              <Button label="Cancel" color="#1F2430" onPress={() => setSubFor(null)} />
            </View>
          </View>
        )}
        {open && s.subChannels.map((c) =>
          roomRow(c.roomKey, c.name, s.hasPin, `${key}:${c.id}`, users(countOf(c.roomKey, c.activeCount)), c.name === MAIN ? undefined : star(c.roomKey, s.hasPin), 18))}
      </View>
    );
  };

  const recent = props.history
    .filter((e) => !q || lower(e.room).includes(q))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastJoinedAt - a.lastJoinedAt);

  const nearbySection = (
    <Section title="NEARBY BLE MESH">
      {props.nearby.filter((n) => !q || lower(n.name).includes(q)).map((n) =>
        roomRow(n.name, n.name, n.hasPin, `near:${n.name}`, n.count > 0 ? `${users(n.count)} · in BLE range` : 'In BLE range'))}
      {props.nearby.length === 0 && <Text style={styles.empty}>No channels detected nearby.</Text>}
    </Section>
  );

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={props.onClose}>
      <SafeAreaView style={styles.screen}>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.header}>
            <Text style={styles.heading}>Servers</Text>
            <Button label="Close" color="#1F2430" onPress={props.onClose} />
          </View>
          {isPro && (
            <View style={[styles.formRow, { paddingHorizontal: 14, paddingBottom: 8 }]}>
              <Field
                style={{ flex: 1 }}
                placeholder="Search or exact server name"
                value={query}
                onChangeText={(text) => { setQuery(text); setFound(null); setMessage(''); }}
                returnKeyType="search"
                onSubmitEditing={() => { if (q) search(); }}
              />
              <Button label="+ New Server" color="#047857" disabled={atServerLimit} onPress={() => { setCreating(!creating); setMessage(''); }} />
            </View>
          )}
          {isPro && atServerLimit && (
            <Text style={[styles.empty, { paddingHorizontal: 14 }]}>
              {owned} of {MAX_SERVERS_PER_USER} server used · {props.ownedServers.join(', ')}
            </Text>
          )}
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 14, gap: 18, paddingBottom: 48 }}>
            {!isPro ? (
              <>
                <Section title="CHANNELS">
                  {props.freeRooms.map((r) => roomRow(r.name, r.name, false, `free:${r.name}`, users(r.count)))}
                </Section>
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
                {creating && !atServerLimit && (
                  <View style={styles.formCard}>
                    <Text style={styles.formTitle}>New server</Text>
                    <Field placeholder="Server name" maxLength={32} value={newName} onChangeText={setNewName} />
                    <View style={styles.chips}>
                      {CATEGORIES.map((c) => (
                        <TouchableOpacity key={c} onPress={() => setNewCategory(c)} style={[styles.chip, newCategory === c && styles.chipOn]}>
                          <Text style={styles.chipText}>{c}</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                    <View style={styles.chips}>
                      {(['public', 'unlisted'] as const).map((v) => (
                        <TouchableOpacity key={v} onPress={() => setNewVisibility(v)} style={[styles.chip, newVisibility === v && styles.chipOn]}>
                          <Text style={styles.chipText}>{v === 'public' ? 'Public' : 'Unlisted (exact name only)'}</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                    <Field placeholder="4-digit PIN (optional)" keyboardType="number-pad" maxLength={4} secureTextEntry value={newPin} onChangeText={setNewPin} />
                    {message !== '' && <Text style={styles.error}>{message}</Text>}
                    <Button label="Create Server" color="#047857" disabled={busy || newName.trim().length < 2 || (newPin.length > 0 && !/^\d{4}$/.test(newPin))} onPress={submitServer} />
                  </View>
                )}
                {q.length > 0 && <Button label={`Look up "${query.trim()}" by exact name`} color="#1F2430" disabled={busy} onPress={search} />}
                {!creating && subFor === null && message !== '' && <Text style={styles.error}>{message}</Text>}
                {found && <Section title="LOOKUP RESULT">{serverRow(found, 'found')}</Section>}

                <Section title="PINNED & RECENT (72H)">
                  {recent.map((e) =>
                    roomRow(e.room, roomLabel(e.room), e.hasPin, `recent:${e.room}`, `${e.pinned ? 'Pinned · ' : ''}${ago(e.lastJoinedAt)}`, star(e.room, e.hasPin)))}
                  {recent.length === 0 && <Text style={styles.empty}>Channels you join stay here for 72 hours. Star one to keep it.</Text>}
                </Section>

                {nearbySection}

                <Section title={props.online ? 'ACTIVE SERVERS' : 'SERVERS (OFFLINE COPY)'}>
                  {CATEGORIES.map((category) => {
                    const inCategory = shown.filter((s) => s.category === category);
                    if (q && inCategory.length === 0) return null;
                    const open = q.length > 0 || (openCategories[category] ?? inCategory.length > 0);
                    const online = inCategory.reduce((sum, s) => sum + serverUsers(s), 0);
                    return (
                      <View key={category} style={{ gap: 4 }}>
                        <TouchableOpacity onPress={() => setOpenCategories((o) => ({ ...o, [category]: !open }))} style={styles.category}>
                          <Text style={styles.categoryText}>{open ? '▾' : '▸'} {category}</Text>
                          <Text style={styles.rowDetail}>
                            {inCategory.length} server{inCategory.length === 1 ? '' : 's'} · {users(online)}
                          </Text>
                        </TouchableOpacity>
                        {open && inCategory.map((s) => serverRow(s, 'tree'))}
                      </View>
                    );
                  })}
                </Section>
              </>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000000', paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight ?? 24 : 0 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 12 },
  heading: { color: '#FFFFFF', fontSize: 19, fontWeight: '800' },
  sectionTitle: { color: '#9CA3AF', fontSize: 12, fontWeight: '700', letterSpacing: 0.5 },
  category: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8, paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: '#21262D' },
  categoryText: { color: '#93C5FD', fontSize: 14, fontWeight: '700', flexShrink: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#000000', borderWidth: 1, borderColor: '#2A2F3A', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
  rowJoined: { borderColor: '#22C55E' },
  rowMain: { flex: 1, minWidth: 0 },
  rowTitle: { color: '#FFFFFF', fontSize: 14, fontWeight: '600' },
  rowDetail: { color: '#9CA3AF', fontSize: 11, marginTop: 1 },
  joinedTag: { color: '#4ADE80', fontSize: 10, fontWeight: '800' },
  formCard: { backgroundColor: '#000000', borderWidth: 1, borderColor: '#F59E0B', borderRadius: 10, padding: 12, gap: 10, marginTop: 4 },
  formTitle: { color: '#FCD34D', fontSize: 13, fontWeight: '700' },
  formRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: { backgroundColor: '#000000', color: '#FFFFFF', paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, borderWidth: 1, borderColor: '#2A303E', fontSize: 15 },
  button: { paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  buttonText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8, borderWidth: 1, borderColor: '#2A303E' },
  chipOn: { borderColor: '#3B82F6', backgroundColor: '#1E3A8A' },
  chipText: { color: '#E5E7EB', fontSize: 12 },
  empty: { color: '#6B7280', fontSize: 12 },
  error: { color: '#FCA5A5', fontSize: 12 },
});
