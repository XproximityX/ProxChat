import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  LayoutChangeEvent,
  Platform,
  SafeAreaView,
  StatusBar,
  KeyboardAvoidingView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import type { BrowserJoinResult } from '../components/ServerBrowser';
import { useHeartbeat } from '../hooks/useHeartbeat';
import type { MeshPeer } from '../mesh/MeshRelayManager';
import { MAX_RELAY_PROXIES } from '../mesh/WanBridge';
import { RelayEvent, RelayPeer, useRelayStats } from '../mesh/useRelayStats';
import { PROXNODE_HOST } from '../config/serverEndpoints';
import { roomLabel } from '../services/servers';
import { callsignOf, sameNode, splitNode } from '../utils/identity';
import { colors, hairline, radius, size, space, tabular } from '../theme/tokens';

const GOLD = colors.gold;
const CYAN = '#06B6D4';
const GREEN = colors.success;
const RING = '#1A1A1A';

const CENTER_SIZE = 96;
const NODE_W = 72;
const NODE_H = 44;
const PULSE_MS = 700;
/** Peers drawn on the map; the rest only count in the stats bar. */
const MAX_NODES = 14;
/** Destinations a single relayed packet is animated to. */
const MAX_PULSE_TARGETS = 4;
const SIM_PACKET_MS = 450;

/** What SIMULATE draws instead of the radio: 4 direct and 4 two-hop Pro users, all of them bridged. */
const SIM_PEERS: RelayPeer[] = ([
  ['Kauri:1a2f', 1, -47], ['Tui:7c03', 1, -52], ['Weka:b911', 1, -44], ['Rimu:04de', 1, -49],
  ['Pukeko:5e6a', 2, -84], ['Matai:c27b', 2, -81], ['Kea:93f0', 2, -86], ['Totara:2d58', 2, -83],
] as const).map(([name, hops, rssi]) => ({ id: `sim-${name}`, name, role: 'peer', channel: 'Site/Main', hops, rssi }));
const SIM_BRIDGED = SIM_PEERS.map((p) => callsignOf(p.name));

/** The Mesh Radar's preview: peers spread over local and server channels, and two idle relays. */
const SIM_CHANNELS = ['Alpha', 'Alpha', 'Bravo', '', 'Bravo', 'ProxNode/Demo', 'ProxNode/Demo', ''];
const SIM_RADAR_PEERS: RelayPeer[] = SIM_PEERS.map((p, i) => ({ ...p, channel: SIM_CHANNELS[i] }));
const isSimulatedRoom = (name: string) => name.startsWith('ProxNode/');

export interface RadarRoom {
  name: string;
  hasPin: boolean;
}

/** Turns the relay's own display into the Mesh Radar, from which channels are joined. */
export interface RadarControls {
  /** Channels known to be nearby, offered even when no peer on the map is on them. */
  rooms: readonly RadarRoom[];
  joinedRooms: readonly string[];
  /** The channel a peer's mesh channel field stands for; null if it cannot be told. */
  resolve: (wire: string) => RadarRoom | null;
  /** `pin` is what was typed here, '' if nothing. */
  onJoin: (room: RadarRoom, pin: string) => Promise<BrowserJoinResult>;
}

interface Point { x: number; y: number }

interface RelayNodeScreenProps {
  /** This relay's callsign and device suffix. */
  label: string;
  deviceTag?: string;
  peers: readonly MeshPeer[];
  meshOn: boolean;
  /** proxnode.co.nz answers. */
  online: boolean;
  /** Pro users whose channel this phone is carrying to WAN. */
  carrying: string[];
  onExit: () => void;
  interactive?: RadarControls;
}

const bare = (name: string) => name.replace(/^(GW|P2P):/, '');

const channelTag = (peer: RelayPeer) => {
  if (peer.role === 'gateway') return 'GW';
  const name = peer.channel.split('/').pop() ?? '';
  return name ? name.toUpperCase() : '—';
};

const duration = (sec: number) =>
  [Math.floor(sec / 3600), Math.floor(sec / 60) % 60, sec % 60].map((n) => String(n).padStart(2, '0')).join(':');

