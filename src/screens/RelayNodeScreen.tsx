import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  LayoutChangeEvent,
  Platform,
  SafeAreaView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useHeartbeat } from '../hooks/useHeartbeat';
import type { MeshPeer } from '../mesh/MeshRelayManager';
import { RelayEvent, RelayPeer, useRelayStats } from '../mesh/useRelayStats';
import { PROXNODE_HOST } from '../config/serverEndpoints';
import { callsignOf, sameNode, splitNode } from '../utils/identity';
import { colors, hairline, radius, size, space, tabular } from '../theme/tokens';

const GOLD = '#D4AF37';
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
  label, deviceTag, peers: meshPeers, meshOn, online, carrying, onExit,
}) => {
  const stats = useRelayStats(meshPeers);
  const peers = meshOn ? [...stats.peers].sort((a, b) => (a.id < b.id ? -1 : 1)) : [];
  const shown = peers.slice(0, MAX_NODES);
  const gatewayOnline = online && meshOn;
  const beat = useHeartbeat(meshOn);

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

  const [pulses, setPulses] = useState<{ key: string; path: Point[]; color: string }[]>([]);
  const eventRef = useRef<RelayEvent | null>(null);
  useEffect(() => {
    const event = stats.event;
    if (!event || event === eventRef.current || !canvas.width) return;
    eventRef.current = event;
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

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = peers.find((p) => p.id === selectedId);
  const seen = selected?.seenAt === undefined ? '—' : `${Math.max(0, Math.round((now - selected.seenAt) / 1000))}s ago`;
  const isCarried = (p: RelayPeer) => carrying.some((name) => sameNode(bare(p.name), name));

  return (
    <SafeAreaView style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.title}>RELAY NODE</Text>
        <Text numberOfLines={1} style={styles.subtitle}>Live mesh topology • no mic, no playback</Text>
      </View>

      <View style={styles.stats}>
        {([
          ['PEERS IN MESH', String(peers.length), CYAN],
          ['PACKETS RELAYED', stats.relayed === null ? '—' : String(stats.relayed), GOLD],
          ['GATEWAY LINK', gatewayOnline ? 'ONLINE' : 'OFFLINE', gatewayOnline ? GREEN : colors.warn],
          ['RELAY UPTIME', duration(Math.floor((now - startedRef.current) / 1000)), colors.text],
        ] as const).map(([name, value, color]) => (
          <View key={name} style={styles.stat}>
            <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.statValue, { color }]}>{value}</Text>
            <Text numberOfLines={2} style={styles.statLabel}>{name}</Text>
          </View>
        ))}
      </View>

      <View style={styles.canvas} onLayout={onLayout}>
        {canvas.width > 0 && (
          <>
            <Ring center={center} r={inner} label="1-HOP BLE" />
            <Ring center={center} r={outer} label="2-HOP MESH" />
            <Text style={[styles.ringLabel, styles.uplinkLabel]}>WAN UPLINK</Text>

            {meshOn && peers.length === 0 && <Sweep center={center} r={outer} />}

            {gatewayOnline && <Link from={center} to={gateway} color={GREEN} opacity={carrying.length > 0 ? 0.9 : 0.5} />}
            {shown.map((p) => (
              <Link key={p.id} from={center} to={positions.get(p.id) as Point} color={isCarried(p) ? GREEN : CYAN} />
            ))}

            {pulses.map((p) => (
              <Pulse key={p.key} path={p.path} color={p.color} onDone={() => setPulses((prev) => prev.filter((x) => x.key !== p.key))} />
            ))}

            {gatewayOnline && (
              <View style={[styles.gateway, { left: gateway.x - 80, top: gateway.y - 22 }]}>
                <Text style={styles.gatewayText}>PROXNODE GW</Text>
                <Text numberOfLines={1} style={styles.nodeMeta}>
                  {carrying.length > 0 ? `carrying ${carrying.join(', ')}` : PROXNODE_HOST}
                </Text>
              </View>
            )}

            <Animated.View style={[styles.center, { left: center.x - CENTER_SIZE / 2, top: center.y - CENTER_SIZE / 2, transform: [{ scale: beat }] }]}>
              <Text style={styles.centerTitle}>THIS RELAY</Text>
              <Text numberOfLines={1} style={styles.centerLabel}>{label}</Text>
              {Boolean(deviceTag) && <Text style={styles.nodeMeta}>#{deviceTag}</Text>}
              <Text style={[styles.centerStatus, { color: meshOn ? GREEN : colors.warn }]}>
                {meshOn ? 'RELAY ACTIVE' : 'MESH OFF'}
              </Text>
            </Animated.View>

            {shown.map((p) => {
              const at = positions.get(p.id) as Point;
              const on = p.id === selectedId;
              return (
                <TouchableOpacity
                  key={p.id}
                  onPress={() => setSelectedId(on ? null : p.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`Peer ${callsignOf(bare(p.name))}, ${p.hops} hop`}
                  accessibilityState={{ selected: on }}
                  style={[styles.node, { left: at.x - NODE_W / 2, top: at.y - NODE_H / 2, borderColor: p.role === 'gateway' ? GREEN : CYAN }, on && styles.nodeOn]}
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

      <TouchableOpacity onPress={onExit} accessibilityRole="button" style={styles.exit}>
        <Text style={styles.exitText}>Exit Relay Mode</Text>
      </TouchableOpacity>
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
  exit: { height: size.input, margin: space.md, marginBottom: space.xl, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, borderWidth: 1, borderColor: GOLD, backgroundColor: colors.warnSoft },
  exitText: { color: GOLD, fontSize: 15, fontWeight: '800' },
});
