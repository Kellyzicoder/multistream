// Multistream relay.
// The Studio  ->  the video hub (flvhub.js)  ->  ffmpeg copies the video to each destination.
// Each destination gets its own ffmpeg process, so if one fails the others keep going.

const express = require('express');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const os = require('os');
const { createRecorder } = require('./recorder');
const { createHub } = require('./flvhub');
const { inject, FakeWs } = require('./inproc');
const http = require('http');
const { createVcam } = require('./vcam');
const { createAutoRetry } = require('./autoretry');
const { createChat } = require('./chat');
const { runPreflight } = require('./preflight');
const secret = require('./secret');
// A saved login or key that cannot be opened on this computer (for example the Mac Keychain said no) is kept
// exactly as it is in the file and written back unchanged, so it is never wiped. It is only replaced when you
// type a new one (or remove it on purpose).
const keptSealed = new Map(); // name -> the encrypted text from the file
// Opens a saved secret (a login or stream key). If it cannot be opened on this computer, it is kept sealed so nothing is lost.
function openKept(name, v) { const o = secret.open(v); if (o === null) { keptSealed.set(name, v); return ''; } keptSealed.delete(name); return o || ''; }
// Seals a secret before it is written to disk. A value that could not be opened earlier is kept as it was.
function sealKept(name, v) { if (v) { keptSealed.delete(name); return secret.seal(v); } return keptSealed.get(name) || ''; }
const { detectEncoder } = require('./encoder');
const outargs = require('./outargs');
const { plain } = require('./public/plain'); // error messages in plain words
const { makeProgressParser, parseStreamLine, makeRateTracker, makeKeyframeTracker, makeFlvInfo } = require('./stats');
const { Writable } = require('stream');

// Version 3: nothing listens on the network unless you switch it on.
// The app windows talk to this file directly (see inproc.js), and video moves through the hub (flvhub.js).
// Ports are only opened for: phone control (3000), and for a few minutes while you sign in to YouTube (3000).
// Version 3 has no OBS connection at all.
const DASHBOARD_PORT = Number(process.env.PORT) || 3000;
const hub = createHub();
// the Production's Portrait layout, made by the OBS engine as a second, tall picture (only for channels set to it)
const tallHub = createHub();
const HUB_IN = ['-f', 'flv', '-i', 'pipe:0'];
// The desktop app sets these two. Run on its own (npm start) they fall back to the old behaviour.
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const DATA_DIR = process.env.MULTISTREAM_DATA || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'destinations.json');
const STANDALONE = require.main === module;

// ---- check ffmpeg works ----
const check = spawnSync(FFMPEG, ['-version']);
if (check.error) {
  const msg = 'ffmpeg was not found. Install it first (on Mac: brew install ffmpeg) and try again.';
  if (STANDALONE) {
    console.error('\n' + msg + '\n');
    process.exit(1);
  }
  throw new Error(msg);
}

// ---- saved destinations (stored on this computer only) ----
fs.mkdirSync(DATA_DIR, { recursive: true });
let destinations = [];
try {
  destinations = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')).map((d) => ({ ...d, key: openKept('dest:' + d.id, d.key) }));
} catch {
  destinations = [
    { id: crypto.randomUUID(), name: 'Instagram', url: '', key: '', enabled: true },
    { id: crypto.randomUUID(), name: 'Facebook', url: '', key: '', enabled: true },
  ];
}
// Writes the saved settings (channels, options) to disk.
function save() {
  // stream keys are saved encrypted (see secret.js)
  fs.writeFileSync(DATA_FILE, JSON.stringify(destinations.map((d) => ({ ...d, key: sealKept('dest:' + d.id, d.key) })), null, 2), { mode: 0o600 });
}
save();

// ---- recording ----
const REC_DIR = process.env.MULTISTREAM_RECORDINGS || path.join(DATA_DIR, 'recordings');
const REC_FILE = path.join(DATA_DIR, 'recording.json');
let recCfg = { auto: false };
try { const j = JSON.parse(fs.readFileSync(REC_FILE, 'utf8')); recCfg = { auto: Boolean(j.auto), remux: j.remux !== false }; } catch {}
// The small ffmpeg programs that only pass video on (no encoding) get a little more priority, so a busy computer
// (OBS, Zoom, the Presenter) does not hold the stream back. They use very little processor, so nothing else is slowed.
function liftPriority(p) { try { if (p && p.pid) os.setPriority(p.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL); } catch {} }
let recActive = 0; // Studio recordings being written now
const recorder = createRecorder({ ffmpeg: FFMPEG, input: HUB_IN, dir: REC_DIR, feed: (stdin) => hub.subscribe(stdin) });
let openFolderHook = null;
let showFileHook = null; // shows one file in the folder (Explorer or Finder)
let trashHook = null; // puts a file in the Recycle Bin (it can be taken back out)
// The recording status the Recordings page shows.
const recView = () => ({ ...recorder.state(), auto: recCfg.auto, remux: recCfg.remux !== false });

// ---- chat (read only) ----
const chat = createChat({
  ytList: ({ liveChatId, pageToken }) => ytApi('GET', 'liveChat/messages', { liveChatId, part: 'snippet,authorDetails', ...(pageToken ? { pageToken } : {}) }),
  fbList: async ({ videoId }) => {
    const q = new URLSearchParams({ access_token: fb.token, fields: 'id,message,created_time,from{name}', order: 'reverse_chronological', live_filter: 'no_filter', limit: '50' });
    const r = await fetch(`${GRAPH}/${videoId}/comments?${q}`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j.error && j.error.message) || 'Facebook did not answer');
    return j;
  },
});

// what is open right now on each site, so the Go live button can turn into End live
const session = { youtube: '', facebook: '', fbAlso: [], fbVisible: '' }; // YouTube broadcast id, Facebook live video id, lives on the extra Pages

// ---- relay state ----
let obsLive = false;
const procs = new Map(); // id -> ffmpeg process
let studioOut = { h: 720, w: 1280, fps: 30, kbps: 4500 }; // the size the Studio is sending right now
const status = new Map(); // id -> { state, message }
const destStats = new Map(); // id -> { kbps, speed }  (what we are really sending to each platform)

// ---- alerts: pushed to the open pages as they happen (no polling) ----
// Each page joins one group: 'stream' (Stream and Multiview) or 'studio' (the Studio window).
// A channel problem goes to 'stream'; a problem with the video from the Studio goes to 'studio'.
// The app keeps one alert per source (for example "YouTube"), so retries update it instead of piling up,
// and a page that opens later (or reloads) still gets the alerts that are not dismissed yet.
const ALERT_GROUPS = ['stream', 'studio'];
const alertNow = { stream: new Map(), studio: new Map() }; // source -> { source, text, at, ok }
const alertClients = new Map(); // client { send(text) } -> group
// Only the known alert groups (for example the stream or the recording) are accepted.
const alertGroup = (g) => (ALERT_GROUPS.includes(g) ? g : 'stream');
// Sends an alert to every window that listens for that group.
function alertBroadcast(group, msg) {
  const data = JSON.stringify(msg);
  for (const [c, g] of alertClients) if (g === group) { try { c.send(data); } catch {} }
}
// Shows an alert (a message) in the app. Errors are put into plain words first.
function sendAlert(group, source, text, ok = false) {
  if (!ok) text = /^(could not upload|connected, but|the video stopped)/i.test(String(text)) ? String(text) : plain(text);
  const a = { group, source, text, at: Date.now(), ok };
  alertNow[group].set(source, a);
  alertBroadcast(group, a);
}
// "back on" note: only when that source still has an alert showing
function resolveAlert(group, source, text) {
  const a = alertNow[group].get(source);
  if (a && !a.ok) sendAlert(group, source, text, true);
}
// Removes the current alerts of one group.
function clearAlerts(group) {
  alertNow[group].clear();
  alertBroadcast(group, { clear: true, group });
}
// Adds a window that wants live alerts.
function addAlertClient(client, group) {
  alertClients.set(client, group);
  for (const a of alertNow[group].values()) { try { client.send(JSON.stringify(a)); } catch {} }
}

// never show a stream key: hide the whole key and each part of it (Facebook keys have parts after ? and &)
function hideKey(text, key) {
  let out = String(text);
  const parts = [String(key || ''), ...String(key || '').split(/[?&=]/)].filter((p) => p.length >= 6).sort((a, b) => b.length - a.length);
  for (const p of parts) out = out.split(p).join('***');
  return out;
}

// ---- Stream health: what happened while live, reconnects and how long each channel has been live ----
const healthLog = []; // { t, text } newest last
// Adds a line to the health log (the last 60 lines are kept).
function logHealth(text, kind) { healthLog.push({ t: Date.now(), text, kind: kind || '' }); if (healthLog.length > 60) healthLog.shift(); }
// How many times each channel has been started again after it dropped.
const reconnects = new Map(); // id -> times a channel dropped and was started again
const liveSince = new Map(); // id -> when it went live
// Sets the state of one channel (on, live, error...) and tells the windows.
function setStatus(id, state, message = '') {
  if (state === 'error') message = plain(message || 'The connection to the site dropped.');
  const before = (status.get(id) || {}).state;
  status.set(id, { state, message });
  const d = destinations.find((x) => x.id === id), name = d ? d.name : 'A channel';
  if (state === 'live' && before !== 'live') { if (!liveSince.has(id)) liveSince.set(id, Date.now()); logHealth(before === 'error' ? `${name} dropped and reconnected by itself.` : `${name} is live.`, before === 'error' ? 'warn' : ''); }
  if (state === 'error' && before !== 'error') { if (obsLive) reconnects.set(id, (reconnects.get(id) || 0) + 1); logHealth(`${name} dropped: ${message || 'the connection dropped'}`, 'warn'); }
  if (state === 'off' && before && before !== 'off') liveSince.delete(id);
  if (state === 'error' && (before !== 'error' || message)) sendAlert('stream', name, message || 'The connection dropped');
  else if (state === 'starting' && before === 'error') sendAlert('stream', name, 'Reconnecting now…');
  else if (state === 'live' && before !== 'live') resolveAlert('stream', name, 'back on air');
}

// ---- signal numbers for the stream coming in from the Studio ----
// A second ffmpeg reads the incoming stream, copies it to nowhere, and we count the bytes.
// It does not decode video, so it costs very little.
const signal = { startedAt: 0, video: null, audio: null, kbps: 0, lastDataAt: 0, history: [], drops: [], keyframe: null };
let monitor = null;
let lastDropTotal = 0; // dropped frames so far, so each second's new drops can be drawn
let noSignalSent = false; // so the "no video" alert is sent once, not every second

// Clears the signal numbers (bitrate, dropped frames) when the stream stops.
function resetSignal() {
  signal.startedAt = 0;
  signal.video = null;
  signal.audio = null;
  signal.kbps = 0;
  signal.lastDataAt = 0;
  signal.history = [];
  signal.drops = []; lastDropTotal = 0;
  signal.keyframe = null;
}

// Starts checking the outgoing video while live (the signal numbers).
function startMonitor() {
  if (monitor || !obsLive) return;
  resetSignal();
  signal.startedAt = Date.now();
  // The stream check reads the video inside the app (it used to start an extra ffmpeg just to count it).
  let bytes = 0;
  const rate = makeRateTracker();
  // seconds between keyframes: average of the last few gaps
  const gaps = [];
  let lastKey = null;
  const keys = makeKeyframeTracker((ts) => {
    if (lastKey !== null && ts > lastKey) {
      gaps.push(ts - lastKey);
      if (gaps.length > 4) gaps.shift();
      signal.keyframe = Math.round((gaps.reduce((a, b) => a + b, 0) / gaps.length / 1000) * 10) / 10;
    }
    lastKey = ts;
  });
  const details = makeFlvInfo(signal); // video and sound type, size, frames a second
  const sink = new Writable({ write(c, enc, cb) { bytes += c.length; try { keys(c); details(c); } catch {} cb(); } });
  const m = {};
  const timer = setInterval(() => {
    if (obsLive && signal.lastDataAt && Date.now() - signal.lastDataAt > 8000 && !noSignalSent) {
      noSignalSent = true;
      sendAlert('studio', 'Studio', 'connected, but no video is arriving.');
    }
    if (noSignalSent && Date.now() - signal.lastDataAt < 4000) { noSignalSent = false; resolveAlert('studio', 'Studio', 'video is arriving again'); }
    const k = rate(bytes);
    if (k == null) return;
    signal.kbps = Math.round(k);
    if (bytes > 0) signal.lastDataAt = Date.now();
    signal.history.push(signal.kbps);
    if (signal.history.length > 90) signal.history.shift();
    let dt = 0; destStats.forEach((x) => { dt += x.drops || 0; });
    signal.drops.push(Math.max(0, dt - lastDropTotal)); lastDropTotal = dt;
    if (signal.drops.length > 90) signal.drops.shift();
  }, 1000);
  m.stop = () => { clearInterval(timer); off(); sink.destroy(); };
  const off = hub.subscribe(sink, () => {
    // dropped by the hub (should not happen, it reads at once): start again
    if (monitor !== m) return;
    m.stop(); monitor = null;
    if (obsLive) setTimeout(startMonitor, 2000);
  });
  monitor = m;
}

// Stops the signal check.
function stopMonitor() {
  if (!monitor) return;
  const m = monitor;
  monitor = null;
  m.stop();
}

// a destination that drops while the Studio is still sending starts again by itself
const autoRetry = createAutoRetry({
  restart: (id) => { const d = destinations.find((x) => x.id === id); if (d && obsLive) startDestination(d); },
  onWait: (id, reason, ms, n, max) => setStatus(id, 'error', `${plain(reason).replace(/\.$/, '')}. Reconnecting… (${n} of ${max})`),
  onGiveUp: (id, reason, max) => setStatus(id, 'error', `${plain(reason).replace(/\.$/, '')}. Could not reconnect after ${max} tries. Press Restart.`),
});

// Builds the full address a channel sends to: its server address plus its stream key.
function targetOf(d) {
  return `${d.url.replace(/\/+$/, '')}/${d.key}`;
}

// A YouTube or Facebook channel the app signs in to gets a new live (and a fresh key) each time. Until that live is
// made, its saved key belongs to the last live, which the site has closed, so sending to it only fails and drops.
function waitingForLive(d) {
  if (yt.refreshToken && d === ytDestination()) return !session.youtube && 'YouTube';
  if (fb.token && d === fbDestination()) return !session.facebook && 'Facebook';
  if (d.fbPage) return !session.fbAlso.some((a) => a.destId === d.id) && 'Facebook';
  return false;
}
// Starts sending the video to one channel (one ffmpeg process per channel).
function startDestination(d) {
  if (!obsLive || !d.enabled || procs.has(d.id)) return;
  if (waitingForLive(d)) { setStatus(d.id, 'starting', 'Making the live on ' + waitingForLive(d) + '…'); return; }
  if (!d.url || !d.key) {
    setStatus(d.id, 'error', 'Add the stream URL and key first');
    return;
  }
  setStatus(d.id, 'starting');
  // No re-encoding (low CPU): the Studio sends H.264 + AAC, which every platform accepts.
  // The one exception: Facebook and Instagram take 1080p at most, so a bigger picture gets a smaller copy.
  // "My Portrait layout": the engine's own tall picture is passed on as it is. When the engine isn't making one
  // (not installed, the older way, or it failed to start), the channel gets the 'fill' copy instead.
  const ownTall = d.tall === 'custom' && tallIn && tallIn.want;
  const cv = ownTall ? { args: ['-c', 'copy'], capped: false, tall: 'custom' } : outargs.channelVideoArgs(d, studioOut, studioEncoder.key);
  const args = [
    '-loglevel', 'warning',
    '-nostats', '-progress', 'pipe:1', '-stats_period', '1', // numbers for the dashboard
    ...HUB_IN,
    ...cv.args,
    '-f', 'flv',
    targetOf(d),
  ];
  const p = spawn(FFMPEG, args, { windowsHide: true });
  if (!cv.capped) liftPriority(p);
  const startedAt = Date.now();
  procs.set(d.id, p);
  p.stdin.on('error', () => {});
  // if this channel falls far behind (slow internet), it is stopped and starts again by itself
  (ownTall ? tallHub : hub).subscribe(p.stdin, () => { try { p.kill('SIGKILL'); } catch {} });
  // what we are really sending: average of the last few readings, because the sending comes in bursts
  const rate = makeRateTracker();
  const recent = [];
  p.stdout.on(
    'data',
    makeProgressParser((b) => {
      const k = rate(b.total_size);
      if (k != null) {
        recent.push(k);
        if (recent.length > 5) recent.shift();
      }
      const avg = recent.length ? recent.reduce((a, c) => a + c, 0) / recent.length : 0;
      const speed = parseFloat(b.speed);
      const frames = parseInt(b.frame, 10), drops = parseInt(b.drop_frames, 10);
      if (procs.get(d.id) === p) destStats.set(d.id, { kbps: Math.round(avg), speed: Number.isFinite(speed) ? speed : null, frames: Number.isFinite(frames) ? frames : 0, drops: Number.isFinite(drops) ? drops : 0 });
    })
  );
  let lastLine = '';
  // live only once the site is really taking the video (bytes going out for 3 seconds), not just because it started
  let sentAt = 0;
  const liveTimer = setInterval(() => {
    if (procs.get(d.id) !== p) return clearInterval(liveTimer);
    const st = destStats.get(d.id);
    if (st && st.kbps > 0) {
      if (!sentAt) sentAt = Date.now();
      else if (Date.now() - sentAt >= 3000) { clearInterval(liveTimer); setStatus(d.id, 'live', cv.capped ? 'Sent as 1080p, the most this site takes' : ''); }
    } else if (Date.now() - startedAt > 20000 && (status.get(d.id) || {}).state === 'starting') {
      setStatus(d.id, 'starting', 'Waiting for the site to take the video…');
    }
  }, 500);
  p.stderr.on('data', (chunk) => {
    const text = chunk.toString().trim().split('\n').pop();
    if (text) lastLine = hideKey(text, d.key); // never show the key
  });
  p.on('error', (err) => {
    clearInterval(liveTimer);
    procs.delete(d.id);
    destStats.delete(d.id);
    setStatus(d.id, 'error', err.message);
  });
  p.on('close', (code, signal) => {
    clearInterval(liveTimer);
    if (procs.get(d.id) === p) {
      procs.delete(d.id);
      destStats.delete(d.id);
    }
    if (signal === 'SIGTERM') return; // we stopped it on purpose
    if (obsLive) {
      if (d.enabled) autoRetry.dropped(d.id, lastLine || `Stopped (code ${code})`, Date.now() - startedAt);
      else setStatus(d.id, 'error', lastLine || `Stopped (code ${code})`);
    } else setStatus(d.id, 'off');
  });
}

