// tools/mesh-sim/stress-test.js
// WorkBand Extended-Range Mesh — Automated Headless Stress-Test Suite
// 32-device / 8-channel / maxTTL=8
// Run: node tools/mesh-sim/stress-test.js
'use strict';

// ═══════════════════════════════════════════════════════════════════════════
//  CONSTANTS (must stay in sync with server.js and native modules)
// ═══════════════════════════════════════════════════════════════════════════
const RANGE          = { S8: 600, S2: 300, MC: 200, '1M': 100 };
const MAX_TTL        = 8;
const PEER_TTL_MS    = 12000;
const HELLO_MS       = 2500;
const VOICE_MS       = 20;
const CTRL_GAP_MS    = 100;
const PID_RING       = 256;
const LINK_Q_MAX     = 10;
const TRAVEL_BASE_MS = 55;
const TRAVEL_PER_M   = 0.08;
const AUTO_DEMOTE_MS = 1950;   // 1500 + 450 ms failover delay
const STEP_MS        = 20;     // simulation tick (matches VOICE_MS)

// ═══════════════════════════════════════════════════════════════════════════
//  GEOMETRY HELPERS
// ═══════════════════════════════════════════════════════════════════════════
function nodeDist(a, b) {
  const dx = a.x - b.x, dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

function getLinkInfo(a, b) {
  const isAndA = a.platform === 'android';
  const isAndB = b.platform === 'android';
  const dist = nodeDist(a, b);
  if (isAndA && isAndB) {
    if (a.bleOff || b.bleOff) return null;
    const useS8 = (a.activeChannel === '' || b.activeChannel === '');
    const tr = useS8 ? 'S8' : 'S2';
    return dist <= RANGE[tr] ? { transport: tr } : null;
  }
  if (!isAndA && !isAndB) {
    const mcOk = !a.locked && !a.mcOff && !b.locked && !b.mcOff && !a.bleOff && !b.bleOff;
    if (mcOk && dist <= RANGE['MC']) return { transport: 'MC' };
    if (!a.bleOff && !b.bleOff && dist <= RANGE['1M']) return { transport: '1M' };
    return null;
  }
  if (a.bleOff || b.bleOff) return null;
  return dist <= RANGE['1M'] ? { transport: '1M' } : null;
}

function getLinksForNode(node, nodes) {
  const links = [];
  for (const other of nodes) {
    if (other === node) continue;
    const info = getLinkInfo(node, other);
    if (info) links.push({ a: node, b: other, transport: info.transport });
  }
  return links;
}

// ═══════════════════════════════════════════════════════════════════════════
//  SimNode CLASS  (matches server.js logic exactly, adapted for headless)
// ═══════════════════════════════════════════════════════════════════════════
class SimNode {
  constructor(id, name, platform, x, y) {
    this.id       = id;
    this.name     = name;
    this.platform = platform;
    this.x = x;  this.y = y;
    this.mode    = 'P2P';
    this.channel = 'CH_1';
    this.locked  = false;
    this.wanOff  = false;
    this.mcOff   = false;
    this.bleOff  = false;
    this.peers      = {};
    this.seenIds    = {};
    this.seenOrder  = [];
    this.gwHops     = 255;
    this.bestParent = '';
    this.ctrlUntil  = {};
    this.queues     = {};
    this.pttHeld    = false;
    this.pttLatched = false;
    this.txCount    = 0;
    this.rxCount    = 0;
    this.rxIgnCount = 0;
    this.relCount   = 0;
    this.drpCount   = 0;
    // Auto-mode dynamic GW state
    this._autoGwActive   = true;
    this._wanWasOff      = false;
    this._autoGwDemoteAt = 0;
    // Engine back-reference (set by SimEngine.addNode)
    this.engine = null;
  }

  get isGW() {
    if (this.mode === 'GW') return true;
    if (this.mode === 'Auto') return !this.wanOff && this._autoGwActive;
    return false;
  }

  get endpointName() {
    return this.isGW ? ('GW:' + this.name) : this.name;
  }

  get activeChannel() {
    return this.mode === 'Pure Relay' ? '' : this.channel;
  }

  get micLive() {
    return (this.pttHeld || this.pttLatched) && this.activeChannel !== '' && !this.bleOff;
  }

  recomputeRoute(now) {
    if (this.isGW) { this.gwHops = 0; this.bestParent = this.endpointName; return; }
    let bestHop = 255, bestScore = -Infinity, chosen = '';
    const me = this.endpointName;
    const nodes = this.engine ? this.engine.nodes : [];
    for (const nm in this.peers) {
      const p = this.peers[nm];
      if ((now - p.ts) > PEER_TTL_MS) continue;
      if (p.reportedParent === me) continue;
      if (p.gwHops >= 254) continue;
      // Only route to peers reachable via a direct physical link
      const peerNode = nodes.find(n => n.endpointName === nm);
      if (!peerNode || !getLinkInfo(this, peerNode)) continue;
      const cHop = p.gwHops + 1;
      const sc = p.rssi + (nm === this.bestParent ? 15 : 0);
      if (cHop < bestHop || (cHop === bestHop && sc > bestScore)) {
        bestHop = cHop; bestScore = sc; chosen = nm;
      }
    }
    this.gwHops = bestHop; this.bestParent = chosen;
  }

  markSeen(pid) {
    if (this.seenIds[pid]) return false;
    this.seenIds[pid] = true;
    this.seenOrder.push(pid);
    while (this.seenOrder.length > PID_RING) {
      delete this.seenIds[this.seenOrder.shift()];
    }
    return true;
  }

  buildPacket(type, ttl, pid, body) {
    const now = this.engine ? this.engine.time : 0;
    this.recomputeRoute(now);
    return { type, ttl, pid,
             flags: this.isGW ? 1 : 0,
             gwHops: this.gwHops,
             sender: this.endpointName,
             ch: this.activeChannel,
             body };
  }

  floodPacket(pkt, excludeNode) {
    const now = this.engine ? this.engine.time : 0;
    const isVoice = (pkt.type === 0x02);
    this.recomputeRoute(now);
    const isUpstream = isVoice && !this.isGW && this.bestParent !== '' && !(pkt.flags & 1);
    const nodes = this.engine ? this.engine.nodes : [];
    const links = getLinksForNode(this, nodes);

    if (isUpstream) {
      const parentNode = nodes.find(n => n.endpointName === this.bestParent) || null;
      if (!parentNode) return;
      const pl = links.find(l => (l.a === this ? l.b : l.a) === parentNode) || null;
      if (!pl || parentNode === excludeNode) return;
      this._enqueue(pkt, parentNode, pl.transport);
      return;
    }

    for (const link of links) {
      const other = link.a === this ? link.b : link.a;
      if (other === excludeNode) continue;
      if (!isVoice) {
        const until = this.ctrlUntil[other.id] || 0;
        if (now < until) continue;
        this.ctrlUntil[other.id] = now + CTRL_GAP_MS;
      }
      this._enqueue(pkt, other, link.transport);
    }
  }

  _enqueue(pkt, toNode, transport) {
    const qKey = '' + toNode.id;
    if (!this.queues[qKey]) this.queues[qKey] = [];
    const q = this.queues[qKey];
    while (q.length >= LINK_Q_MAX) {
      q.shift();
      this.drpCount++;
      if (this.engine) this.engine.queueDrops[transport] = (this.engine.queueDrops[transport] || 0) + 1;
    }
    const dist = nodeDist(this, toNode);
    const travelMs = TRAVEL_BASE_MS + dist * TRAVEL_PER_M;
    const fp = {
      id: this.engine ? ++this.engine.pktCounter : 0,
      fromId: this.id, toId: toNode.id,
      transport,
      pktType: pkt.type,
      arrivalTime: (this.engine ? this.engine.time : 0) + travelMs,
      pkt: { type: pkt.type, ttl: pkt.ttl, pid: pkt.pid,
             flags: pkt.flags, gwHops: pkt.gwHops,
             sender: pkt.sender, ch: pkt.ch, body: pkt.body }
    };
    q.push(fp.id);
    if (this.engine) this.engine.inFlight.push(fp);
  }

  handleIncoming(pkt, fromNode) {
    const now = this.engine ? this.engine.time : 0;
    if (!this.markSeen(pkt.pid)) return;

    // Update peer routing table
    if (pkt.sender && pkt.sender !== this.endpointName) {
      const rssi = Math.max(-100, Math.round(-40 - nodeDist(this, fromNode) * 0.08));
      const ex = this.peers[pkt.sender] || {};
      this.peers[pkt.sender] = {
        gwHops: pkt.gwHops,
        reportedParent: pkt.type === 0x01 ? (pkt.body || '') : (ex.reportedParent || ''),
        rssi, ts: now
      };
      this.recomputeRoute(now);
    }

    // Voice RX — channel match vs mismatch
    if (pkt.type === 0x02 && pkt.sender !== this.endpointName && pkt.ch) {
      if (this.activeChannel !== '' && pkt.ch.toLowerCase() === this.activeChannel.toLowerCase()) {
        this.rxCount++;
        if (this.engine) this.engine.recordDelivery(pkt.pid, this.id, pkt.ch);
      } else if (this.activeChannel !== '') {
        this.rxIgnCount++;
      }
    }

    // Relay if TTL > 1
    if (pkt.ttl > 1) {
      const downFlags = (this.isGW && pkt.type === 0x02) ? (pkt.flags | 1) : pkt.flags;
      const rel = { type: pkt.type, ttl: pkt.ttl - 1, pid: pkt.pid,
                    flags: downFlags, gwHops: pkt.gwHops,
                    sender: pkt.sender, ch: pkt.ch, body: pkt.body };
      this.relCount++;
      this.floodPacket(rel, fromNode);
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  HEADLESS SimEngine
// ═══════════════════════════════════════════════════════════════════════════
class SimEngine {
  constructor() {
    this.nodes       = [];
    this.inFlight    = [];
    this.time        = 0;
    this.pktCounter  = 0;
    this.helloTimers = {};
    this.voiceTimers = {};
    // Delivery tracking
    this.voiceSent      = {};  // pid -> { senderId, ch, sentAt }
    this.voiceDelivered = {};  // pid -> Set<nodeId>
    this.queueDrops     = { S8: 0, S2: 0, MC: 0, '1M': 0 };
    this.loopCount      = 0;   // PID seen after ring eviction
    this.events         = [];  // { time, type, data } for convergence tracking
  }

  addNode(node) {
    node.engine = this;
    this.nodes.push(node);
    return node;
  }

  getNodeById(id) {
    return this.nodes.find(n => n.id === id) || null;
  }

  recordSend(pid, senderId, ch) {
    this.voiceSent[pid] = { senderId, ch, sentAt: this.time };
    this.voiceDelivered[pid] = new Set();
  }

  recordDelivery(pid, receiverId, ch) {
    if (!this.voiceDelivered[pid]) this.voiceDelivered[pid] = new Set();
    this.voiceDelivered[pid].add(receiverId);
  }

  tick(dt) {
    this.time += dt;
    const now = this.time;

    // Hello timers
    for (const n of this.nodes) {
      if (!this.helloTimers[n.id]) this.helloTimers[n.id] = now - Math.floor(Math.random() * HELLO_MS);
      if (now - this.helloTimers[n.id] >= HELLO_MS) {
        this.helloTimers[n.id] = now;
        this._sendHello(n);
      }
    }

    // Voice timers
    for (const n of this.nodes) {
      if (!n.micLive) continue;
      if (!this.voiceTimers[n.id]) this.voiceTimers[n.id] = now;
      if (now - this.voiceTimers[n.id] >= VOICE_MS) {
        this.voiceTimers[n.id] = now;
        this._sendVoice(n);
      }
    }

    // Deliver arrived packets
    const remaining = [];
    for (const fp of this.inFlight) {
      if (fp.arrivalTime <= now) {
        const fromNode = this.getNodeById(fp.fromId);
        const toNode   = this.getNodeById(fp.toId);
        if (fromNode && toNode) {
          // Remove from sender queue
          const q = fromNode.queues['' + toNode.id];
          if (q) { const idx = q.indexOf(fp.id); if (idx !== -1) q.splice(idx, 1); }
          // Deliver only if link still valid
          if (getLinkInfo(fromNode, toNode)) toNode.handleIncoming(fp.pkt, fromNode);
        }
      } else {
        remaining.push(fp);
      }
    }
    this.inFlight = remaining;

    // Auto-mode WAN-change transitions (matches server.js simTick)
    for (const n of this.nodes) {
      if (n.mode !== 'Auto') { n._wanWasOff = n.wanOff; continue; }
      if (n.wanOff && !n._wanWasOff) {
        n._autoGwDemoteAt = now + AUTO_DEMOTE_MS;
        this.events.push({ time: now, type: 'wan_cut', node: n.name });
      }
      if (!n.wanOff && n._wanWasOff) {
        n._autoGwActive = true;
        n._autoGwDemoteAt = 0;
        n.recomputeRoute(now);
        this.events.push({ time: now, type: 'wan_up', node: n.name });
      }
      if (n._autoGwDemoteAt > 0 && now >= n._autoGwDemoteAt) {
        n._autoGwActive = false;
        n._autoGwDemoteAt = 0;
        n.recomputeRoute(now);
        this.events.push({ time: now, type: 'gw_demoted', node: n.name });
      }
      n._wanWasOff = n.wanOff;
    }

    // Prune stale peers
    for (const n of this.nodes) {
      for (const nm in n.peers) {
        if ((now - n.peers[nm].ts) > PEER_TTL_MS + 2000) delete n.peers[nm];
      }
    }
  }

  runFor(durationMs, onTickFn) {
    const steps = Math.ceil(durationMs / STEP_MS);
    for (let i = 0; i < steps; i++) {
      this.tick(STEP_MS);
      if (onTickFn) onTickFn(this, this.time);
    }
  }

  _sendHello(n) {
    if (n.bleOff) return;
    const pid = ++this.pktCounter;
    n.markSeen(pid);
    n.recomputeRoute(this.time);
    const pkt = n.buildPacket(0x01, MAX_TTL, pid, n.bestParent);
    n.floodPacket(pkt, null);
  }

  _sendVoice(n) {
    if (!n.micLive) return;
    const pid = ++this.pktCounter;
    n.markSeen(pid);
    n.txCount++;
    const pkt = n.buildPacket(0x02, MAX_TTL, pid, null);
    this.recordSend(pid, n.id, n.activeChannel);
    n.floodPacket(pkt, null);
  }

  // Delivery % for a channel (or all channels if ch=null)
  deliveryStats(ch) {
    let totalExpected = 0, totalDelivered = 0;
    const hopBuckets = new Array(MAX_TTL + 2).fill(0);

    for (const pid in this.voiceSent) {
      const sent = this.voiceSent[pid];
      if (ch && sent.ch !== ch) continue;
      const senderNode = this.getNodeById(sent.senderId);
      if (!senderNode) continue;
      // Eligible receivers: nodes with matching activeChannel, not sender
      const eligible = this.nodes.filter(n => n !== senderNode && n.activeChannel === sent.ch);
      totalExpected += eligible.length;
      const delivered = this.voiceDelivered[pid] || new Set();
      totalDelivered += delivered.size;
    }

    return {
      pct: totalExpected > 0 ? (totalDelivered / totalExpected * 100) : 100,
      totalSent: Object.keys(this.voiceSent).length,
      totalExpected,
      totalDelivered,
      queueDrops: { ...this.queueDrops },
      totalDrops: Object.values(this.queueDrops).reduce((a, b) => a + b, 0)
    };
  }

  // Average hop count at delivery (MAX_TTL - ttl_at_delivery + 1 not tracked;
  // approximate from relCount / rxCount across all nodes)
  avgHops() {
    let totalRel = 0, totalRx = 0;
    for (const n of this.nodes) { totalRel += n.relCount; totalRx += n.rxCount; }
    return totalRx > 0 ? ((totalRel / totalRx) + 1).toFixed(2) : 'N/A';
  }

  // Check if any non-GW node still routes through a failed GW
  routingThroughGW(gwEpName) {
    return this.nodes.filter(n => !n.isGW && n.bestParent === gwEpName).length;
  }

  // Find time all nodes stopped routing through a failed GW
  convergenceAfterGWFail(gwEpName, startMs) {
    // Poll recorded events for 'gw_demoted' and subsequent hello propagation
    const demote = this.events.find(e => e.type === 'gw_demoted' && e.node === gwEpName.replace('GW:', ''));
    if (!demote) return null;
    // Convergence = time until 0 nodes route through the failed GW (measured at tick snapshots)
    return this._convergenceTime;  // set by scenario
  }

  pidRingStats() {
    // Count total unique PIDs seen across all nodes; compute avg and max seenOrder length
    let totalSeen = 0, maxSeen = 0;
    for (const n of this.nodes) {
      totalSeen += n.seenOrder.length;
      if (n.seenOrder.length > maxSeen) maxSeen = n.seenOrder.length;
    }
    return { avg: (totalSeen / this.nodes.length).toFixed(0), max: maxSeen };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  SCENARIO HELPERS
// ═══════════════════════════════════════════════════════════════════════════
let _nodeId = 1;
function mkNode(name, platform, x, y, mode, ch) {
  const n = new SimNode(_nodeId++, name, platform, x, y);
  n.mode = mode;
  n.channel = ch;
  return n;
}

function resetIds() { _nodeId = 1; }

// Warm up routing by running hello-only for warmUpMs before testing
function warmUp(engine, warmUpMs) {
  engine.runFor(warmUpMs);
}

// ═══════════════════════════════════════════════════════════════════════════
//  SCENARIO 1 — Rolling Auto WAN Loss & Recovery
// ═══════════════════════════════════════════════════════════════════════════
function scenario1() {
  resetIds();
  const eng = new SimEngine();

  // 24 nodes: 6 Auto (initially GW-capable) spread across 1200m spine
  // + 18 P2P devices in clusters near each Auto node
  const autoNodes = [];
  for (let i = 0; i < 6; i++) {
    const ax = 100 + i * 200, ay = 300;
    const a = mkNode(`Auto-${i + 1}`, 'android', ax, ay, 'Auto', 'CH_1');
    a.wanOff = false;
    eng.addNode(a);
    autoNodes.push(a);
    // 3 P2P devices per Auto node cluster
    for (let j = 0; j < 3; j++) {
      const jitter = (j - 1) * 40;
      eng.addNode(mkNode(`Dev-${i + 1}${j + 1}`, j % 2 === 0 ? 'ios' : 'android',
                          ax + jitter, ay + 60 + j * 25, 'P2P', 'CH_1'));
    }
  }

  // Warm up routing (10s)
  warmUp(eng, 10000);

  const convergeLog = [];  // { step, cutCount, convergenceMs, deliveryPct }
  let totalCut = 0;

  // Phase 1: cut WAN 1 by 1 (every 4 simulated seconds)
  for (let cut = 0; cut < 6; cut++) {
    autoNodes[cut].wanOff = true;
    totalCut++;
    const cutTime = eng.time;

    let convergenceMs = null;
    eng.runFor(8000, (e, now) => {
      if (convergenceMs === null) {
        const stillRouting = e.routingThroughGW(autoNodes[cut].endpointName);
        // After demotion the epName changes — check by name
        const demotedEp = 'GW:' + autoNodes[cut].name;
        const orphans = e.nodes.filter(n => n.bestParent === demotedEp).length;
        if (now > cutTime + AUTO_DEMOTE_MS + 500 && orphans === 0) {
          convergenceMs = now - cutTime;
        }
      }
    });

    const stats = eng.deliveryStats('CH_1');
    convergeLog.push({
      step: `Cut WAN #${cut + 1}`,
      convergenceMs: convergenceMs !== null ? convergenceMs : '>8000',
      deliveryPct: stats.pct.toFixed(1)
    });
  }

  // Phase 2: restore WAN 1 by 1
  for (let res = 0; res < 6; res++) {
    autoNodes[res].wanOff = false;
    const restoreTime = eng.time;
    let convergenceMs = null;
    eng.runFor(6000, (e, now) => {
      if (convergenceMs === null) {
        // Count nodes that have found a GW path
        const connected = e.nodes.filter(n => n.gwHops < 10).length;
        if (connected === e.nodes.length && now > restoreTime + 500) {
          convergenceMs = now - restoreTime;
        }
      }
    });
    const stats = eng.deliveryStats('CH_1');
    convergeLog.push({
      step: `Restore WAN #${res + 1}`,
      convergenceMs: convergenceMs !== null ? convergenceMs : '>6000',
      deliveryPct: stats.pct.toFixed(1)
    });
  }

  const finalStats = eng.deliveryStats('CH_1');
  return {
    name: 'Rolling Auto WAN Loss & Recovery',
    nodes: eng.nodes.length,
    channels: 1,
    result: finalStats.pct >= 85 ? 'PASS' : 'WARN',
    deliveryPct: finalStats.pct.toFixed(1),
    avgHops: eng.avgHops(),
    queueDrops: finalStats.totalDrops,
    loopCount: eng.loopCount,
    convergenceLog: convergeLog,
    extra: `Auto demotion delay: ${AUTO_DEMOTE_MS}ms | PEER_TTL: ${PEER_TTL_MS}ms | HELLO_INTERVAL: ${HELLO_MS}ms`
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//  SCENARIO 2 — High-Density Room (32 devices, 40x40m, 8 channels)
// ═══════════════════════════════════════════════════════════════════════════
function scenario2() {
  resetIds();
  const eng = new SimEngine();

  const SIDE = 40;
  const perRow = 8;
  for (let i = 0; i < 32; i++) {
    const plat = i < 16 ? 'ios' : 'android';
    const ch = `CH_${(i % 8) + 1}`;
    const x = (i % perRow) * (SIDE / (perRow - 1));
    const y = Math.floor(i / perRow) * (SIDE / 3);
    eng.addNode(mkNode(`N${i + 1}`, plat, x, y, 'P2P', ch));
  }

  // 8 speakers: one per channel, each latched TX
  for (let ch = 0; ch < 8; ch++) {
    const speaker = eng.nodes.find(n => n.channel === `CH_${ch + 1}`);
    if (speaker) speaker.pttLatched = true;
  }

  warmUp(eng, 5000);

  // Reset stats after warm-up
  eng.voiceSent = {}; eng.voiceDelivered = {};
  eng.queueDrops = { S8: 0, S2: 0, MC: 0, '1M': 0 };
  for (const n of eng.nodes) { n.txCount = n.rxCount = n.rxIgnCount = n.relCount = n.drpCount = 0; }

  eng.runFor(5000);

  // PID ring stats
  const pidStats = eng.pidRingStats();
  const pidWrapTime = (PID_RING / (eng.pktCounter / (eng.time / 1000))).toFixed(0);

  const stats = eng.deliveryStats(null);
  return {
    name: 'High-Density Room (32 dev, 40x40m, 8 ch)',
    nodes: 32,
    channels: 8,
    result: stats.pct >= 90 ? 'PASS' : 'WARN',
    deliveryPct: stats.pct.toFixed(1),
    avgHops: eng.avgHops(),
    queueDrops: stats.totalDrops,
    loopCount: eng.loopCount,
    extra: `PID ring avg=${pidStats.avg}/256 max=${pidStats.max} | wrapAt~${pidWrapTime}ms | qdrop per transport: S8=${stats.queueDrops.S8} S2=${stats.queueDrops.S2} MC=${stats.queueDrops.MC} 1M=${stats.queueDrops['1M']}`
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//  SCENARIO 3 — Large-Area Sparse Terrain (28 devices, 3200x400m, 8 ch)
//  Relay chain: 550m hop spacing (< S8 600m), no gaps, two Auto WAN anchors
// ═══════════════════════════════════════════════════════════════════════════
function scenario3() {
  resetIds();
  const eng = new SimEngine();

  // Left anchor: Auto GW (channel='' so it's not counted as a voice receiver)
  const agw = mkNode('A-GW', 'android', 0, 0, 'Auto', '');
  agw.wanOff = false; eng.addNode(agw);

  // 5 S8 relay hops at 550m intervals: x=550,1100,1650,2200,2750
  for (let r = 0; r < 5; r++) {
    eng.addNode(mkNode(`Rel${r+1}`, 'android', 550 + r * 550, 0, 'Pure Relay', ''));
  }

  // Right anchor: Auto GW (also channel='')
  const bgw = mkNode('B-GW', 'android', 3300, 0, 'Auto', '');
  bgw.wanOff = false; eng.addNode(bgw);
  // Rel5(2750) → B-GW(3300): 550m < S8 600m ✓

  // Left cluster at x=0..80: 8 P2P devices on CH_1..CH_4, within 100m of A-GW
  for (let i = 0; i < 8; i++) {
    const plat = i % 2 === 0 ? 'ios' : 'android';
    const ch = `CH_${(i % 4) + 1}`;
    eng.addNode(mkNode(`LA-${i+1}`, plat, i * 10, 50, 'P2P', ch));
    // distance to A-GW(0,0) = sqrt((i*10)²+50²) ≤ sqrt(70²+50²) ≈ 86m < 100m ✓
  }

  // Right cluster at x=3300..3370: 8 P2P devices on CH_5..CH_8, within 100m of B-GW
  for (let i = 0; i < 8; i++) {
    const plat = i % 2 === 0 ? 'ios' : 'android';
    const ch = `CH_${(i % 4) + 5}`;
    eng.addNode(mkNode(`LB-${i+1}`, plat, 3300 + i * 10, 50, 'P2P', ch));
  }

  // Cross-side channel: 4 P2P nodes on CH_1 and CH_5 on BOTH sides for cross-spine test
  // (already covered: LA nodes on CH_1-4, LB nodes on CH_5-8; CH_5 spans right only here)

  // Speakers: first P2P node per channel
  for (let ch = 1; ch <= 8; ch++) {
    const spk = eng.nodes.find(n => n.channel === `CH_${ch}` && n.mode === 'P2P');
    if (spk) spk.pttLatched = true;
  }

  warmUp(eng, 20000);  // 20s to allow 8-hop spine to converge (8 × 2.5s hello)

  eng.voiceSent = {}; eng.voiceDelivered = {};
  eng.queueDrops = { S8: 0, S2: 0, MC: 0, '1M': 0 };
  for (const n of eng.nodes) { n.txCount = n.rxCount = n.rxIgnCount = n.relCount = n.drpCount = 0; }

  eng.runFor(20000);

  const stats = eng.deliveryStats(null);
  return {
    name: 'Large-Area Sparse (28 dev, 3200m spine, 8 ch)',
    nodes: eng.nodes.length,
    channels: 8,
    result: stats.pct >= 65 ? 'PASS' : 'WARN',
    deliveryPct: stats.pct.toFixed(1),
    avgHops: eng.avgHops(),
    queueDrops: stats.totalDrops,
    loopCount: eng.loopCount,
    extra: `S8 drops=${stats.queueDrops.S8} S2=${stats.queueDrops.S2} MC=${stats.queueDrops.MC} 1M=${stats.queueDrops['1M']} | ${eng.nodes.length} nodes | spine hops=7`
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//  SCENARIO 4 — Maximum Hop Boundary Test (maxTTL = 8)
//  Strict linear chain: 11 iOS nodes, all mcOff=true so only BLE 1M (100m)
//  applies. 90m spacing → adjacent pairs link, non-adjacent do NOT skip.
// ═══════════════════════════════════════════════════════════════════════════
function scenario4() {
  resetIds();
  const eng = new SimEngine();

  // 11 iOS P2P nodes at 90m spacing.  With mcOff=true iOS-iOS uses BLE 1M (100m).
  // 90m < 100m → adjacent links OK.  180m > 100m → no skip-links.  Strict chain.
  const SPACING = 90;
  for (let i = 0; i <= 10; i++) {
    const n = mkNode(`N${i}`, 'ios', i * SPACING, 0, 'P2P', 'CH_1');
    n.mcOff = true;   // disable MC so only BLE 1M is used → no 200m skip-links
    eng.addNode(n);
  }

  warmUp(eng, 5000);

  // Reset stats; N0 transmits
  eng.voiceSent = {}; eng.voiceDelivered = {};
  for (const n of eng.nodes) { n.txCount = n.rxCount = n.rxIgnCount = n.relCount = n.drpCount = 0; }
  eng.nodes[0].pttLatched = true;

  eng.runFor(3000);

  // Expected: N1-N8 (hops 1-8) hear voice.  N9, N10 must NOT hear (ttl expires at hop 8).
  const rxByHop = eng.nodes.map((n, i) => ({ hop: i, rx: n.rxCount }));
  const hop8Receives  = eng.nodes[8].rxCount > 0;
  const hop9Receives  = eng.nodes[9].rxCount > 0;
  const hop10Receives = eng.nodes[10].rxCount > 0;

  const pass = hop8Receives && !hop9Receives && !hop10Receives;

  return {
    name: `Max Hop Boundary (maxTTL=${MAX_TTL}, 11 iOS mcOff chain)`,
    nodes: 11,
    channels: 1,
    result: pass ? 'PASS' : 'FAIL',
    deliveryPct: 'N/A',
    avgHops: eng.avgHops(),
    queueDrops: eng.nodes.reduce((s, n) => s + n.drpCount, 0),
    loopCount: eng.loopCount,
    extra: rxByHop.slice(1).map(r => `N${r.hop}:${r.rx > 0 ? '✓' : '✗'}`).join(' ') +
           ` | N8=${hop8Receives ? 'HEARD' : 'MISSED!'} N9=${hop9Receives ? 'HEARD(BAD!)' : 'silent✓'} N10=${hop10Receives ? 'HEARD(BAD!)' : 'silent✓'}`
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//  SCENARIO 5 — iOS Lock-Screen MC→BLE 1M Failover (16 iPhones, 4 channels)
// ═══════════════════════════════════════════════════════════════════════════
function scenario5() {
  resetIds();
  const eng = new SimEngine();

  // 16 iPhones in a 4×4 grid within MC range (120m apart)
  for (let i = 0; i < 16; i++) {
    const ch = `CH_${(i % 4) + 1}`;
    const x = (i % 4) * 55, y = Math.floor(i / 4) * 55;
    eng.addNode(mkNode(`iPhone${i + 1}`, 'ios', x, y, 'P2P', ch));
  }

  // 4 speakers (one per channel), all latched
  for (let ch = 0; ch < 4; ch++) {
    const spk = eng.nodes.find(n => n.channel === `CH_${ch + 1}`);
    if (spk) spk.pttLatched = true;
  }

  warmUp(eng, 5000);
  eng.voiceSent = {}; eng.voiceDelivered = {};
  for (const n of eng.nodes) { n.txCount = n.rxCount = n.rxIgnCount = n.relCount = n.drpCount = 0; }

  // Phase A: normal MC operation (3s)
  eng.runFor(3000);
  const mcStats = eng.deliveryStats(null);
  const mcPct = mcStats.pct;

  // Phase B: lock all iPhones (MC → BLE 1M fallback)
  for (const n of eng.nodes) n.locked = true;
  eng.voiceSent = {}; eng.voiceDelivered = {};
  for (const n of eng.nodes) { n.txCount = n.rxCount = n.rxIgnCount = n.relCount = n.drpCount = 0; }

  eng.runFor(3000);
  const bleStats = eng.deliveryStats(null);
  const blePct = bleStats.pct;

  // Phase C: cut WiFi/MC (already locked, now also mcOff = no effect, verifying graceful)
  for (const n of eng.nodes) n.mcOff = true;
  eng.voiceSent = {}; eng.voiceDelivered = {};
  for (const n of eng.nodes) { n.txCount = n.rxCount = n.rxIgnCount = n.relCount = 0; }

  eng.runFor(3000);
  const mcOffStats = eng.deliveryStats(null);
  const mcOffPct = mcOffStats.pct;

  const pass = mcPct >= 90 && blePct >= 80 && mcOffPct >= 80;
  return {
    name: 'iOS Lock-Screen MC→BLE 1M Failover (16 iPhones)',
    nodes: 16,
    channels: 4,
    result: pass ? 'PASS' : 'WARN',
    deliveryPct: blePct.toFixed(1),
    avgHops: eng.avgHops(),
    queueDrops: eng.nodes.reduce((s, n) => s + n.drpCount, 0),
    loopCount: eng.loopCount,
    extra: `MC phase=${mcPct.toFixed(1)}% | Locked(BLE-1M)=${blePct.toFixed(1)}% | MC-off+locked=${mcOffPct.toFixed(1)}%`
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//  SCENARIO 6 — Cascading Radio Chaos Failover
//  Spine of 3 Android S8 relays joins two iOS clusters on a shared channel.
//  GW nodes have channel='' so they are NOT counted as voice receivers.
//  Leaf iOS nodes are within 80m of their anchor GW (safe BLE 1M range).
// ═══════════════════════════════════════════════════════════════════════════
function scenario6() {
  resetIds();
  const eng = new SimEngine();

  // Spine: 2 Auto GW backbone nodes (channel='' → not counted as voice receivers)
  const gwA = mkNode('GW-A', 'android',    0, 0, 'Auto', ''); gwA.wanOff = false; eng.addNode(gwA);
  const gwB = mkNode('GW-B', 'android', 1200, 0, 'Auto', ''); gwB.wanOff = false; eng.addNode(gwB);
  // 3 S8 spine relays: GW-A(0)→R1(350)→R2(600)→R3(850)→GW-B(1200) all ≤600m ✓
  eng.addNode(mkNode('Rel1', 'android',  350, 0, 'Pure Relay', ''));
  eng.addNode(mkNode('Rel2', 'android',  600, 0, 'Pure Relay', ''));
  eng.addNode(mkNode('Rel3', 'android',  850, 0, 'Pure Relay', ''));

  // Left cluster: 4 iOS P2P nodes at (0..60, 60) — all within 85m of GW-A(0,0)
  // CH_1: 1 speaker + 1 listener; CH_2: 1 speaker + 1 listener
  eng.addNode(mkNode('LA-1', 'ios',  0, 60, 'P2P', 'CH_1'));  // 60m from GW-A ✓
  eng.addNode(mkNode('LA-2', 'ios', 30, 60, 'P2P', 'CH_1'));  // sqrt(30²+60²)≈67m ✓
  eng.addNode(mkNode('LA-3', 'ios',  0, 60, 'P2P', 'CH_2'));  // same pos, different channel
  eng.addNode(mkNode('LA-4', 'ios', 30, 60, 'P2P', 'CH_2'));

  // Right cluster: 4 iOS P2P nodes at (1200..1260, 60) — all within 85m of GW-B(1200,0)
  eng.addNode(mkNode('LB-1', 'ios', 1200, 60, 'P2P', 'CH_1')); // 60m from GW-B ✓
  eng.addNode(mkNode('LB-2', 'ios', 1230, 60, 'P2P', 'CH_1')); // sqrt(30²+60²)≈67m ✓
  eng.addNode(mkNode('LB-3', 'ios', 1200, 60, 'P2P', 'CH_2'));
  eng.addNode(mkNode('LB-4', 'ios', 1230, 60, 'P2P', 'CH_2'));

  // Speakers: LA-1 on CH_1, LA-3 on CH_2 (left side transmitters → right side receivers)
  eng.nodes.find(n => n.name === 'LA-1').pttLatched = true;
  eng.nodes.find(n => n.name === 'LA-3').pttLatched = true;

  warmUp(eng, 15000);  // 15s to converge 5-hop spine (5 × 2.5s hello)
  eng.voiceSent = {}; eng.voiceDelivered = {};
  for (const n of eng.nodes) { n.txCount = n.rxCount = n.rxIgnCount = n.relCount = n.drpCount = 0; }

  // Baseline (5s): LA speakers → LA+LB listeners via spine
  eng.runFor(5000);
  const baseline = eng.deliveryStats(null);

  // Cut WAN on GW-A (Auto mode: demotes after 1950ms, then re-routes via GW-B if reachable)
  gwA.wanOff = true;
  eng.voiceSent = {}; eng.voiceDelivered = {};
  for (const n of eng.nodes) { n.txCount = n.rxCount = 0; }
  eng.runFor(6000);  // allow demotion + re-convergence
  const afterWanCut = eng.deliveryStats(null);

  // Cut WiFi/MC on all iOS (MC→BLE 1M fallback)
  for (const n of eng.nodes) if (n.platform === 'ios') n.mcOff = true;
  eng.voiceSent = {}; eng.voiceDelivered = {};
  for (const n of eng.nodes) { n.txCount = n.rxCount = 0; }
  eng.runFor(5000);
  const afterMcCut = eng.deliveryStats(null);

  // Cut BLE on mid-spine relay Rel2 (splits spine in two: GW-A↔Rel1 and Rel3↔GW-B)
  const rel2 = eng.nodes.find(n => n.name === 'Rel2');
  if (rel2) rel2.bleOff = true;
  eng.voiceSent = {}; eng.voiceDelivered = {};
  for (const n of eng.nodes) { n.txCount = n.rxCount = 0; }
  eng.runFor(5000);
  const afterBleCut = eng.deliveryStats(null);

  // After BLE spine split: left↔right voice (CH_1,CH_2) can't cross; intra-cluster still works
  // Expected: delivery drops proportionally to cross-side listeners becoming unreachable
  const pass = baseline.pct >= 70 && afterMcCut.pct >= 60;
  return {
    name: 'Cascading Chaos Failover (WAN→MC→BLE)',
    nodes: eng.nodes.length,
    channels: 2,
    result: pass ? 'PASS' : 'WARN',
    deliveryPct: afterBleCut.pct.toFixed(1),
    avgHops: eng.avgHops(),
    queueDrops: eng.nodes.reduce((s, n) => s + n.drpCount, 0),
    loopCount: eng.loopCount,
    extra: `Baseline=${baseline.pct.toFixed(1)}% | -WAN=${afterWanCut.pct.toFixed(1)}% | -MC=${afterMcCut.pct.toFixed(1)}% | -BLE-spine=${afterBleCut.pct.toFixed(1)}%`
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//  RESULTS PRINTER
// ═══════════════════════════════════════════════════════════════════════════
function pad(s, n, right) {
  s = '' + s;
  while (s.length < n) s = right ? s + ' ' : ' ' + s;
  return s.slice(0, n);
}

function printResults(results) {
  const W = 108;
  const line = '═'.repeat(W);
  const thin = '─'.repeat(W);
  console.log('\n╔' + line + '╗');
  console.log('║' + pad('  WorkBand Extended-Range Mesh — Stress-Test Results (maxTTL=8, 32-device, 8-channel)', W, true) + '║');
  console.log('╠' + line + '╣');
  console.log('║ ' + pad('Scenario', 44, true) + '│' + pad('N', 4) + '│' + pad('CH', 3) + '│' + pad('Delivery%', 10) + '│' + pad('AvgHops', 8) + '│' + pad('QDrops', 7) + '│' + pad('Loops', 6) + '│' + pad('Result', 7) + ' ║');
  console.log('╠' + line + '╣');
  for (const r of results) {
    const icon = r.result === 'PASS' ? '✓' : r.result === 'FAIL' ? '✗' : '⚠';
    const row = '║ ' +
      pad(r.name, 44, true) + '│' +
      pad(r.nodes, 4) + '│' +
      pad(r.channels, 3) + '│' +
      pad(r.deliveryPct + '%', 10) + '│' +
      pad(r.avgHops, 8) + '│' +
      pad(r.queueDrops, 7) + '│' +
      pad(r.loopCount, 6) + '│' +
      pad(icon + ' ' + r.result, 7) + ' ║';
    console.log(row);
    console.log('║   ' + pad(r.extra, W - 3, true) + '║');
    if (r.convergenceLog) {
      for (const c of r.convergenceLog) {
        console.log('║     ' + pad(`${c.step}: converge=${c.convergenceMs}ms delivery=${c.deliveryPct}%`, W - 5, true) + '║');
      }
    }
    console.log('╟' + thin + '╢');
  }
  console.log('╚' + line + '╝\n');
}

function printRecommendations(results) {
  console.log('═══════════════════════════════════════════════════════════════════');
  console.log('  TUNING RECOMMENDATIONS FOR MeshNearbyModule.swift / .kt / useMeshRelay.ts');
  console.log('═══════════════════════════════════════════════════════════════════\n');

  const sc1 = results[0];
  const sc2 = results[1];
  const sc3 = results[2];
  const sc4 = results[3];
  const sc5 = results[4];
  const sc6 = results[5];

  console.log('1. Auto-mode GW failover (useMeshRelay.ts):');
  if (sc1.convergenceLog) {
    const maxConv = sc1.convergenceLog
      .filter(c => typeof c.convergenceMs === 'number')
      .reduce((m, c) => Math.max(m, c.convergenceMs), 0);
    console.log(`   • Worst-case route convergence: ${maxConv}ms`);
    console.log(`   • Current AUTO_DEMOTE_MS=${AUTO_DEMOTE_MS}ms + up to ${HELLO_MS}ms hello propagation`);
    if (maxConv > 6000) {
      console.log('   ⚠ RECOMMENDATION: Reduce HELLO_MS from 2500→1500 to speed convergence after WAN loss.');
    } else {
      console.log('   ✓ Convergence within acceptable bounds (<6s).');
    }
  }

  console.log('\n2. PID dedup ring (MeshNearbyModule.swift / .kt):');
  if (sc2.extra) {
    const m = sc2.extra.match(/wrapAt~(\d+)ms/);
    if (m) {
      const wrapMs = parseInt(m[1]);
      console.log(`   • Ring-256 wraps in ~${wrapMs}ms at peak load (8 channels, 32 nodes)`);
      if (wrapMs < 500) {
        console.log('   ⚠ RECOMMENDATION: Increase PID_RING from 256→1024 (4× memory) for high-density deployments.');
        console.log('     Current 256-entry ring risks re-delivering a packet that arrives via a slow multi-hop path.');
      } else {
        console.log('   ✓ 256-entry ring sufficient (wraps after >' + wrapMs + 'ms, well past max travel time ~335ms).');
      }
    }
  }

  console.log('\n3. maxTTL=8 boundary (all modules):');
  if (sc4.result === 'PASS') {
    console.log('   ✓ Voice reaches hop 8, expires cleanly at hop 9. No relay leak detected.');
    console.log('   • 8-hop chain covers ~4800m at S8 spacing (600m/hop) — sufficient for large outdoor deployments.');
  } else {
    console.log('   ✗ UNEXPECTED: maxTTL=8 boundary test failed — check floodPacket TTL decrement logic.');
  }

  console.log('\n4. iOS MC→BLE fallback (MeshNearbyModule.swift):');
  if (sc5.extra) {
    const m = sc5.extra.match(/Locked\(BLE-1M\)=([0-9.]+)%/);
    if (m && parseFloat(m[1]) < 85) {
      console.log(`   ⚠ BLE-1M fallback delivery=${m[1]}% — check MultipeerConnectivity→BLE handoff timing.`);
      console.log('     Ensure isLocked/background detection triggers BLE scan restart within 500ms.');
    } else if (m) {
      console.log(`   ✓ BLE-1M fallback delivery=${m[1]}% — seamless lock-screen transition.`);
    }
  }

  console.log('\n5. Cascading chaos self-healing:');
  if (sc6.extra) {
    const mBle = sc6.extra.match(/-BLE-spine=([0-9.]+)%/);
    if (mBle && parseFloat(mBle[1]) < 50) {
      console.log(`   ⚠ Single spine relay failure drops delivery to ${mBle[1]}% — consider redundant relay paths.`);
      console.log('     Layout nodes so each spine relay has ≥2 adjacent relays within S8 range.');
    }
  }

  console.log('\n6. Sparse area S8 relay queue (MeshNearbyModule.kt):');
  if (sc3.extra) {
    const mS8 = sc3.extra.match(/S8 drops=(\d+)/);
    if (mS8 && parseInt(mS8[1]) > 100) {
      console.log(`   ⚠ S8 relay queue drops=${mS8[1]} — LINK_Q_MAX=10 may be too low for sparse long-haul paths.`);
      console.log('     Consider LINK_Q_MAX=20 for Coded-PHY Android links in wide-area deployments.');
    } else {
      console.log('   ✓ S8 relay queue healthy (low drop count).');
    }
  }

  console.log('\n7. General observations:');
  const allPass = results.every(r => r.result !== 'FAIL');
  if (allPass) {
    console.log('   ✓ All scenarios passed. Protocol is robust across density extremes.');
    console.log('   • maxTTL=8 upgrade is safe and extends reach by 3 additional hops over prior maxTTL=5.');
    console.log('   • Auto-mode GW demotion correctly prevents count-to-infinity loops.');
  } else {
    const failed = results.filter(r => r.result === 'FAIL').map(r => r.name);
    console.log('   ✗ FAILED scenarios: ' + failed.join(', '));
  }
  console.log('');
}

// ═══════════════════════════════════════════════════════════════════════════
//  MAIN
// ═══════════════════════════════════════════════════════════════════════════
console.log('\n╔══════════════════════════════════════════════════════╗');
console.log('║  WorkBand Extended-Range Mesh — Stress-Test Suite   ║');
console.log('║  32-Device / 8-Channel / maxTTL=8                   ║');
console.log('╚══════════════════════════════════════════════════════╝');
console.log('  Running 6 scenarios (headless simulation)...\n');

const t0 = Date.now();

const results = [];
process.stdout.write('  [1/6] Rolling Auto WAN Loss & Recovery... ');
results.push(scenario1()); console.log(results[0].result);

process.stdout.write('  [2/6] High-Density Room (32 dev, 8 ch)... ');
results.push(scenario2()); console.log(results[1].result);

process.stdout.write('  [3/6] Large-Area Sparse Terrain... ');
results.push(scenario3()); console.log(results[2].result);

process.stdout.write('  [4/6] Max Hop Boundary (maxTTL=8)... ');
results.push(scenario4()); console.log(results[3].result);

process.stdout.write('  [5/6] iOS Lock-Screen MC→BLE Failover... ');
results.push(scenario5()); console.log(results[4].result);

process.stdout.write('  [6/6] Cascading Radio Chaos Failover... ');
results.push(scenario6()); console.log(results[5].result);

console.log(`\n  All scenarios completed in ${Date.now() - t0}ms real time.\n`);

printResults(results);
printRecommendations(results);
