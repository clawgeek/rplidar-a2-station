/*!
 * 自动连接路径专项测试 (Node + DOM 桩)
 * 场景:
 *  A. getPorts 返回 CP210x 端口  -> 直接 openPort 成功, 状态"设备就绪"
 *  B. getPorts 返回混合端口(含RPLIDAR) -> 优先选 RPLIDAR 适配器
 *  C. getPorts 返回空            -> 回退 connectDevice(requestPort), 取消时状态"未连接"+提示
 *  D. getPorts 抛错              -> 状态"连接失败"+提示
 *  E. 模拟模式下点击自动连接       -> 先退出模拟再扫描
 *  G. 切换指纹页先停扫描与电机
 *  H. 一键「全部停止」同时停止扫描与电机
 *  I. PWM 档位 / 滑块联动电机状态 + 目标转速 0xA8
 */
'use strict';

const path = require('path');
const PROJ = 'C:/Users/ASUS/WorkBuddy/传感器大全/rplidar-a2-station';

// ---------- 全局浏览器桩 ----------
global.window = global;
global.addEventListener = () => {};
global.requestAnimationFrame = () => 0;          // 不调度绘制循环
global.cancelAnimationFrame = () => {};
global.devicePixelRatio = 1;

// canvas 2d 上下文桩
function makeCtx() {
  const grad = { addColorStop() {} };
  const target = { createLinearGradient: () => grad, measureText: () => ({ width: 10 }) };
  return new Proxy(target, {
    get(t, p) { return p in t ? t[p] : () => {}; },
    set() { return true; },
  });
}

// 通用 DOM 元素桩
class MockEl {
  constructor(id) {
    this.id = id;
    this._listeners = {};
    this.children = [];
    this.style = {};
    this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
    this.disabled = false;
    this.hidden = false;
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.className = '';
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.firstChild = null;
    this.width = 600;
    this.height = 600;
  }
  addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); }
  removeEventListener(t, fn) {
    const a = this._listeners[t] || []; const i = a.indexOf(fn);
    if (i >= 0) a.splice(i, 1);
  }
  fire(t) { (this._listeners[t] || []).forEach((fn) => fn()); }
  click() { this.fire('click'); }
  appendChild(c) { this.children.push(c); this.firstChild = this.children[0]; return c; }
  removeChild(c) {
    const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1);
    this.firstChild = this.children[0]; return c;
  }
  setAttribute() {}
  getBoundingClientRect() { return { width: 600, height: 600 }; }
  getContext() { return makeCtx(); }
}

const registry = new Map();
const fingerprintLink = new MockEl('fingerprintLink');
fingerprintLink.getAttribute = () => 'fingerprint.html';
global.location = { href: 'radar.html' };
global.document = {
  querySelectorAll: () => [fingerprintLink],
  getElementById(id) {
    if (!registry.has(id)) registry.set(id, new MockEl(id));
    return registry.get(id);
  },
  createElement() { return new MockEl('created'); },
  body: new MockEl('body'),
};

// ---------- 串口桩: 按写入命令回送对应响应帧 ----------
function frame(type, payload) {
  const out = new Uint8Array(7 + payload.length);
  out[0] = 0xA5; out[1] = 0x5A;
  out[2] = payload.length; out[3] = 0; out[4] = 0; out[5] = 0; // size_q30 u32 LE, bit30=0
  out[6] = type;
  out.set(payload, 7);
  return out;
}
// 设备信息: model=2, fw=0x0110, hw=1, serial 16B
const devinfo = new Uint8Array(20);
devinfo[0] = 2; devinfo[1] = 0x10; devinfo[2] = 0x01; devinfo[3] = 1;
for (let i = 4; i < 20; i++) devinfo[i] = 0x41;
const health = new Uint8Array([0, 0, 0]);                    // status=0, err=0
const sr = new Uint8Array(4); new DataView(sr.buffer).setUint16(0, 500, true); new DataView(sr.buffer).setUint16(2, 250, true);
const acc = new Uint8Array(4); new DataView(acc.buffer).setUint32(0, 1, true); // motorCtrlSupport

const CMD = { DEVINFO: 0x50, DEVHEALTH: 0x52, SAMPLERATE: 0x59, ACCFLAG: 0xFF };