// Stops one channel. Cancels any automatic restart for it first.
function stopDestination(id, nextState = 'off') {
  autoRetry.cancel(id);
  const p = procs.get(id);
  if (p) {
    procs.delete(id);
    p.kill('SIGTERM');
  }
  destStats.delete(id);
  setStatus(id, nextState);
}

// Stops every channel and the signal check.
function stopAll() {
  stopMonitor();
  chat.stop();
  recorder.stop();
  for (const d of destinations) stopDestination(d.id);
}

// ---- Video coming in from the Studio ----
hub.on('start', () => {
  console.log('Video is coming in. Starting destinations...');
  obsLive = true;
  reconnects.clear(); liveSince.clear();
  { const on = destinations.filter((d) => d.enabled).map((d) => d.name); logHealth('Started streaming to ' + (on.length ? on.join(' and ').replace(/ and (?=.* and )/g, ', ') : 'no channels') + '.'); }
  chat.clear();
  // small delay so the first keyframe is in the hub before the channels join
  setTimeout(() => {
    if (!obsLive) return;
    startMonitor();
    destinations.forEach(startDestination);
    // recording is done in the Studio (Start Recording); the old "record when sending starts" is not used, so it can never record twice
  }, 1000);
});
hub.on('end', () => {
  console.log('Video stopped coming in. Stopping destinations.');
  logHealth('Stopped sending.');
  if (session.youtube || session.facebook) sendAlert('studio', 'Studio', 'the video stopped coming in, but the live is still open on ' + [session.youtube && 'YouTube', session.facebook && 'Facebook'].filter(Boolean).join(' and ') + '. Press End live when the service is finished.');
  obsLive = false;
  stopAll();
  resetSignal();
});
// Feed an ffmpeg's FLV output into the hub, but only once it really starts giving video,
// so a source that fails to start does not cut off the one that is working.
function feedHub(stdout) {
  let stop = null;
  stdout.once('data', (first) => { stop = hub.publish(stdout); hub.write(first); });
  return () => { if (stop) stop(); };
}




// ---- who may use the app ----
// Phone control was removed. Only the app's own windows may use it: their requests are handed over
// inside the app with no network (see inproc.js), so no website or other device can reach it.
// The one exception: after YouTube sign-in, Google sends your browser back once to
// http://127.0.0.1:PORT/api/youtube/callback on this computer (a small listener opens for that only).
// In test mode (node server.js) the page is opened at http://localhost:PORT on this computer.
const okHost = (req) => [`127.0.0.1:${DASHBOARD_PORT}`, `localhost:${DASHBOARD_PORT}`].includes(String(req.headers.host || '').toLowerCase());
// Checks that a request came from this app, not from another website.
const okOrigin = (req) => { const o = req.headers.origin; return !o || o === `http://127.0.0.1:${DASHBOARD_PORT}` || o === `http://localhost:${DASHBOARD_PORT}`; };
// True when the request comes from this computer's app. Changes are only allowed from here.
const isLocal = (req) => Boolean(req.socket && req.socket.inApp) || (STANDALONE && okHost(req) && okOrigin(req));
// the phone-control password from older versions is not needed any more
try { fs.unlinkSync(path.join(DATA_DIR, 'settings.json')); } catch {}