const Link: React.FC<{ from: Point; to: Point; color: string; opacity?: number }> = ({ from, to, color, opacity = 0.35 }) => {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  return (
    <View
      pointerEvents="none"
      style={{
        position: 'absolute',
        left: (from.x + to.x - length) / 2,
        top: (from.y + to.y) / 2,
        width: length,
        height: 1,
        backgroundColor: color,
        opacity,
        transform: [{ rotate: `${Math.atan2(to.y - from.y, to.x - from.x)}rad` }],
      }}
    />
  );
};

const Ring: React.FC<{ center: Point; r: number; label: string }> = ({ center, r, label }) => (
  <View
    pointerEvents="none"
    style={[styles.ring, { left: center.x - r, top: center.y - r, width: r * 2, height: r * 2, borderRadius: r }]}
  >
    <Text style={styles.ringLabel}>{label}</Text>
  </View>
);

/** A glowing dot that travels source → this relay → destination once, then reports itself done. */
const Pulse: React.FC<{ path: Point[]; color: string; onDone: () => void }> = ({ path, color, onDone }) => {
  const t = useRef(new Animated.Value(0)).current;
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useEffect(() => {
    const anim = Animated.timing(t, { toValue: path.length - 1, duration: PULSE_MS, easing: Easing.linear, useNativeDriver: true });
    anim.start(({ finished }) => { if (finished) doneRef.current(); });
    return () => anim.stop();
  }, [t]);
  const inputRange = path.map((_, i) => i);
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.pulse,
        { borderColor: color, backgroundColor: color },
        {
          transform: [
            { translateX: t.interpolate({ inputRange, outputRange: path.map((p) => p.x - 7) }) },
            { translateY: t.interpolate({ inputRange, outputRange: path.map((p) => p.y - 7) }) },
          ],
        },
      ]}
    />
  );
};

/** Radar sweep and expanding ring while nobody is in range. */
const Sweep: React.FC<{ center: Point; r: number }> = ({ center, r }) => {
  const turn = useRef(new Animated.Value(0)).current;
  const wave = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const spin = Animated.loop(Animated.timing(turn, { toValue: 1, duration: 3200, easing: Easing.linear, useNativeDriver: true }));
    const ripple = Animated.loop(Animated.timing(wave, { toValue: 1, duration: 2200, easing: Easing.out(Easing.quad), useNativeDriver: true }));
    spin.start();
    ripple.start();
    return () => { spin.stop(); ripple.stop(); };
  }, [turn, wave]);
  const box = { position: 'absolute' as const, left: center.x - r, top: center.y - r, width: r * 2, height: r * 2 };
  return (
    <>
      <Animated.View
        pointerEvents="none"
        style={[box, { borderRadius: r, borderWidth: 1, borderColor: CYAN, opacity: wave.interpolate({ inputRange: [0, 1], outputRange: [0.7, 0] }), transform: [{ scale: wave.interpolate({ inputRange: [0, 1], outputRange: [0.2, 1] }) }] }]}
      />
      {/* The box turns about its middle, so each arm pivots on this relay. The fainter arms trail the first. */}
      <Animated.View pointerEvents="none" style={[box, { transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] }]}>
        {[0.8, 0.4, 0.18].map((opacity, i) => (
          <View key={opacity} style={[StyleSheet.absoluteFill, { transform: [{ rotate: `${-7 * i}deg` }] }]}>
            <View style={{ position: 'absolute', left: r - 1, top: 0, width: 2, height: r, backgroundColor: CYAN, opacity }} />
          </View>
        ))}
      </Animated.View>
    </>
  );
};