function makePort(usbVendorId, usbProductId) {
  const responses = {};
  responses[CMD.DEVINFO] = frame(0x04, devinfo);
  responses[CMD.DEVHEALTH] = frame(0x06, health);
  responses[CMD.SAMPLERATE] = frame(0x15, sr);
  responses[CMD.ACCFLAG] = frame(0xFF, acc);
  const port = {
    getInfo: () => ({ usbVendorId, usbProductId }),
    setSignals: async () => {},
    open: async () => {},
    close: async () => {},
    writable: {}, readable: {},
    written: [],   // 记录每次写入的命令字节
    writes: [],    // 记录完整写入帧
  };
  let blockedRead = null;
  let scanActive = false;
  // 生成一个 5 字节测量节点 (传统 SCAN)
  function nodeBytes(start, angleDeg, distMm, quality) {
    const angleQ6 = Math.round(angleDeg * 64);
    const distQ2 = Math.round(distMm * 4);
    const sync = ((quality & 0x3F) << 2) | ((start ? 0 : 1) << 1) | (start ? 1 : 0);
    const ac = (angleQ6 << 1) | 1; // checkbit=1
    return [sync, ac & 0xFF, (ac >> 8) & 0xFF, distQ2 & 0xFF, (distQ2 >> 8) & 0xFF];
  }
  // 收到 SCAN(0x20) 后: 回送描述符一次 + 连续节点流 (每 tick 一帧 720 点)
  function feedScan() {
    const desc = [0xA5, 0x5A, 0x05, 0x00, 0x00, 0x40, 0x81]; // size_q30=5, bit30=loop, type=0x81
    let frameIdx = 0;
    const feedOnce = () => {
      if (!scanActive) return;
      const chunk = frameIdx === 0 ? desc.slice() : [];
      const n = 720;
      for (let i = 0; i < n; i++) {
        const start = i === 0;
        const angle = i * 0.5;
        const dist = 1500 + Math.sin(i / 40) * 800;
        chunk.push(...nodeBytes(start, angle, dist, 60));
      }
      frameIdx++;
      console.log('  [debug] feedOnce frame=' + frameIdx + ' blockedRead=' + (blockedRead ? 'set' : 'null'));
      if (blockedRead) { const r = blockedRead; blockedRead = null; r({ value: new Uint8Array(chunk), done: false }); }
      setTimeout(feedOnce, 30);
    };
    scanActive = true;
    feedOnce();
  }
  port.readable.getReader = () => ({
    read: () => new Promise((res) => { blockedRead = res; }),
    releaseLock: () => {},
    cancel: async () => {},
  });
  port.writable.getWriter = () => ({
    // 延迟一拍(macrotask)回送, 确保 sendWithResponse 已注册 waiter
    write: async (data) => {
      const cmd = data[1];
      port.written.push(cmd);
      port.writes.push(Array.from(data));
      if (cmd === 0x20) { feedScan(); return; }   // SCAN -> 连续流
      const resp = responses[cmd];
      if (resp && blockedRead) {
        const r = blockedRead; blockedRead = null;
        setTimeout(() => r({ value: resp, done: false }), 0);
      }
    },
    releaseLock: () => {},
    abort: async () => {},
  });
  port.stopScanFeed = () => { scanActive = false; };
  return port;
}

// ---------- 加载被测代码 ----------
const Proto = require(path.join(PROJ, 'js/protocol.js'));
const Sim = require(path.join(PROJ, 'js/simulator.js'));
global.RPLidarProto = Proto;
global.RPLidarSim = Sim;
require(path.join(PROJ, 'js/app.js'));

// navigator 是 Node 只读全局 getter -> 用 defineProperty 注入可变桩
const nav = { serial: null };
Object.defineProperty(global, 'navigator', { value: nav, configurable: true, writable: true });
function setSerial(serial) { nav.serial = serial; }

const status = registry.get('statusPill');
const warn = registry.get('wsWarning');
const logs = registry.get('logList');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? '  => ' + extra : '')); }
}
function lastLog() {
  const c = logs.children;
  return c.length ? c[c.length - 1].textContent : '';
}
function resetWarn() { warn.textContent = ''; warn.hidden = true; }
function resetStatus() { status.textContent = ''; }