// Makes a small plain page (used for sign-in results and messages).
function simplePage(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Multistream</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c110e;color:#eef4f0;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px}
.box{width:100%;max-width:340px;background:#141b17;border:1px solid #25322a;border-radius:8px;padding:22px}h1{margin:0 0 6px;font-size:18px}p{margin:0 0 14px;color:#92a39a}
input{width:100%;padding:11px 12px;border-radius:4px;border:1px solid #2c3b32;background:#0e1410;color:#eef4f0;font-size:16px;margin-bottom:12px}
button{width:100%;padding:11px;border:0;border-radius:4px;background:#22c55e;color:#052e14;font-size:15px;font-weight:600}.er{color:#ff8a90;margin:0 0 10px}</style></head><body><div class="box"><h1>${title}</h1>${body}</div></body></html>`;
}

// ---- dashboard + API ----
const app = express();
// YouTube sign-in: Google sends your browser back to this computer once. A small listener opens
// for that only, on this computer only, and closes again after sign-in (or after 5 minutes).
let loginServer = null, loginTimer = null;
// Starts a short-lived local listener that receives the sign-in result from Google or Facebook.
function openLoginListener() {
  if (loginServer) return;
  const s = http.createServer(app);
  s.on('error', () => { if (loginServer === s) loginServer = null; });
  s.listen(DASHBOARD_PORT, '127.0.0.1');
  loginServer = s;
  clearTimeout(loginTimer); loginTimer = setTimeout(closeLoginListener, 5 * 60 * 1000);
}
// Stops that sign-in listener.
function closeLoginListener() {
  clearTimeout(loginTimer);
  const s = loginServer; loginServer = null;
  if (s) setTimeout(() => { try { s.close(); s.closeAllConnections && s.closeAllConnections(); } catch {} }, 1500);
}
app.use((req, res, next) => {
  if (isLocal(req)) return next();
  if (req.method === 'GET' && req.path === '/api/youtube/callback' && okHost(req)) return next();
  res.status(403).type('text').send('Not allowed');
});
app.use(express.json({ limit: '8mb' }));
// every error or warning sent to the app's pages is put into plain words first
app.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (b) => {
    if (b && typeof b === 'object' && !Array.isArray(b)) {
      if (typeof b.error === 'string' && b.error) b = { ...b, error: plain(b.error) };
      if (typeof b.warning === 'string' && b.warning) b = { ...b, warning: plain(b.warning) };
    }
    return json(b);
  };
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
// the small video-player library used by the preview
try {
  app.use('/vendor', express.static(path.join(path.dirname(require.resolve('flv.js/package.json')), 'dist')));
} catch {
  console.warn('flv.js was not found. The video preview will be off until you run: npm install');
}

// The channel information that is safe to show in the windows (no secrets).
function publicView(d) {
  return {
    id: d.id,
    name: d.name,
    url: d.url,
    hasKey: Boolean(d.key),
    keyEnd: d.key ? d.key.slice(-4) : '',
    enabled: d.enabled,
    fbPage: d.fbPage || '',
    cap1080: d.cap1080 === undefined ? null : d.cap1080,
    tall: d.tall || '', // Instagram: how a wide picture is made tall ('' = sent as it is)
    status: status.get(d.id) || { state: 'off', message: '' },
    stats: destStats.get(d.id) || null,
  };
}

// Dismiss on any page clears the alert on every page
app.post('/api/alerts/clear', (req, res) => { clearAlerts(alertGroup(req.query.group)); res.json({ ok: true }); });

// Live alerts: a connection that stays open and pushes new alerts to the window.
app.get('/api/alerts', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write(': connected\n\n');
  // used by phones and browsers on the church Wi-Fi; the app windows use a pipe (see openPipe)
  const client = { send: (t) => res.write(`data: ${t}\n\n`) };
  addAlertClient(client, alertGroup(req.query.group));
  req.on('close', () => alertClients.delete(client));
});

// The main status the Livestream page reads: channels, live state and signal.
app.get('/api/state', (req, res) => {
  res.json({
    obsLive,
    ingest: { preview: '/live.flv' },
    studio: { sending: studioInfo.sending, error: studioInfo.error },
    signal: {
      startedAt: signal.startedAt,
      video: signal.video,
      audio: signal.audio,
      kbps: signal.kbps,
      ok: Date.now() - signal.lastDataAt < 4000,
      history: signal.history.slice(-60),
      keyframe: signal.keyframe,
    },
    destinations: destinations.map(publicView),
    facebook: fbView(),
    youtube: ytView(),
    recording: recView(),
    session: { youtube: Boolean(session.youtube), facebook: Boolean(session.facebook), fbAlso: session.fbAlso.map((a) => a.pageId),
      // links to the live videos on Facebook (main Page, then each extra Page by its id)
      ytLink: session.youtube ? 'https://www.youtube.com/watch?v=' + encodeURIComponent(session.youtube) : '',
      fbVisible: session.facebook ? session.fbVisible : '', fbLink: session.facebook ? session.fbLink || '' : '', fbLinks: Object.fromEntries(session.fbAlso.map((a) => [a.pageId, a.link || ''])) },
  });
});

// how busy this computer is (all cores), measured between two readings
let cpuPrev = os.cpus().map((c) => c.times);
// How busy the processor is, as a percent.
function cpuPercent() {
  const now = os.cpus().map((c) => c.times);
  let idle = 0, total = 0;
  now.forEach((t, i) => { const p = cpuPrev[i] || t; const sum = (x) => x.user + x.nice + x.sys + x.idle + x.irq; idle += t.idle - p.idle; total += sum(t) - sum(p); });
  cpuPrev = now;
  return total > 0 ? Math.round((1 - idle / total) * 100) : 0;
}
// graphics card load (NVIDIA cards: nvidia-smi comes with the driver). Other cards: not shown.
let gpu = { pct: null, at: 0, none: false };
// Reads the graphics card load (asks the NVIDIA tool at most every 4 seconds).
function readGpu() {
  if (gpu.none || Date.now() - gpu.at < 4000) return; gpu.at = Date.now();
  try {
    const p = spawn('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = ''; p.stdout.on('data', (c) => { out += c; }); p.on('error', () => { gpu.none = true; });
    p.on('close', (code) => { const v = parseInt(out, 10); if (code === 0 && Number.isFinite(v)) gpu.pct = v; else gpu.none = true; });
  } catch { gpu.none = true; }
}
// internet upload test: sends 15 MB to Cloudflare's speed test and times it (about 2 to 10 seconds)
let netTest = { mbps: null, at: 0, running: false, error: '' };
// Runs an internet speed test for the health page.
app.post('/api/health/speedtest', async (req, res) => {
  if (netTest.running) return res.json(netTest);
  if (obsLive) return res.status(400).json({ error: 'Test the internet before going live, so the test does not slow the stream' });
  netTest.running = true; netTest.error = '';
  try {
    const size = 15 * 1024 * 1024, body = Buffer.alloc(size, 7), t0 = Date.now();
    const r = await fetch('https://speed.cloudflare.com/__up', { method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream' } });
    await r.arrayBuffer().catch(() => {});
    if (!r.ok) throw new Error('the test site answered ' + r.status);
    const secs = Math.max(0.05, (Date.now() - t0) / 1000);
    netTest = { mbps: Math.round((size * 8) / secs / 1e6), at: Date.now(), running: false, error: '' };
    logHealth('Internet test: ' + netTest.mbps + ' Mbit/s upload.');
  } catch (e) { netTest = { ...netTest, running: false, error: 'Could not test the internet: ' + e.message }; }
  res.json(netTest);
});
// Health numbers for the health page: processor, graphics card, disk and network.
app.get('/api/health', (req, res) => {
  readGpu();
  const chans = destinations.map((d) => {
    const st = status.get(d.id) || { state: 'off', message: '' }, ds = destStats.get(d.id) || null;
    return { id: d.id, name: d.name, enabled: d.enabled, state: st.state, message: st.message, kbps: ds ? ds.kbps : 0, speed: ds ? ds.speed : null, frames: ds ? ds.frames : 0, drops: ds ? ds.drops : 0, reconnects: reconnects.get(d.id) || 0, liveSince: liveSince.get(d.id) || 0 };
  });
  res.json({
    live: obsLive,
    startedAt: signal.startedAt,
    kbps: signal.kbps,
    ok: Date.now() - signal.lastDataAt < 4000,
    history: signal.history.slice(-90),
    drops90: signal.drops.slice(-90),
    gpu: gpu.pct,
    net: netTest,
    fps: signal.video && signal.video.fps ? signal.video.fps : null,
    size: signal.video && signal.video.width ? signal.video.width + 'x' + signal.video.height : '',
    keyframe: signal.keyframe,
    frames: chans.reduce((a, c) => Math.max(a, c.frames), 0),
    drops: chans.reduce((a, c) => a + c.drops, 0),
    cpu: cpuPercent(),
    memory: Math.round((1 - os.freemem() / os.totalmem()) * 100),
    channels: chans,
    log: healthLog.slice(-30).reverse(),
  });
});

// Returns the live chat messages newer than the one given.
app.get('/api/chat', (req, res) => res.json(chat.view(req.query.after)));

// ---- End live (the button that turns Go live back off) ----
app.post('/api/youtube/end', async (req, res) => {
  if (!session.youtube) return res.status(400).json({ error: 'There is no YouTube live to end' });
  // Stop sending first. Even if YouTube does not confirm, it ends the video by itself soon after the video stops.
  const d = ytDestination();
  if (d) stopDestination(d.id);
  chat.stopYoutube();
  let warning = '';
  try {
    await ytApi('POST', 'liveBroadcasts/transition', { broadcastStatus: 'complete', id: session.youtube, part: 'status' });
  } catch (e) {
    if (!/already|complete|invalid transition|redundant/i.test(e.message)) warning = e.message;
  }
  session.youtube = '';
  res.json({ ok: true, warning });
});
// Ends the Facebook live video.
app.post('/api/facebook/end', async (req, res) => {
  if (!session.facebook) return res.status(400).json({ error: 'There is no Facebook live to end' });
  const d = fbDestination();
  if (d) stopDestination(d.id);
  chat.stopFacebook();
  let warning = '';
  try { warning = await fbEndLive(session.facebook, fb.token); } catch { warning = 'Could not reach Facebook'; }
  session.facebook = ''; session.fbVisible = '';
  // the extra Pages end too
  for (const a of session.fbAlso.slice()) {
    const p = (fb.also || []).find((x) => x.pageId === a.pageId);
    try { const w = await fbEndAlso(a.pageId); if (w) warning = (warning ? warning + '; ' : '') + ((p && p.pageName) || 'Page') + ': ' + w; } catch { warning = (warning ? warning + '; ' : '') + 'Could not reach Facebook'; }
  }
  res.json({ ok: true, warning });
});

// ---- Check everything before the service ----
app.get('/api/preflight', async (req, res) => {
  const dir = fs.existsSync(REC_DIR) ? REC_DIR : DATA_DIR;
  const results = await runPreflight({
    obsLive,
    signal,
    signalOk: Date.now() - signal.lastDataAt < 4000,
    youtube: ytView(),
    facebook: { ready: Boolean(fb.token && fb.pageId) },
    ytCheck: async () => (((await ytApi('GET', 'channels', { part: 'snippet', mine: 'true' })).items || [])[0] || {}).snippet?.title || '',
    fbCheck: async () => {
      const r = await fetch(`${GRAPH}/me?${new URLSearchParams({ fields: 'name', access_token: fb.token })}`);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((j.error && j.error.message) || 'Facebook did not answer');
      return j.name || '';
    },
    freeBytes: async () => { try { const f = await fs.promises.statfs(dir); return Number(f.bavail) * Number(f.bsize); } catch { return null; } },
    destinations,
  });
  res.json({ at: Date.now(), results });
});

// ---- Recording routes ----
app.get('/api/recording', (req, res) => res.json({ ...recView(), files: recorder.list() }));
// Starts a recording while the stream is live.
app.post('/api/recording/start', (req, res) => {
  if (!obsLive) return res.status(400).json({ error: 'Start Streaming in the Studio first' });
  const r = recorder.start();
  if (r.error) return res.status(500).json({ error: r.error });
  res.json(recView());
});
// Stops the recording.
app.post('/api/recording/stop', async (req, res) => { await recorder.stop(); res.json(recView()); });
// Saves the recording settings (auto upload, MP4 copy).
app.put('/api/recording', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const b = req.body || {};
  recCfg = { auto: typeof b.auto === 'boolean' ? b.auto : Boolean(recCfg.auto), remux: typeof b.remux === 'boolean' ? b.remux : recCfg.remux !== false };
  try { fs.writeFileSync(REC_FILE, JSON.stringify(recCfg)); } catch {}
  res.json(recView());
});
// Opens the recordings folder, or the Done folder, in Explorer or Finder.
app.post('/api/recording/open', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  const dir = req.body && req.body.folder === 'done' ? DONE_DIR : REC_DIR;
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  if (!openFolderHook) return res.json({ error: 'Open this folder yourself: ' + dir });
  openFolderHook(dir);
  res.json({ ok: true });
});

// ---- Recordings page: every recording, make MP4, play, show, and upload to YouTube ----
const UP_FILE = path.join(DATA_DIR, 'uploads.json');
let upCfg = { auto: false, privacy: 'unlisted', after: 'keep', done: {}, titles: {} }; // done: file name -> { id, privacy, at }; titles: file name -> the stream title when it was recorded
try { upCfg = { ...upCfg, ...JSON.parse(fs.readFileSync(UP_FILE, 'utf8')) }; } catch {}
// Saves the upload settings to disk.
const saveUp = () => { try { fs.writeFileSync(UP_FILE, JSON.stringify(upCfg, null, 2)); } catch {} };
// Progress of recordings being converted or uploaded, by file name.
const recJobs = new Map(); // file name -> { kind: 'mp4' | 'upload', pct, error }
const upQueue = [];
const durCache = new Map(); // name|size -> seconds
// Turns a file name into a full path inside the recordings folder. Only video file names are accepted.
const recPath = (name) => { const n = path.basename(String(name || '')); if (!/\.(mkv|mp4|mov)$/i.test(n)) return ''; const f = path.join(REC_DIR, n); return fs.existsSync(f) ? f : ''; };
// Works out how long a recording is.
function recDuration(f, size) {
  const k = f + '|' + size; if (durCache.has(k)) return durCache.get(k);
  durCache.set(k, null);
  const p = spawn(FFMPEG, ['-hide_banner', '-i', f], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; p.stderr.on('data', (c) => { err += c; }); p.on('error', () => {});
  p.on('close', () => { const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err); durCache.set(k, m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Math.round(Number(m[3])) : null); });
  return null;
}
// Lists the recordings in the recordings folder.
function recList() {
  let names = []; try { names = fs.readdirSync(REC_DIR).filter((n) => /\.(mkv|mp4|mov)$/i.test(n)); } catch {}
  return names.map((n) => { const f = path.join(REC_DIR, n); let st; try { st = fs.statSync(f); } catch { return null; }
    const base = n.replace(/\.[^.]+$/, ''), hasMp4 = /\.mkv$/i.test(n) && names.some((x) => x.toLowerCase() === (base + '.mp4').toLowerCase());
    const base2 = n.replace(/\.[^.]+$/, ''), title = (upCfg.titles || {})[n] || (upCfg.titles || {})[base2 + '.mkv'] || '';
    return { name: n, title, size: st.size, at: st.mtimeMs, secs: recDuration(f, st.size), hasMp4, job: recJobs.get(n) || null, youtube: upCfg.done[n] || null, queued: upQueue.includes(n) };
  }).filter(Boolean).sort((a, b) => b.at - a.at);
}
// Free disk space on the recordings drive.
function freeSpace() { try { const s = fs.statfsSync(REC_DIR); return s.bavail * s.bsize; } catch { return null; } }
// a recording has finished: like OBS's "Automatically remux to MP4", an MP4 copy is made (same quality, takes a moment;
// the .mkv stays, as in OBS), then it is uploaded if that is switched on
function recordingSaved(name) {
  const up = () => { if (upCfg.auto && yt.refreshToken) queueUpload(name); };
  if (recCfg.remux !== false && /\.mkv$/i.test(name)) remux(name, up); else up();
}
// Puts a recording in the queue to upload.
function queueUpload(name) {
  const j = recJobs.get(name);
  if (upQueue.includes(name) || (j && j.kind === 'upload' && !j.error)) return; // an upload that failed can be tried again
  upQueue.push(name); logHealth('Recording ' + name + ' will be uploaded to YouTube.'); runUploads();
}
let uploading = false;
// Uploads the queued recordings one at a time.
async function runUploads() {
  if (uploading) return; uploading = true;
  try {
    while (upQueue.length) {
      const name = upQueue.shift(), f = recPath(name); if (!f) continue;
      const job = { kind: 'upload', pct: 0, error: '' }; recJobs.set(name, job);
      try {
        const id = await ytUpload(f, name, upCfg.privacy || 'unlisted', (pct) => { job.pct = pct; });
        upCfg.done[name] = { id, privacy: upCfg.privacy || 'unlisted', at: Date.now() }; saveUp(); recJobs.delete(name);
        if (upCfg.after === 'done' || upCfg.after === 'trash') { const twin = name.replace(/\.mkv$/i, '.mp4'); tidyRecording(name, upCfg.after).then(() => (twin !== name && recPath(twin) ? tidyRecording(twin, upCfg.after) : '')).catch(() => {}); } // after a finished upload, as chosen on the Recordings page
        logHealth('Recording ' + name + ' is on YouTube (' + (upCfg.privacy || 'unlisted') + ').');
      } catch (e) { job.error = plain(e.message); job.pct = 0; sendAlert('stream', 'YouTube upload', 'could not upload ' + name + ': ' + plain(e.message)); }
    }
  } finally { uploading = false; }
}
// YouTube "resumable upload": the file goes up in parts, so a slow or broken connection can carry on
async function ytUpload(file, name, privacy, onPct) {
  const size = fs.statSync(file).size;
  const d = new Date(fs.statSync(file).mtimeMs);
  // the title the stream had when this was recorded, if it is known; otherwise the title on Go Live now
  const was = (upCfg.titles || {})[name] || (upCfg.titles || {})[name.replace(/\.[^.]+$/, '') + '.mkv'] || gl.title || '';
  const title = (was ? was + ' - ' : 'Recording - ') + d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const start = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { Authorization: `Bearer ${await ytAccessToken()}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(size), 'X-Upload-Content-Type': /\.mp4$/i.test(file) ? 'video/mp4' : 'video/x-matroska' },
    body: JSON.stringify({ snippet: { title: title.slice(0, 100), description: gl.description || '' }, status: { privacyStatus: ['public', 'private', 'unlisted'].includes(privacy) ? privacy : 'unlisted', selfDeclaredMadeForKids: false } }),
  });
  if (!start.ok) { const j = await start.json().catch(() => ({})); throw new Error((j.error && j.error.message) || 'YouTube did not accept the upload (' + start.status + ')'); }
  const where = start.headers.get('location'); if (!where) throw new Error('YouTube did not give an upload address');
  const CHUNK = 16 * 1024 * 1024, fd = fs.openSync(file, 'r');
  try {
    let pos = 0, tries = 0;
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos), buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, pos);
      let r;
      try {
        r = await fetch(where, { method: 'PUT', headers: { Authorization: `Bearer ${await ytAccessToken()}`, 'Content-Length': String(len), 'Content-Range': `bytes ${pos}-${pos + len - 1}/${size}` }, body: buf });
      } catch (e) {
        if (++tries > 8) throw new Error('the internet connection kept dropping');
        await new Promise((ok) => setTimeout(ok, Math.min(60000, 2000 * tries)));
        // ask YouTube how much it already has, then carry on from there
        const q = await fetch(where, { method: 'PUT', headers: { Authorization: `Bearer ${await ytAccessToken()}`, 'Content-Range': `bytes */${size}` } }).catch(() => null);
        const rg = q && q.headers.get('range'); if (rg) pos = Number(rg.split('-')[1]) + 1;
        continue;
      }
      if (r.status === 308) { const rg = r.headers.get('range'); pos = rg ? Number(rg.split('-')[1]) + 1 : pos + len; tries = 0; onPct(Math.floor((pos / size) * 100)); continue; }
      if (r.ok) { const j = await r.json().catch(() => ({})); onPct(100); return j.id || ''; }
      if (r.status >= 500 && ++tries <= 8) { await new Promise((ok) => setTimeout(ok, 2000 * tries)); continue; }
      const j = await r.json().catch(() => ({})); throw new Error((j.error && j.error.message) || 'YouTube stopped the upload (' + r.status + ')');
    }
    throw new Error('The upload did not finish');
  } finally { try { fs.closeSync(fd); } catch {} }
}
// The recordings and upload settings for the Recordings page.
app.get('/api/recordings', (req, res) => res.json({ folder: REC_DIR, free: freeSpace(), auto: upCfg.auto, privacy: upCfg.privacy, after: upCfg.after || 'keep', canTrash: Boolean(trashHook), youtube: Boolean(yt.refreshToken), files: recList() }));
// Saves the upload settings from the Recordings page.
app.put('/api/recordings', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const b = req.body || {};
  if (typeof b.auto === 'boolean') upCfg.auto = b.auto;
  if (['public', 'private', 'unlisted'].includes(b.privacy)) upCfg.privacy = b.privacy;
  if (['keep', 'done', 'trash'].includes(b.after)) upCfg.after = b.after;
  saveUp(); res.json({ ok: true, auto: upCfg.auto, privacy: upCfg.privacy, after: upCfg.after });
});
// Tidy up a recording without leaving the app: move it into a "Done" folder inside the recordings folder, or put it in the Recycle Bin
// (so it can still be taken back). Never while it is still being written, uploaded or copied.
const DONE_DIR = path.join(REC_DIR, 'Done');
// Moves a recording to the Done folder, or puts it in the Recycle Bin.
async function tidyRecording(name, how) {
  const f = recPath(name); if (!f) return 'That recording was not found';
  if (recJobs.get(name) && !recJobs.get(name).error) return 'Wait until its upload or MP4 copy is finished';
  if (upQueue.includes(name)) return 'It is waiting to upload';
  try { if (Date.now() - fs.statSync(f).mtimeMs < 15000) return 'It is still being recorded'; } catch { return 'That recording was not found'; }
  try {
    if (how === 'done') {
      fs.mkdirSync(DONE_DIR, { recursive: true });
      let to = path.join(DONE_DIR, path.basename(f)); for (let i = 2; fs.existsSync(to); i++) to = path.join(DONE_DIR, path.basename(f).replace(/(\.[^.]+)$/, ' (' + i + ')$1'));
      fs.renameSync(f, to);
    } else if (how === 'trash') {
      if (!trashHook) return 'Deleting works in the desktop app only';
      await trashHook(f);
    } else return 'Unknown';
  } catch (e) { return 'Could not do that: ' + e.message; }
  recJobs.delete(name); return '';
}
// copy a recording to MP4 without encoding again (same quality, fast), with progress
function remux(name, then) {
  const f = recPath(name); if (!f || !/\.mkv$/i.test(name) || recJobs.get(name)) { if (then) then(); return; }
  const out = f.replace(/\.mkv$/i, '.mp4'), job = { kind: 'mp4', pct: 0, error: '' }; recJobs.set(name, job);
  const secs = durCache.get(f + '|' + fs.statSync(f).size) || 0;
  const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', f, '-map', '0', '-c', 'copy', '-movflags', '+faststart', '-progress', 'pipe:1', out], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  p.stdout.on('data', makeProgressParser((b) => { const us = Number(b.out_time_us || b.out_time_ms); if (secs && us) job.pct = Math.min(99, Math.floor(us / 1e6 / secs * 100)); }));
  p.on('error', (e) => { job.error = e.message; });
  p.on('close', (code) => { if (code === 0) recJobs.delete(name); else { job.error = 'Could not make the MP4'; try { fs.unlinkSync(out); } catch {} } if (then) then(); });
}
// Recording actions: play, show in folder, tidy up (Done or Recycle Bin), remux.
app.post('/api/recordings/:act', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  const act = req.params.act;
  if (act === 'mp4-all') { recList().filter((x) => /\.mkv$/i.test(x.name) && !x.hasMp4).forEach((x) => remux(x.name)); return res.json({ ok: true }); }
  const f = recPath((req.body || {}).name), name = path.basename(f || '');
  if (!f) return res.status(404).json({ error: 'That recording was not found' });
  if (act === 'play') { if (!openFolderHook) return res.json({ error: 'Open it yourself: ' + f }); openFolderHook(f); return res.json({ ok: true }); }
  if (act === 'show') { if (showFileHook) showFileHook(f); else if (openFolderHook) openFolderHook(REC_DIR); return res.json({ ok: true }); }
  if (act === 'upload') { if (!yt.refreshToken) return res.status(400).json({ error: 'Connect YouTube first (Go Live page)' }); queueUpload(name); return res.json({ ok: true }); }
  if (act === 'done' || act === 'trash') { tidyRecording(name, act).then((err) => (err ? res.status(400).json({ error: err }) : res.json({ ok: true }))); return; }
  if (act === 'mp4') { if (!/\.mkv$/i.test(name)) return res.status(400).json({ error: 'It is already an MP4' }); remux(name); return res.json({ ok: true }); }
  res.status(404).json({ error: 'Unknown' });
});

// ---- Auto start: a plan of steps (play a video, show scenes) that the Studio runs when you press Start streaming ----
const AS_FILE = path.join(DATA_DIR, 'autostart.json');
let asPlan = { on: false, name: 'My plan', ask: true, offAfter: false, onMissing: 'skip', takeover: true, steps: [] };
try { asPlan = { ...asPlan, ...JSON.parse(fs.readFileSync(AS_FILE, 'utf8')) }; } catch {}
let asRun = { running: false }, asRunAt = 0, asCmd = '';
// Checks one step of an auto-start plan and keeps only valid parts.
const cleanStep = (x) => {
  if (!x || typeof x !== 'object') return null;
  if (x.type === 'video') return { type: 'video', file: String(x.file || '').slice(0, 500), url: String(x.url || '').slice(0, 500), name: String(x.name || '').slice(0, 120), loop: Boolean(x.loop), vol: Math.max(0, Math.min(100, Number(x.vol) || 0)), end: x.end === 'wait' ? 'wait' : 'next', secs: Math.max(0, Number(x.secs) || 0), optional: Boolean(x.optional), on: x.on !== false };
  if (x.type === 'scene') return { type: 'scene', scene: String(x.scene || '').slice(0, 80), how: ['now', 'for', 'until', 'next'].includes(x.how) ? x.how : 'now', secs: Math.max(1, Math.min(3600, Number(x.secs) || 10)), at: /^\d{1,2}:\d{2}$/.test(String(x.at)) ? String(x.at) : '10:00', tr: ['fade', 'cut', 'slide', 'dip'].includes(x.tr) ? x.tr : 'fade', optional: Boolean(x.optional), on: x.on !== false };
  return null;
};
// The auto-start plan and what it is doing right now.
app.get('/api/autostart', (req, res) => res.json({ ...asPlan, run: Date.now() - asRunAt < 3000 ? asRun : { running: false } }));
// Saves the auto-start plan.
app.put('/api/autostart', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const b = req.body || {};
  if (typeof b.on === 'boolean') asPlan.on = b.on;
  if (typeof b.name === 'string') asPlan.name = b.name.trim().slice(0, 60) || 'My plan';
  if (typeof b.ask === 'boolean') asPlan.ask = b.ask;
  if (typeof b.offAfter === 'boolean') asPlan.offAfter = b.offAfter;
  if (b.onMissing === 'skip' || b.onMissing === 'stop') asPlan.onMissing = b.onMissing;
  if (typeof b.takeover === 'boolean') asPlan.takeover = b.takeover;
  if (Array.isArray(b.steps)) asPlan.steps = b.steps.map(cleanStep).filter(Boolean).slice(0, 20);
  try { fs.writeFileSync(AS_FILE, JSON.stringify(asPlan, null, 2)); } catch {}
  res.json(asPlan);
});
// the Studio says where the plan is (about twice a second) and picks up Next step / Stop from the Go Live page
app.put('/api/autostart/run', (req, res) => {
  const b = req.body || {};
  asRun = { running: Boolean(b.running), step: Number(b.step) || 0, total: Number(b.total) || 0, label: String(b.label || '').slice(0, 120), left: b.left == null ? null : Number(b.left), waiting: Boolean(b.waiting), frac: Math.max(0, Math.min(1, Number(b.frac) || 0)), labels: Array.isArray(b.labels) ? b.labels.map(String).slice(0, 20) : [] };
  asRunAt = Date.now();
  const cmd = asCmd; asCmd = '';
  res.json({ cmd });
});
// Lets the Livestream page say next or stop to the auto-start plan.
app.post('/api/autostart/cmd', (req, res) => { const c = (req.body || {}).cmd; if (c === 'next' || c === 'stop') asCmd = c; res.json({ ok: true }); });

// ---- Title and thumbnail for Go live ----
// The title the person typed is remembered. The thumbnail picture is kept in this computer's data folder.
const GL_FILE = path.join(DATA_DIR, 'golive.json');
let gl = { title: '', description: '' };
const THUMBS = { 'image/png': path.join(DATA_DIR, 'thumbnail.png'), 'image/jpeg': path.join(DATA_DIR, 'thumbnail.jpg') };
// Every time the app starts, the title, description and thumbnail start empty. A title from last Sunday must never go out on this stream.
// (Saved details, the ones the person chose to keep, stay in their list.)
try { fs.writeFileSync(GL_FILE, JSON.stringify({ title: '', description: '' }, null, 2)); } catch {}
for (const f of Object.values(THUMBS)) { try { fs.unlinkSync(f); } catch {} }
const GL_BOOT = Date.now().toString(36); // the page uses this to clear its own per-channel titles once per start
// The thumbnail picked for the stream, if there is one.
function thumbFile() {
  for (const [type, file] of Object.entries(THUMBS)) if (fs.existsSync(file)) return { type, file };
  return null;
}
// Reads the title and description from the Livestream page and checks them.
function goLiveTitle(req) {
  const body = req.body || {};
  const t = String(body.title || '').trim().slice(0, 100); // YouTube allows 100 characters
  if (typeof body.title === 'string' && t !== gl.title) {
    gl.title = t;
    try { fs.writeFileSync(GL_FILE, JSON.stringify(gl, null, 2)); } catch {}
  }
  return t || `Live ${new Date().toLocaleDateString('en-NZ')}`;
}
// the description is optional; it is remembered like the title
function goLiveDescription(req) {
  const body = req.body || {};
  if (typeof body.description !== 'string') return gl.description || '';
  const d = body.description.trim().slice(0, 5000); // YouTube allows 5000 characters
  if (d !== gl.description) { gl.description = d; try { fs.writeFileSync(GL_FILE, JSON.stringify(gl, null, 2)); } catch {} }
  return d;
}
// While live: how many are watching, likes (YouTube and Facebook say this about every 30 seconds)
let liveStats = { at: 0, youtube: null, facebook: null };
// Analytics: the numbers from your own live dashboard website (its /api/stats), read by the app; the site is not shown
app.get('/api/analytics', async (req, res) => {
  let base = String(req.query.url || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+(\/[^\s]*)?$/i.test(base)) return res.status(400).json({ error: 'The address must start with https://' });
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 12000);
    const r = await fetch(base + '/api/stats', { signal: ctl.signal, headers: { accept: 'application/json' } }); clearTimeout(t);
    if (!r.ok) return res.status(502).json({ error: 'The dashboard answered ' + r.status });
    const j = await r.json();
    if (!j || typeof j !== 'object' || !j.platforms) return res.status(502).json({ error: 'That address did not give live numbers' });
    // The dashboard may not see a live started in Facebook Live Producer (stream key way).
    // If it says Facebook is not live, ask Facebook itself whether the Page is live right now.
    const pf = j.platforms.facebook || {};
    if (pf.status !== 'live' && fb.pageId && fb.token) {
      try {
        const q = new URLSearchParams({ access_token: fb.token, broadcast_status: '["LIVE"]', fields: 'id,live_views,creation_time', limit: '1' });
        const lj = await fetch(`${GRAPH}/${fb.pageId}/live_videos?${q}`).then((x) => x.json());
        const lv = lj && Array.isArray(lj.data) && lj.data[0];
        if (lv) {
          const viewers = Number(lv.live_views) || 0;
          j.platforms.facebook = { ...pf, status: 'live', viewers, since: pf.since || (lv.creation_time ? Date.parse(lv.creation_time) : undefined), from: 'facebook' };
          j.total = (Number(j.total) || 0) + viewers;
        }
      } catch {}
    }
    res.json(j);
  } catch (e) { res.status(502).json({ error: e && e.name === 'AbortError' ? 'The dashboard did not answer' : 'Could not reach the dashboard' }); }
});
// Live numbers (viewers, comments) for the Livestream page. Refreshed at most every 25 seconds.
app.get('/api/live/stats', async (req, res) => {
  if (Date.now() - liveStats.at > 25000) {
    liveStats.at = Date.now();
    const out = { youtube: null, facebook: null };
    if (session.youtube && yt.refreshToken) {
      try { const v = ((await ytApi('GET', 'videos', { part: 'liveStreamingDetails,statistics', id: session.youtube })).items || [])[0];
        if (v) out.youtube = { viewers: Number((v.liveStreamingDetails || {}).concurrentViewers) || 0, likes: Number((v.statistics || {}).likeCount) || 0, views: Number((v.statistics || {}).viewCount) || 0 }; } catch {}
    }
    if (session.facebook && fb.token) {
      try { const j = await fetch(`${GRAPH}/${session.facebook}?${new URLSearchParams({ fields: 'live_views,video{reactions.summary(total_count)}', access_token: fb.token })}`).then((x) => x.json());
        if (!j.error) out.facebook = { viewers: Number(j.live_views) || 0, likes: Number((((j.video || {}).reactions || {}).summary || {}).total_count) || 0 }; } catch {}
    }
    liveStats = { ...out, at: liveStats.at };
  }
  res.json(liveStats);
});
// "Update title for all channels" while live: the YouTube broadcast and the Facebook live video get the new title
app.post('/api/golive/title', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  const b = req.body || {}, title = String(b.title || '').trim().slice(0, 100), description = String(b.description || '').trim().slice(0, 5000);
  if (!title) return res.status(400).json({ error: 'Type a title' });
  gl.title = title; gl.description = description; try { fs.writeFileSync(GL_FILE, JSON.stringify(gl, null, 2)); } catch {}
  const errs = [];
  if (session.youtube) {
    try {
      const cur = ((await ytApi('GET', 'liveBroadcasts', { part: 'snippet', id: session.youtube })).items || [])[0];
      const sn = (cur && cur.snippet) || {};
      await ytApi('PUT', 'liveBroadcasts', { part: 'snippet' }, { id: session.youtube, snippet: { title, description, scheduledStartTime: sn.scheduledStartTime || new Date().toISOString() } });
    } catch (e) { errs.push('YouTube: ' + e.message); }
  }
  if (session.facebook) {
    try {
      const r = await fetch(`${GRAPH}/${session.facebook}`, { method: 'POST', body: new URLSearchParams({ access_token: fb.token, title, description: fbWords(title, description) }) });
      const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error((j.error && j.error.message) || 'Facebook did not change it');
    } catch (e) { errs.push('Facebook: ' + e.message); }
  }
  // the extra Facebook Pages that are live get it too
  if (session.fbMeta) session.fbMeta = { ...session.fbMeta, title, description };
  for (const a of session.fbAlso || []) {
    const p = (fb.also || []).find((x) => x.pageId === a.pageId); if (!p) continue;
    try {
      const r = await fetch(`${GRAPH}/${a.id}`, { method: 'POST', body: new URLSearchParams({ access_token: p.token, title, description: fbWords(title, description) }) });
      const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error((j.error && j.error.message) || 'Facebook did not change it');
    } catch (e) { errs.push('Facebook (' + (p.pageName || p.pageId) + '): ' + e.message); }
  }
  if (errs.length) return res.json({ error: errs.join(' · ') });
  res.json({ ok: true });
});
// The title, description and thumbnail for the next stream.
app.get('/api/golive', (req, res) => res.json({ title: gl.title, description: gl.description || '', hasThumbnail: Boolean(thumbFile()), boot: GL_BOOT }));
// Saves a new thumbnail for the stream.
app.put('/api/golive/thumbnail', express.raw({ type: '*/*', limit: '10mb' }), (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const b = req.body;
  const type = Buffer.isBuffer(b) && b.length > 8
    ? (b.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? 'image/png' : b.slice(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'image/jpeg' : '')
    : '';
  if (!type) return res.status(400).json({ error: 'Choose a PNG or JPG picture' });
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    for (const f of Object.values(THUMBS)) fs.rmSync(f, { force: true });
    fs.writeFileSync(THUMBS[type], b);
  } catch (e) { return res.status(500).json({ error: e.message }); }
  thumbToLive().then((errs) => res.json({ ok: true, live: Boolean(session.youtube || session.facebook), error: errs.join(' · ') }));
});
// a new picture while live: YouTube and Facebook get it straight away
async function thumbToLive() {
  const errs = [];
  if (session.youtube && yt.refreshToken) { try { await ytSetThumbnail(session.youtube); } catch (e) { errs.push('YouTube: ' + e.message); } }
  if (session.facebook && fb.token) { try { await fbSetThumbnail(session.facebook, fb.token); } catch (e) { errs.push('Facebook: ' + e.message); } }
  for (const a of session.fbAlso || []) { const p = (fb.also || []).find((x) => x.pageId === a.pageId); if (p) { try { await fbSetThumbnail(a.id, p.token); } catch (e) { errs.push('Facebook (' + (p.pageName || p.pageId) + '): ' + e.message); } } }
  return errs;
}
// ---- Saved stream details: a title, a description and a thumbnail picture to use again another time ----
const SAVED_DIR = path.join(DATA_DIR, 'saved-details'), SAVED_FILE = path.join(SAVED_DIR, 'saved.json');
let savedGl = []; try { savedGl = JSON.parse(fs.readFileSync(SAVED_FILE, 'utf8')) || []; } catch {}
// Finds the saved thumbnail file for a saved title (png or jpg).
const savedThumb = (id) => ['png', 'jpg'].map((x) => path.join(SAVED_DIR, id + '.' + x)).find((f) => fs.existsSync(f)) || '';
// Writes the saved titles to disk.
function writeSaved() { try { fs.mkdirSync(SAVED_DIR, { recursive: true }); fs.writeFileSync(SAVED_FILE, JSON.stringify(savedGl, null, 2)); } catch {} }
// The saved titles the windows can show (without file names).
const savedView = () => savedGl.map((x) => ({ id: x.id, name: x.name, title: x.title, desc: x.desc || '', hasThumb: Boolean(savedThumb(x.id)) }));
// The list of saved titles and their thumbnails.
app.get('/api/golive/saved', (req, res) => res.json({ list: savedView() }));
// Adds or changes a saved title.
app.post('/api/golive/saved', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  const b = req.body || {}, title = String(b.title || '').trim().slice(0, 100), desc = String(b.desc || '').trim().slice(0, 5000);
  if (!title) return res.status(400).json({ error: 'Type a title first' });
  const name = String(b.name || title).trim().slice(0, 40);
  const old = savedGl.find((x) => x.name === name), id = old ? old.id : crypto.randomUUID().slice(0, 8);
  try {
    fs.mkdirSync(SAVED_DIR, { recursive: true });
    const t = b.thumb === false ? null : thumbFile();
    ['png', 'jpg'].forEach((x) => fs.rmSync(path.join(SAVED_DIR, id + '.' + x), { force: true }));
    if (t) fs.copyFileSync(t.file, path.join(SAVED_DIR, id + (t.type === 'image/png' ? '.png' : '.jpg')));
  } catch (e) { return res.status(500).json({ error: e.message }); }
  savedGl = savedGl.filter((x) => x.id !== id); savedGl.push({ id, name, title, desc });
  while (savedGl.length > 20) { const gone = savedGl.shift(); ['png', 'jpg'].forEach((x) => fs.rmSync(path.join(SAVED_DIR, gone.id + '.' + x), { force: true })); }
  writeSaved(); res.json({ ok: true, list: savedView() });
});
// use a saved one: its title and description, and its picture becomes the thumbnail (no picture saved: the thumbnail stays as it is)
app.post('/api/golive/saved/:id/use', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  const x = savedGl.find((v) => v.id === req.params.id); if (!x) return res.status(404).json({ error: 'Not found' });
  gl.title = x.title; gl.description = x.desc || ''; try { fs.writeFileSync(GL_FILE, JSON.stringify(gl, null, 2)); } catch {}
  const f = savedThumb(x.id); let error = '';
  if (f) {
    try { for (const t of Object.values(THUMBS)) fs.rmSync(t, { force: true }); fs.copyFileSync(f, THUMBS[/\.png$/i.test(f) ? 'image/png' : 'image/jpeg']); } catch (e) { error = e.message; }
    if (!error) error = (await thumbToLive()).join(' · ');
  }
  res.json({ ok: true, title: x.title, desc: x.desc || '', hasThumb: Boolean(f), error });
});
// Deletes a saved title and its thumbnail.
app.delete('/api/golive/saved/:id', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  const id = req.params.id; savedGl = savedGl.filter((x) => x.id !== id);
  ['png', 'jpg'].forEach((x) => { try { fs.rmSync(path.join(SAVED_DIR, id + '.' + x), { force: true }); } catch {} });
  writeSaved(); res.json({ ok: true, list: savedView() });
});
// The thumbnail of a saved title.
app.get('/api/golive/saved/:id/thumb', (req, res) => { const f = /^[\w-]{1,40}$/.test(req.params.id) ? savedThumb(req.params.id) : ''; f ? res.sendFile(f) : res.status(404).end(); });
// Removes the current stream thumbnail.
app.delete('/api/golive/thumbnail', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  for (const f of Object.values(THUMBS)) { try { fs.rmSync(f, { force: true }); } catch {} }
  res.json({ ok: true });
});
// The current stream thumbnail picture.
app.get('/api/golive/thumbnail', (req, res) => {
  const t = thumbFile();
  t ? res.sendFile(t.file) : res.status(404).end();
});

// ---- Facebook Page: "Go live on Facebook" button ----
// The Page token is stored only in facebook.json on this computer. It is never sent back to the browser.
const FB_FILE = path.join(DATA_DIR, 'facebook.json');
// also: more Pages the same video goes to at the same time ([{ pageId, pageName, token }]). The main Page
// (pageId) is the one whose comments, viewers and title the app shows and changes.
let fb = { pageId: '', pageName: '', token: '', also: [] };
try {
  fb = { ...fb, ...JSON.parse(fs.readFileSync(FB_FILE, 'utf8')) };
  fb.token = openKept('fb.token', fb.token);
  try { fb.also = typeof fb.also === 'string' && fb.also ? JSON.parse(openKept('fb.also', fb.also) || '[]') : []; } catch { fb.also = []; }
  if (!Array.isArray(fb.also)) fb.also = [];
  // every Page shared at the last sign-in (with its token), so Go Live can add one any time without signing in again
  try { fb.known = typeof fb.known === 'string' && fb.known ? JSON.parse(openKept('fb.known', fb.known) || '[]') : []; } catch { fb.known = []; }
  if (!Array.isArray(fb.known)) fb.known = [];
} catch {}
// Saves the Facebook settings (tokens are encrypted).
function saveFb() {
  fs.writeFileSync(FB_FILE, JSON.stringify({ ...fb, token: sealKept('fb.token', fb.token), also: sealKept('fb.also', JSON.stringify(fb.also || [])), known: sealKept('fb.known', JSON.stringify(fb.known || [])) }, null, 2), { mode: 0o600 });
}
const GRAPH = 'https://graph.facebook.com/v26.0';
// The Facebook account info the windows can show (no full tokens).
function fbView() {
  return { granted: fb.granted || null, pageId: fb.pageId, pageName: fb.pageName, hasToken: Boolean(fb.token), tokenEnd: fb.token ? fb.token.slice(-4) : '', appId: fb.appId || '', hasClientToken: Boolean(fb.clientToken),
    also: (fb.also || []).map((p) => ({ pageId: p.pageId, pageName: p.pageName, on: p.on !== false, title: p.title || '', description: p.description || '' })) };
}
// ---- Sign in with Facebook (Facebook Login for Devices) ----
// Needs only the Meta app ID and its client token (both are meant to be inside apps; no app secret).
// The sign-in gives a token for about 60 days; the Page tokens taken from it do not run out by themselves.
let fbLogin = null; // while waiting: { code, until }; after: { pages: [{ id, name, access_token }] }
// The Facebook app details (ID and token), from settings or the environment.
const fbApp = () => ({ id: String(fb.appId || process.env.MS_FB_APP_ID || '').trim(), ct: String(fb.clientToken || process.env.MS_FB_CLIENT_TOKEN || '').trim() });
// Saves the Facebook app ID and secret used for sign-in.
app.put('/api/facebook/app', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const appId = String((req.body || {}).appId || '').trim(), ct = String((req.body || {}).clientToken || '').trim();
  if (!/^\d{5,20}$/.test(appId)) return res.status(400).json({ error: 'The App ID is only numbers' });
  if (ct && !/^[0-9a-f]{16,64}$/i.test(ct)) return res.status(400).json({ error: 'The client token is letters a-f and numbers (App settings, Advanced)' });
  fb = { ...fb, appId, clientToken: ct || fb.clientToken || '' }; saveFb();
  res.json(fbView());
});
// Starts Facebook sign-in.
app.post('/api/facebook/login', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Sign in on the main computer' });
  const a = fbApp();
  if (!a.id || !a.ct) return res.status(400).json({ error: 'Add the Meta app ID and client token first (below)' });
  try {
    // business_management: Pages run through a Meta Business account (Business Suite) are only listed with it.
    // If Facebook does not allow it for this app, sign-in is asked again without it.
    const ask = (scope) => fetch(`${GRAPH}/device/login`, { method: 'POST', body: new URLSearchParams({ access_token: `${a.id}|${a.ct}`, scope }) });
    let r = await ask('pages_show_list,pages_read_engagement,pages_manage_posts,business_management');
    let j = await r.json().catch(() => ({}));
    if (!r.ok || !j.code) { r = await ask('pages_show_list,pages_read_engagement,pages_manage_posts'); j = await r.json().catch(() => ({})); }
    if (!r.ok || !j.code) return res.status(502).json({ error: (j.error && (j.error.error_user_msg || j.error.message)) || 'Facebook did not start the sign-in' });
    fbLogin = { code: j.code, until: Date.now() + (Number(j.expires_in) || 420) * 1000 };
    res.json({ userCode: j.user_code, uri: j.verification_uri || 'https://www.facebook.com/device', interval: Number(j.interval) || 5, expires: Number(j.expires_in) || 420 });
  } catch { res.status(502).json({ error: 'Could not reach Facebook. Check the internet connection.' }); }
});
// Facebook sign-in callback: receives the code and finishes sign-in.
app.get('/api/facebook/login', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Sign in on the main computer' });
  if (!fbLogin) return res.json({ idle: true });
  const pages = () => fbLogin.pages.map((p) => ({ id: p.id, name: p.name }));
  if (fbLogin.pages) return res.json({ done: true, pages: pages() });
  if (Date.now() > fbLogin.until) { fbLogin = null; return res.json({ error: 'The code ran out. Press Sign in with Facebook again.' }); }
  const a = fbApp();
  try {
    const r = await fetch(`${GRAPH}/device/login_status`, { method: 'POST', body: new URLSearchParams({ access_token: `${a.id}|${a.ct}`, code: fbLogin.code }) });
    const j = await r.json().catch(() => ({}));
    if (!j.access_token) {
      const e = j.error || {};
      if ([1349174, 1349172].includes(e.error_subcode)) return res.json({ pending: true }); // still waiting for the person / asking too often
      fbLogin = null; return res.json({ error: e.error_user_msg || e.message || 'Facebook did not finish the sign-in' });
    }
    const tok = encodeURIComponent(j.access_token);
    const pr = await fetch(`${GRAPH}/me/accounts?fields=id,name,access_token&limit=100&access_token=${tok}`);
    const pj = await pr.json().catch(() => ({}));
    if (!pr.ok) { fbLogin = null; return res.json({ error: (pj.error && pj.error.message) || 'Facebook did not list your Pages' }); }
    const list = (pj.data || []).filter((p) => p.id && p.access_token);
    // Pages run through a Meta Business account (owned by it, or shared with it) are listed there, not always above
    try {
      const br = await fetch(`${GRAPH}/me/businesses?fields=owned_pages.limit(100){id,name,access_token},client_pages.limit(100){id,name,access_token}&limit=50&access_token=${tok}`);
      const bj = await br.json().catch(() => ({}));
      (bj.data || []).forEach((b) => [b.owned_pages, b.client_pages].forEach((g) => ((g && g.data) || []).forEach((p) => {
        if (p.id && p.access_token && !list.some((x) => x.id === p.id)) list.push(p);
      })));
    } catch {}
    // what Facebook really gave at this sign-in (shown with a Permissions error, so it is clear what is missing)
    try {
      const qr = await fetch(`${GRAPH}/me/permissions?access_token=${tok}`);
      const qj = await qr.json().catch(() => ({}));
      fb.granted = (qj.data || []).filter((x) => x.status === 'granted').map((x) => x.permission);
      fb.declined = (qj.data || []).filter((x) => x.status !== 'granted').map((x) => x.permission);
      saveFb();
    } catch {}
    fbLogin = { pages: list };
    if (list.length) { fb.known = list.map((p) => ({ id: p.id, name: p.name || '', access_token: p.access_token })); saveFb(); }
    if (!fbLogin.pages.length) { fbLogin = null; return res.json({ error: 'Signed in, but no Pages were shared. Sign in again and tick the Page when Facebook asks.' }); }
    res.json({ done: true, pages: pages() });
  } catch { res.json({ pending: true }); }
});
// the Pages from the last sign-in: from this session, or the saved list
const fbPagesNow = () => (fbLogin && fbLogin.pages ? fbLogin.pages : fb.known || []);
// Go Live: the Pages you can stream to, and which are added (main, extra) or not
app.get('/api/facebook/pages', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  const also = new Set((fb.also || []).map((x) => x.pageId));
  res.json({ signedIn: fbPagesNow().length > 0, pages: fbPagesNow().map((p) => ({ id: p.id, name: p.name || '', added: p.id === fb.pageId ? 'main' : also.has(p.id) ? 'also' : '' })) });
});
// Go Live: remove the main Page. The next extra Page (if any) becomes the main one.
app.delete('/api/facebook/main', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  if (session.facebook) return res.status(400).json({ error: 'Stop streaming first.' });
  const next = (fb.also || [])[0];
  if (next) { fb = { ...fb, pageId: next.pageId, pageName: next.pageName, token: next.token }; fb.also = fb.also.slice(1); const d = destinations.find((x) => x.fbPage === next.pageId); if (d) { stopDestination(d.id); status.delete(d.id); destinations = destinations.filter((x) => x !== d); save(); } }
  else fb = { ...fb, pageId: '', pageName: '', token: '' };
  saveFb(); res.json(fbView());
});
// Go Live: add one Page. The first one becomes the main Page; the others stream the same video.
app.post('/api/facebook/pages/:id', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  const p = fbPagesNow().find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'That Page is not in the list. Sign in with Facebook again.' });
  if (p.id === fb.pageId || (fb.also || []).some((x) => x.pageId === p.id)) return res.json(fbView());
  if (!fb.pageId || !fb.token) { fb = { ...fb, pageId: p.id, pageName: p.name || '', token: p.access_token }; saveFb(); return res.json(fbView()); }
  fb.also = [...(fb.also || []), { pageId: p.id, pageName: p.name || '', token: p.access_token, on: true, title: '', description: '' }].slice(0, 10);
  saveFb(); res.json(fbView());
});
// the main Page's channel (the channels for the extra Pages carry the Page's id in fbPage)
function fbDestination() {
  return destinations.find((d) => /facebook/i.test(d.name) && !d.fbPage);
}
// Makes the channel entry for an extra Facebook Page.
function fbAlsoDestination(p) {
  let d = destinations.find((x) => x.fbPage === p.pageId);
  if (!d) { d = { id: crypto.randomUUID(), name: 'Facebook: ' + (p.pageName || p.pageId), url: '', key: '', enabled: true, fbPage: p.pageId }; destinations.push(d); save(); }
  else if (p.pageName && d.name !== 'Facebook: ' + p.pageName) { d.name = 'Facebook: ' + p.pageName; save(); }
  return d;
}
// The words on a Facebook post are the "description". The title alone is only the name of the video, so the
// title goes into the words too (on top of the description, if there is one and it does not say it already).
const fbWords = (title, description) => (!title || (description || '').includes(title) ? description || '' : [title, description].filter(Boolean).join('\n\n'));
// a new live video on one Page; gives back { id, url, key }
async function fbNewLive(pageId, token, status, title, description, plannedAt) {
  const r = await fetch(`${GRAPH}/${pageId}/live_videos`, { method: 'POST', body: new URLSearchParams({ access_token: token, status, title, ...(fbWords(title, description) ? { description: fbWords(title, description) } : {}), ...(plannedAt ? { planned_start_time: String(Math.floor(plannedAt / 1000)) } : {}) }) });
  const j = await r.json();
  const streamUrl = j.secure_stream_url || j.stream_url;
  if (!r.ok || !streamUrl) {
    const e = j.error || {};
    let msg = e.message || 'Facebook did not create the live video';
    if (e.code === 200 || e.code === 10 || /permission/i.test(msg)) {
      // say exactly what Facebook gave at sign-in, and what it needs for a live video
      const need = ['pages_manage_posts', 'pages_read_engagement', 'pages_show_list'];
      const missing = need.filter((x) => !(fb.granted || []).includes(x));
      // in plain words (Facebook's own text is computer words): what is missing and what to do
      msg = 'Facebook did not let the app go live on this Page. '
        + (fb.granted ? (missing.length ? 'Not given at sign-in: ' + missing.join(', ') + '. ' : 'Everything needed was given at sign-in, so check you are a full admin of this Page. ') : '')
        + 'Fix it in your Meta app, then Settings → Stream → Sign in again.';
    }
    throw new Error(msg);
  }
  // Facebook gives one full address. Split it into the URL and the key the relay already uses.
  const [addr, query] = streamUrl.split('?');
  const idx = addr.lastIndexOf('/');
  // where the live video is on Facebook (for the "Open on Facebook" link on Go Live)
  let link = '';
  try {
    const pr = await fetch(`${GRAPH}/${j.id}?${new URLSearchParams({ fields: 'permalink_url', access_token: token })}`);
    const pj = await pr.json().catch(() => ({}));
    if (pj.permalink_url) link = /^https?:/i.test(pj.permalink_url) ? pj.permalink_url : 'https://www.facebook.com' + (pj.permalink_url.startsWith('/') ? '' : '/') + pj.permalink_url;
  } catch {}
  return { id: j.id || '', url: addr.slice(0, idx), key: addr.slice(idx + 1) + (query ? '?' + query : ''), link };
}
// Starts the live video on an extra Facebook Page.
async function fbStartAlso(p) {
  const m = session.fbMeta || { status: 'LIVE_NOW', title: 'Live', description: '' };
  // this Page's own title and description, if it has them (otherwise the same as the main Page)
  const l = await fbNewLive(p.pageId, p.token, m.status, p.title || m.title, p.description || m.description);
  const pd = fbAlsoDestination(p);
  stopDestination(pd.id);
  pd.url = l.url; pd.key = l.key; pd.enabled = true;
  save();
  session.fbAlso = session.fbAlso.filter((a) => a.pageId !== p.pageId);
  session.fbAlso.push({ pageId: p.pageId, id: l.id, destId: pd.id, link: l.link });
  startDestination(pd);
  fbSetThumbnail(l.id, p.token).catch((e) => logHealth('Facebook (' + (p.pageName || p.pageId) + ') did not take the thumbnail: ' + e.message));
}
// Ends the live video on an extra Facebook Page.
async function fbEndAlso(pageId) {
  const a = session.fbAlso.find((x) => x.pageId === pageId);
  if (!a) return '';
  session.fbAlso = session.fbAlso.filter((x) => x !== a);
  stopDestination(a.destId);
  const p = (fb.also || []).find((x) => x.pageId === pageId);
  return p ? fbEndLive(a.id, p.token) : '';
}
// The thumbnail on a Facebook live: the live video has a normal video behind it, and that video takes the picture.
async function fbSetThumbnail(liveId, token) {
  const t = thumbFile(); if (!t || !liveId || !token) return;
  const j = await fetch(`${GRAPH}/${liveId}?${new URLSearchParams({ fields: 'video', access_token: token })}`).then((x) => x.json()).catch(() => ({}));
  const vid = j && j.video && j.video.id; if (!vid) throw new Error((j.error && j.error.message) || 'Facebook did not give the video');
  const form = new FormData();
  form.append('access_token', token); form.append('is_preferred', 'true');
  form.append('source', new Blob([fs.readFileSync(t.file)], { type: t.type }), path.basename(t.file));
  const r = await fetch(`${GRAPH}/${vid}/thumbnails`, { method: 'POST', body: form });
  const k = await r.json().catch(() => ({}));
  if (!r.ok || k.error) throw new Error((k.error && k.error.message) || 'Facebook did not take the thumbnail');
}
// Asks Facebook to end a live video.
async function fbEndLive(id, token) {
  const r = await fetch(`${GRAPH}/${id}`, { method: 'POST', body: new URLSearchParams({ access_token: token, end_live_video: 'true' }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok && !/already|ended|finished/i.test((j.error && j.error.message) || '')) return (j.error && j.error.message) || 'Facebook did not confirm';
  return '';
}
// Go live needs a channel to put the new key in. If the person has not added one yet, make it here.
function addDestination(name) {
  const d = { id: crypto.randomUUID(), name, url: '', key: '', enabled: true };
  destinations.push(d);
  save();
  return d;
}

// The Facebook settings for the windows (no secrets).
app.get('/api/facebook', (req, res) => {
  res.json(fbView());
});

// Saves the Facebook settings (title, Page choice).
app.put('/api/facebook', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const pageId = String((req.body || {}).pageId || '').trim();
  const token = String((req.body || {}).token || '').trim();
  if (!/^\d+$/.test(pageId)) return res.status(400).json({ error: 'The Page ID is only numbers' });
  // a Page picked after Sign in with Facebook brings its own token
  const fromLogin = !token ? fbPagesNow().find((p) => p.id === pageId) || null : null;
  const newToken = token || (fromLogin && fromLogin.access_token) || fb.token;
  if (!newToken) return res.status(400).json({ error: 'Sign in with Facebook, or paste the Page access token' });
  try {
    const r = await fetch(`${GRAPH}/${pageId}?fields=name&access_token=${encodeURIComponent(newToken)}`);
    const j = await r.json();
    if (!r.ok || !j.id) return res.status(400).json({ error: (j.error && j.error.message) || 'Facebook did not accept this Page ID and token' });
    fb = { ...fb, pageId, pageName: j.name || '', token: newToken };
    // the extra Pages (ids from the last sign-in, or ones already saved); never the main Page twice
    const want = (req.body || {}).also;
    if (Array.isArray(want)) {
      const next = [];
      want.map(String).filter((id) => /^\d+$/.test(id) && id !== pageId).slice(0, 10).forEach((id) => {
        const p = fbPagesNow().find((x) => x.id === id) || null;
        const kept = (fb.also || []).find((x) => x.pageId === id);
        if (p) next.push({ pageId: id, pageName: p.name || '', token: p.access_token, on: kept ? kept.on !== false : true, title: kept ? kept.title || '' : '', description: kept ? kept.description || '' : '' });
        else if (kept) next.push(kept);
      });
      fb.also = next;
    }
    saveFb(); // the Pages from this sign-in stay (in memory, until the app closes) so Change Page can switch without signing in again
    res.json(fbView());
  } catch {
    res.status(502).json({ error: 'Could not reach Facebook. Check the internet connection.' });
  }
});

// one extra Page switched on or off on Go Live (during a live it starts or ends that Page's live straight away)
app.put('/api/facebook/also/:pageId', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const p = (fb.also || []).find((x) => x.pageId === req.params.pageId);
  if (!p) return res.status(404).json({ error: 'That Page is not saved' });
  p.on = Boolean((req.body || {}).on);
  saveFb();
  try {
    if (!p.on) await fbEndAlso(p.pageId);
    else if (session.facebook && obsLive && !session.fbAlso.some((a) => a.pageId === p.pageId)) await fbStartAlso(p);
    res.json({ ok: true });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// one extra Page's own title and description (empty = the same as the main Page). During a live, Facebook is told too.
app.put('/api/facebook/also/:pageId/details', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const p = (fb.also || []).find((x) => x.pageId === req.params.pageId);
  if (!p) return res.status(404).json({ error: 'That Page is not saved' });
  const b = req.body || {};
  p.title = String(b.title || '').trim().slice(0, 250);
  p.description = String(b.description || '').trim().slice(0, 5000);
  saveFb();
  const a = session.fbAlso.find((x) => x.pageId === p.pageId);
  let warning = '';
  if (a && a.id) {
    const m = session.fbMeta || { title: 'Live', description: '' };
    try {
      const r = await fetch(`${GRAPH}/${a.id}`, { method: 'POST', body: new URLSearchParams({ access_token: p.token, title: p.title || m.title, description: fbWords(p.title || m.title, p.description || m.description) }) });
      if (!r.ok) warning = 'Saved, but Facebook did not change the title of the live that is on now. It is used next time.';
    } catch { warning = 'Saved, but Facebook could not be reached to change the live that is on now. It is used next time.'; }
  }
  res.json({ ok: true, warning });
});

// remove one extra Page (during a live, its live ends first)
app.delete('/api/facebook/also/:pageId', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const p = (fb.also || []).find((x) => x.pageId === req.params.pageId);
  if (!p) return res.status(404).json({ error: 'That Page is not saved' });
  let warning = '';
  try { warning = await fbEndAlso(p.pageId); } catch { warning = 'Could not reach Facebook to end the live on this Page. End it on Facebook.'; }
  fb.also = fb.also.filter((x) => x !== p);
  saveFb();
  const d = destinations.find((x) => x.fbPage === p.pageId);
  if (d) { stopDestination(d.id); status.delete(d.id); destinations = destinations.filter((x) => x !== d); save(); }
  res.json({ ok: true, warning });
});

// Creates the Facebook live video and starts sending to it.
app.post('/api/facebook/live', async (req, res) => {
  if (!obsLive) return res.status(400).json({ error: 'Start Streaming in the Studio first' });
  if (!fb.token || !fb.pageId) return res.status(400).json({ error: 'Add the Facebook Page first' });
  const d = fbDestination() || addDestination('Facebook');
  const title = goLiveTitle(req);
  const description = goLiveDescription(req);
  // Test mode: Facebook takes the stream but the video is not published on the Page.
  const status = (req.body || {}).test || (req.body || {}).privacy === 'self' ? 'UNPUBLISHED' : 'LIVE_NOW';
  let main = await fbUseScheduled(status);
  if (!main) {
    try { main = await fbNewLive(fb.pageId, fb.token, status, title, description); }
    catch (e) { return res.status(502).json({ error: /fetch failed/i.test(e.message) ? 'Could not reach Facebook. Check the internet connection.' : e.message }); }
  }
  stopDestination(d.id);
  d.url = main.url; d.key = main.key; d.enabled = true;
  save();
  session.facebook = main.id; // the live is made: the channel may send now
  startDestination(d);
  session.fbLink = main.link;
  chat.startFacebook(main.id);
  session.fbVisible = '';
  if (status === 'LIVE_NOW') checkFbVisible(main);
  let thumbnailError = '';
  try { await fbSetThumbnail(main.id, fb.token); } catch (e) { thumbnailError = e.message; }
  // the extra Pages that are switched on: the same video, each with its own live and its own channel
  session.fbMeta = { status, title, description };
  const also = [];
  for (const p of (fb.also || []).filter((x) => x.on !== false)) {
    try { await fbStartAlso(p); also.push({ page: p.pageName, ok: true }); }
    catch (e) { also.push({ page: p.pageName, ok: false, error: e.message }); }
  }
  const failed = also.filter((x) => !x.ok);
  res.json({ ok: true, liveVideoId: main.id, also, thumbnailError, warning: failed.length ? failed.map((x) => x.page + ': ' + x.error).join('; ') : '' });
});

// ---- YouTube: sign in once, then "Go live on YouTube" ----
// The file from Google and the login are stored only in youtube.json on this computer. They are never sent to the browser.
const YT_FILE = path.join(DATA_DIR, 'youtube.json');
let yt = { clientId: '', clientSecret: '', refreshToken: '', channelTitle: '' };
try {
  yt = { ...yt, ...JSON.parse(fs.readFileSync(YT_FILE, 'utf8')) };
  yt.clientSecret = openKept('yt.clientSecret', yt.clientSecret);
  yt.refreshToken = openKept('yt.refreshToken', yt.refreshToken);
} catch {}
// Saves the YouTube settings (secrets are encrypted).
function saveYt() {
  fs.writeFileSync(YT_FILE, JSON.stringify({ ...yt, clientSecret: sealKept('yt.clientSecret', yt.clientSecret), refreshToken: sealKept('yt.refreshToken', yt.refreshToken) }, null, 2), { mode: 0o600 });
}
const YT_REDIRECT = `http://127.0.0.1:${DASHBOARD_PORT}/api/youtube/callback`;
const YT_SCOPE = 'https://www.googleapis.com/auth/youtube';
let ytLoginState = '', ytVerifier = '';
let ytAccess = { token: '', expires: 0 };
// The YouTube info the windows can show (no secrets).
function ytView() {
  return { hasClient: Boolean(yt.clientId && yt.clientSecret), connected: Boolean(yt.refreshToken), channelTitle: yt.channelTitle };
}
// The YouTube channel entry in the channel list.
function ytDestination() {
  return destinations.find((d) => /youtube/i.test(d.name));
}
// Removes characters that could break a page or a title.
const noTags = (s) => String(s).replace(/[<>&"']/g, '');
// Asks Google for an access token with the given settings.
async function googleToken(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: yt.clientId, client_secret: yt.clientSecret, ...params }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error_description || j.error || 'Google did not accept the login');
  return j;
}
// A YouTube access token, refreshed when it is about to expire.
async function ytAccessToken() {
  if (ytAccess.token && Date.now() < ytAccess.expires - 60000) return ytAccess.token;
  const j = await googleToken({ grant_type: 'refresh_token', refresh_token: yt.refreshToken });
  ytAccess = { token: j.access_token, expires: Date.now() + (j.expires_in || 3600) * 1000 };
  return ytAccess.token;
}
// Makes a request to the YouTube API with the access token.
async function ytApi(method, endpoint, query, body) {
  const r = await fetch(`https://www.googleapis.com/youtube/v3/${endpoint}?${new URLSearchParams(query)}`, {
    method,
    headers: { Authorization: `Bearer ${await ytAccessToken()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const at = Date.parse(r.headers.get('date') || ''); if (Number.isFinite(at)) ytClock = at - Date.now();
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || 'YouTube returned an error');
  return j;
}
// How far YouTube's clock is from this computer's clock. YouTube refuses a start time that is already past, so a
// computer that is a little behind could not go live. "Start now" uses YouTube's own time plus 30 seconds.
let ytClock = 0;

// The YouTube settings for the windows (no secrets).
app.get('/api/youtube', (req, res) => {
  res.json(ytView());
});

// the file you download from Google (the OAuth client .json). Only the computer itself can set this.
app.put('/api/youtube/client', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const f = (req.body || {}).file || {};
  const c = f.installed || f.web || {};
  if (!c.client_id || !c.client_secret) return res.status(400).json({ error: 'This does not look like the file Google gave you' });
  yt = { clientId: String(c.client_id), clientSecret: String(c.client_secret), refreshToken: '', channelTitle: '' };
  keptSealed.delete('yt.refreshToken'); // a new Google file means signing in again
  ytAccess = { token: '', expires: 0 };
  saveYt();
  res.json(ytView());
});

// Starts YouTube (Google) sign-in.
app.get('/api/youtube/login', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  if (!yt.clientId) return res.status(400).json({ error: 'Choose the file from Google first' });
  ytLoginState = crypto.randomBytes(16).toString('hex');
  ytVerifier = crypto.randomBytes(32).toString('base64url'); // PKCE: only this app can use the code Google sends back
  openLoginListener();
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: yt.clientId,
    redirect_uri: YT_REDIRECT,
    response_type: 'code',
    scope: YT_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state: ytLoginState,
    code_challenge: crypto.createHash('sha256').update(ytVerifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  res.json({ url });
});

// Google sends the browser back here after you approve
app.get('/api/youtube/callback', async (req, res) => {
  const page = (title, text) => res.type('html').send(simplePage(title, `<p>${text}</p>`));
  const { code, state, error } = req.query;
  if (error) return page('YouTube not connected', `Google said: ${noTags(plain(error))}. You can close this tab and try again.`);
  if (!ytLoginState || state !== ytLoginState) return page('YouTube not connected', 'This sign-in link is old. Go back to the app and click Connect YouTube again.');
  ytLoginState = '';
  const verifier = ytVerifier; ytVerifier = '';
  try {
    const j = await googleToken({ grant_type: 'authorization_code', code: String(code), redirect_uri: YT_REDIRECT, code_verifier: verifier });
    if (!j.refresh_token) throw new Error('Google did not give a long-lasting login. Try again.');
    yt.refreshToken = j.refresh_token;
    ytAccess = { token: j.access_token, expires: Date.now() + (j.expires_in || 3600) * 1000 };
    const ch = await ytApi('GET', 'channels', { part: 'snippet', mine: 'true' });
    yt.channelTitle = (ch.items && ch.items[0] && ch.items[0].snippet && ch.items[0].snippet.title) || '';
    saveYt();
    page('YouTube connected', `Connected${yt.channelTitle ? ' to ' + noTags(yt.channelTitle) : ''}. You can close this tab and go back to the app.`);
  } catch (e) {
    page('YouTube not connected', noTags(plain(e.message)));
  }
  closeLoginListener();
});

// Sets the thumbnail of a YouTube video.
async function ytSetThumbnail(videoId) {
  const t = thumbFile();
  if (!t) return;
  const r = await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?${new URLSearchParams({ videoId })}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await ytAccessToken()}`, 'Content-Type': t.type },
    body: fs.readFileSync(t.file),
  });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw new Error((j.error && j.error.message) || 'YouTube did not accept the thumbnail');
  }
}

// ---- Schedule for later: a live made ahead of time on YouTube and Facebook ----
// scheduled.json keeps what was made, so Start streaming can use it instead of making a second live.
const SCHED_FILE = path.join(DATA_DIR, 'scheduled.json');
let sched = null; // { time, privacy, yt: { id, streamId } | null, fb: { id, url, key, link, status } | null }
try { sched = JSON.parse(fs.readFileSync(SCHED_FILE, 'utf8')); } catch {}
function saveSched() {
  if (sched && !sched.yt && !sched.fb) sched = null;
  try { if (sched) fs.writeFileSync(SCHED_FILE, JSON.stringify(sched, null, 2), { mode: 0o600 }); else fs.rmSync(SCHED_FILE, { force: true }); } catch {}
}
// a plan is old once its time went by more than 12 hours ago
function schedFresh() { if (sched && Date.now() - sched.time > 12 * 3600 * 1000) { sched = null; saveSched(); } return sched; }
// the YouTube stream (the key) and the broadcast, joined together
async function ytMakeBroadcast(d, o) {
  const list = await ytApi('GET', 'liveStreams', { part: 'id,cdn', mine: 'true', maxResults: '50' });
  const streams = list.items || [];
  let stream = streams.find((s) => s.cdn && s.cdn.ingestionInfo && s.cdn.ingestionInfo.streamName === d.key) || streams[0];
  if (!stream) {
    stream = await ytApi('POST', 'liveStreams', { part: 'snippet,cdn' }, {
      snippet: { title: 'Multistream' },
      cdn: { ingestionType: 'rtmp', resolution: 'variable', frameRate: 'variable' },
    });
  }
  // Auto start/stop: it goes live when video arrives and ends when it stops.
  const b = await ytApi('POST', 'liveBroadcasts', { part: 'snippet,status,contentDetails' }, {
    snippet: { title: o.title, description: o.description, scheduledStartTime: new Date(o.when || Date.now() + ytClock + 30000).toISOString() },
    status: { privacyStatus: o.privacy, selfDeclaredMadeForKids: false },
    contentDetails: { enableAutoStart: true, enableAutoStop: true },
  });
  await ytApi('POST', 'liveBroadcasts/bind', { id: b.id, part: 'id,contentDetails', streamId: stream.id });
  return { b, stream };
}
// the scheduled YouTube broadcast, if there is one with the same privacy
async function ytUseScheduled(privacy) {
  const p = schedFresh(); if (!p || !p.yt) return null;
  const plan = p.yt; p.yt = null; saveSched();
  try {
    if (p.privacy !== privacy) throw new Error('privacy changed');
    const list = await ytApi('GET', 'liveStreams', { part: 'id,cdn', mine: 'true', maxResults: '50' });
    const stream = (list.items || []).find((s) => s.id === plan.streamId);
    const got = await ytApi('GET', 'liveBroadcasts', { part: 'snippet,status', id: plan.id });
    const b = (got.items || [])[0];
    if (!stream || !b) throw new Error('gone');
    return { b, stream };
  } catch { try { await ytApi('DELETE', 'liveBroadcasts', { id: plan.id }); } catch {} return null; }
}
// the scheduled Facebook live, started now (gives { id, url, key, link } like fbNewLive)
async function fbUseScheduled(status) {
  const p = schedFresh(); if (!p || !p.fb) return null;
  const plan = p.fb; p.fb = null; saveSched();
  try {
    const r = await fetch(`${GRAPH}/${plan.id}`, { method: 'POST', body: new URLSearchParams({ access_token: fb.token, status }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error('not started');
    return { id: plan.id, url: plan.url, key: plan.key, link: plan.link };
  } catch {
    try { await fetch(`${GRAPH}/${plan.id}?${new URLSearchParams({ access_token: fb.token })}`, { method: 'DELETE' }); } catch {}
    return null;
  }
}
app.get('/api/golive/schedule', (req, res) => {
  const p = schedFresh();
  res.json(p ? { time: p.time, yt: Boolean(p.yt), fb: Boolean(p.fb), privacy: p.privacy } : {});
});
app.post('/api/golive/schedule', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const time = Date.parse((req.body || {}).time);
  if (!Number.isFinite(time) || time < Date.now() + 10 * 60 * 1000) return res.status(400).json({ error: 'Pick a time at least 10 minutes from now' });
  if (time > Date.now() + 30 * 24 * 3600 * 1000) return res.status(400).json({ error: 'Pick a time within the next 30 days' });
  if (!String((req.body || {}).title || '').trim()) return res.status(400).json({ error: 'Type a title first' });
  const title = goLiveTitle(req), description = goLiveDescription(req);
  const test = Boolean((req.body || {}).test);
  if (schedFresh()) await cancelSchedule();
  const privacy = test ? 'private' : 'public';
  const next = { time, privacy, yt: null, fb: null };
  const done = [], failed = [];
  if (yt.refreshToken) {
    try {
      const d = ytDestination() || addDestination('YouTube');
      const { b, stream } = await ytMakeBroadcast(d, { title, description, privacy, when: time });
      next.yt = { id: b.id, streamId: stream.id }; done.push('YouTube');
    } catch (e) { failed.push('YouTube: ' + e.message); }
  }
  if (fb.token && fb.pageId) {
    try {
      const l = await fbNewLive(fb.pageId, fb.token, test ? 'SCHEDULED_UNPUBLISHED' : 'SCHEDULED_LIVE', title, description, time);
      next.fb = { id: l.id, url: l.url, key: l.key, link: l.link }; done.push('Facebook');
    } catch (e) { failed.push('Facebook: ' + e.message); }
  }
  if (!done.length) return res.status(502).json({ error: failed.join('; ') || 'Connect YouTube or Facebook first' });
  sched = next; saveSched();
  res.json({ ok: true, time, done, warning: failed.join('; ') });
});
async function cancelSchedule() {
  const p = sched; sched = null; saveSched();
  if (!p) return '';
  const bad = [];
  if (p.yt) { try { await ytApi('DELETE', 'liveBroadcasts', { id: p.yt.id }); } catch (e) { bad.push('YouTube: ' + e.message); } }
  if (p.fb) { try { const r = await fetch(`${GRAPH}/${p.fb.id}?${new URLSearchParams({ access_token: fb.token })}`, { method: 'DELETE' }); if (!r.ok) bad.push('Facebook did not remove it'); } catch { bad.push('Could not reach Facebook'); } }
  return bad.join('; ');
}
app.delete('/api/golive/schedule', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change this on the main computer' });
  const warning = await cancelSchedule();
  res.json({ ok: true, warning: warning ? 'Removed here, but: ' + warning + '. Remove it on the site yourself.' : '' });
});

// ---- Can people see the Facebook live? ----
// A few seconds after going live, ask Facebook for the public page of the live with no login. This is a hint, not a promise.
function checkFbVisible(main) {
  const id = main.id;
  setTimeout(async () => {
    if (session.facebook !== id) return;
    let verdict = 'unknown';
    try {
      const url = main.link || `https://www.facebook.com/watch/live/?v=${id}`;
      const r = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(15000) });
      const loc = r.headers.get('location') || '';
      const html = r.status === 200 ? await r.text() : '';
      if (r.status === 404 || /login|checkpoint/i.test(loc)) verdict = 'blocked';
      else if (r.status === 200 && /og:(title|video|url)/i.test(html) && !/content isn't available|content is not available/i.test(html)) verdict = 'ok';
    } catch {}
    if (session.facebook === id) session.fbVisible = verdict;
  }, 30000);
}

// Creates the YouTube live broadcast and starts sending to it.
app.post('/api/youtube/live', async (req, res) => {
  if (!obsLive) return res.status(400).json({ error: 'Start Streaming in the Studio first' });
  if (!yt.refreshToken) return res.status(400).json({ error: 'Connect YouTube first' });
  const d = ytDestination() || addDestination('YouTube');
  const test = Boolean((req.body || {}).test);
  const title = goLiveTitle(req);
  const description = goLiveDescription(req);
  try {
    const privacy = test ? 'private' : ['public', 'unlisted', 'private'].includes((req.body || {}).privacy) ? req.body.privacy : 'public';
    // a broadcast made earlier with "Schedule for later" is used if it has the same privacy
    let made = await ytUseScheduled(privacy);
    if (!made) made = await ytMakeBroadcast(d, { title, description, privacy }); // no time: starts now
    const { b, stream } = made;
    // the picture is optional: if YouTube refuses it, the live video still goes ahead
    let thumbnailError = '';
    try { await ytSetThumbnail(b.id); } catch (e) { thumbnailError = e.message; }
    // 4. send the video to that stream
    const info = stream.cdn.ingestionInfo;
    // the same stream address and key as the channel already sends to: keep sending (no drop before going live);
    // only a new address or key restarts the channel
    const same = d.url === info.ingestionAddress && d.key === info.streamName && procs.has(d.id);
    d.enabled = true;
    session.youtube = b.id; // the live is made: the channel may send now
    if (!same) {
      stopDestination(d.id);
      d.url = info.ingestionAddress;
      d.key = info.streamName;
      save();
      startDestination(d);
    } else save();
    // the chat id is on the broadcast. If it was not in the first answer, ask for it.
    let liveChatId = (b.snippet || {}).liveChatId;
    if (!liveChatId) {
      try { liveChatId = (((await ytApi('GET', 'liveBroadcasts', { part: 'snippet', id: b.id })).items || [])[0] || {}).snippet?.liveChatId; } catch {}
    }
    session.youtube = b.id;
    chat.startYoutube(liveChatId);
    res.json({ ok: true, broadcastId: b.id, thumbnailError });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});



// A channel's address must be an rtmp:// or rtmps:// server (or empty, to fill in later).
const okStreamUrl = (u) => u === '' || /^rtmps?:\/\/[^\s/]+(\/[^\s]*)?$/i.test(u);
// The host name (like youtube.com) of an address. Empty if the address is not valid.
const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ''; } };
// Adds a new channel.
app.post('/api/destinations', (req, res) => {
  const { name, url, key, cap1080 } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is needed' });
  if (!okStreamUrl(String(url || '').trim())) return res.status(400).json({ error: 'The server address must start with rtmp:// or rtmps://' });
  const d = { id: crypto.randomUUID(), name: String(name), url: String(url || '').trim(), key: String(key || ''), enabled: true };
  if (typeof cap1080 === 'boolean') d.cap1080 = cap1080;
  destinations.push(d);
  save();
  startDestination(d);
  res.json(publicView(d));
});

// Changes a channel's settings.
app.put('/api/destinations/:id', (req, res) => {
  const d = destinations.find((x) => x.id === req.params.id);
  if (!d) return res.status(404).json({ error: 'Not found' });
  const { name, key, enabled, cap1080, tall } = req.body || {};
  const url = req.body && req.body.url !== undefined ? String(req.body.url).trim() : undefined;
  if (url !== undefined && !okStreamUrl(url)) return res.status(400).json({ error: 'The server address must start with rtmp:// or rtmps://' });
  // moving a channel to a different server needs its key typed again, so a saved key is never sent somewhere new
  const hasKey = Boolean(d.key || keptSealed.has('dest:' + d.id));
  if (url !== undefined && hasKey && hostOf(url) !== hostOf(d.url) && !(key !== undefined && key !== '')) return res.status(400).json({ error: 'You changed the server. Type the stream key again.' });
  if (cap1080 !== undefined) d.cap1080 = cap1080 === null ? undefined : Boolean(cap1080);
  const tallWas = d.tall || '';
  if (tall !== undefined) { if (['fill', 'blur', 'bars', 'custom'].includes(tall)) d.tall = tall; else delete d.tall; }
  const changedTarget = (url !== undefined && url !== d.url) || (key !== undefined && key !== '' && key !== d.key) || (d.tall || '') !== tallWas;
  if (name !== undefined) d.name = String(name);
  if (url !== undefined) d.url = String(url);
  if (key !== undefined && key !== '') d.key = String(key); // empty = keep the old key
  if (enabled !== undefined) d.enabled = Boolean(enabled);
  save();
  if (!d.enabled) stopDestination(d.id);
  else if (changedTarget) {
    stopDestination(d.id);
    startDestination(d);
  } else startDestination(d);
  res.json(publicView(d));
});

// Starts a channel again by hand.
app.post('/api/destinations/:id/restart', (req, res) => {
  const d = destinations.find((x) => x.id === req.params.id);
  if (!d) return res.status(404).json({ error: 'Not found' });
  stopDestination(d.id);
  startDestination(d);
  res.json(publicView(d));
});

// Removes a channel and stops it.
app.delete('/api/destinations/:id', (req, res) => {
  stopDestination(req.params.id);
  status.delete(req.params.id);
  destinations = destinations.filter((x) => x.id !== req.params.id);
  save();
  res.json({ ok: true });
});


// ---- Built-in studio (replaces OBS) ----
// The studio page (studio.html) draws the scenes on a canvas, records it, and sends the video here over a
// local websocket. We hand it to ffmpeg, which pushes it into our own RTMP ingest, so the relay works as before.
const STUDIO_FILE = path.join(DATA_DIR, 'studio.json');
const ASSET_DIR = path.join(DATA_DIR, 'studio-assets');
const MEDIA_EXT = /\.(png|jpe?g|gif|webp|bmp|avif|mp4|m4v|mov|webm|mkv)$/i; // pictures and videos only
let studio = { scenes: [], current: '', preview: '', audio: [] };
try { studio = { ...studio, ...JSON.parse(fs.readFileSync(STUDIO_FILE, 'utf8')) }; } catch {}
// Uploaded pictures and videos that no scene uses any more are removed when the app starts
// (only ones older than a day, so something you just added is never touched).
// Scene collections (like OBS): several saved sets of scenes and sound inputs. The one in use is studio.json;
// the others are in the collections folder. Only one is in use at a time.
const COLL_DIR = path.join(DATA_DIR, 'collections');
const COLL_FILE = path.join(DATA_DIR, 'collections.json');
let coll = { current: 'Main' };
try { coll = { ...coll, ...JSON.parse(fs.readFileSync(COLL_FILE, 'utf8')) }; } catch {}
// The file for one scene collection.
const collPath = (name) => path.join(COLL_DIR, encodeURIComponent(name) + '.json');
// The names of the saved scene collections.
const collNames = () => {
  let n = []; try { n = fs.readdirSync(COLL_DIR).filter((f) => f.endsWith('.json')).map((f) => decodeURIComponent(f.slice(0, -5))); } catch {}
  if (!n.includes(coll.current)) n.push(coll.current);
  return n.sort((a, b) => a.localeCompare(b));
};
const SHAPES = ['landscape', 'portrait', 'square'];
// a collection: its scenes and sound inputs, its shape (16:9, 9:16 or 1:1) and which channels to turn on when switching to it
const collOf = (st) => ({ scenes: st.scenes || [], audio: st.audio || [], current: st.current || '', shape: SHAPES.includes(st.shape) ? st.shape : 'landscape', only: Array.isArray(st.only) ? st.only.map(String).slice(0, 20) : [] });
// "turn on only": channels whose name matches are switched on, the others off
function applyOnly(only) {
  if (!only || !only.length) return;
  const want = only.map((x) => x.toLowerCase());
  destinations.forEach((d) => {
    const on = want.some((w) => d.name.toLowerCase().includes(w));
    if (d.enabled === on) return;
    d.enabled = on;
    if (!on) stopDestination(d.id); else if (obsLive) startDestination(d);
  });
  save();
}
// All scene collections, the current one first.
const allCollections = () => { const out = [collOf(studio)]; for (const n of collNames()) { if (n === coll.current) continue; try { out.push(JSON.parse(fs.readFileSync(collPath(n), 'utf8'))); } catch {} } return out; };
// Called when the scene collection changes. Set at start-up.
let collHook = () => {};
try {
  // a picture or video used in any scene collection is kept
  const used = JSON.stringify(allCollections());
  for (const n of fs.readdirSync(ASSET_DIR)) {
    if (used.includes(n) || used.includes(encodeURIComponent(n))) continue;
    const f = path.join(ASSET_DIR, n);
    if (Date.now() - fs.statSync(f).mtimeMs > 24 * 3600 * 1000) fs.unlinkSync(f);
  }
} catch {}
let studioRev = 1;
// Saving is joined up: dragging an item sends many changes a second, but the file is written once, half a second after the last one
// (and once more when the app closes). The new file is written beside the old one and swapped in, so a power cut cannot leave half a file.
let studioTimer = null;
// Writes the Studio scenes to disk now.
function writeStudioNow() {
  clearTimeout(studioTimer); studioTimer = null;
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(STUDIO_FILE + '.tmp', JSON.stringify(studio)); fs.renameSync(STUDIO_FILE + '.tmp', STUDIO_FILE); } catch {}
}
// Saves the Studio scenes after half a second, so quick changes are written once.
function saveStudio() { studioRev++; if (!studioTimer) studioTimer = setTimeout(writeStudioNow, 500); }
// Writes the Studio scenes one last time when the app closes.
process.on('exit', () => { if (studioTimer) writeStudioNow(); });
// ?rev=N: when nothing changed since N, a short answer (the Studio asks often)
app.get('/api/studio', (req, res) => {
  if (req.query && String(req.query.rev) === String(studioRev)) return res.json({ same: true, rev: studioRev, preview: studio.preview || '' });
  res.json({ ...studio, rev: studioRev });
});
// Scene collections: list, and New / Duplicate / Rename / Remove / Switch / Import (the Studio asks for names)
app.get('/api/collections', (req, res) => {
  if (!req.query.details) return res.json({ current: coll.current, names: collNames() });
  const list = collNames().map((n) => {
    let d = null, at = 0;
    if (n === coll.current) d = collOf(studio);
    else { try { d = collOf(JSON.parse(fs.readFileSync(collPath(n), 'utf8'))); } catch { d = collOf({}); } }
    try { at = fs.statSync(n === coll.current ? STUDIO_FILE : collPath(n)).mtimeMs; } catch {}
    return { name: n, current: n === coll.current, shape: d.shape, only: d.only, scenes: d.scenes.length, sources: d.scenes.reduce((a, s) => a + (s.layers || []).length, 0), at };
  });
  res.json({ current: coll.current, list });
});
// Gives the file of a scene collection (for export).
app.get('/api/collections/file', (req, res) => {
  const n = String(req.query.name || '');
  if (n === coll.current) return res.json({ multistream: 'scene collection', name: n, ...collOf(studio) });
  try { res.json({ multistream: 'scene collection', name: n, ...collOf(JSON.parse(fs.readFileSync(collPath(n), 'utf8'))) }); } catch { res.status(404).json({ error: 'Not found' }); }
});
// Creates, renames or switches scene collections.
app.post('/api/collections', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Change scene collections on the main computer' });
  const b = req.body || {}, act = String(b.do || ''), name = String(b.name || '').trim().slice(0, 60);
  const names = collNames();
  const stash = () => { fs.mkdirSync(COLL_DIR, { recursive: true }); fs.writeFileSync(collPath(coll.current), JSON.stringify(collOf(studio))); };
  const use = (n, data) => {
    coll.current = n; try { fs.writeFileSync(COLL_FILE, JSON.stringify(coll)); } catch {}
    const d = collOf(data || {}); if (!d.scenes.length) d.scenes = [{ name: 'Scene', layers: [] }];
    if (!d.scenes.some((x) => x.name === d.current)) d.current = d.scenes[0].name;
    studio = { ...studio, ...d, preview: '' }; saveStudio(); stash(); collHook();
  };
  const read = (n) => { try { return JSON.parse(fs.readFileSync(collPath(n), 'utf8')); } catch { return null; } };
  try {
    if (['new', 'duplicate', 'rename', 'import'].includes(act)) {
      if (!name) return res.status(400).json({ error: 'Type a name' });
      if (names.includes(name) && !(act === 'rename' && name === (b.from || coll.current))) return res.status(400).json({ error: 'There is already a scene collection called ' + name });
    }
    const from = b.from ? String(b.from) : '';
    const other = from && from !== coll.current && names.includes(from); // acting on a collection that is not in use
    if (act === 'new') { stash(); use(name, { shape: b.shape, only: b.only }); applyOnly(collOf({ only: b.only }).only); }
    else if (act === 'duplicate' && other) { fs.mkdirSync(COLL_DIR, { recursive: true }); fs.writeFileSync(collPath(name), JSON.stringify(collOf(read(from) || {}))); }
    else if (act === 'duplicate') { stash(); use(name, JSON.parse(JSON.stringify(collOf(studio)))); }
    else if (act === 'import') { const d = b.data || {}; if (!Array.isArray(d.scenes)) return res.status(400).json({ error: 'That file has no scenes' }); stash(); use(name, { scenes: d.scenes.slice(0, 60), audio: Array.isArray(d.audio) ? d.audio.slice(0, 40) : [], current: String(d.current || ''), shape: d.shape, only: d.only }); }
    else if (act === 'rename' && other) { fs.writeFileSync(collPath(name), JSON.stringify(collOf(read(from) || {}))); try { fs.unlinkSync(collPath(from)); } catch {} }
    else if (act === 'rename') { const old = coll.current; stash(); use(name, collOf(studio)); if (old !== name) { try { fs.unlinkSync(collPath(old)); } catch {} } }
    else if (act === 'switch') { if (!names.includes(name)) return res.status(400).json({ error: 'No scene collection called ' + name }); if (name !== coll.current) { stash(); use(name, read(name) || {}); applyOnly(studio.only); } }
    else if (act === 'settings') {
      // shape and "turn on only" of a collection (the one in use, or another)
      const apply = (d) => { if (SHAPES.includes(b.shape)) d.shape = b.shape; if (Array.isArray(b.only)) d.only = b.only.map(String).slice(0, 20); return d; };
      if (other) fs.writeFileSync(collPath(from), JSON.stringify(apply(collOf(read(from) || {}))));
      else { apply(studio); saveStudio(); stash(); collHook(); }
    }
    else if (act === 'remove' && other) { try { fs.unlinkSync(collPath(from)); } catch {} }
    else if (act === 'remove') {
      if (names.length < 2) return res.status(400).json({ error: 'This is the only scene collection' });
      const old = coll.current, next = names.find((n) => n !== old);
      use(next, read(next) || {}); try { fs.unlinkSync(collPath(old)); } catch {}
    } else return res.status(400).json({ error: 'Unknown' });
  } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json({ ok: true, current: coll.current, names: collNames(), rev: studioRev });
});
// Replaces the Studio scenes (sent from the Production page).
app.put('/api/studio', (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Edit scenes on the main computer' });
  const b = req.body || {};
  if (Array.isArray(b.scenes)) studio.scenes = b.scenes.slice(0, 60);
  if (Array.isArray(b.audio)) studio.audio = b.audio.slice(0, 40);
  if (typeof b.current === 'string') studio.current = b.current;
  saveStudio();
  res.json({ ok: true, rev: studioRev });
});
// Adds a scene.
app.post('/api/studio/scene', (req, res) => {
  const name = String((req.body || {}).name || '');
  if (!studio.scenes.some((s) => s.name === name)) return res.status(404).json({ error: 'No such scene' });
  studio.current = name; saveStudio();
  res.json({ ok: true });
});
// Adds or changes a source (layer) in a scene.
app.post('/api/studio/layer', (req, res) => {
  const b = req.body || {};
  const sc = studio.scenes.find((x) => x.name === b.scene);
  const l = sc && sc.layers.find((x) => x.id === b.id);
  if (!l) return res.status(404).json({ error: 'No such item' });
  l.visible = !!b.visible; saveStudio();
  res.json({ ok: true });
});
// Saves an image or video used by a source.
app.put('/api/studio/asset/:name', express.raw({ type: '*/*', limit: '30mb' }), (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Local only' });
  const n = path.basename(req.params.name).replace(/[^\w.\- ]/g, '_');
  if (!MEDIA_EXT.test(n)) return res.status(400).json({ error: 'Use a picture or video file' });
  try { fs.mkdirSync(ASSET_DIR, { recursive: true }); fs.writeFileSync(path.join(ASSET_DIR, n), req.body); } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json({ ok: true, url: '/api/studio/asset/' + encodeURIComponent(n) });
});
// Gives a saved image or video used by a source.
app.get('/api/studio/asset/:name', (req, res) => {
  const f = path.join(ASSET_DIR, path.basename(req.params.name));
  if (!MEDIA_EXT.test(f)) return res.status(404).end();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.existsSync(f) ? res.sendFile(f) : res.status(404).end();
});

// local files named in an imported OBS scene file (pictures and videos). Only this PC can ask for them.
// Files the Studio's sources use that are not on this computer (moved, deleted, on a drive that is not plugged in,
// or from OBS on another computer). The Studio lists them in its Missing files window, like OBS.
function studioFileOf(o) {
  if (!o) return '';
  if (o.file && path.isAbsolute(String(o.file))) return String(o.file);
  const m = /^\/api\/studio\/asset\/(.+)$/.exec(String(o.url || ''));
  if (m) { try { return path.join(ASSET_DIR, path.basename(decodeURIComponent(m[1]))); } catch { return ''; } }
  return '';
}
// Lists sources whose files are missing.
app.get('/api/studio/missing', (req, res) => {
  if (!isLocal(req)) return res.status(403).end();
  const out = [];
  for (const sc of studio.scenes || []) for (const l of sc.layers || []) {
    const checks = [];
    if (l.type === 'image' || l.type === 'video') checks.push(['', l]);
    if ((l.type === 'timer' || l.type === 'duo') && l.bg && (l.bg.kind === 'picture' || l.bg.kind === 'video')) checks.push(['bg', l.bg]);
    if (l.type === 'lower' && l.pic) checks.push(['pic', { file: l.pic, url: l.picUrl }]);
    for (const [part, o] of checks) {
      const f = studioFileOf(o);
      if (f && !fs.existsSync(f)) out.push({ scene: sc.name, id: l.id, part, name: l.name || path.basename(f), type: l.type, file: path.basename(f), where: o.file ? f : '' });
    }
  }
  res.json({ missing: out });
});

// Gives a file the Studio asked for.
app.get('/api/studio/file', (req, res) => {
  if (!isLocal(req)) return res.status(403).end();
  const p = String((req.query || {}).p || '');
  if (!path.isAbsolute(p) || !MEDIA_EXT.test(p) || !fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p, { dotfiles: 'allow' });
});
// phone-camera apps (DroidCam) serve a picture over Wi-Fi. We pass it through so the page may draw it.
app.get('/api/studio/ipcam', (req, res) => {
  if (!isLocal(req)) return res.status(403).end();
  let u; try { u = new URL(String((req.query || {}).url || '')); } catch { return res.status(400).end(); }
  const h = u.hostname;
  const o = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h), n = o ? o.slice(1).map(Number) : null;
  const lan = Boolean(n && n.every((x) => x <= 255) && (n[0] === 10 || (n[0] === 192 && n[1] === 168) || (n[0] === 172 && n[1] >= 16 && n[1] <= 31)));
  if (u.protocol !== 'http:' || !lan) return res.status(400).json({ error: 'Only http addresses on your own network' });
  const r = require('http').get(u, (up) => { res.writeHead(up.statusCode || 200, { 'Content-Type': up.headers['content-type'] || 'image/jpeg' }); up.pipe(res); });
  r.on('error', () => { try { res.status(502).end(); } catch {} });
  req.on('close', () => r.destroy());
});
// pictures of the scenes, drawn by the studio page and shown in the Multiview
// The Studio only draws these while a Multiview is looking (it asks `watching` in the answer), so a Studio that is
// sending, recording and running the virtual camera does not also draw pictures nobody sees.
let studioShots = { at: 0, prog: '', pv: '', thumbs: {}, tv: 0, watched: 0 };
// Saves screenshots used as picture sources.
app.put('/api/studio/shots', (req, res) => {
  if (!isLocal(req)) return res.status(403).end();
  const b = req.body || {};
  if (b.ping) studioShots.at = Date.now();   // only "I am still here"
  else {
    const gotThumbs = b.thumbs && typeof b.thumbs === 'object';
    studioShots = { ...studioShots, at: Date.now(), prog: String(b.prog || ''), pv: String(b.pv || ''), thumbs: gotThumbs ? b.thumbs : studioShots.thumbs, tv: studioShots.tv + (gotThumbs ? 1 : 0) };
  }
  // live: the Multiview copies the Program picture itself, so the Studio does not need to make photos of it
  res.json({ ok: true, watching: Date.now() - studioShots.watched < 3000, live: Date.now() - (studioShots.liveAt || 0) < 3000, wantThumbs: studioShots.tv === 0 });
});
// ?tv=N: the Multiview already has the small scene pictures number N, so they are not sent again
app.get('/api/studio/shots', (req, res) => {
  studioShots.watched = Date.now();
  if ((req.query || {}).live === '1') studioShots.liveAt = Date.now();
  const tv = Number((req.query || {}).tv);
  res.json({ alive: Date.now() - studioShots.at < 5000, prog: studioShots.prog, pv: studioShots.pv, tv: studioShots.tv, rev: studioRev, thumbs: tv === studioShots.tv ? undefined : studioShots.thumbs });
});
// Sets which scene the Production shows in preview.
app.post('/api/studio/preview', (req, res) => { studio.preview = String((req.body || {}).name || ''); studioRev++; res.json({ ok: true }); });
// The ffmpeg process for the Production picture, when one is running.
let studioFf = null;
const studioInfo = { sending: false, error: '' };
// The Production status (live, recording, sizes).
app.get('/api/studio/status', (req, res) => res.json(studioInfo));

