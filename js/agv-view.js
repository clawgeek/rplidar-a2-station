/*!
 * AGV 地图构建工具 —— 视图层
 * 运动控制 / 栅格建图渲染 / 本地大模型辅助 / 日志
 */
(function () {
  'use strict';
  const A = window.Agv;
  const $ = (id) => document.getElementById(id);
  const state = {
    world: null, sim: null, grid: null, assistant: null,
    running: true, autoCruise: false,
    fov: 360, beams: 360, showEnv: true, speed: 0.6,
    manualV: 0, manualOmega: 0,
    raf: null, last: 0, gridDirty: true, gridLayer: null, lastScan: null,
    adviceBusy: false, lastAdviceCoverage: -1, autoAdvice: true,
    adviceCount: 0,
  };

  function log(message, kind) {
    const li = document.createElement('li');
    li.className = 'log-' + (kind || 'info');
    li.textContent = '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + message;
    $('agvLogList').appendChild(li);
    while ($('agvLogList').children.length > 100) $('agvLogList').removeChild($('agvLogList').firstChild);
  }

  function setStatus(text, kind) {
    $('agvStatus').textContent = text;
    $('agvStatus').className = 'pill ' + (kind || 'off');
  }

  function rebuildGrid(resolution) {
    state.grid = new A.OccupancyGrid(state.world.bounds, resolution);
    state.gridDirty = true;
    state.lastAdviceCoverage = -1;
    log('已重建栅格: ' + state.grid.width + ' × ' + state.grid.height + ' 格 (' + (resolution * 100) + ' cm)');
  }

  // ---- 自动巡航策略 -------------------------------------------------------
  function autopilot(scan) {
    const sim = state.sim, grid = state.grid;
    // 正前方最近障碍 (|角度|<0.35 rad)
    let front = Infinity;
    for (const s of scan) {
      if (Math.abs(s.angle) < 0.35 && s.distance < front) front = s.distance;
    }
    if (front < 0.55) return { v: 0, omega: 1.0 };       // 前方近障碍: 右转避让
    const rel = grid.unexploredDirection({ x: sim.x, y: sim.y, theta: sim.theta });
    if (rel === null) return { v: 0, omega: 0 };          // 全覆盖: 停止
    const omega = Math.max(-sim.maxOmega, Math.min(sim.maxOmega, rel * 1.4)) * 0.85;
    const v = Math.abs(rel) < 0.35 ? state.speed : state.speed * 0.35;
    return { v, omega };
  }

  // ---- 主循环 -------------------------------------------------------------
  function loop(ts) {
    const dt = state.last ? Math.min(0.05, (ts - state.last) / 1000) : 0.016;
    state.last = ts;
    if (state.running) {
      const scan = state.sim.scan(state.beams, state.fov);
      if (state.autoCruise) {
        const a = autopilot(scan);
        state.sim.setVelocity(a.v, a.omega);
      } else {
        state.sim.setVelocity(state.manualV, state.manualOmega);
      }
      state.sim.step(dt);
      state.grid.update({ x: state.sim.x, y: state.sim.y, theta: state.sim.theta }, scan);
      state.lastScan = scan;
      state.gridDirty = true;
      updateStats();
      maybeAutoAdvice();
    }
    draw();
    state.raf = requestAnimationFrame(loop);
  }

  function updateStats() {
    const s = state.grid.stats(), sim = state.sim;
    $('agvCoverage').textContent = (s.observedRatio * 100).toFixed(1) + '%';
    $('agvOcc').textContent = (s.occupiedRatio * 100).toFixed(1) + '%';
    $('agvObserved').textContent = s.observed.toLocaleString();
    $('agvTravelled').textContent = sim.distance.toFixed(2) + ' m';
    $('agvX').textContent = sim.x.toFixed(2) + ' m';
    $('agvY').textContent = sim.y.toFixed(2) + ' m';
    $('agvTheta').textContent = (sim.theta * 180 / Math.PI).toFixed(0) + '°';
  }

  // ---- 渲染 ---------------------------------------------------------------
  function drawGridLayer() {
    if (!state.gridDirty) return;
    const grid = state.grid;
    try {
      if (!state.gridLayer) {
        state.gridLayer = document.createElement('canvas');
        state.gridLayer.width = grid.width; state.gridLayer.height = grid.height;
      }
      const ctx = state.gridLayer.getContext('2d');
      const img = ctx.createImageData(grid.width, grid.height);
      for (let i = 0; i < grid.logodds.length; i++) {
        const lo = grid.logodds[i];
        const k = i * 4;
        if (lo === 0) { img.data[k] = 12; img.data[k + 1] = 24; img.data[k + 2] = 46; img.data[k + 3] = 130; }
        else if (lo < 0) { const a = Math.min(0.85, 0.25 + 0.6 * (-lo / 4)); img.data[k] = 63; img.data[k + 1] = 224; img.data[k + 2] = 255; img.data[k + 3] = Math.round(a * 255); }
        else { const a = Math.min(0.95, 0.4 + 0.55 * (lo / 4)); img.data[k] = 255; img.data[k + 1] = 138; img.data[k + 2] = 92; img.data[k + 3] = Math.round(a * 255); }
      }
      ctx.putImageData(img, 0, 0);
      state.gridDirty = false;
    } catch (e) { state.gridDirty = false; }
  }

  function draw() {
    const canvas = $('agvCanvas'), rect = canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = rect.width, h = rect.height;
    if (!w || !h) return;
    canvas.width = Math.max(1, Math.round(w * dpr)); canvas.height = Math.max(1, Math.round(h * dpr));
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#080d1d'; ctx.fillRect(0, 0, w, h);

    const b = state.world.bounds, sim = state.sim;
    const scale = Math.min(w, h) / (b.maxX - b.minX);
    const toX = (x) => w / 2 + x * scale, toY = (y) => h / 2 - y * scale;

    drawGridLayer();

    if (state.showEnv) {
      // 栅格地图层
      try {
        const gw = state.grid.width, gh = state.grid.height;
        const rectW = (b.maxX - b.minX) * scale, rectH = (b.maxY - b.minY) * scale;
        ctx.drawImage(state.gridLayer, toX(b.minX), toY(b.maxY), rectW, rectH);
      } catch (e) {}

      // 墙壁
      ctx.strokeStyle = 'rgba(180,200,255,0.7)'; ctx.lineWidth = 2;
      for (const wl of state.world.walls) {
        ctx.beginPath(); ctx.moveTo(toX(wl.ax), toY(wl.ay)); ctx.lineTo(toX(wl.bx), toY(wl.by)); ctx.stroke();
      }
      // 障碍
      ctx.strokeStyle = 'rgba(255,200,120,0.8)';
      for (const ob of state.world.obstacles) {
        if (ob.segs) { for (const s of ob.segs) { ctx.beginPath(); ctx.moveTo(toX(s.ax), toY(s.ay)); ctx.lineTo(toX(s.bx), toY(s.by)); ctx.stroke(); } }
        if (ob.circle) { ctx.beginPath(); ctx.arc(toX(ob.circle.cx), toY(ob.circle.cy), ob.circle.r * scale, 0, Math.PI * 2); ctx.stroke(); }
      }

      // 激光束 (最近一次扫描的命中点)
      if (state.lastScan) {
        ctx.strokeStyle = 'rgba(90,220,255,0.16)'; ctx.lineWidth = 1;
        for (const s of state.lastScan) {
          const ang = sim.theta + s.angle;
          ctx.beginPath(); ctx.moveTo(toX(sim.x), toY(sim.y));
          ctx.lineTo(toX(sim.x + s.distance * Math.cos(ang)), toY(sim.y + s.distance * Math.sin(ang))); ctx.stroke();
        }
      }

      // 轨迹
      ctx.strokeStyle = 'rgba(255,209,102,0.9)'; ctx.lineWidth = 2;
      ctx.beginPath();
      const tr = sim.trajectory;
      for (let i = 0; i < tr.length; i++) { const p = tr[i]; if (i === 0) ctx.moveTo(toX(p.x), toY(p.y)); else ctx.lineTo(toX(p.x), toY(p.y)); }
      ctx.stroke();

      // 小车 (三角形)
      const r = Math.max(6, sim.radius * scale * 1.1);
      const px = toX(sim.x), py = toY(sim.y), th = sim.theta;
      ctx.fillStyle = '#8bff8a';
      ctx.beginPath();
      ctx.moveTo(px + r * 1.4 * Math.cos(th), py - r * 1.4 * Math.sin(th));
      ctx.lineTo(px + r * Math.cos(th + 2.5), py - r * Math.sin(th + 2.5));
      ctx.lineTo(px + r * Math.cos(th - 2.5), py - r * Math.sin(th - 2.5));
      ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#0a2b1e';
      ctx.beginPath(); ctx.arc(px, py, Math.max(2, r * 0.28), 0, Math.PI * 2); ctx.fill();
    } else {
      // 仅栅格地图
      try {
        const gw = state.grid.width, gh = state.grid.height;
        const rectW = (b.maxX - b.minX) * scale, rectH = (b.maxY - b.minY) * scale;
        ctx.drawImage(state.gridLayer, toX(b.minX), toY(b.maxY), rectW, rectH);
      } catch (e) {}
    }
  }

  // ---- 大模型辅助 ---------------------------------------------------------
  function buildContext() {
    const summary = A.buildSummary(state.grid, state.sim);
    state.lastSummary = summary;
    return summary;
  }

  function maybeAutoAdvice() {
    if (!state.autoAdvice || state.adviceBusy) return;
    const s = state.grid.stats();
    const bucket = Math.round(s.observedRatio * 100 / 10);
    if (bucket === state.lastAdviceCoverage) return;
    state.lastAdviceCoverage = bucket;
    startAdvice(false);
  }

  async function startAdvice(manual) {
    if (state.adviceBusy) return;
    const summary = buildContext();
    state.adviceBusy = true;
    $('agvAdviceMeta').textContent = '来源：正在请求本地模型…';
    if (manual) log('正在请求本地大模型建议…');
    const t0 = performance.now();
    try {
      const text = await state.assistant.suggest(summary.text);
      $('agvAdvice').textContent = text;
      $('agvAdviceMeta').textContent = '来源：' + state.assistant.model + '（本地模型）· ' + (performance.now() - t0).toFixed(0) + ' ms';
      state.adviceCount++;
      if (manual) log('本地模型建议: ' + text.slice(0, 60) + (text.length > 60 ? '…' : ''), 'ok');
    } catch (e) {
      const fb = state.assistant.fallback(summary);
      $('agvAdvice').textContent = fb;
      $('agvAdviceMeta').textContent = '来源：本地规则（模型不可用: ' + e.message + '）';
      if (manual) log('大模型不可用，已降级规则建议: ' + e.message, 'warn');
    }
    state.adviceBusy = false;
  }

  async function connectTest() {
    state.assistant.configure({ baseUrl: $('agvLlmUrl').value.trim(), model: $('agvLlmModel').value.trim(), mode: $('agvLlmMode').value });
    $('agvAdviceMeta').textContent = '正在连接 ' + state.assistant.baseUrl + ' …';
    try {
      const models = await state.assistant.ping();
      $('agvAdvice').textContent = '连接成功，本地模型：' + (models.length ? models.join(', ') : '（未列出）');
      $('agvAdviceMeta').textContent = '来源：' + state.assistant.baseUrl;
      log('本地大模型连接成功: ' + state.assistant.baseUrl + ' (' + state.assistant.model + ')', 'ok');
    } catch (e) {
      $('agvAdvice').textContent = '连接失败：' + e.message + '。请确认本地模型服务已启动（如 ollama serve）。';
      $('agvAdviceMeta').textContent = '来源：连接失败';
      log('本地大模型连接失败: ' + e.message, 'err');
    }
  }

  // ---- 控制事件 -----------------------------------------------------------
  function bindHold(id, on) {
    const b = $(id);
    b.addEventListener('pointerdown', (e) => { if (e.preventDefault) e.preventDefault(); on(true); });
    b.addEventListener('pointerup', () => on(false));
    b.addEventListener('pointerleave', () => on(false));
    b.addEventListener('pointercancel', () => on(false));
  }

  const keys = new Set();
  function bindEvents() {
    bindHold('agvForward', (d) => { state.manualV = d ? state.speed : 0; });
    bindHold('agvBack', (d) => { state.manualV = d ? -state.speed : 0; });
    bindHold('agvLeft', (d) => { state.manualOmega = d ? 1.0 : 0; });
    bindHold('agvRight', (d) => { state.manualOmega = d ? -1.0 : 0; });

    $('agvCruise').addEventListener('click', () => {
      state.autoCruise = !state.autoCruise;
      $('agvCruise').textContent = state.autoCruise ? '⏸ 暂停巡航' : '▶ 自动巡航';
      setStatus(state.autoCruise ? '自动巡航中' : '运行中', state.autoCruise ? 'scan' : 'ok');
      log(state.autoCruise ? '自动巡航开启：朝未探索区域行驶' : '自动巡航暂停', state.autoCruise ? 'ok' : 'info');
    });
    $('agvStop').addEventListener('click', () => { state.manualV = 0; state.manualOmega = 0; state.autoCruise = false; state.sim.stop(); setStatus('已停止', 'off'); log('已停止小车'); });
    $('agvReset').addEventListener('click', () => reset());
    $('agvSpeed').addEventListener('input', () => { state.speed = Number($('agvSpeed').value); $('agvSpeedVal').textContent = state.speed.toFixed(1); });
    $('agvResolution').addEventListener('change', () => rebuildGrid(Number($('agvResolution').value)));
    $('agvFov').addEventListener('change', () => { state.fov = Number($('agvFov').value); log('激光视野: ' + state.fov + '°'); });
    $('agvBeams').addEventListener('change', () => { state.beams = Number($('agvBeams').value); log('光束数: ' + state.beams); });
    $('agvShowEnv').addEventListener('change', () => { state.showEnv = $('agvShowEnv').checked; });
    $('agvLlmTest').addEventListener('click', connectTest);
    $('agvAskAdvice').addEventListener('click', () => startAdvice(true));
    $('agvAutoAdvice').addEventListener('change', () => { state.autoAdvice = $('agvAutoAdvice').checked; });
    $('agvClearLog').addEventListener('click', () => { $('agvLogList').innerHTML = ''; });

    window.addEventListener('keydown', (e) => { keys.add(e.key.toLowerCase()); });
    window.addEventListener('keyup', (e) => { keys.delete(e.key.toLowerCase()); });
    window.addEventListener('resize', draw);
    window.addEventListener('pagehide', () => { state.running = false; if (state.raf) cancelAnimationFrame(state.raf); });
  }

  function applyKeys() {
    if (!keys.size) return false;
    let kv = 0, ko = 0;
    if (keys.has('w') || keys.has('arrowup')) kv = state.speed;
    if (keys.has('s') || keys.has('arrowdown')) kv = -state.speed;
    if (keys.has('a') || keys.has('arrowleft')) ko = 1.0;
    if (keys.has('d') || keys.has('arrowright')) ko = -1.0;
    state.manualV = kv; state.manualOmega = ko;
    return true;
  }

  function reset() {
    state.sim.reset(0, 0, 0);
    rebuildGrid(Number($('agvResolution').value));
    state.autoCruise = false; state.manualV = 0; state.manualOmega = 0;
    $('agvCruise').textContent = '▶ 自动巡航';
    setStatus('待机', 'off');
    log('已重置小车与栅格建图');
  }

  // ---- 初始化 -------------------------------------------------------------
  function init() {
    state.world = A.buildWorld();
    state.sim = new A.AgvSim(state.world, { x: 0, y: 0, theta: 0 });
    state.assistant = new A.LocalAssistant({
      baseUrl: $('agvLlmUrl').value.trim(),
      model: $('agvLlmModel').value.trim(),
      mode: $('agvLlmMode').value,
    });
    state.autoAdvice = $('agvAutoAdvice').checked;
    state.showEnv = $('agvShowEnv').checked;
    state.fov = Number($('agvFov').value);
    state.beams = Number($('agvBeams').value);
    state.speed = Number($('agvSpeed').value);
    rebuildGrid(Number($('agvResolution').value));
    bindEvents();
    setStatus('运行中', 'ok');
    log('AGV 建图就绪。已知位姿建图（不含 SLAM 定位）；本地大模型仅接收文本摘要，可离线降级。');
    state.raf = requestAnimationFrame(loop);
  }

  window.AgvView = { state, reset, rebuildGrid, startAdvice, connectTest, buildContext, autopilot };
  init();
})();