// 等待异步完成: 轮询直到 statusText 变化或超时
function waitForStatus(expect, timeoutMs) {
  return new Promise((res) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (status.textContent === expect || Date.now() - t0 > timeoutMs) { clearInterval(iv); res(status.textContent); }
    }, 8);
  });
}

async function run() {
  const btnAuto = registry.get('btnAutoConnect');

  // 场景 A: getPorts 返回 CP210x -> 直接 openPort
  console.log('场景 A: getPorts 返回 CP210x 端口');
  resetWarn(); resetStatus();
  const cp210x = makePort(0x10C4, 0xEA60);
  setSerial({ getPorts: async () => [cp210x], requestPort: async () => { throw new Error('should not call'); } });
  btnAuto.fire('click');
  await waitForStatus('设备就绪', 3000);
  check('状态=设备就绪', status.textContent === '设备就绪', 'got=' + status.textContent);
  check('发送 SET_MOTOR_PWM(0xF0) 启动电机', cp210x.written.includes(0xF0), 'written=' + cp210x.written.map((x) => '0x' + x.toString(16)).join(','));
  const f0 = cp210x.writes.find((w) => w[1] === 0xF0);
  check('0xF0 请求字节 = A5 F0 02 C4 02 91', JSON.stringify(f0) === JSON.stringify([0xA5, 0xF0, 0x02, 0xC4, 0x02, 0x91]), 'got=' + JSON.stringify(f0));
  check('日志含"自动选择"', /自动选择/.test(logs.children.map((c) => c.textContent).join('\n')));
  check('日志含"RPLIDAR 适配器"', /RPLIDAR 适配器/.test(logs.children.map((c) => c.textContent).join('\n')));
  check('提示横幅已清空', warn.hidden === true && warn.textContent === '', 'hidden=' + warn.hidden + ' text=' + warn.textContent);

  // 场景 B: 混合端口 -> 优先 RPLIDAR (CP210x)
  console.log('场景 B: 混合端口优先 RPLIDAR');
  const generic = makePort(0x1234, 0x5678);
  const cp210x2 = makePort(0x10C4, 0xEA60);
  setSerial({ getPorts: async () => [generic, cp210x2], requestPort: async () => { throw new Error('should not call'); } });
  btnAuto.fire('click');
  await waitForStatus('设备就绪', 3000);
  check('状态=设备就绪', status.textContent === '设备就绪', 'got=' + status.textContent);
  const joined = logs.children.map((c) => c.textContent).join('\n');
  check('选中 CP210x', /VID=0x10c4, PID=0xea60/i.test(joined), 'logs:\n' + joined);

  // 场景 C: getPorts 返回空 -> 回退 requestPort 且被取消 -> 状态"未连接"+提示
  console.log('场景 C: getPorts 空 -> 回退选择框(取消)');
  resetWarn(); resetStatus();
  setSerial({
    getPorts: async () => [],
    requestPort: async () => { const e = new Error('No port selected by the user.'); throw e; },
  });
  btnAuto.fire('click');
  await waitForStatus('未连接', 3000);
  check('状态=未连接', status.textContent === '未连接', 'got=' + status.textContent);
  check('提示横幅显示', warn.hidden === false && warn.textContent.length > 0, 'hidden=' + warn.hidden + ' text=' + warn.textContent);
  check('日志提示回退', /回退到端口选择框/.test(logs.children.map((c) => c.textContent).join('\n')));

  // 场景 D: getPorts 抛错 -> 状态"连接失败"+提示
  console.log('场景 D: getPorts 抛错');
  resetWarn(); resetStatus();
  setSerial({ getPorts: async () => { throw new Error('Access denied'); } });
  btnAuto.fire('click');
  await waitForStatus('连接失败', 3000);
  check('状态=连接失败', status.textContent === '连接失败', 'got=' + status.textContent);
  check('提示含"自动连接失败"', /自动连接失败/.test(warn.textContent), 'text=' + warn.textContent);

  // 场景 E: 模拟模式下点击自动连接 -> 先退出模拟
  console.log('场景 E: 模拟模式下点击自动连接');
  resetWarn(); resetStatus();
  const btnSim = registry.get('btnSim');
  const cp210x3 = makePort(0x10C4, 0xEA60);
  setSerial({ getPorts: async () => [cp210x3], requestPort: async () => { throw new Error('should not call'); } });
  btnSim.fire('click'); // 进入模拟
  await new Promise((r) => setTimeout(r, 150));
  const badgeBefore = registry.get('sourceBadge').textContent;
  btnAuto.fire('click');
  await waitForStatus('设备就绪', 3000);
  const badgeAfter = registry.get('sourceBadge').textContent;
  check('先进入模拟', badgeBefore === '模拟演示', 'before=' + badgeBefore);
  check('模拟已退出并连接设备', badgeAfter === '真实设备', 'after=' + badgeAfter);
  check('状态=设备就绪', status.textContent === '设备就绪', 'got=' + status.textContent);

  // 场景 F: 连接后点开始扫描 -> 扫描数据应流到界面渲染回调 (验证 onScanFrame 绑定修复)
  console.log('场景 F: 扫描数据流到界面 (onScanFrame 绑定)');
  resetWarn(); resetStatus();
  const cp210x4 = makePort(0x10C4, 0xEA60);
  setSerial({ getPorts: async () => [cp210x4], requestPort: async () => { throw new Error('should not call'); } });
  btnAuto.fire('click');
  await waitForStatus('设备就绪', 3000);
  check('F: 连接就绪', status.textContent === '设备就绪', 'got=' + status.textContent);
  // 清空日志, 再点扫描
  logs.children.length = 0;
  registry.get('btnScan').fire('click');
  await new Promise((r) => setTimeout(r, 400)); // 等 2+ 帧
  cp210x4.stopScanFeed();
  const scanJoined = logs.children.map((c) => c.textContent).join('\n');
  check('F: 收到首帧扫描日志', /收到首帧扫描/.test(scanJoined), 'logs:\n' + scanJoined);
  check('F: 有效点数>0', /有效 \d+/.test(scanJoined) && !/有效 0/.test(scanJoined), 'logs:\n' + scanJoined);

  console.log('场景 G: 切换指纹页先停扫描与电机');
  let prevented = false;
  const before = cp210x4.writes.length;
  await fingerprintLink._listeners.click[0]({ preventDefault() { prevented = true; } });
  const stoppedWrites = cp210x4.writes.slice(before);
  check('G: 导航阻止默认立即跳转', prevented);
  check('G: 发送 STOP', stoppedWrites.some((w) => w[1] === 0x25));
  check('G: 发送电机 PWM=0', stoppedWrites.some((w) => w[1] === 0xF0 && w[3] === 0 && w[4] === 0));
  check('G: 停止后才跳到指纹页', global.location.href === 'fingerprint.html' && status.textContent === '未连接');

  // 场景 H: 一键「全部停止」同时停止扫描与电机
  console.log('场景 H: 全部停止同时停止扫描与电机');
  global.location.href = 'radar.html';  // 回到雷达页
  resetWarn(); resetStatus();
  const cp210x5 = makePort(0x10C4, 0xEA60);
  setSerial({ getPorts: async () => [cp210x5], requestPort: async () => { throw new Error('should not call'); } });
  btnAuto.fire('click');
  await waitForStatus('设备就绪', 3000);
  check('H: 连接就绪', status.textContent === '设备就绪', 'got=' + status.textContent);
  registry.get('btnScan').fire('click');            // 开始扫描
  await new Promise((r) => setTimeout(r, 200));
  cp210x5.stopScanFeed();
  const beforeStop = cp210x5.writes.length;
  registry.get('btnStopAll').fire('click');          // 一键全部停止
  await new Promise((r) => setTimeout(r, 200));
  const stopped = cp210x5.writes.slice(beforeStop);
  check('H: 发送 STOP', stopped.some((w) => w[1] === 0x25), 'writes=' + stopped.map((w) => '0x' + w[1].toString(16)).join(','));
  check('H: 发送电机 PWM=0', stopped.some((w) => w[1] === 0xF0 && w[3] === 0 && w[4] === 0), 'writes=' + JSON.stringify(stopped));
  check('H: 状态回到设备就绪', status.textContent === '设备就绪', 'got=' + status.textContent);
  check('H: 扫描按钮复位为"开始扫描"', registry.get('btnScan').textContent === '开始扫描', 'got=' + registry.get('btnScan').textContent);
  check('H: 电机按钮复位为"启动电机"', registry.get('btnMotor').textContent === '启动电机', 'got=' + registry.get('btnMotor').textContent);
  check('H: 电机状态显示已停止', /电机已停止/.test(registry.get('motorState').textContent), 'got=' + registry.get('motorState').textContent);

  // 场景 I: PWM 档位 / 滑块联动电机状态 + 目标转速 0xA8
  console.log('场景 I: PWM 档位与滑块联动电机状态, 目标转速');
  global.location.href = 'radar.html';
  resetWarn(); resetStatus();
  const cp210x6 = makePort(0x10C4, 0xEA60);
  setSerial({ getPorts: async () => [cp210x6], requestPort: async () => { throw new Error('should not call'); } });
  btnAuto.fire('click');
  await waitForStatus('设备就绪', 3000);
  check('I: 连接就绪', status.textContent === '设备就绪', 'got=' + status.textContent);

  let n = cp210x6.writes.length;
  registry.get('pwmMid').fire('click');               // 中速 = 0x02C4
  await new Promise((r) => setTimeout(r, 60));
  let w = cp210x6.writes.slice(n).find((x) => x[1] === 0xF0);
  check('I: 中速发送 PWM=708(0x02C4)', !!w && w[3] === 0xC4 && w[4] === 0x02, 'got=' + JSON.stringify(w));
  check('I: 中速后电机运行(按钮=停止电机)', registry.get('btnMotor').textContent === '停止电机', 'got=' + registry.get('btnMotor').textContent);

  n = cp210x6.writes.length;
  registry.get('pwmStop').fire('click');               // 停止 = 0
  await new Promise((r) => setTimeout(r, 60));
  w = cp210x6.writes.slice(n).find((x) => x[1] === 0xF0);
  check('I: 停止档发送 PWM=0', !!w && w[3] === 0 && w[4] === 0, 'got=' + JSON.stringify(w));
  check('I: 停止后电机停止(按钮=启动电机)', registry.get('btnMotor').textContent === '启动电机', 'got=' + registry.get('btnMotor').textContent);
  check('I: 停止后电机状态显示已停止', /电机已停止/.test(registry.get('motorState').textContent), 'got=' + registry.get('motorState').textContent);

  // 滑块拖到 0 也视为停止, 拖离 0 视为启动
  n = cp210x6.writes.length;
  const pwmRange = registry.get('pwmRange');
  pwmRange.value = '0'; pwmRange.fire('change');
  await new Promise((r) => setTimeout(r, 60));
  w = cp210x6.writes.slice(n).find((x) => x[1] === 0xF0);
  check('I: 滑块拖到0发送PWM=0并停止', !!w && w[3] === 0 && w[4] === 0 && registry.get('btnMotor').textContent === '启动电机', 'got=' + JSON.stringify(w) + ' btn=' + registry.get('btnMotor').textContent);
  n = cp210x6.writes.length;
  pwmRange.value = '708'; pwmRange.fire('change');
  await new Promise((r) => setTimeout(r, 60));
  w = cp210x6.writes.slice(n).find((x) => x[1] === 0xF0);
  check('I: 滑块拖离0发送PWM=708并启动', !!w && w[3] === 0xC4 && w[4] === 0x02 && registry.get('btnMotor').textContent === '停止电机', 'got=' + JSON.stringify(w) + ' btn=' + registry.get('btnMotor').textContent);

  // 目标转速 0xA8 (600 rpm = 0x0258)
  n = cp210x6.writes.length;
  registry.get('rpmInput').value = '600';
  registry.get('btnSetRpm').fire('click');
  await new Promise((r) => setTimeout(r, 60));
  w = cp210x6.writes.slice(n).find((x) => x[1] === 0xA8);
  check('I: 目标转速发送0xA8=600rpm', !!w && w[3] === 0x58 && w[4] === 0x02, 'got=' + JSON.stringify(w));
  check('I: 转速设置后电机状态含rpm', /rpm/.test(registry.get('motorState').textContent), 'got=' + registry.get('motorState').textContent);

  console.log('\n===== 结果: ' + pass + ' PASS / ' + fail + ' FAIL =====');
  process.exit(fail ? 1 : 0);
}

run().catch((e) => { console.error('测试异常:', e); process.exit(2); });