// the dashboard's video preview: a copy from the hub, inside the app
app.get('/live.flv', (req, res) => {
  if (!hub.live) return res.status(404).end();
  res.writeHead(200, { 'Content-Type': 'video/x-flv', 'Cache-Control': 'no-cache' });
  const off = hub.subscribe(res, () => { try { res.end(); } catch {} });
  req.on('close', off);
});


// Which encoder the Studio uses: the graphics card if one works, else the processor. Tested once at start.
let studioEncoder = { key: 'software', id: 'libx264', name: 'processor (x264)' };
detectEncoder(FFMPEG).then((e) => { studioEncoder = e; studioInfo.encoder = e.name; console.log('Studio encoder: ' + e.name); }).catch(() => {});

const studioWss = new WebSocket.Server({ noServer: true, maxPayload: 64 * 1024 * 1024 });
// (the Studio's video, recording and virtual camera pipes are opened by openPipe() below)
// ---- Recording from the Studio: its own file, own quality, works with or without sending ----
const studioRecWss = new WebSocket.Server({ noServer: true, maxPayload: 64 * 1024 * 1024 });
studioRecWss.on('connection', (w, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  try { fs.mkdirSync(REC_DIR, { recursive: true }); } catch (e) { w.send(JSON.stringify({ error: 'Cannot make the folder: ' + e.message })); return w.close(); }
  const d = new Date(), two = (n) => String(n).padStart(2, '0');
  const fmt = outargs.recFormat(q.get('fmt'));
  const name = `Studio ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}.${fmt}`;
  if (gl.title) { upCfg.titles = upCfg.titles || {}; upCfg.titles[name] = gl.title; saveUp(); } // the recording is named after the stream title on the Recordings page
  const copy = q.get('copy') === '1'; // the browser already made H.264 at the right size (encode once)
  const args = outargs.recordArgs(studioEncoder.key, { h: q.get('h'), mbit: q.get('mbit'), fps: q.get('fps'), shape: q.get('shape'), kf: q.get('kf') }, path.join(REC_DIR, name), copy, fmt);
  const ff = spawn(FFMPEG, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  if (copy) liftPriority(ff);
  recActive++; ff.once('exit', () => { recActive = Math.max(0, recActive - 1); });
  let last = '';
  ff.stderr.on('data', (c) => { last = String(c).trim().split('\n').pop().slice(0, 200); });
  ff.stdin.on('error', () => {});
  ff.on('exit', (code) => {
    // the fast way failed on this computer: tell the Studio, so the next recording uses the normal way
    const fallback = copy && code ? { fallback: true } : {};
    try { w.send(JSON.stringify(code ? { ...fallback, error: last || 'Recording stopped (code ' + code + ')' } : { saved: name })); } catch {}
    if (!code) recordingSaved(name);
    try { w.close(); } catch {}
  });
  w.on('message', (m, isBin) => {
    if (isBin === false) { if (String(m) === 'stop') { try { ff.stdin.end(); } catch {} } return; }
    if (ff.stdin.writable) ff.stdin.write(m);
  });
  w.on('close', () => { try { ff.stdin.end(); } catch {} setTimeout(() => { try { ff.kill('SIGKILL'); } catch {} }, 8000); });
});
// ---- Virtual camera (Zoom etc.) ----
const vcam = createVcam({ ffmpeg: FFMPEG });
// The virtual camera status.
app.get('/api/vcam', (req, res) => res.json(vcam.state()));
// Installs the virtual camera driver (Windows).
app.post('/api/vcam/install', async (req, res) => {
  if (!isLocal(req)) return res.status(403).json({ error: 'Do this on the main computer' });
  res.json(await vcam.install(Boolean((req.body || {}).remove)));
});
const vcamWss = new WebSocket.Server({ noServer: true, maxPayload: 64 * 1024 * 1024 });
vcamWss.on('connection', (w, req) => {
  let s;
  try { const ac = new URL((req && req.url) || '/', 'http://x').searchParams.get('accent'); if (ac) vcam.setAccent(ac); } catch {}
  const raw = /[?&]raw=1/.test((req && req.url) || ''); // raw pictures from the Studio: no ffmpeg in between
  try { s = raw ? vcam.startRaw(1280, 720, 30) : vcam.start(1280, 720, 30); } catch (e) { try { w.send(JSON.stringify({ error: e.message })); w.close(); } catch {} return; }
  w.on('message', (m) => s.write(m));
  w.on('close', () => s.stop());
});
studioWss.on('connection', (w, req) => {
  if (studioFf) { try { studioFf.kill('SIGKILL'); } catch {} }
  const sp = new URL((req && req.url) || '/', 'http://x').searchParams;
  const out = outargs.parseOut(sp);
  const copy = sp.get('copy') === '1'; // the browser already made H.264 at the right size (encode once)
  studioOut = out; studioInfo.out = outargs.label(out) + (copy ? ' (fast)' : '');
  const args = outargs.ingestArgs(studioEncoder.key, out, copy);
  const ff = spawn(FFMPEG, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  if (copy) liftPriority(ff);
  studioFf = ff; studioInfo.sending = true; studioInfo.error = '';
  const unfeed = feedHub(ff.stdout);
  ff.on('close', unfeed);
  let last = '';
  ff.stderr.on('data', (d) => { last = String(d).trim().split('\n').pop().slice(0, 200); studioInfo.error = last; });
  ff.stdin.on('error', () => {});
  ff.on('exit', (code) => {
    if (studioFf === ff) { studioFf = null; studioInfo.sending = false; }
    // the fast way failed here: the Studio falls back to the normal way when it reconnects
    if (copy && code) { try { w.send(JSON.stringify({ fallback: true, error: last })); } catch {} }
    try { w.close(); } catch {}
  });
  w.on('message', (m) => { if (ff.stdin.writable) ff.stdin.write(m); });
  w.on('close', () => { try { ff.stdin.end(); setTimeout(() => ff.kill('SIGKILL'), 1500); } catch {} });
});

// ---- the OBS engine's video (when the engine is on) ----
// The engine makes the video itself and sends it to a receiver on this computer only (127.0.0.1, a free port,
// a new secret name each time). ffmpeg only passes it on (no second encode) into the same hub as the Studio's
// video, so every channel gets it the same way as before.
let engineIn = null; // { want, ff, port, key }
// Finds a free network port (used by a helper server).
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = require('net').createServer();
    srv.unref(); srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
// Starts sending the Production picture into the OBS engine.
async function engineIngest(o) {
  engineIngestStop();
  const port = await freePort();
  const key = crypto.randomBytes(12).toString('hex');
  const out = outargs.parseOut(new URLSearchParams({ h: String(o.h || 720), fps: String(o.fps || 30), kbps: String(o.kbps || 4500), shape: String(o.shape || 'landscape') }));
  const me = { want: true, ff: null, port, key };
  engineIn = me;
  studioOut = out; studioInfo.out = outargs.label(out) + ' (OBS engine)'; studioInfo.error = '';
  const listen = () => {
    if (!me.want || engineIn !== me) return;
    const ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-listen', '1', '-f', 'flv', '-i', `rtmp://127.0.0.1:${port}/live/${key}`,
      '-c', 'copy', '-flvflags', 'no_duration_filesize', '-f', 'flv', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    me.ff = ff; studioFf = ff;
    const unfeed = feedHub(ff.stdout);
    ff.stdout.once('data', () => { studioInfo.sending = true; studioInfo.error = ''; });
    ff.on('close', unfeed);
    ff.stderr.on('data', (d) => { studioInfo.error = String(d).trim().split('\n').pop().slice(0, 200); });
    ff.on('exit', () => {
      if (studioFf === ff) { studioFf = null; studioInfo.sending = false; }
      // the engine reconnects by itself; the receiver waits for it again
      if (me.want && engineIn === me) setTimeout(listen, 300);
    });
  };
  listen();
  await new Promise((r) => setTimeout(r, 400)); // ffmpeg is listening before the engine knocks
  return { server: `rtmp://127.0.0.1:${port}/live`, key, w: out.w, h: out.h, fps: out.fps, kbps: out.kbps };
}
// The second, tall picture (the Production's Portrait layout), when a channel is set to "My Portrait layout".
// The same kind of receiver, feeding its own hub; only the channels set to it take from there.
let tallIn = null; // { want, ff, port, key }
const tallWanted = () => destinations.some((d) => d.enabled && d.tall === 'custom');
async function engineIngestTall() {
  engineIngestTallStop();
  const port = await freePort();
  const key = crypto.randomBytes(12).toString('hex');
  const me = { want: true, ff: null, port, key };
  tallIn = me;
  const listen = () => {
    if (!me.want || tallIn !== me) return;
    const ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-listen', '1', '-f', 'flv', '-i', `rtmp://127.0.0.1:${port}/live/${key}`,
      '-c', 'copy', '-flvflags', 'no_duration_filesize', '-f', 'flv', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    me.ff = ff;
    let stop = null;
    ff.stdout.once('data', (first) => { stop = tallHub.publish(ff.stdout); tallHub.write(first); });
    ff.on('close', () => { if (stop) stop(); });
    ff.stderr.on('data', (d) => console.log('[portrait] ' + String(d).trim().split('\n').pop().slice(0, 200)));
    ff.on('exit', () => { if (me.want && tallIn === me) setTimeout(listen, 300); }); // the engine reconnects by itself
  };
  listen();
  await new Promise((r) => setTimeout(r, 400)); // ffmpeg is listening before the engine knocks
  return { server: `rtmp://127.0.0.1:${port}/live`, key, w: outargs.TALL.w, h: outargs.TALL.h, kbps: outargs.TALL.kbps };
}
// Stops the tall input. Channels set to it then get the 'fill' copy when they next start.
function engineIngestTallStop() {
  const me = tallIn;
  tallIn = null;
  if (!me) return;
  me.want = false;
  if (me.ff) { try { me.ff.kill('SIGKILL'); } catch {} }
  tallHub.end();
}
// Stops the engine input.
function engineIngestStop() {
  engineIngestTallStop();
  const me = engineIn;
  engineIn = null;
  if (!me) return;
  me.want = false;
  if (me.ff) { try { me.ff.kill('SIGKILL'); } catch {} }
  if (studioFf === me.ff) { studioFf = null; studioInfo.sending = false; }
}

// ---- the OBS engine's graphics (text, name bars, countdowns, the clock) ----
// The engine draws these with its built-in web page source. Its pages are fetched from a small listener that
// only this computer can reach (127.0.0.1, a free port) and only with a secret made fresh each time the app starts.
// It hands out the graphics page, one graphic's settings, and the pictures and videos those graphics use.
let ovServer = null, ovBase = '';
const ovToken = crypto.randomBytes(16).toString('hex');
// Finds a source by its id in any scene.
function findLayer(id) {
  for (const sc of studio.scenes || []) for (const l of sc.layers || []) if (l.id === id) return l;
  return null;
}
// The address of the overlay page server. Started once.
function overlayBase() {
  if (ovServer) return Promise.resolve(ovBase);
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://x');
      const pre = '/ov/' + ovToken + '/';
      if (!u.pathname.startsWith(pre)) { res.writeHead(404); return res.end(); }
      const rest = u.pathname.slice(pre.length);
      const send = (code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(body); };
      const sendFile = (f) => {
        if (!f || !MEDIA_EXT.test(f) || !fs.existsSync(f)) return send(404, 'text/plain', '');
        const ext = path.extname(f).slice(1).toLowerCase();
        const type = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska' }[ext] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=60' });
        fs.createReadStream(f).pipe(res);
      };
      if (rest === 'page') return fs.readFile(path.join(__dirname, 'public', 'engine-overlay.html'), (err, b) => (err ? send(404, 'text/plain', '') : send(200, 'text/html; charset=utf-8', b)));
      if (rest === 'layer') {
        const [w, h] = studio.shape === 'portrait' ? [1080, 1920] : studio.shape === 'square' ? [1080, 1080] : [1920, 1080];
        return send(200, 'application/json', JSON.stringify({ layer: findLayer(String(u.searchParams.get('id') || '')), w, h }));
      }
      if (rest === 'file') { const p = String(u.searchParams.get('p') || ''); return sendFile(path.isAbsolute(p) ? p : ''); }
      if (rest.startsWith('asset/')) return sendFile(path.join(ASSET_DIR, path.basename(decodeURIComponent(rest.slice(6)))));
      send(404, 'text/plain', '');
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      ovServer = srv;
      ovBase = `http://127.0.0.1:${srv.address().port}/ov/${ovToken}`;
      resolve(ovBase);
    });
  });
}

