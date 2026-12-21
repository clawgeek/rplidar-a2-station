/*!
 * RPLIDAR A2 传感器操作界面 - 主应用逻辑
 * --------------------------------------
 * 职责: 界面接线 / Canvas 雷达可视化 / 实时统计 / 数据导出 / 协议日志
 * 数据源: 真实设备(RPLidar, Web Serial) 或 模拟器(RPLidarSimulator)
 */

(function () {
  'use strict';

  const Proto = window.RPLidarProto;
  const Sim = window.RPLidarSim;

  // ---- DOM 引用 ----------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const el = {
    statusPill: $('statusPill'), sourceBadge: $('sourceBadge'), clock: $('clock'),
    btnConnect: $('btnConnect'), btnAutoConnect: $('btnAutoConnect'), btnDisconnect: $('btnDisconnect'), btnSim: $('btnSim'),
    baudRate: $('baudRate'),
    devCard: $('devCard'), devModel: $('devModel'), devFirmware: $('devFirmware'),
    devHardware: $('devHardware'), devSerial: $('devSerial'),
    healthStatus: $('healthStatus'), healthCode: $('healthCode'),
    btnMotor: $('btnMotor'), btnScan: $('btnScan'), btnStopAll: $('btnStopAll'), motorState: $('motorState'),
    pwmRange: $('pwmRange'), pwmVal: $('pwmVal'), pwmWrap: $('pwmWrap'),
    pwmStop: $('pwmStop'), pwmLow: $('pwmLow'), pwmMid: $('pwmMid'), pwmHigh: $('pwmHigh'), pwmDefault: $('pwmDefault'),
    rpmInput: $('rpmInput'), btnSetRpm: $('btnSetRpm'), motorNote: $('motorNote'),
    rangeSelect: $('rangeSelect'),
    radar: $('radar'),
    stPoints: $('stPoints'), stHz: $('stHz'), stRpm: $('stRpm'),
    stMin: $('stMin'), stMax: $('stMax'), stAvg: $('stAvg'), stQuality: $('stQuality'),
    stFps: $('stFps'), stFrames: $('stFrames'),
    roAngle: $('roAngle'), roDist: $('roDist'), roQuality: $('roQuality'), roBeam: $('roBeam'),
    btnExportJson: $('btnExportJson'), btnExportCsv: $('btnExportCsv'),
    logList: $('logList'), btnClearLog: $('btnClearLog'), statusText: $('statusText'),
    wsWarning: $('wsWarning'),
  };

  // ---- 全局状态 ----------------------------------------------------------
  const state = {
    source: 'none',        // none | device | sim
    connected: false,
    scanning: false,
    motorOn: false,
    motorPwm: 0xFFFF,      // 当前附件板 PWM 值 (0=停止, 0xFFFF=默认速度)
    maxRange: 16000,       // mm 显示量程
    frames: [],            // 最近帧的环形缓冲
    latestFrame: null,
    lastBeamAngle: null,
    simBeam: 0,
    fps: 0,
    hz: 0,
    device: null,
    simulator: null,
    exportCounter: 0,
  };

  const MAX_FRAMES = 4;    // 尾迹帧数

  // ---- 颜色映射 (类 turbo 感知均匀渐变, 深色背景上高级感) -----------------
  const CMAP = [
    [0.00, [0.08, 0.05, 0.18]],
    [0.12, [0.35, 0.06, 0.45]],
    [0.28, [0.68, 0.10, 0.38]],
    [0.44, [0.90, 0.33, 0.12]],
    [0.60, [0.99, 0.65, 0.08]],
    [0.74, [0.68, 0.84, 0.15]],
    [0.88, [0.22, 0.83, 0.58]],
    [1.00, [0.16, 0.55, 0.92]],
  ];
  function colormap(t) {
    t = Math.max(0, Math.min(1, t));
    for (let i = 1; i < CMAP.length; i++) {
      if (t <= CMAP[i][0]) {
        const [t0, c0] = CMAP[i - 1], [t1, c1] = CMAP[i];
        const k = (t - t0) / (t1 - t0 || 1);
        return [
          c0[0] + (c1[0] - c0[0]) * k,
          c0[1] + (c1[1] - c0[1]) * k,
          c0[2] + (c1[2] - c0[2]) * k,
        ];
      }
    }
    return CMAP[CMAP.length - 1][1];
  }

  // ---- 雷达渲染器 --------------------------------------------------------
  const Radar = (function () {
    const canvas = el.radar;
    const ctx = canvas.getContext('2d');
    let w = 0, h = 0, cx = 0, cy = 0, R = 0, dpr = 1;
    let sweep = 0; // 扫描线角度(动画)

    function resize() {
      dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      w = rect.width; h = rect.height;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      cx = w / 2; cy = h / 2;
      R = Math.min(w, h) / 2 - 34;
    }

    // 显示量程的刻度环
    function ringDefs() {
      const max = state.maxRange;
      const rings = [];
      if (max >= 20000) rings.push([2000, '2m'], [4000, '4m'], [8000, '8m'], [16000, '16m'], [20000, '20m']);
      else if (max >= 16000) rings.push([2000, '2m'], [4000, '4m'], [8000, '8m'], [12000, '12m'], [16000, '16m']);
      else if (max >= 12000) rings.push([2000, '2m'], [4000, '4m'], [8000, '8m'], [12000, '12m']);
      else if (max >= 8000) rings.push([2000, '2m'], [4000, '4m'], [8000, '8m']);
      else rings.push([1000, '1m'], [2000, '2m'], [4000, '4m']);
      return rings;
    }

    function drawGrid() {
      ctx.save();
      // 外圈
      ctx.strokeStyle = 'rgba(120,160,255,0.28)';
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();

      // 刻度环
      ctx.lineWidth = 1;
      for (const [mm, label] of ringDefs()) {
        const r = (mm / state.maxRange) * R;
        ctx.strokeStyle = 'rgba(120,160,255,0.12)';
        ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
        ctx.fillStyle = 'rgba(150,175,255,0.5)';
        ctx.font = '10px "Segoe UI", system-ui, sans-serif';
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(label, cx + r * 0.7071 + 4, cy - r * 0.7071);
      }

      // 十字线
      ctx.strokeStyle = 'rgba(120,160,255,0.10)';
      ctx.beginPath();
      ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy);
      ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R);
      ctx.stroke();

      // 角度刻度(每30°) + 标注(每90°)
      for (let a = 0; a < 360; a += 30) {
        const rad = a * Math.PI / 180;
        const x1 = cx + Math.cos(rad) * (R - 6);
        const y1 = cy - Math.sin(rad) * (R - 6);
        const x2 = cx + Math.cos(rad) * R;
        const y2 = cy - Math.sin(rad) * R;
        ctx.strokeStyle = 'rgba(120,160,255,0.22)';
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();

        if (a % 90 === 0) {
          const x3 = cx + Math.cos(rad) * (R + 14);
          const y3 = cy - Math.sin(rad) * (R + 14);
          ctx.fillStyle = 'rgba(180,200,255,0.7)';
          ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(a + '\u00B0', x3, y3);
        }
      }

      // 中心传感器
      ctx.fillStyle = 'rgba(140,170,255,0.9)';
      ctx.beginPath(); ctx.arc(cx, cy, 3.2, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(140,170,255,0.45)';
      ctx.beginPath(); ctx.arc(cx, cy, 10, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }

    function drawPoints(frame, alphaScale) {
      const max = state.maxRange;
      for (let i = 0; i < frame.length; i++) {
        const p = frame[i];
        if (!p.valid && p.quality === 0 && p.distance === 0) continue;
        const t = p.distance / max;
        const r = (p.distance / max) * R;
        if (r <= 0.5) continue;
        const rad = p.angle * Math.PI / 180;
        const x = cx + Math.cos(rad) * r;
        const y = cy - Math.sin(rad) * r;
        let [cr, cg, cb] = colormap(t);
        let alpha = alphaScale;
        if (p.quality > 0) alpha *= (0.35 + 0.65 * (p.quality / 63));
        else alpha *= 0.10;
        ctx.fillStyle = 'rgba(' + Math.round(cr * 255) + ',' + Math.round(cg * 255) + ',' + Math.round(cb * 255) + ',' + alpha + ')';
        const sz = 1.9;
        ctx.fillRect(x - sz / 2, y - sz / 2, sz, sz);
      }
    }

    function drawSweep() {
      const rad = sweep * Math.PI / 180;
      const grad = ctx.createLinearGradient(cx, cy, cx + Math.cos(rad) * R, cy - Math.sin(rad) * R);
      grad.addColorStop(0, 'rgba(90,220,255,0.55)');
      grad.addColorStop(1, 'rgba(90,220,255,0.0)');
      ctx.strokeStyle = grad;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(rad) * R, cy - Math.sin(rad) * R);
      ctx.stroke();
      // 光束扇形拖影
      ctx.fillStyle = 'rgba(90,220,255,0.05)';
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, R, rad - 0.06, rad);
      ctx.closePath(); ctx.fill();
    }

    function draw(timestamp) {
      if (!w) resize();
      ctx.clearRect(0, 0, w, h);
      drawGrid();

      // 尾迹(旧帧在前)
      const n = state.frames.length;
      const alphas = [0.05, 0.10, 0.16, 0.30];
      for (let i = 0; i < n - 1; i++) {
        const idx = n - 2 - i;
        drawPoints(state.frames[idx], alphas[i] || 0.05);
      }
      if (state.latestFrame) drawPoints(state.latestFrame, 0.85);

      // 扫描线: 有数据时跟踪最新角度, 否则缓速空转
      if (state.lastBeamAngle != null) {
        // 快速逼近真实光束角
        let diff = ((state.lastBeamAngle - sweep + 540) % 360) - 180;
        sweep += diff * 0.35;
      } else {
        sweep = (sweep + 0.7) % 360;
      }
      drawSweep();

      requestAnimationFrame(draw);
    }

    function init() {
      resize();
      window.addEventListener('resize', resize);
      requestAnimationFrame(draw);
    }
    return { init, resize };
  })();

  // ---- 统计与读数 --------------------------------------------------------
  function computeStats() {
    const f = state.latestFrame;
    if (!f) return;
    const valid = f.filter((p) => p.valid && p.distance > 0);
    let min = Infinity, max = 0, sum = 0, qsum = 0, qn = 0;
    for (const p of valid) {
      if (p.distance < min) min = p.distance;
      if (p.distance > max) max = p.distance;
      sum += p.distance;
      qsum += p.quality; qn++;
    }
    el.stPoints.textContent = valid.length;
    el.stMin.textContent = (min === Infinity ? '—' : (min / 1000).toFixed(2) + 'm');
    el.stMax.textContent = max ? (max / 1000).toFixed(2) + 'm' : '—';
    el.stAvg.textContent = valid.length ? (sum / valid.length / 1000).toFixed(2) + 'm' : '—';
    el.stQuality.textContent = qn ? (qsum / qn).toFixed(0) : '—';

    // 转速估算: 每帧一转为 Hz
    if (state.frames.length >= 2) {
      el.stHz.textContent = state.hz.toFixed(1);
      el.stRpm.textContent = (state.hz * 60).toFixed(0);
    }
    el.stFrames.textContent = state.frames.length;

    // 光束读数(取帧末点)
    const last = f[f.length - 1];
    if (last) {
      el.roBeam.textContent = last.angle.toFixed(1) + '\u00B0';
      el.roAngle.textContent = last.angle.toFixed(1) + '\u00B0';
      el.roDist.textContent = last.valid ? (last.distance / 1000).toFixed(3) + 'm' : '—';
      el.roQuality.textContent = last.quality;
    }
  }

  // ---- 帧处理 ------------------------------------------------------------
  let _firstDeviceFrameLogged = false;
  function onFrame(nodes) {
    state.latestFrame = nodes;
    state.frames.push(nodes);
    if (state.frames.length > MAX_FRAMES) state.frames.shift();
    // 首帧确认: 让用户确认数据已流动到界面
    if (!_firstDeviceFrameLogged && state.source === 'device') {
      _firstDeviceFrameLogged = true;
      const valid = nodes.filter((p) => p.valid).length;
      log('收到首帧扫描: ' + nodes.length + ' 点, 其中有效 ' + valid + ' 点, 距离 ' +
        (nodes.length ? nodes[0].distance.toFixed(0) + 'mm' : '-') + '。地图应开始显示。', 'ok');
    }
    // 光束角 = 最新节点角
    const last = nodes[nodes.length - 1];
    if (last) state.lastBeamAngle = last.angle;
    computeStats();
    updateFpsCounter();
  }

  // FPS 显示
  let fpsLast = performance.now(), fpsCount = 0, fpsTimer = null;
  function updateFpsCounter() {
    fpsCount++;
    const now = performance.now();
    if (now - fpsLast >= 500) {
      el.stFps.textContent = Math.round((fpsCount * 1000) / (now - fpsLast));
      fpsCount = 0; fpsLast = now;
    }
  }

  // 转速(Hz) 平滑
  let hzLast = performance.now(), hzCount = 0;
  function countHz() {
    hzCount++;
    const now = performance.now();
    if (now - hzLast >= 1000) {
      state.hz = hzCount;
      hzCount = 0; hzLast = now;
    }
  }
  setInterval(countHz, 200);

  // ---- 状态 UI -----------------------------------------------------------
  function setStatus(kind, text) {
    el.statusPill.className = 'pill ' + kind;
    el.statusPill.textContent = text;
  }

  function setSourceBadge() {
    if (state.source === 'sim') { el.sourceBadge.textContent = '模拟演示'; el.sourceBadge.className = 'badge badge-sim'; }
    else if (state.source === 'device') { el.sourceBadge.textContent = '真实设备'; el.sourceBadge.className = 'badge badge-dev'; }
    else { el.sourceBadge.textContent = '未连接'; el.sourceBadge.className = 'badge badge-off'; }
  }

  function setControls() {
    const dev = state.source === 'device' && state.connected;
    el.btnConnect.disabled = state.connected;   // 模拟模式下仍可点击(自动退出模拟再连接)
    el.btnAutoConnect.disabled = state.connected;  // 自动连接: 已连接时禁用; 模拟模式下可点击(自动退出模拟)
    el.btnDisconnect.disabled = !state.connected && state.source !== 'sim';
    el.btnSim.disabled = state.connected;
    el.btnMotor.disabled = !dev;
    el.btnScan.disabled = !dev;
    el.btnStopAll.disabled = !state.connected && state.source !== 'sim';
    el.pwmRange.disabled = !dev;
    for (const b of [el.pwmStop, el.pwmLow, el.pwmMid, el.pwmHigh, el.pwmDefault, el.rpmInput, el.btnSetRpm]) b.disabled = !dev;
    el.rangeSelect.disabled = state.source === 'none';
    el.btnExportJson.disabled = !state.latestFrame;
    el.btnExportCsv.disabled = !state.latestFrame;

    if (!dev) {
      el.btnMotor.textContent = '启动电机';
      el.btnScan.textContent = '开始扫描';
      el.motorState.textContent = '—';
      el.pwmWrap.style.opacity = '0.4';
    } else {
      el.pwmWrap.style.opacity = '1';
    }
    setSourceBadge();
  }

  // ---- 日志 --------------------------------------------------------------
  function log(msg, kind) {
    const li = document.createElement('li');
    li.className = 'log-' + (kind || 'info');
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    li.textContent = '[' + t + '] ' + msg;
    el.logList.appendChild(li);
    while (el.logList.children.length > 200) el.logList.removeChild(el.logList.firstChild);
    el.logList.scrollTop = el.logList.scrollHeight;
  }

  function toHex(bytes) {
    return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
  }

  /** 显示/隐藏底部提示横幅 */
  function showHint(text) {
    el.wsWarning.textContent = text;
    el.wsWarning.hidden = !text;
  }

  /** 判断是否为用户取消端口选择(或选择器无法弹出) */
  function isUserCancel(err) {
    if (!err) return false;
    const msg = String(err.message || err.name || '');
    return /no port selected|not selected|cancel|abort/i.test(msg) || err.name === 'AbortError';
  }

  // ---- 数据源: 真实设备 --------------------------------------------------
  // RPLIDAR 常见 USB 转串口适配器 (USB-UART 桥) VID/PID: CP210x / CH340 / FTDI
  const RPLIDAR_ADAPTERS = [
    { usbVendorId: 0x10C4, usbProductId: 0xEA60 }, // Silicon Labs CP210x
    { usbVendorId: 0x1A86, usbProductId: 0x7523 }, // QinHeng CH340/CH341
    { usbVendorId: 0x0403 },                       // FTDI (任意 PID)
  ];

  function portLabel(info) {
    return 'VID=0x' + (info.usbVendorId || 0).toString(16).padStart(4, '0') +
      ', PID=0x' + (info.usbProductId || 0).toString(16).padStart(4, '0');
  }

  function isLikelyRplidar(info) {
    return RPLIDAR_ADAPTERS.some((a) =>
      a.usbVendorId === info.usbVendorId &&
      (a.usbProductId === undefined || a.usbProductId === info.usbProductId));
  }

  /** 打开并初始化一个已选端口 (共享逻辑: 手动/自动均走这里) */
  async function openPort(port) {
    const info = port.getInfo();
    const via = isLikelyRplidar(info) ? 'RPLIDAR 适配器' : '通用串口';
    log('端口 ' + portLabel(info) + ' (' + via + ')');

    const dev = new Proto.RPLidar(port);
    state.device = dev;
    _firstDeviceFrameLogged = false; // 每次新连接设备, 重新武装首帧确认日志
    dev.onScanFrame(onFrame);   // 关键: 将真实设备的扫描帧绑定到界面渲染回调 (模拟器在 enableSim 绑定)
    await dev.open();
    state.connected = true;
    state.source = 'device';
    log('串口已打开 @' + Proto.BAUD_RATE + ' baud, 电机已启动(DTR 低)', 'ok');
    log('提示: 若电机不转, 先确认转接器已接外部 5V/2A 电源(USB 口供电不足), 并检查转接器波特率拨码在 115200、USB 线为粗线芯充电线。', 'warn');

    const infoRes = await dev.getInfo();
    log('设备信息: ' + infoRes.modelName + ' | 固件 ' + infoRes.firmware + ' | 硬件 v' + infoRes.hardware + ' | SN ' + infoRes.serial);
    el.devCard.classList.add('active');
    el.devModel.textContent = infoRes.modelName;
    el.devFirmware.textContent = 'v' + infoRes.firmware;
    el.devHardware.textContent = 'v' + infoRes.hardware;
    el.devSerial.textContent = infoRes.serial || '—';

    const health = await dev.getHealth();
    updateHealth(health);
    log('健康状态: ' + healthText(health), health.status === 0 ? 'ok' : 'warn');

    const sr = await dev.getSampleRate();
    if (sr) log('采样率: ' + (sr.stdDurationUs / 1000).toFixed(2) + ' ms/点');

    const acc = await dev.getAccBoardFlag();
    if (acc && acc.motorCtrlSupport) log('电机板: 支持 PWM 调速 (0xF0)', 'ok');
    else log('电机板: 未报告 PWM 支持, 调速可用性以实测为准', 'warn');

    // 启动电机: A1 用 DTR 低, A2 用 0xF0 PWM 命令 (SDK MotorCtrlSupportPwm; DTR 对 A2 无效)
    await dev.motorStart();
    log('电机启动: 已发 DTR 低 + SET_MOTOR_PWM(0xF0) ' + Proto.DEFAULT_MOTOR_PWM + '。若电机仍不转, 请确认转接器外接 5V/2A 电源且拨码在 115200。', 'ok');

    state.motorOn = true;
    state.motorPwm = Proto.DEFAULT_MOTOR_PWM;
    el.motorState.textContent = '电机运行中 · PWM ' + Proto.DEFAULT_MOTOR_PWM;
    el.pwmRange.value = Proto.DEFAULT_MOTOR_PWM;
    el.pwmVal.textContent = Proto.DEFAULT_MOTOR_PWM;
    setStatus('ok', '设备就绪');
    showHint('');
    setControls();
  }

  /** 手动连接: 弹出端口选择框 */
  async function connectDevice() {
    if (!('serial' in navigator)) {
      log('当前环境不支持 Web Serial (需 Chrome/Edge 通过 http://localhost 或 https 打开)', 'warn');
      showHint('当前环境不支持 Web Serial。请用独立的 Chrome/Edge 窗口打开 http://localhost:8091 后重试。');
      return;
    }
    try {
      log('等待用户选择串口...');
      const port = await navigator.serial.requestPort(); // 不设过滤, 避免排除未知适配器
      await openPort(port);
    } catch (e) {
      // 用户取消 或 端口选择器无法弹出(嵌入式预览) -> 友好提示, 不当作硬故障
      if (isUserCancel(e)) {
        log('未选择串口(已取消)。可尝试「自动连接」扫描已授权端口; 若仍无, 请用独立 Chrome/Edge 窗口。', 'warn');
        showHint('未选择串口。若端口选择框没有弹出, 请用独立的 Chrome/Edge 窗口打开 http://localhost:8091 后重试 — 嵌入式预览可能无法弹出系统串口选择器。');
        setStatus('off', '未连接');
      } else {
        log('连接失败: ' + e.message, 'err');
        showHint('连接失败: ' + e.message + '。请确认设备已接入且未被其他程序占用, 用独立 Chrome/Edge 窗口重试。');
        setStatus('err', '连接失败');
      }
      cleanupPartialConnect();
    }
  }

  /** 自动连接: 枚举已授权串口(无需选择框), 优先 RPLIDAR 适配器; 无则回退选择框 */
  async function autoConnect() {
    if (!('serial' in navigator)) {
      log('当前环境不支持 Web Serial (需 Chrome/Edge 通过 http://localhost 或 https 打开)', 'warn');
      showHint('当前环境不支持 Web Serial。请用独立的 Chrome/Edge 窗口打开 http://localhost:8091 后重试。');
      return;
    }
    try {
      const ports = await navigator.serial.getPorts();
      if (ports.length) {
        log('已授权串口 ' + ports.length + ' 个, 自动扫描中...');
        for (const p of ports) {
          const i = p.getInfo();
          log('  - ' + portLabel(i) + (isLikelyRplidar(i) ? '  [RPLIDAR 适配器]' : ''));
        }
        const best = ports.find((p) => isLikelyRplidar(p.getInfo())) || ports[0];
        log('自动选择: ' + portLabel(best.getInfo()));
        await openPort(best);
        return;
      }
      // 无已授权端口 -> 回退到弹出选择框
      log('未发现已授权串口, 回退到端口选择框...', 'warn');
      await connectDevice();
    } catch (e) {
      log('自动连接失败: ' + e.message, 'err');
      showHint('自动连接失败: ' + e.message + '。若已插入设备仍失败, 请用独立 Chrome/Edge 窗口打开后重试。');
      setStatus('err', '连接失败');
      cleanupPartialConnect();
    }
  }

  /** 清理部分初始化失败的连接 */
  function cleanupPartialConnect() {
    state.connected = false;
    if (state.device) { try { state.device.close(); } catch (e) {} state.device = null; }
    if (state.source === 'device') state.source = 'none';
    setControls();
  }

  function updateHealth(health) {
    const st = health.status;
    el.healthStatus.className = 'hs hs-' + (st === 0 ? 'ok' : st === 1 ? 'warn' : 'err');
    el.healthStatus.textContent = healthText(health);
    el.healthCode.textContent = '错误码 0x' + health.errorCode.toString(16).toUpperCase().padStart(4, '0');
  }

  function healthText(health) {
    return health.status === 0 ? '正常 GOOD' : health.status === 1 ? '警告 WARNING' : '故障 ERROR';
  }

  async function disconnect() {
    if (state.device) {
      await state.device.close().catch(() => {});
      state.device = null;
    }
    state.connected = false;
    state.source = 'none';
    state.scanning = false;
    state.motorOn = false;
    state.motorPwm = 0xFFFF;
    el.pwmRange.value = 0xFFFF; el.pwmVal.textContent = 0xFFFF;
    el.rpmInput.value = 600;
    el.motorNote.textContent = 'PWM 0=停止 · 0xFFFF=默认速度 · 中速为官方确认启动值 · 转速(0xA8)需固件≥1.17，以实测为准';
    state.frames = []; state.latestFrame = null; state.lastBeamAngle = null;
    el.devCard.classList.remove('active');
    el.devModel.textContent = '—'; el.devFirmware.textContent = '—';
    el.devHardware.textContent = '—'; el.devSerial.textContent = '—';
    el.healthStatus.className = 'hs hs-off'; el.healthStatus.textContent = '未知';
    el.healthCode.textContent = '错误码 —';
    el.btnMotor.textContent = '启动电机';
    el.btnScan.textContent = '开始扫描';
    setStatus('off', '未连接');
    log('已断开连接', 'info');
    setControls();
  }

  async function startScan() {
    if (!state.device) return;
    try {
      _firstDeviceFrameLogged = false; // 开始扫描时重新武装首帧确认日志 (连接期残留帧可能已消费标志)
      await state.device.startScan();
      state.scanning = true;
      el.btnScan.textContent = '停止扫描';
      setStatus('scan', '扫描中');
      log('已发送 SCAN (0x20), 开始采集 360° 数据', 'ok');
    } catch (e) {
      log('启动扫描失败: ' + e.message, 'err');
    }
  }

  async function stopScan() {
    if (!state.device) return;
    await state.device.stopScan();
    state.scanning = false;
    el.btnScan.textContent = '开始扫描';
    setStatus('ok', '设备就绪');
    log('已发送 STOP (0x25), 停止采集');
  }

  async function toggleMotor() {
    if (!state.device) return;
    if (state.motorOn) {
      await state.device.motorStop();
      state.motorOn = false;
      state.motorPwm = 0;
      el.btnMotor.textContent = '启动电机';
      el.motorState.textContent = '电机已停止 (PWM=0, DTR 高)';
      el.pwmRange.value = 0; el.pwmVal.textContent = 0;
      log('电机停止 (PWM=0, DTR 高)', 'warn');
    } else {
      await state.device.motorStart();
      state.motorOn = true;
      state.motorPwm = Proto.DEFAULT_MOTOR_PWM;
      el.btnMotor.textContent = '停止电机';
      el.motorState.textContent = '电机运行中 · PWM ' + Proto.DEFAULT_MOTOR_PWM;
      el.pwmRange.value = Proto.DEFAULT_MOTOR_PWM; el.pwmVal.textContent = Proto.DEFAULT_MOTOR_PWM;
      log('电机启动 (DTR 低 + 0xF0)', 'ok');
    }
    setControls();
  }

  /** 附件板 PWM 档位预设 (0xF0 payload; 0=停止, 0xFFFF=SDK 默认速度) */
  const PWM_PRESETS = {
    pwmStop: { value: 0, label: '停止' },
    pwmLow: { value: 0x0100, label: '低速' },
    pwmMid: { value: Proto.DEFAULT_MOTOR_PWM, label: '中速' },   // 0x02C4=708 官方确认启动值
    pwmHigh: { value: 0x0400, label: '高速' },
    pwmDefault: { value: 0xFFFF, label: '默认' },
  };

  /** 设置附件板 PWM 并同步电机状态/滑块/按钮文案 (0=停止电机) */
  async function applyMotorPwm(pwm, label) {
    if (!state.device) return;
    const v = Math.max(0, Math.min(0xFFFF, Math.round(pwm)));
    try {
      await state.device.setMotorPwm(v);
      state.motorPwm = v;
      el.pwmRange.value = v;
      el.pwmVal.textContent = v;
      state.motorOn = v > 0;
      el.btnMotor.textContent = state.motorOn ? '停止电机' : '启动电机';
      el.motorState.textContent = state.motorOn
        ? '电机运行中 · PWM ' + v + (label ? ' (' + label + ')' : '')
        : '电机已停止 (PWM=0)';
      log('已发送电机 PWM: ' + v + ' (0xF0)' + (label ? ' [' + label + ']' : '') +
        (v === 0 ? ' — 电机停止' : v === 0xFFFF ? ' — 默认速度' : ''), v === 0 ? 'warn' : 'ok');
    } catch (e) {
      log('PWM 设置失败: ' + e.message, 'err');
    }
    setControls();
  }

  /** 目标转速 (0xA8, fw>=1.17; 附件板可能不支持, 以实测为准) */
  async function setMotorRpm() {
    if (!state.device) return;
    const rpm = Math.round(Number(el.rpmInput.value));
    if (!Number.isFinite(rpm) || rpm < 0 || rpm > 65535) { log('转速须为 0..65535 的整数', 'err'); return; }
    try {
      await state.device.setMotorRpm(rpm);
      state.motorOn = rpm > 0;
      state.motorPwm = state.motorOn ? state.motorPwm : 0;
      el.btnMotor.textContent = state.motorOn ? '停止电机' : '启动电机';
      el.motorState.textContent = state.motorOn ? '电机目标转速 ' + rpm + ' rpm' : '电机已停止 (rpm=0)';
      log('已设置目标转速: ' + rpm + ' rpm (0xA8)' + (rpm === 0 ? ' — 电机停止' : ''), rpm === 0 ? 'warn' : 'ok');
    } catch (e) { log('转速设置失败: ' + e.message, 'err'); }
    setControls();
  }

  /** 一键停止: 同时停止扫描与电机 (真实设备), 或退出模拟演示 */
  async function stopAll() {
    if (state.source === 'sim') { disableSim(); return; }
    if (!state.device) return;
    try {
      const wasScanning = state.scanning, wasMotor = state.motorOn;
      if (state.scanning) { await state.device.stopScan(); state.scanning = false; }
      if (state.motorOn) { await state.device.motorStop(); state.motorOn = false; }
      el.btnScan.textContent = '开始扫描';
      el.btnMotor.textContent = '启动电机';
      el.motorState.textContent = '电机已停止';
      state.motorPwm = 0;
      el.pwmRange.value = 0; el.pwmVal.textContent = 0;
      setStatus('ok', '设备就绪');
      log('全部停止: ' + (wasScanning ? '已停止扫描 (STOP 0x25)' : '扫描未在运行') +
        '; ' + (wasMotor ? '已停止电机 (PWM=0)' : '电机未在运行'), 'warn');
    } catch (e) {
      log('全部停止失败: ' + e.message, 'err');
    }
    setControls();
  }

  // ---- 数据源: 模拟器 ----------------------------------------------------
  function enableSim() {
    if (state.connected) return;
    if (state.simulator) state.simulator.stop();
    const sim = new Sim.RPLidarSimulator();
    state.simulator = sim;
    state.source = 'sim';
    sim.onScanFrame(onFrame);
    sim.start();
    setStatus('sim', '模拟演示中');
    log('已启用模拟演示: 合成房间 (6m×6m) + 箱体/圆柱障碍', 'info');
    el.devCard.classList.add('active');
    el.devModel.textContent = 'RPLIDAR A2 (模拟)';
    el.devFirmware.textContent = 'v1.30 (仿真)';
    el.devHardware.textContent = 'v3';
    el.devSerial.textContent = 'SIM-000000000000';
    el.healthStatus.className = 'hs hs-ok'; el.healthStatus.textContent = '正常 GOOD';
    el.healthCode.textContent = '错误码 0x0000';
    setControls();
  }

  function disableSim() {
    if (state.simulator) { state.simulator.stop(); state.simulator = null; }
    state.source = 'none';
    state.frames = []; state.latestFrame = null; state.lastBeamAngle = null;
    el.devCard.classList.remove('active');
    setStatus('off', '未连接');
    log('已退出模拟演示', 'info');
    setControls();
  }

  // ---- 导出 --------------------------------------------------------------
  function exportData(kind) {
    const f = state.latestFrame;
    if (!f) return;
    state.exportCounter++;
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const name = 'rplidar-a2_' + ts + '_' + state.exportCounter;
    const meta = {
      device: 'DFR0445 RPLIDAR-A2 360°',
      source: state.source,
      exportedAt: new Date().toISOString(),
      points: f.length,
    };
    if (kind === 'json') {
      const payload = Object.assign({}, meta, {
        points: f.map((p) => ({ angle: +p.angle.toFixed(3), distance_mm: +p.distance.toFixed(1), quality: p.quality, valid: !!p.valid })),
      });
      downloadBlob(name + '.json', JSON.stringify(payload, null, 2), 'application/json');
      log('已导出 JSON (' + f.length + ' 点): ' + name + '.json', 'ok');
    } else {
      let csv = 'angle_deg,distance_mm,quality,valid\n';
      for (const p of f) csv += p.angle.toFixed(3) + ',' + p.distance.toFixed(1) + ',' + p.quality + ',' + (p.valid ? 1 : 0) + '\n';
      downloadBlob(name + '.csv', csv, 'text/csv');
      log('已导出 CSV (' + f.length + ' 点): ' + name + '.csv', 'ok');
    }
  }

  function downloadBlob(name, text, type) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 100);
  }

  // ---- 事件绑定 ----------------------------------------------------------
  el.btnConnect.addEventListener('click', () => {
    // 模拟模式下点击连接: 先退出模拟再发起真实连接
    if (state.source === 'sim') disableSim();
    connectDevice();
  });
  el.btnAutoConnect.addEventListener('click', () => {
    // 模拟模式下点击自动连接: 先退出模拟再扫描已授权串口
    if (state.source === 'sim') disableSim();
    autoConnect();
  });
  el.btnDisconnect.addEventListener('click', () => {
    if (state.source === 'sim') disableSim(); else disconnect();
  });
  el.btnSim.addEventListener('click', () => {
    if (state.source === 'sim') disableSim(); else enableSim();
  });
  el.btnMotor.addEventListener('click', toggleMotor);
  el.btnScan.addEventListener('click', () => { if (state.scanning) stopScan(); else startScan(); });
  el.btnStopAll.addEventListener('click', stopAll);
  el.btnExportJson.addEventListener('click', () => exportData('json'));
  el.btnExportCsv.addEventListener('click', () => exportData('csv'));
  el.btnClearLog.addEventListener('click', () => { el.logList.innerHTML = ''; });
  el.rangeSelect.addEventListener('change', () => {
    state.maxRange = parseInt(el.rangeSelect.value, 10);
    log('显示量程: ' + (state.maxRange / 1000) + 'm');
  });
  el.pwmRange.addEventListener('input', () => {
    el.pwmVal.textContent = Math.round(el.pwmRange.value);
  });
  el.pwmRange.addEventListener('change', () => applyMotorPwm(Number(el.pwmRange.value)));
  for (const id of Object.keys(PWM_PRESETS)) {
    el[id].addEventListener('click', () => applyMotorPwm(PWM_PRESETS[id].value, PWM_PRESETS[id].label));
  }
  el.btnSetRpm.addEventListener('click', setMotorRpm);
  el.rpmInput.addEventListener('input', () => {
    const v = Math.round(Number(el.rpmInput.value));
    if (Number.isFinite(v) && v >= 0 && v <= 65535) el.motorNote.textContent = '目标转速 ' + v + ' rpm · 点击「设置」发送 0xA8';
  });

  // 切换到其他工作台前先停止当前雷达任务；普通 pagehide 无法可靠等待串口写入。
  if (document.querySelectorAll) {
    for (const link of document.querySelectorAll('a[href="agv.html"], a[href="fingerprint.html"]')) {
      let leaving = false;
      link.addEventListener('click', async (event) => {
        event.preventDefault();
        if (leaving) return;
        leaving = true;
        try {
          if (state.simulator) disableSim();
          if (state.device) {
            await state.device.stopScan();
            await state.device.motorStop();
            await disconnect();
          }
          window.location.href = link.getAttribute('href');
        } catch (error) {
          leaving = false;
          log('未能停止当前雷达任务，已暂缓切换：' + error.message + '；请先手动停止并断开。', 'err');
        }
      });
    }
  }

  // ---- 时钟 --------------------------------------------------------------
  function tickClock() {
    const d = new Date();
    el.clock.textContent = d.toLocaleTimeString('zh-CN', { hour12: false });
  }
  setInterval(tickClock, 1000); tickClock();

  // ---- 初始化 ------------------------------------------------------------
  Radar.init();
  setStatus('off', '未连接');
  setSourceBadge();
  setControls();
  log('就绪。支持 RPLIDAR A2 (DFR0445) 官方协议 @' + Proto.BAUD_RATE + ' baud; 无硬件时可用模拟演示。');

  if (!('serial' in navigator)) {
    el.wsWarning.hidden = false;
    log('警告: 当前环境不支持 Web Serial。请在 Chrome/Edge 通过 http://localhost 打开页面; 已可启用模拟演示。', 'warn');
  }

  // 首次自动进入模拟, 让界面立即可演示
  setTimeout(() => { if (state.source === 'none') enableSim(); }, 400);
})();
