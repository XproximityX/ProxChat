// tools/mesh-sim/server.js
// WorkBand Extended-Range Mesh Simulator
// Self-contained: single-file, all UI embedded in memory, no external file reads.
// Build exe: npx @yao-pkg/pkg tools/mesh-sim/server.js --targets node20-win-x64 --output tools/mesh-sim/dist/extended-range.exe
'use strict';
const http = require('http');
const { exec } = require('child_process');
const PORT = 3456;

// ─── Open browser helper ────────────────────────────────────────────────────
function openBrowser() {
  const url = 'http://localhost:' + PORT;
  if (process.platform === 'win32') exec('start "" "' + url + '"');
  else if (process.platform === 'darwin') exec('open "' + url + '"');
  else exec('xdg-open "' + url + '"');
}

// ─── Embedded UI (all in memory, pkg-safe) ──────────────────────────────────
const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WorkBand Extended-Range Mesh Simulator</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;background:#0f172a;color:#e2e8f0;font-family:'Consolas','Courier New',monospace;font-size:13px;overflow:hidden}
#app{display:flex;flex-direction:column;height:100vh}
#toolbar{display:flex;align-items:center;gap:6px;padding:6px 10px;background:#1e293b;border-bottom:1px solid #334155;flex-shrink:0;flex-wrap:wrap}
#toolbar button{padding:4px 10px;border:1px solid #475569;background:#0f172a;color:#e2e8f0;border-radius:4px;cursor:pointer;font-size:12px;white-space:nowrap}
#toolbar button:hover{background:#1e293b;border-color:#94a3b8}
#toolbar button.active{background:#1d4ed8;border-color:#3b82f6;color:#fff}
#toolbar button.danger{background:#7f1d1d;border-color:#ef4444}
#toolbar button.danger.active{background:#ef4444}
.sep{width:1px;height:22px;background:#334155;margin:0 4px}
#main{display:flex;flex:1;overflow:hidden}
#canvas-wrap{flex:1;position:relative;overflow:hidden}
canvas{display:block;cursor:crosshair}
#sidebar{width:300px;background:#1e293b;border-left:1px solid #334155;overflow-y:auto;padding:10px;flex-shrink:0;font-size:12px}
#sidebar h3{font-size:13px;color:#94a3b8;margin-bottom:8px;padding-bottom:4px;border-bottom:1px solid #334155}
.prop-row{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px}
.prop-label{color:#94a3b8;white-space:nowrap;margin-right:8px}
.prop-row select,.prop-row input{background:#0f172a;color:#e2e8f0;border:1px solid #475569;border-radius:3px;padding:2px 4px;font-size:12px;font-family:inherit}
.kill-row{display:flex;gap:5px;margin-bottom:8px}
.kill-btn{padding:3px 8px;border-radius:3px;cursor:pointer;font-size:11px;border:1px solid #475569;background:#0f172a;color:#94a3b8;transition:all .15s}
.kill-btn.off{background:#7f1d1d;border-color:#ef4444;color:#fca5a5}
.ptt-row{display:flex;gap:6px;margin-bottom:8px}
#ptt-hold{padding:6px 14px;background:#1e3a5f;border:2px solid #3b82f6;border-radius:4px;cursor:pointer;color:#93c5fd;font-size:12px;user-select:none}
#ptt-hold.active{background:#1d4ed8;border-color:#60a5fa;color:#fff;box-shadow:0 0 10px #3b82f666}
#latch-tx{padding:6px 14px;background:#0f172a;border:2px solid #475569;border-radius:4px;cursor:pointer;color:#94a3b8;font-size:12px}
#latch-tx.active{background:#7c2d12;border-color:#f97316;color:#fdba74}
.stat-grid{display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:11px;margin-top:6px}
.stat-cell{background:#0f172a;border:1px solid #334155;border-radius:3px;padding:3px 6px}
.stat-cell span{color:#94a3b8;font-size:10px;display:block}
.stat-cell b{color:#e2e8f0;font-size:13px}
.route-info{margin-top:6px;background:#0f172a;border:1px solid #334155;border-radius:3px;padding:5px 8px;font-size:11px}
.route-info span{color:#94a3b8}
.route-info b{color:#fbbf24}
#bottom{display:flex;flex-direction:column;flex-shrink:0;border-top:1px solid #334155;max-height:220px}
#node-list{overflow-x:auto;overflow-y:auto;max-height:160px}
table{width:100%;border-collapse:collapse;white-space:nowrap}
th{background:#1e293b;padding:3px 6px;text-align:left;color:#64748b;font-weight:normal;font-size:11px;position:sticky;top:0;z-index:1;border-bottom:1px solid #334155}
td{padding:3px 5px;border-bottom:1px solid #1e293b;vertical-align:middle}
tr:hover td{background:#1e293b}
tr.selected-row td{background:#172554}
td select{background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:2px;padding:1px 3px;font-size:11px;font-family:inherit}
.ns-btn{padding:2px 7px;border-radius:3px;cursor:pointer;font-size:11px;border:1px solid #475569;background:#0f172a;color:#94a3b8}
.ns-btn.off{background:#7f1d1d;border-color:#ef4444;color:#fca5a5}
.ns-btn.ptt-active{background:#1d4ed8;border-color:#3b82f6;color:#fff}
.ns-btn.latch-active{background:#7c2d12;border-color:#f97316;color:#fdba74}
.stat-td{font-size:10px;color:#64748b;min-width:120px}
.stat-td .s-tx{color:#06b6d4}.stat-td .s-rx{color:#22c55e}.stat-td .s-rel{color:#a855f7}.stat-td .s-drp{color:#ef4444}
#log-panel{background:#0a0f1a;border-top:1px solid #1e293b;padding:3px 8px;height:46px;overflow-y:auto;font-size:10px;color:#475569;flex-shrink:0}
#log-panel .l-tx{color:#06b6d4}#log-panel .l-rx{color:#22c55e}#log-panel .l-sys{color:#64748b}#log-panel .l-warn{color:#f59e0b}
.node-name-td{font-weight:bold;color:#e2e8f0;min-width:80px}
.plat-icon{margin-right:3px}
</style>
</head>
<body>
<div id="app">
  <div id="toolbar">
    <button id="btn-hybrid" title="Load 2 iPhones + 2 Android Relays + 2 distant iPhones + 1 GW">📡 Hybrid Scenario</button>
    <button id="btn-addi">+ iOS</button>
    <button id="btn-adda">+ Android</button>
    <button id="btn-fit">⊙ Fit</button>
    <button id="btn-reset-stats">↺ Stats</button>
    <div class="sep"></div>
    <span style="color:#64748b;font-size:11px">Chaos:</span>
    <button id="btn-kill-wan" class="danger" title="Toggle WAN/Internet on all nodes">🌐 WAN</button>
    <button id="btn-kill-mc"  class="danger" title="Toggle WiFi/MC on all iOS nodes">📶 WiFi</button>
    <button id="btn-kill-ble" class="danger" title="Toggle BLE on all nodes">🔵 BLE</button>
    <button id="btn-restore"  title="Restore all kill switches">✓ Restore</button>
    <div class="sep"></div>
    <span id="sim-status" style="color:#64748b;font-size:11px">● SIM RUNNING</span>
  </div>
  <div id="main">
    <div id="canvas-wrap">
      <canvas id="canvas"></canvas>
    </div>
    <div id="sidebar">
      <h3>Selected Node</h3>
      <div id="sb-empty" style="color:#475569;font-size:11px">Click a node on the canvas to select it.</div>
      <div id="sb-props" style="display:none">
        <div class="prop-row">
          <span class="prop-label">Name</span>
          <span id="sb-name" style="color:#fbbf24;font-weight:bold"></span>
        </div>
        <div class="prop-row">
          <span class="prop-label">Platform</span>
          <span id="sb-plat"></span>
        </div>
        <div class="prop-row">
          <span class="prop-label">Mode</span>
          <select id="sb-mode"><option>Auto</option><option>GW</option><option>P2P</option><option>Pure Relay</option></select>
        </div>
        <div class="prop-row">
          <span class="prop-label">Channel</span>
          <select id="sb-ch"><option value="CH_1">CH_1</option><option value="CH_2">CH_2</option><option value="CH_3">CH_3</option><option value="CH_4">CH_4</option><option value="CH_5">CH_5</option><option value="CH_6">CH_6</option><option value="CH_7">CH_7</option><option value="CH_8">CH_8</option><option value="">— (none)</option></select>
        </div>
        <div class="prop-row" id="sb-locked-row">
          <span class="prop-label">🔒 Locked/BG</span>
          <button class="kill-btn" id="sb-locked">OFF</button>
        </div>
        <h3 style="margin-top:8px">Kill Switches</h3>
        <div class="kill-row">
          <button class="kill-btn" id="sb-wan">🌐 WAN</button>
          <button class="kill-btn" id="sb-mc">📶 WiFi/MC</button>
          <button class="kill-btn" id="sb-ble">🔵 BLE</button>
        </div>
        <h3>Push-To-Talk</h3>
        <div class="ptt-row">
          <button id="ptt-hold">📻 Hold PTT</button>
          <button id="latch-tx">🔁 Latch TX</button>
        </div>
        <h3 style="margin-top:8px">Stats</h3>
        <div class="stat-grid">
          <div class="stat-cell"><span>TX</span><b id="sb-tx">0</b></div>
          <div class="stat-cell"><span>RX&#9834; Played</span><b id="sb-rx" style="color:#22c55e">0</b></div>
          <div class="stat-cell"><span>RX? Ignored</span><b id="sb-rxign" style="color:#fbbf24">0</b></div>
          <div class="stat-cell"><span>Relayed</span><b id="sb-rel">0</b></div>
          <div class="stat-cell"><span>Q Dropped</span><b id="sb-drp" style="color:#ef4444">0</b></div>
        </div>
        <div class="route-info">
          <span>GW hops: </span><b id="sb-hops">255</b><br>
          <span>Best parent: </span><b id="sb-parent">—</b><br>
          <span>Peers: </span><b id="sb-peers">0</b>
        </div>
        <div style="margin-top:8px">
          <button id="sb-delete" style="width:100%;padding:4px;background:#7f1d1d;border:1px solid #ef4444;color:#fca5a5;border-radius:3px;cursor:pointer;font-size:11px">🗑 Delete Node</button>
        </div>
      </div>
    </div>
  </div>
  <div id="bottom">
    <div id="node-list"><table id="node-table">
      <thead><tr>
        <th>Node</th><th>Mode</th><th>Channel</th><th>Locked</th>
        <th>WAN</th><th>WiFi</th><th>BLE</th>
        <th>Hold PTT</th><th>Latch TX</th>
        <th>TX | RX | ↩ | ✗</th><th>hops|parent</th>
      </tr></thead>
      <tbody id="node-tbody"></tbody>
    </table></div>
    <div id="log-panel"></div>
  </div>
</div>
<script>
// ═══════════════════════════════════════════════════════════════════════════
//  CONSTANTS (match MeshNearbyModule.swift / .kt exactly)
// ═══════════════════════════════════════════════════════════════════════════
var RANGE = { S8: 600, S2: 300, MC: 200, '1M': 100 };
var COLOR = { S8: '#f97316', S2: '#fbbf24', MC: '#a855f7', '1M': '#06b6d4', GW: '#22c55e' };
var MAX_TTL         = 8;
var PEER_TTL_MS     = 12000;   // 12 s peer expiry
var HELLO_MS        = 2500;    // hello every 2.5 s
var VOICE_MS        = 20;      // 50 pkt/s voice
var CTRL_GAP_MS     = 100;     // hello de-dup per link
var PID_RING        = 256;
var LINK_Q_MAX      = 10;      // per-link queue cap
var TRAVEL_BASE_MS  = 55;      // propagation base delay
var TRAVEL_PER_M    = 0.08;    // ms per meter

// ═══════════════════════════════════════════════════════════════════════════
//  STATE
// ═══════════════════════════════════════════════════════════════════════════
var nodes = [];
var inFlight = [];        // in-transit animated packets
var selectedId = null;
var pktCounter = 0;
var nodeIdCounter = 1;
var helloTimers = {};     // nodeId -> lastMs
var voiceTimers = {};     // nodeId -> lastMs
var logLines = [];
var domUpdateTimer = null;
var domDirty = false;

// Canvas view state
var viewOffX = 0, viewOffY = 0, viewScale = 1.0;
var isDragging = false, dragNodeId = null, dragOffX = 0, dragOffY = 0;
var isPanning = false, panStartX = 0, panStartY = 0, panStartOffX = 0, panStartOffY = 0;
var hoverNodeId = null;

// Global chaos state
var chaosWan = false, chaosMc = false, chaosBle = false;

// ═══════════════════════════════════════════════════════════════════════════
//  SimNode CLASS
// ═══════════════════════════════════════════════════════════════════════════
function SimNode(id, name, platform, x, y) {
  this.id = id;
  this.name = name;
  this.platform = platform;   // 'ios' | 'android'
  this.x = x;
  this.y = y;
  this.mode = 'P2P';          // 'Auto' | 'GW' | 'P2P' | 'Pure Relay'
  this.channel = 'CH_1';
  this.locked = false;        // iOS background/locked screen
  // Kill switches
  this.wanOff = false;
  this.mcOff  = false;
  this.bleOff = false;
  // Mesh routing state
  this.peers   = {};          // endpointName -> {gwHops, reportedParent, rssi, ts}
  this.seenIds = {};          // pid -> true  (using object as cheap set)
  this.seenOrder = [];
  this.gwHops = 255;
  this.bestParent = '';
  // Per-link ctrl throttle
  this.ctrlUntil = {};        // 'toId' -> ms
  // Per-link send queues (pktId entries, for queue-depth display)
  this.queues = {};           // 'toId' -> [pktId,...]
  // PTT
  this.pttHeld   = false;
  this.pttLatched = false;
  // Stats
  this.txCount   = 0;
  this.rxCount   = 0;   // voice RX played (channel match)
  this.rxIgnCount = 0;  // voice RX ignored (channel mismatch)
  this.relCount  = 0;
  this.drpCount  = 0;
  // Visual timers
  this.rxFlashMs    = 0;
  this.rxIgnFlashMs = 0;
  this.txFlashMs    = 0;
  // Auto-mode GW state (dynamic promotion/demotion with failover delay)
  this._autoGwActive   = true;   // Auto nodes start promoted to GW when WAN is on
  this._wanWasOff      = false;  // prev-tick wanOff, to detect edges
  this._autoGwDemoteAt = 0;      // simulated ms timestamp to finalise demotion
}

SimNode.prototype = {
  get isGW() {
    if (this.mode === 'GW') return true;
    if (this.mode === 'Auto') return !this.wanOff && this._autoGwActive;
    return false;
  },
  get endpointName() {
    return this.isGW ? ('GW:' + this.name) : this.name;
  },
  get activeChannel() {
    return this.mode === 'Pure Relay' ? '' : this.channel;
  },
  get micLive() {
    return (this.pttHeld || this.pttLatched) && this.activeChannel !== '' && !this.bleOff;
  },
  // Android adaptive PHY: S8 when no channel (pure relay), S2 when on channel
  get codedOption() { return this.activeChannel === '' ? 'S8' : 'S2'; },

  recomputeRoute: function() {
    if (this.isGW) { this.gwHops = 0; this.bestParent = this.endpointName; return; }
    var now = Date.now(), bestHop = 255, bestScore = -Infinity, chosen = '';
    var me = this.endpointName;
    for (var nm in this.peers) {
      var p = this.peers[nm];
      if ((now - p.ts) > PEER_TTL_MS) continue;
      if (p.reportedParent === me) continue;      // avoid loops
      if (p.gwHops >= 254) continue;
      // Only route to peers reachable via a direct physical link
      var peerNode = nodes.find(function(n) { return n.endpointName === nm; });
      if (!peerNode || !getLinkInfo(this, peerNode)) continue;
      var cHop = p.gwHops + 1;
      var sc = p.rssi + (nm === this.bestParent ? 15 : 0);  // 15 dBm hysteresis
      if (cHop < bestHop || (cHop === bestHop && sc > bestScore)) {
        bestHop = cHop; bestScore = sc; chosen = nm;
      }
    }
    this.gwHops = bestHop; this.bestParent = chosen;
  },

  markSeen: function(pid) {
    if (this.seenIds[pid]) return false;
    this.seenIds[pid] = true;
    this.seenOrder.push(pid);
    while (this.seenOrder.length > PID_RING) {
      delete this.seenIds[this.seenOrder.shift()];
    }
    return true;
  },

  buildPacket: function(type, ttl, pid, body) {
    this.recomputeRoute();
    return { type: type, ttl: ttl, pid: pid,
             flags: this.isGW ? 1 : 0,
             gwHops: this.gwHops,
             sender: this.endpointName,
             ch: this.activeChannel,
             body: body };
  },

  sendHello: function() {
    if (this.bleOff) return;
    var pid = ++pktCounter;
    this.markSeen(pid);
    this.recomputeRoute();
    var pkt = this.buildPacket(0x01, MAX_TTL, pid, this.bestParent);
    this.floodPacket(pkt, null);
  },

  sendVoice: function() {
    if (!this.micLive) return;
    var pid = ++pktCounter;
    this.markSeen(pid);
    var pkt = this.buildPacket(0x02, MAX_TTL, pid, null);
    this.txCount++;
    this.txFlashMs = Date.now();
    addLog('TX', this.name + ' [' + this.activeChannel + '] pid=' + pid);
    this.floodPacket(pkt, null);
  },

  floodPacket: function(pkt, excludeNode) {
    var now = Date.now();
    var isVoice = (pkt.type === 0x02);
    this.recomputeRoute();
    var isUpstream = isVoice && !this.isGW && this.bestParent !== '' && !(pkt.flags & 1);
    var links = getLinksForNode(this);

    if (isUpstream) {
      // Send upstream voice only toward bestParent
      var parentNode = getNodeByEpName(this.bestParent);
      if (!parentNode) return;
      var pl = null;
      for (var i = 0; i < links.length; i++) {
        var o = links[i].a === this ? links[i].b : links[i].a;
        if (o === parentNode) { pl = links[i]; break; }
      }
      if (!pl || parentNode === excludeNode) return;
      this._enqueue(pkt, parentNode, pl.transport);
      return;
    }

    // Downstream / hello: flood all reachable neighbors
    for (var j = 0; j < links.length; j++) {
      var other = links[j].a === this ? links[j].b : links[j].a;
      if (other === excludeNode) continue;
      // Control-packet throttle (like iOS inFlightUntil / Android ctrlUntil)
      if (!isVoice) {
        var until = this.ctrlUntil[other.id] || 0;
        if (now < until) continue;
        this.ctrlUntil[other.id] = now + CTRL_GAP_MS;
      }
      this._enqueue(pkt, other, links[j].transport);
    }
  },

  _enqueue: function(pkt, toNode, transport) {
    var qKey = '' + toNode.id;
    if (!this.queues[qKey]) this.queues[qKey] = [];
    var q = this.queues[qKey];
    // Drop oldest when queue full (10-packet cap per link)
    while (q.length >= LINK_Q_MAX) {
      q.shift();
      this.drpCount++;
    }
    var dist = nodeDist(this, toNode);
    var travelMs = TRAVEL_BASE_MS + dist * TRAVEL_PER_M;
    var fp = {
      id: ++pktCounter,
      fromId: this.id, toId: toNode.id,
      transport: transport,
      pktType: pkt.type,
      startMs: Date.now(),
      travelMs: travelMs,
      pkt: { type: pkt.type, ttl: pkt.ttl, pid: pkt.pid,
             flags: pkt.flags, gwHops: pkt.gwHops,
             sender: pkt.sender, ch: pkt.ch, body: pkt.body }
    };
    q.push(fp.id);
    inFlight.push(fp);
  },

  handleIncoming: function(pkt, fromNode) {
    if (!this.markSeen(pkt.pid)) return;      // duplicate

    // Update peer routing table
    if (pkt.sender && pkt.sender !== this.endpointName) {
      var rssi = computeRssi(this, fromNode);
      var ex = this.peers[pkt.sender] || {};
      this.peers[pkt.sender] = {
        gwHops: pkt.gwHops,
        reportedParent: pkt.type === 0x01 ? (pkt.body || '') : (ex.reportedParent || ''),
        rssi: rssi,
        ts: Date.now()
      };
      this.recomputeRoute();
    }

    // Receive voice — distinguish channel match vs mismatch
    if (pkt.type === 0x02 && pkt.sender !== this.endpointName && pkt.ch) {
      if (this.activeChannel !== '' && pkt.ch.toLowerCase() === this.activeChannel.toLowerCase()) {
        this.rxCount++;
        this.rxFlashMs = Date.now();
        addLog('RX♪', this.name + ' played [' + pkt.ch + '] from ' + pkt.sender);
      } else if (this.activeChannel !== '') {
        this.rxIgnCount++;
        this.rxIgnFlashMs = Date.now();
        addLog('RX?', this.name + ' ignored [' + pkt.ch + '] (on ' + this.activeChannel + ')');
      }
    }

    // Relay if TTL > 1
    if (pkt.ttl > 1) {
      // GW re-floods voice downstream with flags bit0 set so relay nodes flood instead of upstream-route
      var downFlags = (this.isGW && pkt.type === 0x02) ? (pkt.flags | 1) : pkt.flags;
      var rel = { type: pkt.type, ttl: pkt.ttl - 1, pid: pkt.pid,
                  flags: downFlags, gwHops: pkt.gwHops,
                  sender: pkt.sender, ch: pkt.ch, body: pkt.body };
      this.relCount++;
      this.floodPacket(rel, fromNode);
    }
  }
};

// ═══════════════════════════════════════════════════════════════════════════
//  LINK PHYSICS  (distance-based, matches exact native ranges)
// ═══════════════════════════════════════════════════════════════════════════
function nodeDist(a, b) {
  var dx = a.x - b.x, dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

function computeRssi(rx, tx) {
  return Math.max(-100, Math.round(-40 - nodeDist(rx, tx) * 0.08));
}

function getLinkInfo(a, b) {
  var isAndA = a.platform === 'android';
  var isAndB = b.platform === 'android';
  var dist = nodeDist(a, b);

  if (isAndA && isAndB) {
    if (a.bleOff || b.bleOff) return null;
    // S8 (600m) if either has no channel (Pure Relay); S2 (300m) if both on a channel
    var useS8 = (a.activeChannel === '' || b.activeChannel === '');
    var tr = useS8 ? 'S8' : 'S2';
    return dist <= RANGE[tr] ? { transport: tr } : null;
  }

  if (!isAndA && !isAndB) {
    // iOS ↔ iOS
    // MC (~200m) if both foreground and WiFi/AWDL not disabled
    var mcOk = !a.locked && !a.mcOff && !b.locked && !b.mcOff && !a.bleOff && !b.bleOff;
    if (mcOk && dist <= RANGE['MC']) return { transport: 'MC' };
    // BLE 1M fallback (~100m) when locked or WiFi disabled
    if (!a.bleOff && !b.bleOff && dist <= RANGE['1M']) return { transport: '1M' };
    return null;
  }

  // iOS ↔ Android: BLE 1M only (~100m)
  if (a.bleOff || b.bleOff) return null;
  return dist <= RANGE['1M'] ? { transport: '1M' } : null;
}

function getLinksForNode(node) {
  var links = [];
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i] === node) continue;
    var info = getLinkInfo(node, nodes[i]);
    if (info) links.push({ a: node, b: nodes[i], transport: info.transport });
  }
  return links;
}

function getAllLinks() {
  var links = [];
  for (var i = 0; i < nodes.length; i++) {
    for (var j = i + 1; j < nodes.length; j++) {
      var info = getLinkInfo(nodes[i], nodes[j]);
      if (info) links.push({ a: nodes[i], b: nodes[j], transport: info.transport });
    }
  }
  return links;
}

function getNodeByEpName(epName) {
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i].endpointName === epName) return nodes[i];
  }
  return null;
}

function getNodeById(id) {
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i].id === id) return nodes[i];
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════
//  SIMULATION TICK  (runs every 20 ms)
// ═══════════════════════════════════════════════════════════════════════════
function simTick() {
  var now = Date.now();

  // Hello timer per node (every 2.5 s)
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!helloTimers[n.id]) helloTimers[n.id] = now - Math.floor(Math.random() * HELLO_MS);
    if (now - helloTimers[n.id] >= HELLO_MS) {
      helloTimers[n.id] = now;
      n.sendHello();
    }
  }

  // Voice timer per active PTT node (every 20 ms)
  for (var v = 0; v < nodes.length; v++) {
    var vn = nodes[v];
    if (!vn.micLive) continue;
    if (!voiceTimers[vn.id]) voiceTimers[vn.id] = now;
    if (now - voiceTimers[vn.id] >= VOICE_MS) {
      voiceTimers[vn.id] = now;
      vn.sendVoice();
    }
  }

  // Process arrived in-flight packets
  var stillInFlight = [];
  for (var k = 0; k < inFlight.length; k++) {
    var fp = inFlight[k];
    if ((now - fp.startMs) < fp.travelMs) { stillInFlight.push(fp); continue; }

    var fromNode = getNodeById(fp.fromId);
    var toNode   = getNodeById(fp.toId);
    if (!fromNode || !toNode) continue;

    // Remove from sender's queue
    var q = fromNode.queues['' + toNode.id];
    if (q) { var idx = q.indexOf(fp.id); if (idx !== -1) q.splice(idx, 1); }

    // Check link still valid (kill-switch may have fired)
    if (!getLinkInfo(fromNode, toNode)) continue;

    toNode.handleIncoming(fp.pkt, fromNode);
  }
  inFlight = stillInFlight;

  // Prune very stale peers and ctrl throttle entries
  for (var p = 0; p < nodes.length; p++) {
    var pn = nodes[p];
    for (var nm in pn.peers) {
      if ((now - pn.peers[nm].ts) > PEER_TTL_MS + 2000) delete pn.peers[nm];
    }
    for (var ck in pn.ctrlUntil) {
      if (now > pn.ctrlUntil[ck] + 5000) delete pn.ctrlUntil[ck];
    }
  }

  // Auto-mode dynamic GW promotion / demotion (1500 + 450 ms failover delay)
  for (var ag = 0; ag < nodes.length; ag++) {
    var an = nodes[ag];
    if (an.mode !== 'Auto') { an._wanWasOff = an.wanOff; continue; }
    if (an.wanOff && !an._wanWasOff) {
      // WAN just cut — start demotion countdown
      an._autoGwDemoteAt = now + 1950;
    }
    if (!an.wanOff && an._wanWasOff) {
      // WAN just restored — immediately re-promote
      an._autoGwActive = true;
      an._autoGwDemoteAt = 0;
      an.recomputeRoute();
    }
    if (an._autoGwDemoteAt > 0 && now >= an._autoGwDemoteAt) {
      // Demotion delay elapsed — become a regular P2P node
      an._autoGwActive = false;
      an._autoGwDemoteAt = 0;
      an.recomputeRoute();
    }
    an._wanWasOff = an.wanOff;
  }

  domDirty = true;
}

// ═══════════════════════════════════════════════════════════════════════════
//  CANVAS RENDERING
// ═══════════════════════════════════════════════════════════════════════════
var canvas = document.getElementById('canvas');
var ctx = canvas.getContext('2d');

function resizeCanvas() {
  var wrap = document.getElementById('canvas-wrap');
  canvas.width  = wrap.clientWidth;
  canvas.height = wrap.clientHeight;
}

function worldToScreen(wx, wy) {
  return { x: (wx - viewOffX) * viewScale, y: (wy - viewOffY) * viewScale };
}
function screenToWorld(sx, sy) {
  return { x: sx / viewScale + viewOffX, y: sy / viewScale + viewOffY };
}

var NODE_R = 22;

function hitTestNode(sx, sy) {
  for (var i = nodes.length - 1; i >= 0; i--) {
    var sp = worldToScreen(nodes[i].x, nodes[i].y);
    var dx = sx - sp.x, dy = sy - sp.y;
    if (dx * dx + dy * dy <= (NODE_R + 4) * (NODE_R + 4)) return nodes[i];
  }
  return null;
}

function fitView() {
  if (nodes.length === 0) return;
  var minX = nodes[0].x, maxX = nodes[0].x, minY = nodes[0].y, maxY = nodes[0].y;
  for (var i = 1; i < nodes.length; i++) {
    if (nodes[i].x < minX) minX = nodes[i].x; if (nodes[i].x > maxX) maxX = nodes[i].x;
    if (nodes[i].y < minY) minY = nodes[i].y; if (nodes[i].y > maxY) maxY = nodes[i].y;
  }
  var margin = 80, W = canvas.width, H = canvas.height;
  var rangeX = maxX - minX || 400, rangeY = maxY - minY || 300;
  var scaleX = (W - 2 * margin) / rangeX, scaleY = (H - 2 * margin) / rangeY;
  viewScale = Math.min(scaleX, scaleY, 1.5, Math.max(0.3, Math.min(scaleX, scaleY)));
  viewOffX = (minX + maxX) / 2 - W / (2 * viewScale);
  viewOffY = (minY + maxY) / 2 - H / (2 * viewScale);
}

function drawGrid() {
  var step = 100;
  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
  ctx.lineWidth = 1;
  var tl = screenToWorld(0, 0), br = screenToWorld(canvas.width, canvas.height);
  var startX = Math.floor(tl.x / step) * step, startY = Math.floor(tl.y / step) * step;
  ctx.beginPath();
  for (var x = startX; x <= br.x; x += step) {
    var sx = worldToScreen(x, 0).x; ctx.moveTo(sx, 0); ctx.lineTo(sx, canvas.height);
  }
  for (var y = startY; y <= br.y; y += step) {
    var sy = worldToScreen(0, y).y; ctx.moveTo(0, sy); ctx.lineTo(canvas.width, sy);
  }
  ctx.stroke();
  // scale bar: 100m
  var barStart = worldToScreen(0, 0), barEnd = worldToScreen(100, 0);
  var barW = barEnd.x - barStart.x;
  if (barW > 10) {
    ctx.strokeStyle = 'rgba(255,255,255,0.3)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(20, canvas.height - 20); ctx.lineTo(20 + barW, canvas.height - 20); ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.4)'; ctx.font = '10px monospace'; ctx.textAlign = 'left';
    ctx.fillText('100m', 20, canvas.height - 25);
  }
}

function drawLink(link) {
  var a = link.a, b = link.b, tr = link.transport;
  var sa = worldToScreen(a.x, a.y), sb = worldToScreen(b.x, b.y);
  var hasTraffic = false;
  for (var i = 0; i < inFlight.length; i++) {
    var fp = inFlight[i];
    if ((fp.fromId === a.id && fp.toId === b.id) || (fp.fromId === b.id && fp.toId === a.id)) { hasTraffic = true; break; }
  }
  var col = COLOR[tr];
  ctx.strokeStyle = hasTraffic ? col : col + '44';
  ctx.lineWidth = hasTraffic ? 2.5 : 1.5;
  ctx.setLineDash([]);
  ctx.beginPath(); ctx.moveTo(sa.x, sa.y); ctx.lineTo(sb.x, sb.y); ctx.stroke();

  // Static arrowheads on both ends to show bidirectionality
  drawStaticArrow(sa, sb, col + '66');
  drawStaticArrow(sb, sa, col + '66');

  // Queue depth label
  var qA = (a.queues['' + b.id] || []).length, qB = (b.queues['' + a.id] || []).length;
  var mx = (sa.x + sb.x) / 2, my = (sa.y + sb.y) / 2;
  if (qA > 0 || qB > 0) {
    ctx.fillStyle = (qA >= 7 || qB >= 7) ? '#ef4444' : '#fbbf24';
    ctx.font = '10px monospace'; ctx.textAlign = 'center';
    ctx.fillText('Q' + Math.max(qA, qB), mx, my - 6);
  }

  // Transport type label
  ctx.font = '10px monospace';
  ctx.fillStyle = col + 'cc';
  ctx.textAlign = 'center';
  ctx.fillText(tr, mx, my + (qA > 0 || qB > 0 ? 14 : 4));
}

function drawStaticArrow(from, to, color) {
  var t = 0.75;
  var x = from.x + (to.x - from.x) * t, y = from.y + (to.y - from.y) * t;
  var angle = Math.atan2(to.y - from.y, to.x - from.x);
  ctx.save(); ctx.translate(x, y); ctx.rotate(angle);
  ctx.beginPath(); ctx.moveTo(5, 0); ctx.lineTo(-4, -4); ctx.lineTo(-4, 4); ctx.closePath();
  ctx.fillStyle = color; ctx.fill(); ctx.restore();
}

function drawGwCloud(node) {
  if (node.wanOff) return;
  var sp = worldToScreen(node.x, node.y);
  var cx = canvas.width - 50, cy = 36;
  ctx.strokeStyle = '#22c55e88'; ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
  ctx.beginPath(); ctx.moveTo(sp.x, sp.y - NODE_R); ctx.lineTo(cx, cy + 12); ctx.stroke();
  ctx.setLineDash([]);
  ctx.font = '20px sans-serif'; ctx.textAlign = 'center';
  ctx.fillText('\\u2601\\uFE0F', cx, cy + 8);
  ctx.font = '10px monospace'; ctx.fillStyle = '#22c55e'; ctx.fillText('Cloud', cx, cy + 24);
}

function drawPacketDot(fp) {
  var fromNode = getNodeById(fp.fromId), toNode = getNodeById(fp.toId);
  if (!fromNode || !toNode) return;
  var prog = Math.min(1, (Date.now() - fp.startMs) / fp.travelMs);
  var sa = worldToScreen(fromNode.x, fromNode.y), sb = worldToScreen(toNode.x, toNode.y);
  var x = sa.x + (sb.x - sa.x) * prog, y = sa.y + (sb.y - sa.y) * prog;
  var col = COLOR[fp.transport];
  var r = fp.pktType === 0x02 ? 5 : 3;

  // Glow halo for voice
  if (fp.pktType === 0x02) {
    ctx.beginPath(); ctx.arc(x, y, r + 4, 0, Math.PI * 2);
    ctx.fillStyle = col + '33'; ctx.fill();
  }
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = col; ctx.fill();

  // Direction arrowhead at ~55% progress
  if (prog > 0.4 && prog < 0.75) {
    var angle = Math.atan2(sb.y - sa.y, sb.x - sa.x);
    ctx.save(); ctx.translate(x, y); ctx.rotate(angle);
    ctx.beginPath(); ctx.moveTo(7, 0); ctx.lineTo(-5, -4); ctx.lineTo(-5, 4); ctx.closePath();
    ctx.fillStyle = col; ctx.fill(); ctx.restore();
  }
}

function drawNode(node) {
  var sp = worldToScreen(node.x, node.y);
  var now = Date.now(), r = NODE_R;

  // RX flash: green = channel played, amber = channel ignored
  if (now - node.rxFlashMs < 400) {
    var alpha = 0.5 * (1 - (now - node.rxFlashMs) / 400);
    ctx.beginPath(); ctx.arc(sp.x, sp.y, r + 12, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(34,197,94,' + alpha + ')'; ctx.fill();
  }
  if (now - node.rxIgnFlashMs < 400) {
    var alphaIgn = 0.45 * (1 - (now - node.rxIgnFlashMs) / 400);
    ctx.beginPath(); ctx.arc(sp.x, sp.y, r + 10, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(251,191,36,' + alphaIgn + ')'; ctx.fill();
  }

  // TX / PTT pulse (red ring)
  if (node.micLive) {
    var pulse = (Math.sin(now / 120) + 1) * 0.5;
    ctx.beginPath(); ctx.arc(sp.x, sp.y, r + 8 + pulse * 5, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(239,68,68,' + (0.5 + pulse * 0.5) + ')'; ctx.lineWidth = 2.5; ctx.stroke();
  }

  // Selection ring
  if (node.id === selectedId) {
    ctx.beginPath(); ctx.arc(sp.x, sp.y, r + 5, 0, Math.PI * 2);
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2.5; ctx.stroke();
  }

  // Hover ring
  if (node.id === hoverNodeId && node.id !== selectedId) {
    ctx.beginPath(); ctx.arc(sp.x, sp.y, r + 5, 0, Math.PI * 2);
    ctx.strokeStyle = '#94a3b8'; ctx.lineWidth = 1.5; ctx.stroke();
  }

  // Node fill
  var baseCol = node.platform === 'ios' ? '#3b82f6' : '#22c55e';
  var fillCol = node.isGW ? '#d97706' : baseCol;
  if (node.bleOff) fillCol = '#374151';

  var grad = ctx.createRadialGradient(sp.x - r * 0.3, sp.y - r * 0.3, 2, sp.x, sp.y, r);
  grad.addColorStop(0, fillCol + 'ff');
  grad.addColorStop(1, fillCol + '88');
  ctx.beginPath(); ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
  ctx.fillStyle = grad; ctx.fill();
  ctx.strokeStyle = node.isGW ? '#fbbf24' : 'rgba(255,255,255,0.2)';
  ctx.lineWidth = node.isGW ? 2 : 1; ctx.stroke();

  // Kill-switch corner indicators
  var dotX = sp.x + r - 5, dotY = sp.y - r + 5;
  if (node.wanOff)  { ctx.beginPath(); ctx.arc(dotX, dotY, 4, 0, Math.PI*2); ctx.fillStyle='#ef4444'; ctx.fill(); dotX -= 11; }
  if (node.mcOff)   { ctx.beginPath(); ctx.arc(dotX, dotY, 4, 0, Math.PI*2); ctx.fillStyle='#8b5cf6'; ctx.fill(); dotX -= 11; }
  if (node.bleOff)  { ctx.beginPath(); ctx.arc(dotX, dotY, 4, 0, Math.PI*2); ctx.fillStyle='#6b7280'; ctx.fill(); }
  if (node.locked)  {
    ctx.font = '10px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('\\uD83D\\uDD12', sp.x - r + 7, sp.y - r + 7);
  }

  // Platform emoji
  ctx.font = '14px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(node.platform === 'ios' ? '\\uD83D\\uDCF1' : '\\uD83E\\uDD16', sp.x, sp.y);

  // Name + mode labels
  ctx.font = 'bold 11px sans-serif'; ctx.fillStyle = '#fff';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText(node.name, sp.x, sp.y + r + 3);

  ctx.font = '10px monospace'; ctx.fillStyle = '#94a3b8';
  var modeLabel = node.mode + (node.activeChannel ? ' ' + node.activeChannel : '');
  ctx.fillText(modeLabel, sp.x, sp.y + r + 15);

  // GwHops indicator
  if (node.gwHops < 255) {
    ctx.font = 'bold 10px monospace'; ctx.fillStyle = '#fbbf24';
    ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
    ctx.fillText('\\u2197' + node.gwHops, sp.x, sp.y - r - 2);
  }
}

function drawLegend() {
  var x = 10, y = canvas.height - 155;
  ctx.fillStyle = 'rgba(15,23,42,0.85)'; ctx.fillRect(x, y, 155, 148);
  ctx.strokeStyle = '#334155'; ctx.lineWidth = 1; ctx.strokeRect(x, y, 155, 148);
  ctx.font = 'bold 11px monospace'; ctx.fillStyle = '#64748b'; ctx.textAlign = 'left';
  ctx.fillText('Transport Types', x + 8, y + 15);
  var items = [
    ['S8', 'BLE Coded S8  600m'],
    ['S2', 'BLE Coded S2  300m'],
    ['MC', 'MC/AWDL iOS   200m'],
    ['1M', 'BLE 1M cross  100m'],
    ['GW', 'GW Cloud uplink']
  ];
  items.forEach(function(item, i) {
    var ly = y + 32 + i * 23;
    ctx.beginPath(); ctx.arc(x + 16, ly, 5, 0, Math.PI * 2); ctx.fillStyle = COLOR[item[0]]; ctx.fill();
    ctx.font = '10px monospace'; ctx.fillStyle = '#cbd5e1'; ctx.fillText(item[1], x + 28, ly + 4);
  });
}

function renderCanvas() {
  resizeCanvas();
  var W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0f172a'; ctx.fillRect(0, 0, W, H);
  drawGrid();

  var allLinks = getAllLinks();
  for (var i = 0; i < allLinks.length; i++) drawLink(allLinks[i]);

  for (var g = 0; g < nodes.length; g++) {
    if (nodes[g].isGW) drawGwCloud(nodes[g]);
  }

  for (var f = 0; f < inFlight.length; f++) drawPacketDot(inFlight[f]);

  for (var n = 0; n < nodes.length; n++) drawNode(nodes[n]);

  drawLegend();
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
}

// ═══════════════════════════════════════════════════════════════════════════
//  DOM NODE LIST
// ═══════════════════════════════════════════════════════════════════════════
function renderNodeList() {
  var tbody = document.getElementById('node-tbody');
  if (!tbody) return;
  // Update existing rows or rebuild
  tbody.innerHTML = '';
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    var row = document.createElement('tr');
    if (n.id === selectedId) row.className = 'selected-row';
    row.innerHTML = buildNodeRow(n);
    tbody.appendChild(row);
  }
  attachRowHandlers();
}

function buildNodeRow(n) {
  var icon = n.platform === 'ios' ? '\\uD83D\\uDCF1' : '\\uD83E\\uDD16';
  var modes = ['Auto','GW','P2P','Pure Relay'];
  var modeOpts = modes.map(function(m) {
    return '<option' + (n.mode === m ? ' selected' : '') + '>' + m + '</option>';
  }).join('');
  var chOpts = ['CH_1','CH_2','CH_3','CH_4','CH_5','CH_6','CH_7','CH_8',''].map(function(c) {
    return '<option value="' + c + '"' + (n.channel === c ? ' selected' : '') + '>' + (c || '\\u2014') + '</option>';
  }).join('');

  var hops = n.gwHops < 255 ? n.gwHops : '\\u221E';
  var parent = n.bestParent || '\\u2014';
  var peerCnt = Object.keys(n.peers).length;

  return '<td class="node-name-td"><span class="plat-icon">' + icon + '</span>' + escHtml(n.name) + '</td>'
    + '<td><select data-nid="' + n.id + '" data-prop="mode">' + modeOpts + '</select></td>'
    + '<td><select data-nid="' + n.id + '" data-prop="ch">' + chOpts + '</select></td>'
    + '<td><button class="ns-btn' + (n.locked ? ' off' : '') + '" data-nid="' + n.id + '" data-act="locked">' + (n.locked ? '\\uD83D\\uDD12 ON' : '\\uD83D\\uDD13') + '</button></td>'
    + '<td><button class="ns-btn' + (n.wanOff ? ' off' : '') + '" data-nid="' + n.id + '" data-act="wan">\\uD83C\\uDF10' + (n.wanOff ? '\\u2717' : '') + '</button></td>'
    + '<td><button class="ns-btn' + (n.mcOff ? ' off' : '') + '" data-nid="' + n.id + '" data-act="mc">\\uD83D\\uDCF6' + (n.mcOff ? '\\u2717' : '') + '</button></td>'
    + '<td><button class="ns-btn' + (n.bleOff ? ' off' : '') + '" data-nid="' + n.id + '" data-act="ble">\\uD83D\\uDD35' + (n.bleOff ? '\\u2717' : '') + '</button></td>'
    + '<td><button class="ns-btn' + (n.pttHeld ? ' ptt-active' : '') + '" data-nid="' + n.id + '" data-act="ptt">\\uD83D\\uDCE7 PTT</button></td>'
    + '<td><button class="ns-btn' + (n.pttLatched ? ' latch-active' : '') + '" data-nid="' + n.id + '" data-act="latch">\\uD83D\\uDD01' + (n.pttLatched ? ' ON' : '') + '</button></td>'
    + '<td class="stat-td"><span class="s-tx">TX:' + n.txCount + '</span> <span class="s-rx">RX\\u266a:' + n.rxCount + '</span> <span style="color:#fbbf24">RX?:' + n.rxIgnCount + '</span> <span class="s-rel">\\u21A9' + n.relCount + '</span> <span class="s-drp">\\u2717' + n.drpCount + '</span></td>'
    + '<td class="stat-td" style="color:#fbbf24">' + hops + '|<span style="color:#94a3b8">' + escHtml(parent.slice(0, 12)) + '</span></td>';
}

function escHtml(s) {
  return ('' + s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function attachRowHandlers() {
  var tbody = document.getElementById('node-tbody');
  if (!tbody) return;

  // Mode / channel selects
  var selects = tbody.querySelectorAll('select[data-nid]');
  selects.forEach(function(sel) {
    sel.addEventListener('change', function() {
      var n = getNodeById(parseInt(this.getAttribute('data-nid')));
      if (!n) return;
      var prop = this.getAttribute('data-prop');
      if (prop === 'mode') n.mode = this.value;
      else if (prop === 'ch') n.channel = this.value;
      domDirty = true;
    });
    sel.addEventListener('click', function(e) { e.stopPropagation(); });
  });

  // Action buttons (kill switches, PTT)
  var btns = tbody.querySelectorAll('button[data-nid]');
  btns.forEach(function(btn) {
    var act = btn.getAttribute('data-act');
    if (act === 'ptt') {
      btn.addEventListener('mousedown', function(e) {
        e.preventDefault();
        var n = getNodeById(parseInt(this.getAttribute('data-nid')));
        if (n) { n.pttHeld = true; domDirty = true; }
      });
    } else {
      btn.addEventListener('click', function(e) {
        e.stopPropagation();
        var n = getNodeById(parseInt(this.getAttribute('data-nid')));
        if (!n) return;
        var a = this.getAttribute('data-act');
        if (a === 'wan')    n.wanOff    = !n.wanOff;
        if (a === 'mc')     n.mcOff     = !n.mcOff;
        if (a === 'ble')    n.bleOff    = !n.bleOff;
        if (a === 'locked') n.locked    = !n.locked;
        if (a === 'latch') { n.pttLatched = !n.pttLatched; }
        domDirty = true;
      });
    }
  });
}

// Stop all pttHeld on global mouseup
document.addEventListener('mouseup', function() {
  var changed = false;
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i].pttHeld) { nodes[i].pttHeld = false; changed = true; }
  }
  if (changed) domDirty = true;
});

// ═══════════════════════════════════════════════════════════════════════════
//  SIDEBAR SYNC
// ═══════════════════════════════════════════════════════════════════════════
function updateSidebar() {
  var n = getNodeById(selectedId);
  var sbEmpty = document.getElementById('sb-empty');
  var sbProps = document.getElementById('sb-props');
  if (!n) {
    sbEmpty.style.display = ''; sbProps.style.display = 'none'; return;
  }
  sbEmpty.style.display = 'none'; sbProps.style.display = '';
  document.getElementById('sb-name').textContent = n.name;
  document.getElementById('sb-plat').textContent = n.platform === 'ios' ? '\\uD83D\\uDCF1 iOS' : '\\uD83E\\uDD16 Android';
  document.getElementById('sb-mode').value = n.mode;
  document.getElementById('sb-ch').value   = n.channel;
  var sbLocked = document.getElementById('sb-locked');
  sbLocked.textContent = n.locked ? 'ON' : 'OFF';
  sbLocked.className = 'kill-btn' + (n.locked ? ' off' : '');
  document.getElementById('sb-locked-row').style.display = n.platform === 'ios' ? '' : 'none';
  setKillBtn('sb-wan', n.wanOff);
  setKillBtn('sb-mc',  n.mcOff);
  setKillBtn('sb-ble', n.bleOff);
  var pttHold = document.getElementById('ptt-hold');
  pttHold.className = n.pttHeld ? 'active' : '';
  var latch = document.getElementById('latch-tx');
  latch.className = n.pttLatched ? 'active' : '';
  document.getElementById('sb-tx').textContent     = n.txCount;
  document.getElementById('sb-rx').textContent     = n.rxCount;
  document.getElementById('sb-rxign').textContent  = n.rxIgnCount;
  document.getElementById('sb-rel').textContent    = n.relCount;
  document.getElementById('sb-drp').textContent    = n.drpCount;
  document.getElementById('sb-hops').textContent   = n.gwHops < 255 ? n.gwHops : '\\u221E';
  document.getElementById('sb-parent').textContent = n.bestParent || '\\u2014';
  document.getElementById('sb-peers').textContent  = Object.keys(n.peers).length;
}

function setKillBtn(id, isOff) {
  var btn = document.getElementById(id);
  if (!btn) return;
  btn.className = 'kill-btn' + (isOff ? ' off' : '');
}

// ═══════════════════════════════════════════════════════════════════════════
//  LOG PANEL
// ═══════════════════════════════════════════════════════════════════════════
function addLog(dir, msg) {
  var t = new Date().toTimeString().slice(0, 8);
  logLines.push({ t: t, dir: dir, msg: msg });
  if (logLines.length > 60) logLines.shift();
  renderLog();
}

var logEl = document.getElementById('log-panel');
function renderLog() {
  if (!logEl) return;
  var html = '';
  var last = logLines.slice(-5);
  for (var i = 0; i < last.length; i++) {
    var l = last[i];
    var cls = l.dir === 'TX' ? 'l-tx' : l.dir === 'RX' ? 'l-rx' : l.dir === 'SYS' ? 'l-sys' : 'l-warn';
    html += '<span class="' + cls + '">[' + l.t + '] ' + l.dir + ': ' + escHtml(l.msg) + '</span>  ';
  }
  logEl.innerHTML = html;
}

// ═══════════════════════════════════════════════════════════════════════════
//  CANVAS EVENTS
// ═══════════════════════════════════════════════════════════════════════════
canvas.addEventListener('mousedown', function(e) {
  if (e.button === 2) return;
  var rect = canvas.getBoundingClientRect();
  var sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  var hit = hitTestNode(sx, sy);
  if (hit) {
    isDragging = true; dragNodeId = hit.id;
    var wp = screenToWorld(sx, sy);
    dragOffX = wp.x - hit.x; dragOffY = wp.y - hit.y;
    if (selectedId !== hit.id) { selectedId = hit.id; domDirty = true; }
    canvas.style.cursor = 'grabbing';
  } else {
    isPanning = true;
    panStartX = e.clientX; panStartY = e.clientY;
    panStartOffX = viewOffX; panStartOffY = viewOffY;
    canvas.style.cursor = 'move';
    if (selectedId !== null) { selectedId = null; domDirty = true; }
  }
  e.preventDefault();
});

canvas.addEventListener('mousemove', function(e) {
  var rect = canvas.getBoundingClientRect();
  var sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  if (isDragging && dragNodeId !== null) {
    var n = getNodeById(dragNodeId);
    if (n) { var wp = screenToWorld(sx, sy); n.x = wp.x - dragOffX; n.y = wp.y - dragOffY; }
  } else if (isPanning) {
    viewOffX = panStartOffX - (e.clientX - panStartX) / viewScale;
    viewOffY = panStartOffY - (e.clientY - panStartY) / viewScale;
  } else {
    var prev = hoverNodeId;
    var hit2 = hitTestNode(sx, sy);
    hoverNodeId = hit2 ? hit2.id : null;
    if (hoverNodeId !== prev) canvas.style.cursor = hit2 ? 'grab' : 'crosshair';
  }
});

canvas.addEventListener('mouseup', function(e) {
  isDragging = false; dragNodeId = null; isPanning = false;
  canvas.style.cursor = hoverNodeId ? 'grab' : 'crosshair';
});

canvas.addEventListener('wheel', function(e) {
  e.preventDefault();
  var rect = canvas.getBoundingClientRect();
  var sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  var wBefore = screenToWorld(sx, sy);
  var factor = e.deltaY < 0 ? 1.12 : 0.89;
  viewScale = Math.max(0.15, Math.min(3.0, viewScale * factor));
  var wAfter = screenToWorld(sx, sy);
  viewOffX -= wAfter.x - wBefore.x;
  viewOffY -= wAfter.y - wBefore.y;
}, { passive: false });

canvas.addEventListener('contextmenu', function(e) { e.preventDefault(); });

// ═══════════════════════════════════════════════════════════════════════════
//  SIDEBAR EVENT HANDLERS
// ═══════════════════════════════════════════════════════════════════════════
function sbBind(id, fn) { var el = document.getElementById(id); if (el) el.addEventListener('click', fn); }
function sbBindChange(id, fn) { var el = document.getElementById(id); if (el) el.addEventListener('change', fn); }

sbBindChange('sb-mode', function() {
  var n = getNodeById(selectedId); if (n) { n.mode = this.value; domDirty = true; }
});
sbBindChange('sb-ch', function() {
  var n = getNodeById(selectedId); if (n) { n.channel = this.value; domDirty = true; }
});
sbBind('sb-locked', function() {
  var n = getNodeById(selectedId); if (n) { n.locked = !n.locked; domDirty = true; }
});
sbBind('sb-wan', function() {
  var n = getNodeById(selectedId); if (n) { n.wanOff = !n.wanOff; domDirty = true; }
});
sbBind('sb-mc', function() {
  var n = getNodeById(selectedId); if (n) { n.mcOff = !n.mcOff; domDirty = true; }
});
sbBind('sb-ble', function() {
  var n = getNodeById(selectedId); if (n) { n.bleOff = !n.bleOff; domDirty = true; }
});

var pttHoldBtn = document.getElementById('ptt-hold');
if (pttHoldBtn) {
  pttHoldBtn.addEventListener('mousedown', function(e) {
    e.preventDefault();
    var n = getNodeById(selectedId); if (n) { n.pttHeld = true; domDirty = true; }
  });
}

sbBind('latch-tx', function() {
  var n = getNodeById(selectedId); if (n) { n.pttLatched = !n.pttLatched; domDirty = true; }
});

sbBind('sb-delete', function() {
  if (selectedId === null) return;
  if (!confirm('Delete this node?')) return;
  nodes = nodes.filter(function(n) { return n.id !== selectedId; });
  inFlight = inFlight.filter(function(fp) { return fp.fromId !== selectedId && fp.toId !== selectedId; });
  delete helloTimers[selectedId]; delete voiceTimers[selectedId];
  selectedId = null; domDirty = true;
});

// ═══════════════════════════════════════════════════════════════════════════
//  TOOLBAR HANDLERS
// ═══════════════════════════════════════════════════════════════════════════
document.getElementById('btn-hybrid').addEventListener('click', loadHybridScenario);
document.getElementById('btn-fit').addEventListener('click', function() { fitView(); });
document.getElementById('btn-reset-stats').addEventListener('click', function() {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i]; n.txCount = n.rxCount = n.rxIgnCount = n.relCount = n.drpCount = 0;
  }
  domDirty = true;
});

document.getElementById('btn-addi').addEventListener('click', function() { addNode('ios'); });
document.getElementById('btn-adda').addEventListener('click', function() { addNode('android'); });

document.getElementById('btn-kill-wan').addEventListener('click', function() {
  chaosWan = !chaosWan;
  for (var i = 0; i < nodes.length; i++) nodes[i].wanOff = chaosWan;
  this.classList.toggle('active', chaosWan); domDirty = true;
});
document.getElementById('btn-kill-mc').addEventListener('click', function() {
  chaosMc = !chaosMc;
  for (var i = 0; i < nodes.length; i++) { if (nodes[i].platform === 'ios') nodes[i].mcOff = chaosMc; }
  this.classList.toggle('active', chaosMc); domDirty = true;
});
document.getElementById('btn-kill-ble').addEventListener('click', function() {
  chaosBle = !chaosBle;
  for (var i = 0; i < nodes.length; i++) nodes[i].bleOff = chaosBle;
  this.classList.toggle('active', chaosBle); domDirty = true;
});
document.getElementById('btn-restore').addEventListener('click', function() {
  chaosWan = chaosMc = chaosBle = false;
  for (var i = 0; i < nodes.length; i++) {
    nodes[i].wanOff = nodes[i].mcOff = nodes[i].bleOff = false;
  }
  ['btn-kill-wan','btn-kill-mc','btn-kill-ble'].forEach(function(id) {
    var el = document.getElementById(id); if (el) el.classList.remove('active');
  });
  domDirty = true;
});

// ═══════════════════════════════════════════════════════════════════════════
//  HYBRID SCENARIO PRESET
// ═══════════════════════════════════════════════════════════════════════════
function loadHybridScenario() {
  nodes = []; inFlight = []; helloTimers = {}; voiceTimers = {};
  pktCounter = 0; nodeIdCounter = 1; selectedId = null;
  chaosWan = chaosMc = chaosBle = false;
  ['btn-kill-wan','btn-kill-mc','btn-kill-ble'].forEach(function(id) {
    var el = document.getElementById(id); if (el) el.classList.remove('active');
  });

  function mk(name, plat, x, y, mode, ch) {
    var n = new SimNode(nodeIdCounter++, name, plat, x, y);
    n.mode = mode; n.channel = ch; return n;
  }

  // Layout (meters): iPhones flanking Android relay chains bridged by a GW
  //   iPhone1 (60,110)
  //   iPhone2 (60,200)   ---1M---  Relay-A (145,155)  ---S8---  GW-Node (600,155)  ---S8---  Relay-B (870,155)  ---1M---  iPhone3 (950,110)
  //                                                                                                                         iPhone4 (950,200)
  nodes.push(mk('iPhone1',  'ios',     60,  110, 'P2P',       'CH_1'));
  nodes.push(mk('iPhone2',  'ios',     60,  200, 'P2P',       'CH_1'));
  nodes.push(mk('Relay-A',  'android', 145, 155, 'Pure Relay', ''));
  nodes.push(mk('GW-Node',  'android', 600, 155, 'GW',        'CH_1'));
  nodes.push(mk('Relay-B',  'android', 870, 155, 'Pure Relay', ''));
  nodes.push(mk('iPhone3',  'ios',     950, 110, 'P2P',       'CH_1'));
  nodes.push(mk('iPhone4',  'ios',     950, 200, 'P2P',       'CH_1'));

  // Stagger hello starts so they don't collide
  var now = Date.now();
  for (var i = 0; i < nodes.length; i++) helloTimers[nodes[i].id] = now - i * 400;

  domDirty = true;
  setTimeout(fitView, 50);
  addLog('SYS', 'Hybrid Scenario: 2x iOS + Relay-A + GW-Node + Relay-B + 2x iOS (CH_1)');
}

function addNode(platform) {
  var wp = screenToWorld(canvas.width / 2, canvas.height / 2);
  wp.x += (Math.random() - 0.5) * 100; wp.y += (Math.random() - 0.5) * 100;
  var nid = nodeIdCounter++;
  var name = platform === 'ios' ? ('iOS-' + nid) : ('And-' + nid);
  var n = new SimNode(nid, name, platform, wp.x, wp.y);
  nodes.push(n);
  selectedId = n.id;
  domDirty = true;
  addLog('SYS', 'Added ' + n.name + ' at (' + Math.round(n.x) + ',' + Math.round(n.y) + ')');
}

// ═══════════════════════════════════════════════════════════════════════════
//  MAIN LOOP
// ═══════════════════════════════════════════════════════════════════════════
var lastDomUpdate = 0;

function loop() {
  renderCanvas();
  var now = Date.now();
  if (domDirty || (now - lastDomUpdate > 150)) {
    domDirty = false;
    lastDomUpdate = now;
    updateSidebar();
    renderNodeList();
  }
  requestAnimationFrame(loop);
}

// Kick off
resizeCanvas();
window.addEventListener('resize', function() { resizeCanvas(); });
setInterval(simTick, 20);
loadHybridScenario();
setTimeout(loop, 100);

addLog('SYS', 'WorkBand Extended-Range Mesh Simulator ready. Hold PTT or Latch TX on any node to test voice routing.');
</script>
</body>
</html>`;

// ─── HTTP server ─────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(HTML);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('\n  ╔══════════════════════════════════════════════╗');
  console.log('  ║  WorkBand Extended-Range Mesh Simulator       ║');
  console.log('  ║  Running at http://localhost:' + PORT + '           ║');
  console.log('  ║  Press Ctrl+C to quit                         ║');
  console.log('  ╚══════════════════════════════════════════════╝\n');
  setTimeout(openBrowser, 600);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('  Port ' + PORT + ' already in use — opening existing instance.');
    openBrowser();
    process.exit(0);
  } else {
    throw err;
  }
});

process.on('SIGINT',  () => { server.close(); process.exit(0); });
process.on('SIGTERM', () => { server.close(); process.exit(0); });