// ---- for the desktop app (main.js) ----
// A request from an app window, answered with no network: { method, url, headers, body } -> { status, headers, body }
function handle(r) { return inject(app, r); }
// A two-way pipe from an app window (instead of a WebSocket). toWindow(type, data) sends back to the window.
function openPipe(p, toWindow) {
  const url = String(p || '');
  if (url.startsWith('/alerts')) {
    const w = new FakeWs(toWindow);
    const group = alertGroup(new URL(url, 'http://x').searchParams.get('group'));
    w.on('close', () => alertClients.delete(w));
    setImmediate(() => addAlertClient(w, group));
    return w;
  }
  const target = url.startsWith('/studio-record') ? studioRecWss : url.startsWith('/studio-vcam') ? vcamWss : url.startsWith('/studio-ingest') ? studioWss : null;
  if (!target) return null;
  const w = new FakeWs(toWindow);
  setImmediate(() => target.emit('connection', w, { url, socket: { remoteAddress: '127.0.0.1' }, headers: {} }));
  return w;
}
// Stops everything when the app closes: channels, recording and servers.
function shutdown() {
  stopAll();
  engineIngestStop();
  try { if (ovServer) ovServer.close(); } catch {}
  try { if (studioFf) studioFf.kill('SIGKILL'); } catch {}
  try { vcam.quit(); } catch {}
  try { loginServer && loginServer.close(); } catch {}
}

