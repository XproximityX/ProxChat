#!/usr/bin/env node
/**
 * App Store Connect and Play Console images, written to ../StoreAssets (outside the repository),
 * and the app icon, splash and favicon, written to assets/.
 * Renders HTML in an installed Chrome or Edge over the DevTools protocol: no packages needed (Node 22+).
 * A screenshot in StoreAssets/raw replaces the drawn mockup of its screen.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const OUT = path.resolve(__dirname, '..', '..', 'StoreAssets');
const RAW = path.join(OUT, 'raw');
const ASSETS = path.resolve(__dirname, '..', 'assets');
const GOLD = '#D4AF37';

const SLIDES = [
  { file: '01-ptt-radio.png', raw: ['01-hud'], screen: 'hud', head: 'PUSH-TO-TALK ANYWHERE', sub: 'Instant voice radio on or off the grid' },
  { file: '02-ble-mesh.png', raw: ['02-browser'], screen: 'mesh', head: 'OFF-GRID BLE MESH', sub: 'Phone-to-phone Alpha &amp; Bravo channels with zero cell service' },
  { file: '03-relay-radar.png', raw: ['03-relay'], screen: 'relay', head: 'GOLD RELAY GATEWAYS', sub: 'Bridge up to 12 Pro users to global channels with live topology radar' },
  { file: '04-server-tree.png', raw: ['04-server-tree'], screen: 'tree', head: 'CUSTOM SERVERS &amp; CHANNELS', sub: 'PIN-protected servers with 4-level nested sub-channels &amp; live speaker indicators' },
  { file: '05-plans-privacy.png', raw: ['04-upgrade'], screen: 'upgrade', head: 'ZERO TRACKING. OFFLINE READY.', sub: 'T1 Free, T2 Pro (Blue/Green), and T3 Lifetime (Gold) with signed offline keys' },
];

const README = `ProxChat store assets
=====================

To use real phone screenshots instead of the drawn mockups, put them in raw\\ with these
names (.png, .jpg, .jpeg or .webp):

  01-hud          main push-to-talk screen        -> slide 01
  02-browser      Server Browser, local channels  -> slide 02
  03-relay        Relay Node / Mesh Radar         -> slide 03
  04-server-tree  Server Browser, server tree     -> slide 04
  04-upgrade      Upgrade screen                  -> slide 05 and the IAP review image
  05-login        not used by any slide

Then, from the Client folder:  node scripts/generate-store-assets.js

Folders
  ios\\                 1290 x 2796 slides and iap-review-1290x2796.png
  android\\             1080 x 2400 slides. Play Console limits phone screenshots to a 2:1
                       ratio and these are 2.22:1, so upload the set below instead.
  android\\play-ready\\  the same slides at 1080 x 1920 (accepted ratio)

The drawn mockups are illustrations. Both stores expect screenshots of the running app, so
replace them with real captures before submitting, the IAP review image above all.
`;

// ---------------------------------------------------------------- phone screen mockups

const row = (inner, style = '') => `<div class="row" style="${style}">${inner}</div>`;
const logo = (s, color = '#60A5FA', border = '#3B82F6', bg = '#172554') =>
  `<div style="width:${s}px;height:${s}px;border-radius:${s * 0.29}px;border:1.5px solid ${border};background:${bg};display:flex;align-items:center;justify-content:center;gap:${s / 15}px;flex:none">${
    [10, 18, 22, 15, 9].map((h) => `<i style="display:block;width:${s / 12}px;height:${(h * s) / 38}px;border-radius:2px;background:${color}"></i>`).join('')}</div>`;
const speaker = (state) => {
  const c = { talking: '#22C55E', silent: '#F59E0B', empty: '#FFFFFF' }[state];
  const waves = state === 'empty' ? '' : `<path d="M15 5.500a5 5 0 0 1 0 7" />${state === 'talking' ? '<path d="M17 2.500a9 9 0 0 1 0 13" />' : ''}`;
  return `<svg width="22" height="18" viewBox="0 0 22 18" style="flex:none"><path fill="${c}" d="M0 6h4l7-6v18l-7-6H0z"/><g fill="none" stroke="${c}" stroke-width="1.500">${waves}</g></svg>`;
};
const folder = (open) => {
  const c = open ? GOLD : '#94A3B8';
  return `<span style="color:#94A3B8;width:11px;font-size:13px">${open ? '▾' : '▸'}</span><svg width="18" height="15" viewBox="0 0 18 15" fill="none" stroke="${c}" stroke-width="1.500" stroke-linejoin="round" style="flex:none"><path d="M1 13V1h6l2 3h7v10H1z"/>${open ? '<path fill="#000" d="M1 14l3-7h13l-2 7z"/>' : ''}</svg>`;
};
const tag = (text, color) => `<b style="font-size:10px;color:${color}">${text}</b>`;
const pill = (text, color, border, bg) => `<div class="pill" style="color:${color};border-color:${border};background:${bg}">${text}</div>`;
const section = (text) => `<div class="section">${text}</div>`;
const banner = (text, color, border, bg = '#000') => `<div class="banner" style="color:${color};border-color:${border};background:${bg}">${text}</div>`;

function header(handle, gw, p2p) {
  const tone = { off: ['#6B7280', '#2D3240', '#13151C'], green: ['#4ADE80', '#22C55E', '#0A1F13'], gold: ['#FCD34D', '#F59E0B', '#241704'] };
  return row(`${logo(36)}<div class="grow"><div style="font-size:18px;font-weight:800">ProxChat</div><div class="muted">${handle}</div></div>
    ${pill('⌔ GW', ...tone[gw])}${pill('•–○ P2P', ...tone[p2p])}${pill('Exit', '#FCA5A5', '#5B1D22', '#240D10')}`);
}

const MIC = '<svg width="18" height="20" viewBox="0 0 18 20" fill="none" stroke="#fff" stroke-width="2"><rect x="6" y="1" width="6" height="11" rx="3" fill="#fff"/><path d="M2 8a7 7 0 0 0 14 0M9 15v4M4 19h10"/></svg>';
const PEOPLE = '<svg width="22" height="18" viewBox="0 0 22 18" fill="#fff"><circle cx="7" cy="5" r="4"/><path d="M1 18v-2a6 6 0 0 1 12 0v2z"/><circle cx="16" cy="7" r="3"/><path d="M14 18v-3l-1-3a5 5 0 0 1 8 4v2z"/></svg>';

const deck = () => row(`<div class="btn sq">${MIC}</div><div class="btn sq" style="color:#93C5FD">HUD</div>
  <div class="btn grow" style="background:#1D4ED8;border-color:#3B82F6;font-size:16px">Servers</div><div class="btn sq">${PEOPLE}</div>`);

function channelCard(name, sub, users, { speaking, live } = {}) {
  return `<div class="card" style="${speaking ? 'border-color:#22C55E;background:#0A1F13' : ''}">
    ${row(`<i class="dot" style="background:${speaking ? '#22C55E' : '#2D3240'}"></i><div class="grow"><div style="font-weight:700;font-size:15px">${name}</div>
      <div class="muted" style="${speaking ? 'color:#4ADE80' : ''}">${sub}</div></div><div class="btn small">Users (${users})</div><div class="btn small" style="color:#FCA5A5;border-color:#5B1D22">Leave</div>`)}
    ${row(`<div class="btn grow" style="border-color:#3B82F6;background:#0E1830;color:#93C5FD">Speaker</div>
      <div class="btn grow" style="height:44px;${live ? 'border-color:#22C55E;background:#0A1F13;color:#4ADE80' : ''}">${live ? 'Mic Live' : 'Hold to Talk'}</div>`)}</div>`;
}

const room = (name, count, state, color = '#2D3240') =>
  `<div class="room" style="border-color:${color}"><b>${name}</b><span class="muted">(${count})</span>${state}</div>`;

const muteRow = () => row(`<div class="btn grow">Mute All</div><div class="btn grow" style="color:#4ADE80;border-color:#22C55E;background:#0A1F13">Mute Mic</div>`);

const hud = () => `${header('@Kauri • PRO ›', 'green', 'gold')}${deck()}
  ${banner('BLE Gateway [GW] (Kauri) - Ready to bridge', '#4ADE80', '#22C55E', '#0A1F13')}
  ${row(`<div class="section grow">Channels Nearby / Joined (4)</div><span class="link">Refresh</span><span class="link">Clear</span>`)}
  <div style="display:flex;flex-wrap:wrap;gap:8px">${room('Alpha', 3, tag('JOINED', '#4ADE80'), '#3B82F6')}${room('Bravo', 2, '')}${room('Site Crew', 5, tag('JOINED', '#4ADE80'), '#22C55E')}${room('Night Shift', 1, tag('PIN', '#FCD34D'), '#F59E0B')}</div>
  ${muteRow()}${section('CONNECTED CHANNELS (2)')}
  ${channelCard('Alpha', 'Speaking: Tui', 3, { speaking: true })}${channelCard('Site Crew', 'AU/NZ › Industry &amp; Trades', 5, { live: true })}`;

const mesh = () => `${header('@Kauri • PRO ›', 'off', 'gold')}${deck()}
  ${banner('BLE Multi-Hop P2P [P2P] - Scanning BLE', '#FCD34D', '#F59E0B', '#241704')}
  ${section('LOCAL CHANNELS (BLUETOOTH MESH ONLY)')}
  ${[['Alpha', 'talking', 4], ['Bravo', 'silent', 2]].map(([n, s, c]) => `<div class="voice joined">${speaker(s)}<span class="grow">${n}</span><b style="font-size:10px;color:#93C5FD">JOINED</b><b style="color:${s === 'talking' ? '#22C55E' : '#F59E0B'}">${c}</b><span class="ble">BLE</span></div>`).join('')}
  ${muteRow()}${section('CONNECTED CHANNELS (2)')}
  ${channelCard('Alpha', 'Speaking: Weka', 4, { speaking: true })}${channelCard('Bravo', 'Bluetooth mesh only', 2)}
  <div class="card">${row(`<span style="color:#06B6D4;font-size:22px">◎</span><div class="grow"><b>Mesh Radar</b><div class="muted">5 peers in range</div></div><span style="color:#06B6D4;font-size:22px">›</span>`)}</div>`;

function relay() {
  const cx = 179, cy = 250;
  const peers = [['Kauri', 1, 52, 118, 'ALPHA'], ['Tui', 1, 128, 112, 'SITE'], ['Weka', 1, 232, 112, 'BRAVO'], ['Rimu', 1, 305, 118, 'MAIN'],
    ['Pukeko', 2, 322, 100, 'SITE'], ['Matai', 2, 220, 108, 'ALPHA'], ['Kea', 2, 140, 108, 'MAIN'], ['Totara', 2, 38, 100, 'BRAVO']]
    .map(([name, hops, deg, , channel]) => {
      const r = hops === 1 ? 103 : 160;
      const a = (deg * Math.PI) / 180;
      return { name, hops, channel, x: Math.max(36, Math.min(322, cx + r * Math.sin(a))), y: cy - r * Math.cos(a) };
    });
  const links = peers.map((p) => `<line x1="${cx}" y1="${cy}" x2="${p.x}" y2="${p.y}" stroke="#22C55E" opacity=".45"/><circle cx="${(cx + p.x) / 2}" cy="${(cy + p.y) / 2}" r="3" fill="#22C55E"/>`).join('');
  const box = (x, y, w, h, extra, inner) => `<div style="position:absolute;left:${x - w / 2}px;top:${y - h / 2}px;width:${w}px;height:${h}px;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#000;${extra}">${inner}</div>`;
  return `<div style="text-align:center"><div style="color:${GOLD};font-size:18px;font-weight:800;letter-spacing:3px">RELAY NODE</div><div class="muted">Live mesh topology • no mic, no playback</div></div>
    <div style="display:flex;gap:4px">${[['8', 'PEERS IN MESH', '#06B6D4'], ['1284', 'PACKETS RELAYED', GOLD], ['ONLINE', 'GATEWAY LINK', '#22C55E'], ['00:42:17', 'RELAY UPTIME', '#fff']]
      .map(([v, n, c]) => `<div class="stat"><b style="color:${c};font-size:15px">${v}</b><span>${n}</span></div>`).join('')}</div>
    <b style="color:${GOLD};font-size:12px;letter-spacing:1px">8 / 12 BRIDGED</b>
    <div style="position:relative;height:460px">
      <svg width="358" height="460" style="position:absolute">
        <circle cx="${cx}" cy="${cy}" r="103" fill="none" stroke="#262626"/><circle cx="${cx}" cy="${cy}" r="160" fill="none" stroke="#262626"/>
        <text x="${cx}" y="${cy + 98}" class="ring">1-HOP BLE</text><text x="${cx}" y="${cy + 156}" class="ring">2-HOP MESH</text>
        <line x1="${cx}" y1="${cy}" x2="${cx}" y2="26" stroke="#22C55E" stroke-width="2"/>${links}
      </svg>
      ${box(cx, 26, 160, 44, 'border:1px solid #22C55E;border-radius:8px', '<b style="color:#22C55E;font-size:12px">PROXNODE GW</b><span class="meta">WAN uplink</span>')}
      ${box(cx, cy, 96, 96, `border:2px solid ${GOLD};border-radius:50%;box-shadow:0 0 24px rgba(212,175,55,.55)`, `<b style="color:${GOLD};font-size:11px">THIS RELAY</b><b style="font-size:11px">Relay-4821</b><b style="font-size:8px;color:#22C55E">RELAY ACTIVE</b>`)}
      ${peers.map((p) => box(p.x, p.y, 72, 44, 'border:1px solid #06B6D4;border-radius:8px', `<b style="font-size:11px">${p.name}</b><span class="meta">${p.hops}H • ${p.channel}</span>`)).join('')}
    </div>
    <div class="btn" style="color:${GOLD};border-color:${GOLD};background:#241704;height:48px;font-size:15px">Exit Relay Mode</div>`;
}

function tree() {
  const folderRow = (depth, name, open, note = '') => `<div class="tree" style="margin-left:${depth * 14}px">${folder(open)}<span class="grow" style="${open ? '' : 'color:#C5E4EA'}">${name}</span><span class="muted">${note}</span></div>`;
  const voice = (depth, name, state, count, people = [], lock = false) => `<div style="margin-left:${depth * 14}px"><div class="voice">${speaker(state)}<span class="grow">${name}${lock ? ' 🔒' : ''}</span>${count ? `<b style="color:${state === 'talking' ? '#22C55E' : '#F59E0B'}">${count}</b>` : ''}<span style="color:#6B7280">☆</span></div>${people.map((p) => `<div class="muted" style="padding-left:38px">● ${p}</div>`).join('')}</div>`;
  return `${row('<div class="grow" style="font-size:22px;font-weight:800">Servers</div><div class="btn small">+ New Server</div><div class="btn small">Close</div>')}
    ${section('GLOBAL REGIONS')}<b>▾ AU/NZ</b>
    ${folderRow(1, 'Industry &amp; Trades', true, '7 online')}${folderRow(2, 'Dig Crew 🔒', true, 'Listed')}
    ${folderRow(3, 'North Site', true)}${folderRow(4, 'Earthworks', true)}${folderRow(5, 'Plant', true)}${folderRow(6, 'Excavators', true)}
    ${voice(7, 'Digger 1', 'talking', 3, ['Kauri', 'Tui', 'Weka'])}${voice(7, 'Digger 2', 'silent', 2, ['Rimu', 'Kea'])}
    ${voice(4, 'Traffic Control', 'silent', 2)}${voice(3, 'Main', 'empty', 0, [], true)}
    ${folderRow(2, 'Roading', false)}
    ${folderRow(1, 'Outdoor &amp; Marine', true, '2 online')}${folderRow(2, 'Harbour Watch', true, 'Listed')}
    ${voice(3, 'Main', 'silent', 2)}${voice(3, 'Weather', 'empty', 0)}
    ${folderRow(1, 'Off-Grid &amp; Lifestyle', false)}${folderRow(1, 'Public', false)}
    <b>▸ US/NA</b><b>▸ UK</b><b>▸ EU</b>`;
}

/** No prices: the store supplies them, and an invented one must not reach App Review. */
const upgrade = (platform) => `${row('<div class="grow" style="font-size:22px;font-weight:800">Account</div><span class="link">Done</span>')}
  <div class="card"><div class="muted">PLAN</div><b style="font-size:18px">T1 FREE</b><div class="muted">Local Alpha &amp; Bravo • 30 min WAN per day</div></div>
  <div class="btn" style="background:#1D4ED8;border-color:#3B82F6;height:48px;font-size:15px">Upgrade / Restore Purchases</div>
  ${[['T2 PRO Monthly', 'Renews every month until cancelled', '#3B82F6'], ['T2 PRO Annual', 'Renews every year until cancelled', '#22C55E'], ['T3 LIFETIME', 'One payment, no expiry', GOLD]]
    .map(([t, n, c]) => `<div class="card" style="border-color:${c};padding:18px 14px"><b style="font-size:16px;${c === GOLD ? `color:${GOLD}` : ''}">${t}</b><div class="muted">${n}</div></div>`).join('')}
  <div class="btn" style="height:48px;font-size:14px">Restore Purchases</div>
  <div style="color:#6B7280;font-size:11px;line-height:15px">Payment is charged to your ${platform === 'ios' ? 'Apple ID' : 'Google Play account'}. A subscription renews automatically unless cancelled at least 24 hours before the period ends; manage or cancel it in your store account settings. Buying T3 LIFETIME does not cancel a running subscription.</div>
  ${row('<span class="link">Privacy Policy</span><span class="link">Terms of Use</span>', 'gap:16px')}`;

