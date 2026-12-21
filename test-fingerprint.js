'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const Fp = require('./js/fingerprint.js');
const html = fs.readFileSync(path.join(__dirname, 'fingerprint.html'), 'utf8');
const source = fs.readFileSync(path.join(__dirname, 'js/fingerprint-view.js'), 'utf8');
const registry = new Map(), timers = new Map(), events = new Map();
let nextId = 1, requests = 0, stopped = 0, drawCalls = 0;
class Element {
  constructor(id) {
    this.id = id; this.width = 64; this.height = 64; this.value = id === 'fpAngle' ? '20' : id === 'fpTilt' ? '-35' : '';
    this.disabled = false; this.children = []; this.textContent = ''; this.hidden = false; this.listeners = {};
    this.readyState = 2; this.videoWidth = 128; this.videoHeight = 96;
  }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  appendChild(el) { this.children.push(el); }
  removeChild(el) { this.children.splice(this.children.indexOf(el), 1); }
  get firstChild() { return this.children[0]; }
  set innerHTML(value) { this.children = []; }
  getBoundingClientRect() { return { width: 640, height: 340, left: 0, top: 0 }; }
  play() { return Promise.resolve(); }
  getContext() {
    const canvas = this;
    return {
      drawImage() { drawCalls++; }, clearRect() {}, setTransform() {}, fillRect() {}, fillText() {}, strokeRect() {}, putImageData() {},
      createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; },
      getImageData() {
        const data = new Uint8ClampedArray(canvas.width * canvas.height * 4);
        for (let i = 0; i < data.length; i += 4) { data[i] = data[i + 1] = data[i + 2] = 128; data[i + 3] = 255; }
        return { data };
      }
    };
  }
}
for (const match of html.matchAll(/id="([^"]+)"/g)) { assert.ok(!registry.has(match[1]), 'Duplicate ID'); registry.set(match[1], new Element(match[1])); }
function makeStream() {
  const track = { stop() { stopped++; }, addEventListener() {} };
  return { getTracks: () => [track], getVideoTracks: () => [track] };
}
let getMedia = async () => makeStream();
const sandbox = {
  Worker: class {
    constructor() { this.terminated = false; }
    terminate() { this.terminated = true; }
    postMessage(job) {
      Promise.resolve().then(() => {
        if (this.terminated) return;
        try { this.onmessage({ data: { result: Fp[job.method](...job.args) } }); }
        catch (error) { this.onmessage({ data: { error: error.message } }); }
      });
    }
  },
  Fingerprint: Fp, Float32Array, Uint8Array, Uint8ClampedArray, console, performance,
  document: { getElementById: (id) => registry.get(id) || null, createElement: (name) => new Element(name) },
  navigator: { mediaDevices: { getUserMedia: (...args) => { requests++; return getMedia(...args); } } },
  setTimeout: (fn) => { const id = nextId++; timers.set(id, fn); return id; },
  clearTimeout: (id) => timers.delete(id),
  requestAnimationFrame: () => nextId++, cancelAnimationFrame() {},
  addEventListener: (name, fn) => events.set(name, fn), devicePixelRatio: 2,
  createImageBitmap: async () => ({ width: 100, height: 140, close() {} })
};
sandbox.window = sandbox;
vm.createContext(sandbox); vm.runInContext(source, sandbox);
const view = sandbox.FpView, $ = (id) => registry.get(id);
let passed = 0;
function check(name, fn) { fn(); passed++; console.log('[通过] ' + name); }
function tick() { const first = timers.entries().next().value; assert.ok(first, '须有待执行任务'); timers.delete(first[0]); first[1](); }
async function flush() { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }
async function run() {
  check('初始不请求相机、不生成点云', () => { assert.equal(requests, 0); assert.equal(view.state.points.length, 0); assert.equal($('btnFpScan').disabled, true); });
  check('真实页面ID与JS引用逐一匹配', () => { for (const match of source.matchAll(/\$\('([^']+)'\)/g)) assert.ok(registry.has(match[1]), match[1]); });
  view.scan();
  check('未准备不能开始采集', () => assert.equal(timers.size, 0));
  await view.prepare();
  check('点击准备才请求相机且启用采集', () => { assert.equal(requests, 1); assert.ok(view.state.stream); assert.equal($('btnFpScan').disabled, false); });
  view.scan();
  check('采集有倒计时且期间禁用重复任务', () => { assert.ok(view.state.busy); assert.match($('fpImaging').textContent, /倒计时/); assert.equal($('btnFpSelfTest').disabled, true); });
  view.stop();
  check('停止立即关闭相机并取消倒计时', () => { assert.equal(stopped, 1); assert.equal(timers.size, 0); assert.equal(view.state.stream, null); assert.equal(view.state.frame, null); });
  let resolve;
  getMedia = () => new Promise((r) => { resolve = r; });
  const pending = view.prepare(); view.stop(); resolve(makeStream()); await pending;
  check('授权延迟返回也不会重启已停止会话', () => { assert.equal(stopped, 2); assert.equal(view.state.stream, null); });
  getMedia = async () => { throw new Error('NotAllowedError'); };
  await view.prepare();
  check('权限拒绝后恢复准备按钮并给出错误', () => { assert.equal($('btnFpPrepare').disabled, false); assert.match($('fpLogList').children.at(-1).textContent, /NotAllowedError/); });
  getMedia = async () => makeStream(); await view.prepare(); view.scan(); tick(); tick(); tick();
  check('倒计时结束冻结实际输入并关闭相机', () => { assert.ok(view.state.frame); assert.equal(view.state.stream, null); assert.equal(stopped, 3); assert.ok(drawCalls > 0); });
  tick(); await flush();
  check('冻结帧走真实增强，纯色提示纹理不足且无3D', () => { assert.match($('fpQuality').textContent, /低纹理/); assert.equal(view.state.points.length, 0); assert.match($('fpRange').textContent, /无深度/); });
  view.state.roi = { x: 1, y: 1, size: 0.8 };
  check('ROI不越界', () => { const r = view.roiRect(100, 50); assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.width <= 100 && r.y + r.height <= 50); });
  await view.loadImage({ size: 100, type: 'image/png' });
  check('导入照片保留真实输入且待手动选区', () => { assert.ok(view.state.frame); assert.equal($('fpSource').textContent, '本地照片'); assert.equal(timers.size, 0); });
  view.enhance(); view.reset();
  check('清空取消待处理增强并移除图像', () => { assert.equal(timers.size, 0); assert.equal(view.state.frame, null); assert.equal($('fpEmpty').hidden, false); });
  await view.loadImage({ size: 100, type: 'text/plain' });
  check('非图像导入拒绝而非用合成图替代', () => { assert.equal(view.state.frame, null); assert.match($('fpLogList').children.at(-1).textContent, /仅支持/); });
  check('无标定声明和超大数据被拒绝', () => { assert.throws(() => view.validateStereo({}), /须声明/); assert.throws(() => view.validateStereo({ linear: true, registered: true, equalIrradiance: true, width: 129, height: 2 }), /2..128/); });
  view.selfTest(); tick(); await flush();
  check('合成自检运行完整重建并显式标为非人手', () => { assert.equal(view.state.points.length, 4096); assert.match($('fp3dLabel').textContent, /非人手/); assert.equal(view.state.stereo.units, 'relative'); assert.ok(view.state.stereo.heightMap.some((v) => v > 1)); });
  const oldSource = $('fpSource').textContent;
  const data = { width: 2, height: 2, linear: true, registered: true, equalIrradiance: true, lights: [[0.6,0,0.8],[-0.6,0,0.8],[0,0.6,0.8]], images: [[0.4,0.4,0.4,0.4],[0.4,0.4,0.4,0.4],[0.4,0.4,0.4,0.4]] };
  await view.loadStereo({ size: 100, text: async () => JSON.stringify(data) }); tick(); await flush();
  check('本地标定JSON真正进入法线与高度求解', () => { assert.equal(view.state.points.length, 4); assert.match($('fp3dLabel').textContent, /非毫米/); assert.notEqual($('fpSource').textContent, oldSource); });
  data.lights = [[0,0,1],[0,0,1],[0,0,1]]; view.reconstruct(data, false); tick(); await flush();
  check('秩不足导入失败且清除过期3D结果', () => { assert.equal(view.state.points.length, 0); assert.match($('fpLogList').children.at(-1).textContent, /秩不足/); });
  view.selfTest(); view.stop();
  check('停止可以取消尚未开始的3D计算', () => { assert.equal(timers.size, 0); assert.equal(view.state.points.length, 0); });
  view.selfTest(); tick(); const runningWorker = view.state.worker; view.stop(); await flush();
  check('计算已开始时停止会终止Worker且不写入结果', () => { assert.ok(runningWorker.terminated); assert.equal(view.state.points.length, 0); assert.equal(view.state.worker, null); });
  await view.prepare(); events.get('pagehide')();
  check('离开页面关闭采集设备', () => assert.equal(view.state.stream, null));
  check('页面不再宣称硬件40毫米或指纹匹配分数', () => { assert.ok(!/40 mm|id="fpStMatch"|class="fp-hand"/.test(html)); assert.ok(!/generateFingerprint|detectMinutiae|fetch\(|localStorage/.test(source)); });
  check('研究依据和双入口存在且保持独立页面', () => { assert.match(html, /10\.1109\/34\.709565/); assert.match(html, /3571600\.3571618/); assert.match(html, /href="radar.html"/); assert.match(html, /id="fpStereoFile"/); });
  check('雷达导航先停扫描与电机再跳转', () => { const app = fs.readFileSync(path.join(__dirname, 'js/app.js'), 'utf8'); assert.match(app, /event.preventDefault\(\)/); assert.match(app, /await state.device.stopScan\(\);\s+await state.device.motorStop\(\);\s+await disconnect\(\);/); });
  console.log('\n真实采集视图测试：' + passed + ' 项通过（模拟浏览器，不等于真机相机验收）');
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
