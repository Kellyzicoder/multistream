// The Portrait layout in the OBS engine (engine.js + engine-scenes.js), run against a stand-in for obs-studio-node
// that records what the app asks of it (the real engine only runs on Windows and Mac).
// Checks: no change at all without a tall picture; with one, every source gets a second item in the tall picture at
// its Portrait place (graphics cut out of their page); stopping removes those items before the tall picture goes.
const Module = require('module'); const path = require('path');
const log = [];
let nItem = 0, nVid = 0;
class Video { constructor() { this.id = ++nVid; this.items = 0; this.video = {}; } destroy() { if (this.items) throw new Error('items still assigned'); log.push('destroy video ' + this.id); } }
class Item { constructor(src, scene) { this.n = ++nItem; this.src = src; this.scene = scene; this._v = null; this.position = {}; this.bounds = {}; this.crop = {}; this.visible = true; }
  get video() { return this._v; } set video(v) { if (this._v) this._v.items--; this._v = v; v.items++; }
  deferUpdateBegin() {} deferUpdateEnd() {} remove() { if (this._v) this._v.items--; this.scene.items = this.scene.items.filter((x) => x !== this); } }
class Scene { constructor(name) { this.name = name; this.items = []; } add(src) { const it = new Item(src, this); this.items.push(it); return it; } release() {} }
const mkInput = (type, name, st) => ({ type, name, settings: st, width: 1920, height: 1080, properties: { get: () => null }, update() {}, release() {} });
const streams = []; const allScenes = [];
const osn = {
  NodeObs: { IPC: { host: () => 0, disconnect() {} }, SetWorkingDirectory() {}, OBS_API_initAPI: () => 0, InitShutdownSequence() {}, OBS_service_removeCallback() {} },
  VideoFactory: { create: () => new Video() }, AudioFactory: {},
  InputFactory: { types: () => ['color_source_v3', 'browser_source', 'image_source', 'dshow_input'], create: mkInput },
  SceneFactory: { create: (n) => { const x = new Scene(n); allScenes.push(x); return x; } },
  TransitionFactory: { create: (t, n) => ({ name: n, set() {}, start() {}, release() {} }) },
  Global: { setOutputSource() {} },
  VideoEncoderFactory: { types: () => ['obs_x264'], create: (id, n) => ({ id, n, release() { log.push('release ' + n); } }) },
  AdvancedStreamingFactory: { create: () => { const s = { start() { log.push('start stream ' + (s.video && s.video.id)); }, stop() {} }; streams.push(s); return s; }, destroy() {} },
  ServiceFactory: { create: (t, n, st) => ({ n, st }) }, DelayFactory: { create: () => ({}) }, ReconnectFactory: { create: () => ({}) }, NetworkFactory: { create: () => ({}) },
  AudioTrackFactory: { create: () => ({}), setAtIndex() {}, getAtIndex: () => ({}) },
};
const orig = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === 'electron') return { app: { isPackaged: false, getPath: () => '/tmp', getVersion: () => '1' } };
  if (/obs-studio-node$/.test(req)) return osn;
  return orig.apply(this, arguments);
};
const engine = require(path.resolve('engine.js'));
const assert = require('assert');
assert.ok(engine.start(), 'engine starts');
const scenes = [{ name: 'Camera', layers: [
  { id: 'bg', type: 'color', color: '#202040', x: 0, y: 0, w: 1920, h: 1080, visible: true },
  { id: 'logo', type: 'image', path: '/x.png', x: 1660, y: 40, w: 200, h: 100, visible: true },
  { id: 'name', type: 'lower', x: 100, y: 820, w: 1720, h: 180, lb: [100, 820, 1720, 180], tb: [40, 1500, 1000, 105], visible: true },
] }];
engine.sync({ w: 1920, h: 1080, scenes, audio: [], current: 'Camera', trans: { type: 'cut', ms: 0 }, ov: 'http://127.0.0.1:1/ov' });
const sc = () => require(path.resolve('engine-scenes.js'));
// 1. no tall: one item per source, none assigned to a picture (exactly as before)
let r = engine.startStream({ server: 'rtmp://a', key: 'k', w: 1920, h: 1080, fps: 30, kbps: 6000 });
assert.ok(r.ok && !r.tall, 'plain stream');
const cam0 = allScenes.find((x) => /Camera/.test(x.name));
assert.strictEqual(cam0.items.length, 3, 'one item per source'); assert.ok(cam0.items.every((i) => !i.video), 'not assigned (as before)');
engine.stopStream(); log.length = 0;
// 2. with tall
r = engine.startStream({ server: 'rtmp://a', key: 'k', w: 1920, h: 1080, fps: 30, kbps: 6000 }, { server: 'rtmp://t', key: 't', w: 720, h: 1280, kbps: 4000 });
assert.ok(r.ok && r.tall, 'tall stream started');
const tallStream = streams[streams.length - 1];
assert.strictEqual(tallStream.video.video.baseWidth, 1080); assert.strictEqual(tallStream.video.video.outputHeight, 1280);
const camScene = allScenes.find((x) => /Camera/.test(x.name));
assert.strictEqual(camScene.items.filter((i) => i.video && i.video.id === 2).length, 3, 'three tall items');
assert.strictEqual(camScene.items.filter((i) => !i.video).length, 0, 'no item drawn in both');
const t = (type) => camScene.items.find((i) => i.video.id === 2 && i.src.type === type);
assert.deepStrictEqual(t('color_source_v3').bounds, { x: 1080, y: 1920 }, 'a full-picture source fills the tall picture');
assert.strictEqual(Math.round(t('image_source').bounds.x / t('image_source').bounds.y * 100), 200, 'a smaller one keeps its shape');
assert.deepStrictEqual(t('browser_source').crop, { left: 100, top: 820, right: 100, bottom: 80 }, 'a graphic is cut out of its page');
assert.deepStrictEqual(t('browser_source').bounds, { x: 1000, y: 105 }, 'and put at its Portrait place');
// 3. stop: tall picture destroyed after its items went
engine.stopStream();
assert.ok(log.some((x) => x.startsWith('destroy video')), 'tall picture destroyed');
assert.strictEqual(camScene.items.length, 3, 'only the wide items are left');
engine.stop(); console.log('ok - engine: the Portrait layout is drawn and sent as a second, tall picture');