const SCREENS = { hud, mesh, relay, tree, upgrade };

// ---------------------------------------------------------------- pages

const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
body{background:#000;color:#fff;font-family:"Segoe UI",Roboto,Arial,sans-serif;overflow:hidden}
.app{width:390px;height:844px;background:#000;display:flex;flex-direction:column;gap:10px;padding:12px 16px;overflow:hidden;font-size:13px}
.app>*{flex:none}
.status{display:flex;justify-content:space-between;font-size:14px;font-weight:700;padding:0 10px 4px}
.row{display:flex;align-items:center;gap:8px}.grow{flex:1;min-width:0}
.muted{color:#9CA3AF;font-size:12px}.meta{color:#9CA3AF;font-size:9px;font-weight:600}
.section{color:#9CA3AF;font-size:11px;font-weight:700;letter-spacing:.5px}
.link{color:#93C5FD;font-size:13px;font-weight:600}
.pill{height:34px;padding:0 9px;border:1px solid;border-radius:999px;display:flex;align-items:center;font-size:11px;font-weight:800;white-space:nowrap}
.btn{height:40px;padding:0 12px;border:1px solid #2D3240;border-radius:12px;background:#13151C;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;white-space:nowrap}
.btn.sq{width:44px;padding:0}.btn.small{height:32px;font-size:12px;padding:0 10px}
.banner{border:1px solid;border-radius:8px;padding:8px;text-align:center;font-size:12px;font-weight:700;white-space:nowrap}
.card{border:1px solid #1E212B;border-radius:12px;background:#0B0C10;padding:12px;display:flex;flex-direction:column;gap:8px}
.dot{width:8px;height:8px;border-radius:50%;flex:none}
.room{display:flex;gap:6px;align-items:center;border:1px solid;border-radius:999px;background:#0B0C10;padding:8px 12px}
.voice{display:flex;align-items:center;gap:8px;min-height:36px;padding:0 10px;border-radius:999px;background:#0F1115;font-weight:600}
.voice.joined{border:1px solid #22C55E;min-height:42px}
.ble{font-size:9px;font-weight:800;color:#06B6D4;border:1px solid #06B6D4;border-radius:6px;padding:1px 5px}
.tree{display:flex;align-items:center;gap:6px;min-height:28px;font-weight:700}
.stat{flex:1;border:1px solid #2D3240;border-radius:8px;display:flex;flex-direction:column;align-items:center;padding:8px 2px}
.stat span{color:#9CA3AF;font-size:9px;font-weight:700;text-align:center}
.ring{fill:#6B7280;font-size:9px;font-weight:700;text-anchor:middle;letter-spacing:1px}
`;

const page = (body) => `<!doctype html><meta charset="utf-8"><style>${CSS}</style><body>${body}</body>`;

const app = (screen, platform, height = 844, width = 390) =>
  `<div class="app" style="width:${width}px;height:${height}px"><div class="status"><span>9:41</span><span>▮▮▮ ▰</span></div>${SCREENS[screen](platform)}</div>`;

function rawImage(names) {
  const types = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp' };
  for (const name of names) {
    for (const [ext, type] of Object.entries(types)) {
      const file = path.join(RAW, `${name}.${ext}`);
      if (fs.existsSync(file)) return `data:image/${type};base64,${fs.readFileSync(file).toString('base64')}`;
    }
  }
  return null;
}

/** Headline above a bezelled phone that takes the remaining height. */
function slide(s, platform, w, h) {
  const top = Math.round(h * 0.215);
  const bezel = Math.round(w * 0.016);
  const maxH = h - top - Math.round(h * 0.025) - bezel * 2;
  const maxW = Math.round(w * 0.86) - bezel * 2;
  const raw = rawImage(s.raw);
  const scale = Math.min(maxH / 844, maxW / 390);
  const screen = raw
    ? `<img src="${raw}" style="display:block;max-width:${maxW}px;max-height:${maxH}px;min-height:${Math.round(maxH * 0.9)}px;object-fit:contain">`
    : `<div style="width:${390 * scale}px;height:${844 * scale}px"><div style="transform:scale(${scale});transform-origin:0 0">${app(s.screen, platform)}</div></div>`;
  return page(`<div style="width:${w}px;height:${h}px;display:flex;flex-direction:column;align-items:center">
    <div style="height:${top}px;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;padding:0 ${w * 0.06}px;gap:${h * 0.014}px">
      <div style="color:${GOLD};font-size:${w * 0.068}px;font-weight:900;line-height:1.1;text-wrap:balance">${s.head}</div>
      <div style="font-size:${w * 0.036}px;font-weight:500;line-height:1.3;text-wrap:balance">${s.sub}</div>
    </div>
    <div style="padding:${bezel}px;border-radius:${w * 0.085}px;background:#0A0A0B;border:${Math.max(3, w * 0.004)}px solid #6E6A64;box-shadow:0 0 ${w * 0.08}px rgba(212,175,55,.18)">
      <div style="border-radius:${w * 0.07}px;overflow:hidden;background:#000">${screen}</div>
    </div></div>`);
}

/** The bare Upgrade screen, 430 x 932 points at 3x. */
function iapReview() {
  const raw = rawImage(['04-upgrade']);
  return page(raw
    ? `<img src="${raw}" style="width:1290px;height:2796px;object-fit:contain">`
    : `<div style="transform:scale(3);transform-origin:0 0">${app('upgrade', 'ios', 932, 430)}</div>`);
}

function emblem(size) {
  const bars = [22, 40, 54, 32, 18].map((bh, i) => `<rect x="${26 + i * 11}" y="${50 - bh / 2}" width="6" height="${bh}" rx="3" fill="${GOLD}"/>`).join('');
  return `<svg width="${size}" height="${size}" viewBox="0 0 100 100"><rect x="7" y="7" width="86" height="86" rx="24" fill="#000" stroke="${GOLD}" stroke-width="3.500"/>${bars}</svg>`;
}

const feature = () => page(`<svg width="1024" height="500" style="position:absolute">${
  [90, 150, 215, 285, 365, 455, 555].map((r, i) => `<circle cx="190" cy="250" r="${r}" fill="none" stroke="${GOLD}" opacity="${0.3 - i * 0.035}"/>`).join('')}</svg>
  <div style="position:relative;width:1024px;height:500px">
    <div style="position:absolute;left:80px;top:140px">${emblem(220)}</div>
    <div style="position:absolute;left:340px;top:150px;width:670px">
      <div style="font-size:96px;font-weight:900;letter-spacing:4px;line-height:1.1">PROXCHAT</div>
      <div style="width:120px;height:4px;background:${GOLD};margin:18px 0"></div>
      <div style="color:${GOLD};font-size:22px;font-weight:600;white-space:nowrap">Off-Grid BLE Mesh • Relay Gateways • Global Push-to-Talk</div>
    </div></div>`);

/** The emblem centred on a black square canvas. */
const iconPage = (canvas, size) => page(`<div style="width:${canvas}px;height:${canvas}px;display:flex;align-items:center;justify-content:center">${emblem(size)}</div>`);

// Android masks the adaptive icon and splash to a circle, so those two keep the emblem well inside it.
const APP_ICONS = [
  { file: 'icon.png', canvas: 1024, size: 944 },
  { file: 'adaptive-icon.png', canvas: 1024, size: 580 },
  { file: 'splash-icon.png', canvas: 1024, size: 600 },
  { file: 'favicon.png', canvas: 48, size: 48 },
];

// ---------------------------------------------------------------- PNG

const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = (buf) => (buf.reduce((c, b) => CRC[(c ^ b) & 255] ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** Re-encodes an opaque 8-bit PNG as RGB (3 channels) or fully opaque RGBA (4). */
function reencode(png, channels) {
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  const src = png[25] === 6 ? 4 : 3;
  if (png[24] !== 8 || (png[25] !== 6 && png[25] !== 2) || png[28] !== 0) throw new Error('Unexpected PNG format');
  const idat = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const data = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * src;
  const out = Buffer.alloc((width * channels + 1) * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = data[y * (stride + 1)];
    const line = Buffer.from(data.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= src ? line[i - src] : 0, b = prev[i], c = i >= src ? prev[i - src] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      line[i] += [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
    }
    prev = line;
    for (let x = 0; x < width; x++) {
      const to = y * (width * channels + 1) + 1 + x * channels;
      line.copy(out, to, x * src, x * src + 3);
      if (channels === 4) out[to + 3] = 255;
    }
  }
  const head = Buffer.from(png.subarray(16, 29));
  head[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([png.subarray(0, 8), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(out, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- browser

function findBrowser() {
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const found = [
    process.env.CHROME_PATH,
    ...roots.flatMap((r) => [path.join(r, 'Google/Chrome/Application/chrome.exe'), path.join(r, 'Microsoft/Edge/Application/msedge.exe')]),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find((p) => p && fs.existsSync(p));
  if (!found) throw new Error('Chrome or Edge not found. Set CHROME_PATH.');
  return found;
}

async function startBrowser() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'store-assets-'));
  const child = spawn(findBrowser(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--hide-scrollbars', '--force-color-profile=srgb', '--no-first-run', 'about:blank']);
  const url = await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error('The browser did not start')), 30000);
    child.on('error', reject);
    child.stderr.on('data', (d) => {
      log += d;
      const m = log.match(/DevTools listening on (ws:\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const pending = new Map();
  let id = 0;
  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    const wait = pending.get(msg.id);
    if (!wait) return;
    pending.delete(msg.id);
    if (msg.error) wait.reject(new Error(msg.error.message));
    else wait.resolve(msg.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const tab = (method, params) => send(method, params, sessionId);

  return {
    async shoot(html, width, height) {
      await tab('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      const { frameTree } = await tab('Page.getFrameTree');
      await tab('Page.setDocumentContent', { frameId: frameTree.frame.id, html });
      await tab('Runtime.evaluate', {
        expression: 'Promise.all([document.fonts.ready, ...Array.from(document.images, (i) => i.decode())]).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))',
        awaitPromise: true,
      });
      const { data } = await tab('Page.captureScreenshot', { format: 'png' });
      return Buffer.from(data, 'base64');
    },
    async close() {
      await send('Browser.close').catch(() => {});
      if (child.exitCode === null) await new Promise((r) => child.once('exit', r));
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    },
  };
}

// ---------------------------------------------------------------- run

async function main() {
  for (const dir of [RAW, path.join(OUT, 'ios'), path.join(OUT, 'android', 'play-ready')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'README.txt'), README.replace(/\n/g, '\r\n'));

  const jobs = [
    ...[['ios', 'ios', 1290, 2796], ['android', 'android', 1080, 2400], ['android/play-ready', 'android', 1080, 1920]]
      .flatMap(([dir, platform, w, h]) => SLIDES.map((s) => ({ file: `${dir}/${s.file}`, w, h, html: slide(s, platform, w, h) }))),
    { file: 'ios/iap-review-1290x2796.png', w: 1290, h: 2796, html: iapReview() },
    { file: 'google-play-feature-graphic-1024x500.png', w: 1024, h: 500, html: feature() },
    // Play asks for a 32-bit icon; everything else must have no alpha channel.
    { file: 'store-icon-512x512.png', w: 512, h: 512, html: iconPage(512, 472), channels: 4 },
    ...APP_ICONS.map(({ file, canvas, size }) => ({ dir: ASSETS, file, w: canvas, h: canvas, html: iconPage(canvas, size) })),
  ];

  const browser = await startBrowser();
  let failed = 0;
  try {
    for (const job of jobs) {
      const file = path.join(job.dir ?? OUT, job.file);
      fs.writeFileSync(file, reencode(await browser.shoot(job.html, job.w, job.h), job.channels ?? 3));
      const png = fs.readFileSync(file);
      const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
      const ok = size === `${job.w}x${job.h}`;
      if (!ok) failed++;
      console.log(`${ok ? 'OK  ' : 'FAIL'} ${size.padEnd(10)} ${png[25] === 6 ? 'RGBA' : 'RGB '} ${job.dir ? 'assets/' : ''}${job.file}`);
    }
  } finally {
    await browser.close();
  }

  const mocked = SLIDES.filter((s) => !rawImage(s.raw)).map((s) => s.raw[0]);
  console.log(`\n${jobs.length - failed}/${jobs.length} images at their target size in ${OUT} and ${ASSETS}`);
  if (mocked.length) console.log(`Drawn mockups used (no screenshot in raw/): ${mocked.join(', ')}`);
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