if (STANDALONE) {
  // for testing without the desktop app: open the dashboard in a browser at http://localhost:3000
  { const s = http.createServer(app); s.listen(DASHBOARD_PORT, '127.0.0.1', () => console.log(`Dashboard (test mode): http://localhost:${DASHBOARD_PORT}`)); }
  process.on('SIGINT', () => {
    stopAll();
    process.exit(0);
  });
}

// used by the desktop app (main.js)
module.exports = { stopAll, shutdown, handle, openPipe,
  // streaming or recording now (the computer is kept awake)
  busy: () => Boolean(obsLive || studioFf || recActive || recorder.state().on), setOpenFolder: (fn) => { openFolderHook = fn; }, setShowFile: (fn) => { showFileHook = fn; }, setTrash: (fn) => { trashHook = fn; },
  // scene collections for the menu bar
  collections: () => ({ current: coll.current, names: collNames() }), onCollections: (fn) => { collHook = fn; },
  // the Studio's scenes as saved, for the OBS engine (rev changes whenever they change)
  studioNow: () => ({ studio, rev: studioRev, assets: ASSET_DIR }),
  // the OBS engine's video comes in here (see engineIngest)
  engineIngest, engineIngestStop, engineIngestTall, engineIngestTallStop, tallWanted, overlayBase,
  // a recording made by the OBS engine: where it goes and what it is called, then "it is saved"
  engineRecName: () => {
    fs.mkdirSync(REC_DIR, { recursive: true });
    const d = new Date(), two = (n) => String(n).padStart(2, '0');
    const base = `Studio ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
    if (gl.title) { upCfg.titles = upCfg.titles || {}; upCfg.titles[base + '.mkv'] = gl.title; saveUp(); }
    return { dir: REC_DIR, base, name: base + '.mkv' };
  },
  engineRecSaved: (name) => { try { recordingSaved(name); } catch {} } };