/** Places peers around this relay, leaving the top free for the WAN gateway. Direct neighbours on the inner ring. */
function layout(peers: RelayPeer[], center: Point, inner: number, outer: number): Map<string, Point> {
  const out = new Map<string, Point>();
  for (const near of [true, false]) {
    const ring = peers.filter((p) => (p.hops <= 1) === near);
    ring.forEach((p, i) => {
      // Clockwise from the top, over 50°..310°; the outer ring is offset so that its nodes do not hide inner ones.
      const share = (i + (near ? 0.5 : 0.25)) / (near ? ring.length : ring.length + 0.25);
      const angle = ((50 + 260 * share) * Math.PI) / 180;
      // -40 dBm or better sits 10 px inside the ring, -90 or worse 10 px outside.
      const signal = Math.min(1, Math.max(0, ((p.rssi ?? -65) + 90) / 50));
      const r = (near ? inner : outer) + 10 - 20 * signal;
      out.set(p.id, { x: center.x + r * Math.sin(angle), y: center.y - r * Math.cos(angle) });
    });
  }
  return out;
}

export const RelayNodeScreen: React.FC<RelayNodeScreenProps> = ({
  label, deviceTag, peers: meshPeers, meshOn, online, carrying, onExit, interactive,
}) => {
  const simPeers = interactive ? SIM_RADAR_PEERS : SIM_PEERS;
  const stats = useRelayStats(meshPeers);
  /** Display only: the radio and the bridge carry on underneath. */
  const [simulate, setSimulate] = useState(false);
  const [sim, setSim] = useState<{ tick: number; seen: Record<string, number> }>({ tick: 0, seen: {} });
  const active = simulate || meshOn;
  const real = meshOn ? [...stats.peers].sort((a, b) => (a.id < b.id ? -1 : 1)) : [];
  const peers = simulate ? simPeers.map((p) => ({ ...p, seenAt: sim.seen[p.id] })) : real;
  const shown = peers.slice(0, MAX_NODES);
  const bridged = simulate ? SIM_BRIDGED : carrying;
  const gatewayOnline = simulate || (online && meshOn);
  const relayed = simulate ? sim.tick : stats.relayed;
  const beat = useHeartbeat(active);

  useEffect(() => {
    if (!simulate) return;
    const timer = setInterval(() => setSim((s) => {
      const from = SIM_PEERS[s.tick % SIM_PEERS.length];
      return { tick: s.tick + 1, seen: { ...s.seen, [from.id]: Date.now() } };
    }), SIM_PACKET_MS);
    return () => clearInterval(timer);
  }, [simulate]);

  const [canvas, setCanvas] = useState({ width: 0, height: 0 });
  const onLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    setCanvas({ width, height });
  };

  const startedRef = useRef(Date.now());
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const center: Point = { x: canvas.width / 2, y: canvas.height / 2 + 18 };
  const outer = Math.max(80, Math.min(canvas.width / 2 - NODE_W / 2 - 4, canvas.height / 2 - 52));
  const inner = Math.max(CENTER_SIZE / 2 + 28, outer * 0.62);
  const gateway: Point = { x: center.x, y: 26 };
  const positions = layout(shown, center, inner, outer);

  /** The direct neighbour a simulated two-hop peer is drawn behind. Real peers report no route. */
  const parentOf = (p: RelayPeer): Point | undefined => {
    if (!simulate || p.hops <= 1) return undefined;
    const at = positions.get(p.id) as Point;
    const distance = (q: Point) => Math.hypot(q.x - at.x, q.y - at.y);
    return shown.filter((n) => n.hops <= 1).map((n) => positions.get(n.id) as Point).sort((a, b) => distance(a) - distance(b))[0];
  };

  const [pulses, setPulses] = useState<{ key: string; path: Point[]; color: string }[]>([]);
  const eventRef = useRef<RelayEvent | null>(null);
  useEffect(() => {
    const event = stats.event;
    if (!event || event === eventRef.current || !canvas.width) return;
    eventRef.current = event;
    if (simulate) return;
    const source = shown.find((p) => sameNode(bare(p.name), bare(event.sender)));
    const from = event.via === 'wan' ? gateway : source && positions.get(source.id);
    const targets = event.via === 'up'
      ? [gateway]
      : shown.filter((p) => p !== source).slice(0, MAX_PULSE_TARGETS).map((p) => positions.get(p.id) as Point);
    const color = event.via === 'ble' ? CYAN : GREEN;
    // A talker beyond the map (a WAN user, or a node already gone) starts at this relay.
    const next = targets.map((to, i) => ({ key: `${event.seq}-${i}`, color, path: from ? [from, center, to] : [center, to] }));
    setPulses((prev) => [...prev.slice(-8), ...next]);
  }, [stats.event]);

  // Simulated packets take turns going up to the gateway and coming down from it.
  useEffect(() => {
    if (!simulate || sim.tick === 0 || !canvas.width) return;
    const peer = simPeers[(sim.tick - 1) % simPeers.length];
    const parent = parentOf(peer);
    const up = [positions.get(peer.id) as Point, ...(parent ? [parent] : []), center, gateway];
    const path = sim.tick % 2 ? up : up.reverse();
    setPulses((prev) => [...prev.slice(-8), { key: `sim-${sim.tick}`, color: sim.tick % 2 ? CYAN : GREEN, path }]);
  }, [sim.tick]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const toggleSimulate = () => {
    setSimulate((on) => !on);
    setSim({ tick: 0, seen: {} });
    setPulses([]);
    setSelectedId(null);
    setPinRoom(null);
    setNotice('');
  };
  const selected = peers.find((p) => p.id === selectedId);
  const seen = selected?.seenAt === undefined ? '—' : `${Math.max(0, Math.round((now - selected.seenAt) / 1000))}s ago`;
  const isCarried = (p: RelayPeer) => bridged.some((name) => sameNode(bare(p.name), name));
  /** Gold on the radar: gateways, and relays that sit on no channel. */
  const isRelay = (p: RelayPeer) => p.role === 'gateway' || !p.channel;

  const roomOf = (wire: string): RadarRoom | null =>
    !wire ? null : simulate && isSimulatedRoom(wire) ? { name: wire, hasPin: false } : interactive?.resolve(wire) ?? null;
  /** Channels in reach, with how many peers on the map are on each. */
  const channels = new Map<string, RadarRoom & { peers: number }>();
  if (interactive) {
    for (const room of simulate ? [] : interactive.rooms) channels.set(room.name.toLowerCase(), { ...room, peers: 0 });
    for (const p of peers) {
      const room = roomOf(p.channel);
      if (!room) continue;
      const key = room.name.toLowerCase();
      channels.set(key, { ...room, peers: (channels.get(key)?.peers ?? 0) + 1 });
    }
  }
  const isJoined = (name: string) => Boolean(interactive?.joinedRooms.some((r) => r.toLowerCase() === name.toLowerCase()));

  const [pinRoom, setPinRoom] = useState<RadarRoom | null>(null);
  const [pin, setPin] = useState('');
  const [notice, setNotice] = useState('');
  const [joining, setJoining] = useState(false);
  const join = async (room: RadarRoom, typed = '') => {
    if (!interactive || joining) return;
    if (isSimulatedRoom(room.name)) return setNotice(`${room.name} is simulated: there is nothing to join.`);
    setNotice('');
    setJoining(true);
    try {
      // 'joined' closes the radar from outside.
      if ((await interactive.onJoin(room, typed)) === 'locked') {
        setPinRoom(room);
        setPin('');
        if (typed) setNotice('Wrong PIN.');
      }
    } finally {
      setJoining(false);
    }
  };
  const selectedRoom = selected ? roomOf(selected.channel) : null;

  return (
    <SafeAreaView style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.title}>{interactive ? 'MESH RADAR' : 'RELAY NODE'}</Text>
        <Text numberOfLines={1} style={[styles.subtitle, simulate && { color: GOLD }]}>
          {simulate ? 'SIMULATED DATA • not live' : interactive ? 'Tap a peer or channel to join it' : 'Live mesh topology • no mic, no playback'}
        </Text>
      </View>

      <View style={styles.stats}>
        {([
          ['PEERS IN MESH', String(peers.length), CYAN],
          ['PACKETS RELAYED', relayed === null ? '—' : String(relayed), GOLD],
          ['GATEWAY LINK', gatewayOnline ? 'ONLINE' : 'OFFLINE', gatewayOnline ? GREEN : colors.warn],
          [interactive ? 'RADAR OPEN' : 'RELAY UPTIME', duration(Math.floor((now - startedRef.current) / 1000)), colors.text],
        ] as const).map(([name, value, color]) => (
          <View key={name} style={styles.stat}>
            <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.statValue, { color }]}>{value}</Text>
            <Text numberOfLines={2} style={styles.statLabel}>{name}</Text>
          </View>
        ))}
      </View>

      <View style={styles.toolbar}>
        <Text style={styles.capacity}>{interactive ? `${channels.size} CHANNELS` : `${bridged.length} / ${MAX_RELAY_PROXIES} BRIDGED`}</Text>
        <TouchableOpacity
          onPress={toggleSimulate}
          hitSlop={8}
          accessibilityRole="switch"
          accessibilityState={{ checked: simulate }}
          style={[styles.simulate, simulate && styles.simulateOn]}
        >
          <Text style={[styles.simulateText, simulate && { color: GOLD }]}>SIMULATE: {simulate ? 'ON' : 'OFF'}</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.canvas} onLayout={onLayout}>
        {canvas.width > 0 && (
          <>
            <Ring center={center} r={inner} label="1-HOP BLE" />
            <Ring center={center} r={outer} label="2-HOP MESH" />
            <Text style={[styles.ringLabel, styles.uplinkLabel]}>WAN UPLINK</Text>

            {active && peers.length === 0 && <Sweep center={center} r={outer} />}

            {gatewayOnline && <Link from={center} to={gateway} color={GREEN} opacity={bridged.length > 0 ? 0.9 : 0.5} />}
            {shown.map((p) => (
              <Link key={p.id} from={parentOf(p) ?? center} to={positions.get(p.id) as Point} color={isCarried(p) ? GREEN : CYAN} />
            ))}

            {pulses.map((p) => (
              <Pulse key={p.key} path={p.path} color={p.color} onDone={() => setPulses((prev) => prev.filter((x) => x.key !== p.key))} />
            ))}

            {gatewayOnline && (
              <View style={[styles.gateway, { left: gateway.x - 80, top: gateway.y - 22 }]}>
                <Text style={styles.gatewayText}>PROXNODE GW</Text>
                <Text numberOfLines={1} style={styles.nodeMeta}>
                  {bridged.length > 0 ? `carrying ${bridged.join(', ')}` : PROXNODE_HOST}
                </Text>
              </View>
            )}

            <Animated.View style={[styles.center, { left: center.x - CENTER_SIZE / 2, top: center.y - CENTER_SIZE / 2, transform: [{ scale: beat }] }]}>
              <Text style={styles.centerTitle}>{interactive ? 'YOU' : 'THIS RELAY'}</Text>
              <Text numberOfLines={1} style={styles.centerLabel}>{label}</Text>
              {Boolean(deviceTag) && <Text style={styles.nodeMeta}>#{deviceTag}</Text>}
              <Text style={[styles.centerStatus, { color: active ? GREEN : colors.warn }]}>
                {simulate ? 'SIMULATION' : meshOn ? (interactive ? 'MESH ON' : 'RELAY ACTIVE') : 'MESH OFF'}
              </Text>
            </Animated.View>

            {shown.map((p) => {
              const at = positions.get(p.id) as Point;
              const on = p.id === selectedId;
              return (
                <TouchableOpacity
                  key={p.id}
                  onPress={() => { setSelectedId(on ? null : p.id); setPinRoom(null); setNotice(''); }}
                  accessibilityRole="button"
                  accessibilityLabel={`Peer ${callsignOf(bare(p.name))}, ${p.hops} hop`}
                  accessibilityState={{ selected: on }}
                  style={[styles.node, { left: at.x - NODE_W / 2, top: at.y - NODE_H / 2, borderColor: interactive ? (isRelay(p) ? GOLD : CYAN) : p.role === 'gateway' ? GREEN : CYAN }, on && styles.nodeOn]}
                >
                  <Text numberOfLines={1} style={styles.nodeName}>{callsignOf(bare(p.name))}</Text>
                  <Text numberOfLines={1} style={styles.nodeMeta}>{p.hops}H • {channelTag(p)}</Text>
                </TouchableOpacity>
              );
            })}
          </>
        )}
      </View>

      {peers.length === 0 && (
        <Text style={styles.scanning}>
          {meshOn ? 'SCANNING BLE MESH & WAN GATEWAY...' : 'BLE MESH IS OFF'}
        </Text>
      )}

      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      {selected && (
        <TouchableOpacity onPress={() => setSelectedId(null)} accessibilityLabel="Close peer details" style={styles.detail}>
          {([
            ['PEER ID', `${callsignOf(bare(selected.name))}${splitNode(bare(selected.name)).tag ? ` #${splitNode(bare(selected.name)).tag}` : ''}`],
            ['RSSI', selected.rssi === undefined ? '—' : `${selected.rssi} dBm`],
            ['HOPS', String(selected.hops)],
            ['LAST PACKET', seen],
          ] as const).map(([name, value]) => (
            <View key={name} style={styles.detailItem}>
              <Text style={styles.statLabel}>{name}</Text>
              <Text numberOfLines={1} style={styles.detailValue}>{value}</Text>
            </View>
          ))}
        </TouchableOpacity>
      )}

      {interactive && selected && (
        <View style={styles.joinRow}>
          <Text numberOfLines={1} style={styles.joinName}>
            {selectedRoom ? roomLabel(selectedRoom.name) : selected.channel ? 'Channel name not known yet' : 'Relay · on no channel'}
          </Text>
          {selectedRoom && (
            <TouchableOpacity disabled={joining} onPress={() => join(selectedRoom)} accessibilityRole="button" style={styles.joinButton}>
              <Text style={styles.joinText}>{isJoined(selectedRoom.name) ? 'Go to Channel' : 'Join Channel'}</Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      {interactive && (
        <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false} style={styles.channelBar} contentContainerStyle={styles.channels}>
          {Array.from(channels.values()).sort((a, b) => b.peers - a.peers).map((room) => (
            <TouchableOpacity
              key={room.name}
              disabled={joining}
              onPress={() => join(room)}
              accessibilityRole="button"
              accessibilityLabel={`Join ${roomLabel(room.name)}`}
              style={[styles.channel, isJoined(room.name) && { borderColor: GREEN }]}
            >
              <Text style={styles.nodeName}>{roomLabel(room.name)}{room.hasPin ? ' 🔒' : ''}</Text>
              <Text style={styles.nodeMeta}>{isJoined(room.name) ? 'JOINED' : room.peers > 0 ? `${room.peers} on map` : 'nearby'}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      )}

      {pinRoom && (
        <View style={styles.joinRow}>
          <TextInput
            style={styles.pinInput}
            placeholder={`PIN for ${roomLabel(pinRoom.name)}`}
            placeholderTextColor={colors.textDim}
            keyboardType="number-pad"
            secureTextEntry
            autoFocus
            value={pin}
            onChangeText={setPin}
          />
          <TouchableOpacity disabled={joining || !pin.trim()} onPress={() => join(pinRoom, pin.trim())} style={styles.joinButton}>
            <Text style={styles.joinText}>Join</Text>
          </TouchableOpacity>
        </View>
      )}
      {notice !== '' && <Text style={styles.scanning}>{notice}</Text>}

      <TouchableOpacity onPress={onExit} accessibilityRole="button" style={styles.exit}>
        <Text style={styles.exitText}>{interactive ? 'Close Radar' : 'Exit Relay Mode'}</Text>
      </TouchableOpacity>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg, paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight ?? 24 : 0 },
  header: { alignItems: 'center', paddingHorizontal: space.lg, paddingTop: space.sm },
  title: { color: GOLD, fontSize: 18, fontWeight: '800', letterSpacing: 3 },
  subtitle: { color: colors.textMuted, fontSize: 12 },
  stats: { flexDirection: 'row', gap: space.xs, padding: space.md },
  stat: { flex: 1, alignItems: 'center', paddingVertical: space.sm, paddingHorizontal: space.xs, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.borderStrong, backgroundColor: colors.bg },
  statValue: { fontSize: 15, fontWeight: '800', ...tabular },
  statLabel: { color: colors.textMuted, fontSize: 9, fontWeight: '700', textAlign: 'center' },
  toolbar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: space.sm, paddingHorizontal: space.md, paddingBottom: space.sm },
  capacity: { color: GOLD, fontSize: 12, fontWeight: '800', letterSpacing: 1, ...tabular },
  simulate: { paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.borderStrong },
  simulateOn: { borderColor: GOLD, backgroundColor: colors.warnSoft },
  simulateText: { color: colors.textMuted, fontSize: 11, fontWeight: '800', letterSpacing: 0.5 },
  canvas: { flex: 1, overflow: 'hidden' },
  ring: { position: 'absolute', borderWidth: 1, borderColor: RING, alignItems: 'center', justifyContent: 'flex-end' },
  ringLabel: { color: colors.textDim, fontSize: 9, fontWeight: '700', letterSpacing: 1, paddingBottom: 2 },
  uplinkLabel: { position: 'absolute', top: 4, left: space.md },
  pulse: { position: 'absolute', left: 0, top: 0, width: 14, height: 14, borderRadius: 7, borderWidth: 4, opacity: 0.9, boxShadow: '0 0 10px 2px rgba(34, 211, 238, 0.7)' },
  gateway: { position: 'absolute', width: 160, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm, borderWidth: 1, borderColor: GREEN, backgroundColor: colors.bg },
  gatewayText: { color: GREEN, fontSize: 12, fontWeight: '800', letterSpacing: 1 },
  center: { position: 'absolute', width: CENTER_SIZE, height: CENTER_SIZE, borderRadius: CENTER_SIZE / 2, borderWidth: 2, borderColor: GOLD, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.xs },
  centerTitle: { color: GOLD, fontSize: 11, fontWeight: '800' },
  centerLabel: { color: colors.text, fontSize: 11, fontWeight: '700' },
  centerStatus: { fontSize: 8, fontWeight: '800', marginTop: 2 },
  node: { position: 'absolute', width: NODE_W, height: NODE_H, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.xs, borderRadius: radius.sm, borderWidth: 1, backgroundColor: colors.bg },
  nodeOn: { borderWidth: 2, borderColor: GOLD },
  nodeName: { color: colors.text, fontSize: 11, fontWeight: '700' },
  nodeMeta: { color: colors.textMuted, fontSize: 9, fontWeight: '600', ...tabular },
  scanning: { color: CYAN, fontSize: 11, fontWeight: '700', letterSpacing: 1, textAlign: 'center', paddingVertical: space.sm },
  detail: { flexDirection: 'row', gap: space.sm, marginHorizontal: space.md, padding: space.md, borderRadius: radius.pill, borderWidth: 1, borderColor: GOLD, backgroundColor: colors.bg },
  detailItem: { flex: 1, alignItems: 'center' },
  detailValue: { color: colors.text, fontSize: 12, fontWeight: '700', ...tabular },
  joinRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.md, paddingTop: space.sm },
  joinName: { flex: 1, color: colors.text, fontSize: 13, fontWeight: '700' },
  joinButton: { height: size.control, justifyContent: 'center', paddingHorizontal: space.lg, borderRadius: radius.md, borderWidth: 1, borderColor: GOLD, backgroundColor: colors.warnSoft },
  joinText: { color: GOLD, fontSize: 13, fontWeight: '800' },
  channelBar: { flexGrow: 0 },
  channels: { gap: space.sm, paddingHorizontal: space.md, paddingTop: space.sm },
  channel: { minHeight: size.control, justifyContent: 'center', alignItems: 'center', paddingHorizontal: space.md, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.borderStrong, backgroundColor: colors.surface1 },
  pinInput: { flex: 1, height: size.control, paddingHorizontal: space.md, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.borderSubtle, color: colors.text },
  exit: { height: size.input, margin: space.md, marginBottom: space.xl, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, borderWidth: 1, borderColor: GOLD, backgroundColor: colors.warnSoft },
  exitText: { color: GOLD, fontSize: 15, fontWeight: '800' },
});
