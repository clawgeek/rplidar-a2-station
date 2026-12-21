/* Real capture + image enhancement + calibrated Lambertian stereo.
 * No biometric identification, synthetic fingerprints or inferred metric depth.
 */
(function () {
  'use strict';
  const Fp = window.Fingerprint;
  const $ = (id) => document.getElementById(id);
  const state = { epoch: 0, stream: null, frame: null, timer: null, raf: null,
    prepared: false, busy: false, worker: null, stereo: null, points: [], roi: { x: 0.5, y: 0.5, size: 0.32 } };
  const video = $('fpVideo'), capture = $('fpCaptureCanvas');
  function log(message, kind) {
    const li = document.createElement('li');
    li.className = 'log-' + (kind || 'info');
    li.textContent = '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + message;
    $('fpLogList').appendChild(li);
    while ($('fpLogList').children.length > 100) $('fpLogList').removeChild($('fpLogList').firstChild);
  }
  function badge(message, active) {
    $('fpBadge').textContent = message;
    $('fpBadge').className = 'badge ' + (active ? 'badge-dev' : 'badge-off');
  }
  function controls() {
    $('btnFpScan').disabled = !state.prepared || state.busy;
    $('btnFpPrepare').disabled = !!state.stream || state.busy;
    $('btnFpStop').disabled = !state.stream && !state.busy;
    $('btnFpEnhance').disabled = !state.frame || state.busy;
    $('fpImageFile').disabled = state.busy;
    $('fpStereoFile').disabled = state.busy;
    $('btnFpSelfTest').disabled = state.busy;
  }
  function releaseCamera() {
    if (state.stream) state.stream.getTracks().forEach((track) => track.stop());
    state.stream = null;
    video.srcObject = null;
    if (state.raf !== null) cancelAnimationFrame(state.raf);
    state.raf = null;
  }
  function stop(silent) {
    state.epoch++;
    if (state.worker) { state.worker.terminate(); state.worker = null; }
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = null;
    releaseCamera();
    state.busy = false;
    state.prepared = !!state.frame;
    $('fpImaging').textContent = state.frame ? '已冻结 · 相机关闭' : '任务停止';
    badge(state.frame ? '已有图像 · 可重新处理' : '已停止 · 请准备', !!state.frame);
    controls();
    if (!silent) log('当前任务已停止，相机已关闭；未完成的异步结果不会覆盖当前会话。');
  }
  function roiRect(width, height) {
    const rw = Math.min(width, Math.max(8, Math.round(width * state.roi.size)));
    const rh = Math.min(height, Math.max(8, Math.round(rw * 1.25)));
    return { x: Math.round(Math.max(0, Math.min(width - rw, state.roi.x * width - rw / 2))),
      y: Math.round(Math.max(0, Math.min(height - rh, state.roi.y * height - rh / 2))), width: rw, height: rh };
  }
  function drawCapture(source, width, height) {
    if (!width || !height) return;
    const scale = Math.min(1, 1280 / Math.max(width, height));
    const w = Math.round(width * scale), h = Math.round(height * scale);
    if (capture.width !== w || capture.height !== h) { capture.width = w; capture.height = h; }
    const ctx = capture.getContext('2d');
    ctx.drawImage(source, 0, 0, w, h);
    const roi = roiRect(w, h);
    ctx.strokeStyle = '#3fe0ff'; ctx.lineWidth = 2; ctx.strokeRect(roi.x, roi.y, roi.width, roi.height);
    $('fpEmpty').hidden = true;
  }
  function preview() {
    if (!state.stream) return;
    if (video.readyState >= 2) drawCapture(video, video.videoWidth, video.videoHeight);
    state.raf = requestAnimationFrame(preview);
  }
  async function prepare() {
    reset();
    const token = state.epoch;
    state.busy = true; controls(); badge('请求相机授权…');
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('相机不可用，请在 Chrome / Edge 的 localhost 或 HTTPS 打开，或导入照片');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      if (token !== state.epoch) { stream.getTracks().forEach((track) => track.stop()); return; }
      state.stream = stream; video.srcObject = stream;
      await video.play();
      if (token !== state.epoch) return;
      state.busy = false; state.prepared = true;
      stream.getVideoTracks().forEach((track) => track.addEventListener('ended', () => {
        if (state.stream === stream) { stop(true); log('相机被系统或用户关闭。', 'warn'); }
      }));
      $('fpSource').textContent = '真实相机';
      $('fpImaging').textContent = '实时预览 · 点击指腹选区';
      badge('准备中 · 对焦并保持静止', true); controls(); preview();
      log('相机已打开。请先确认能看清指腹脊线；没有清晰纹理时增强不会补出真实指纹。');
    } catch (error) {
      if (token !== state.epoch) return;
      stop(true); badge('相机未就绪');
      log('相机准备失败：' + error.message + '。也可导入清晰照片。', 'err');
    }
  }
  function snapshot(source, width, height) {
    if (!width || !height) throw new Error('图像尚未就绪，请等待真实画面出现');
    const scale = Math.min(1, 1920 / Math.max(width, height));
    const frame = document.createElement('canvas');
    frame.width = Math.max(1, Math.round(width * scale)); frame.height = Math.max(1, Math.round(height * scale));
    frame.getContext('2d').drawImage(source, 0, 0, frame.width, frame.height);
    return frame;
  }
  function scan() {
    if (!state.prepared || state.busy) return;
    if (!state.stream) { enhance(); return; }
    state.busy = true; controls();
    const token = state.epoch;
    let remaining = 3;
    function count() {
      if (token !== state.epoch) return;
      if (remaining > 0) {
        badge('保持静止 · ' + remaining + ' 秒后采集', true);
        $('fpImaging').textContent = '采集倒计时 ' + remaining--;
        state.timer = setTimeout(count, 1000); return;
      }
      try {
        state.frame = snapshot(video, video.videoWidth, video.videoHeight);
        releaseCamera(); state.timer = null; state.busy = false; state.prepared = true;
        drawCapture(state.frame, state.frame.width, state.frame.height);
        $('fpImaging').textContent = '已冻结真实图像 · 相机关闭';
        badge('采集完成 · 处理指腹', true); controls(); enhance();
      } catch (error) { stop(true); log(error.message, 'err'); }
    }
    count();
  }
  async function loadImage(file) {
    if (!file) return;
    reset(); const token = state.epoch;
    state.busy = true; controls();
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('照片应小于 20 MB');
      if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('仅支持 PNG、JPEG、WebP');
      const bitmap = await createImageBitmap(file);
      try {
        if (token !== state.epoch) return;
        if (bitmap.width * bitmap.height > 40000000) throw new Error('照片应不超过 4000 万像素');
        state.frame = snapshot(bitmap, bitmap.width, bitmap.height);
      } finally { bitmap.close(); }
      state.prepared = true; state.busy = false;
      $('fpSource').textContent = '本地照片';
      $('fpImaging').textContent = '真实照片 · 点击指腹选区';
      drawCapture(state.frame, state.frame.width, state.frame.height);
      badge('照片就绪 · 选择指腹', true); controls();
      log('已载入本地照片。请点击指腹选区后增强；不自动推断人物、手形或纹型。');
    } catch (error) {
      if (token === state.epoch) { state.busy = false; controls(); log('导入失败：' + error.message, 'err'); }
    }
  }
  function showGray(canvas, values, width, height) {
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d'), image = ctx.createImageData(width, height);
    for (let k = 0; k < values.length; k++) {
      const v = Math.round(Math.max(0, Math.min(1, values[k])) * 255);
      image.data[k * 4] = image.data[k * 4 + 1] = image.data[k * 4 + 2] = v; image.data[k * 4 + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
  }
  function compute(method, args) {
    if (typeof Worker === 'undefined') return Promise.reject(new Error('浏览器不支持后台计算，请使用现代 Chrome / Edge'));
    return new Promise((resolve, reject) => {
      let worker;
      try { worker = new Worker('js/fingerprint.js'); } catch (error) { reject(error); return; }
      state.worker = worker;
      const finish = () => { worker.terminate(); if (state.worker === worker) state.worker = null; };
      worker.onmessage = (event) => { finish(); if (event.data.error) reject(new Error(event.data.error)); else resolve(event.data.result); };
      worker.onerror = (event) => { finish(); reject(new Error(event.message || '后台计算加载失败')); };
      worker.postMessage({ method, args });
    });
  }
  function enhance() {
    if (!state.frame || state.busy) return;
    // Freeze a live preview before processing an earlier snapshot.
    if (state.stream) {
      state.frame = snapshot(video, video.videoWidth, video.videoHeight);
      releaseCamera(); $('fpImaging').textContent = '已冻结真实图像 · 相机关闭';
    }
    const token = ++state.epoch;
    state.busy = true; controls(); badge('处理真实图像…', true);
    state.timer = setTimeout(async () => {
      if (token !== state.epoch) return;
      try {
        const start = performance.now(), frame = state.frame;
        const roi = roiRect(frame.width, frame.height), scale = Math.min(1, 256 / Math.max(roi.width, roi.height));
        const out = $('fpRoiCanvas'); out.width = Math.max(1, Math.round(roi.width * scale)); out.height = Math.max(1, Math.round(roi.height * scale));
        const ctx = out.getContext('2d');
        ctx.drawImage(frame, roi.x, roi.y, roi.width, roi.height, 0, 0, out.width, out.height);
        const result = await compute('enhanceImage', [ctx.getImageData(0, 0, out.width, out.height).data, out.width, out.height]);
        if (token !== state.epoch) return;
        showGray($('fpEnhancedCanvas'), result.enhanced, out.width, out.height);
        $('fpGrid').textContent = frame.width + ' × ' + frame.height;
        $('fpTime').textContent = (performance.now() - start).toFixed(0) + ' ms';
        const warning = result.sharpness < 0.015 || result.contrast < 0.025;
        $('fpQuality').textContent = '原图 ROI 灰度标准差 ' + result.contrast.toFixed(3) +
          ' · RMS 梯度 ' + result.sharpness.toFixed(3) + ' · 极黑白像素 ' + (result.clipping * 100).toFixed(1) +
          '%。' + (warning ? '低纹理提示：请改善对焦、光照或使用微距照片，不能认定已获取指纹。' : '存在图像纹理，不代表已确认指纹；请人工检查原图与增强图的一致性。') + ' 未进行身份匹配或深度估计。';
        $('fpRange').textContent = '指腹 ROI ' + roi.width + ' × ' + roi.height + ' px · 单图无深度';
        badge(warning ? '处理完成 · 纹理不足提示' : '处理完成 · 请检查纹路', true);
        log('真实图像局部增强完成，未调用合成器，未生成深度或匹配度。', 'ok');
      } catch (error) { badge('图像处理失败'); log(error.message, 'err'); }
      finally { if (token === state.epoch) { state.timer = null; state.busy = false; controls(); } }
    }, 30);
  }
  function validateStereo(data) {
    if (!data || data.linear !== true || data.registered !== true || data.equalIrradiance !== true) throw new Error('须声明 linear、registered、equalIrradiance 为 true，且实际满足线性、配准与光强校正条件');
    if (!Number.isInteger(data.width) || !Number.isInteger(data.height) || data.width < 2 || data.height < 2 || data.width > 128 || data.height > 128) throw new Error('标定输入宽高须为 2..128 的整数');
    if (!Array.isArray(data.images) || data.images.length < 3 || data.images.length > 16 || !Array.isArray(data.lights) || data.lights.length !== data.images.length) throw new Error('需要 3..16 张图像及等数量光照方向');
    const images = data.images.map((image) => {
      if (!Array.isArray(image) || image.length !== data.width * data.height || !image.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1)) throw new Error('图像须为宽×高个 0..1 有限数值，不能包含占位符');
      return Float32Array.from(image);
    });
    return { images, lights: data.lights, width: data.width, height: data.height };
  }
  function reconstruct(data, synthetic) {
    stop(true);
    state.stereo = null; state.points = []; render();
    $('fpStPoints').textContent = '—'; $('fp3dLabel').textContent = '重建中';
    const token = state.epoch;
    state.busy = true; controls(); badge('标定光度立体计算中…', true);
    state.timer = setTimeout(async () => {
      if (token !== state.epoch) return;
      try {
        const input = validateStereo(data), start = performance.now();
        const result = await compute('photometricStereo', [input.images, input.lights, input.width, input.height]);
        if (token !== state.epoch) return;
        const points = []; let error = 0;
        for (let y = 0; y < result.height; y++) for (let x = 0; x < result.width; x++) {
          const k = y * result.width + x;
          if (result.valid[k]) { points.push({ x: x - result.width / 2, y: result.height / 2 - y,
            z: result.heightMap[k], i: result.albedo[k] }); error += result.residual[k]; }
        }
        if (!points.length) throw new Error('没有足够有效像素；检查光照标定、阴影、饱和或图像配准');
        state.stereo = result; state.points = points;
        $('fpStPoints').textContent = points.length.toLocaleString();
        $('fpTime').textContent = (performance.now() - start).toFixed(0) + ' ms';
        $('fp3dLabel').textContent = synthetic ? '合成曲面算法自检 · 非人手' : '用户标定数据 · 相对高度（非毫米）';
        $('fpSource').textContent = synthetic ? '合成自检 / 非采集' : '本地标定数据';
        $('fpQuality').textContent = (synthetic ? '合成数据验证，不是扫描人手。' : '标定条件由输入者声明，本程序未自动核验。') +
          ' 有效比例 ' + (100 * points.length / result.valid.length).toFixed(1) + '% · 有效观测平均 RMS ' + (error / points.length).toFixed(5) +
          '。仅 Lambertian 基线，未做 NIR / SnK 融合、绝对定标或完整手部建模。';
        badge(synthetic ? '自检完成 · 非真实扫描' : '相对表面重建完成', true); render();
        log('光度立体完成：' + points.length + ' 个有效点；' + (synthetic ? '合成输入。' : '用户标定输入。') + '只输出相对高度。', 'ok');
      } catch (error) { badge('重建未完成'); $('fp3dLabel').textContent = '无有效重建'; log(error.message, 'err'); }
      finally { if (token === state.epoch) { state.timer = null; state.busy = false; controls(); } }
    }, 30);
  }
  async function loadStereo(file) {
    if (!file) return;
    stop(true); const token = state.epoch;
    state.busy = true; controls();
    try {
      if (file.size > 16 * 1024 * 1024) throw new Error('JSON 文件应小于 16 MB');
      const data = JSON.parse(await file.text());
      if (token !== state.epoch) return;
      reconstruct(data, false);
    } catch (error) { if (token === state.epoch) { state.busy = false; controls(); log('标定文件读取失败：' + error.message, 'err'); } }
  }
  function selfTest() {
    const width = 64, height = 64;
    const lights = [[0.6, 0, 0.8], [-0.6, 0, 0.8], [0, 0.6, 0.8], [0, -0.6, 0.8], [0, 0, 1]];
    const images = lights.map((l) => {
      const values = [];
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const p = 0.008 * (x - 31.5), q = 0.008 * (y - 31.5), norm = Math.hypot(p, q, 1);
        values.push(0.55 * (-p * l[0] - q * l[1] + l[2]) / norm);
      }
      return values;
    });
    reconstruct({ width, height, lights, images, linear: true, registered: true, equalIrradiance: true }, true);
  }
  function render() {
    const canvas = $('fpCanvas'), rect = canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(rect.width * dpr)); canvas.height = Math.max(1, Math.round(rect.height * dpr));
    const ctx = canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#080d1d'; ctx.fillRect(0, 0, rect.width, rect.height);
    if (!state.points.length) { ctx.fillStyle = '#aab9da'; ctx.font = '13px sans-serif'; ctx.fillText('导入标定数据后显示相对表面；单图不生成假深度', 16, 32); return; }
    const scale = Math.min(rect.width, rect.height) * 0.72 / Math.max(state.stereo.width, state.stereo.height);
    const pr = Fp.project3D(state.points, Number($('fpAngle').value) * Math.PI / 180,
      Number($('fpTilt').value) * Math.PI / 180, scale, rect.width / 2, rect.height / 2);
    let min = Infinity, max = -Infinity;
    for (const point of state.points) { min = Math.min(min, point.z); max = Math.max(max, point.z); }
    const order = pr.pts.map((p, i) => ({ p, i })).sort((a, b) => a.p.d - b.p.d);
    for (const { p } of order) {
      const rgb = Fp.colorFor(p.z, p.d, min, max, pr.minD, pr.maxD);
      ctx.fillStyle = 'rgb(' + rgb.join(',') + ')'; ctx.fillRect(p.x, p.y, Math.max(1, scale), Math.max(1, scale));
    }
  }
  function reset() {
    stop(true); state.frame = null; state.prepared = false; state.stereo = null; state.points = [];
    state.roi = { x: 0.5, y: 0.5, size: 0.32 }; $('fpRoiSize').value = 32; $('fpRoiVal').textContent = '32%';
    for (const id of ['fpCaptureCanvas', 'fpRoiCanvas', 'fpEnhancedCanvas']) {
      const canvas = $(id); canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    }
    $('fpImageFile').value = ''; $('fpStereoFile').value = '';
    $('fpEmpty').hidden = false; $('fpSource').textContent = '未采集';
    $('fpImaging').textContent = '等待图像'; $('fpRange').textContent = '尚未采集 · 无深度数据';
    $('fp3dLabel').textContent = '未导入标定数据';
    for (const id of ['fpGrid', 'fpStPoints', 'fpTime']) $(id).textContent = '—';
    $('fpQuality').textContent = '等待真实图像。清晰度与对比度只作取样提示，不是指纹识别质量认证。';
    badge('待机 · 请先准备'); controls(); render();
  }
  $('btnFpPrepare').addEventListener('click', prepare);
  $('btnFpScan').addEventListener('click', scan);
  $('btnFpStop').addEventListener('click', () => stop(false));
  $('btnFpReset').addEventListener('click', reset);
  $('btnFpEnhance').addEventListener('click', enhance);
  $('fpImageFile').addEventListener('change', (event) => loadImage(event.target.files[0]));
  $('fpStereoFile').addEventListener('change', (event) => loadStereo(event.target.files[0]));
  $('btnFpSelfTest').addEventListener('click', selfTest);
  $('btnFpClearLog').addEventListener('click', () => { $('fpLogList').innerHTML = ''; });
  $('fpRoiSize').addEventListener('input', (event) => {
    state.roi.size = Number(event.target.value) / 100; $('fpRoiVal').textContent = event.target.value + '%';
    if (!state.stream && state.frame) drawCapture(state.frame, state.frame.width, state.frame.height);
  });
  capture.addEventListener('click', (event) => {
    const rect = capture.getBoundingClientRect();
    state.roi.x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    state.roi.y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    if (!state.stream && state.frame) drawCapture(state.frame, state.frame.width, state.frame.height);
  });
  for (const id of ['fpAngle', 'fpTilt']) $(id).addEventListener('input', () => { $(id + 'Val').textContent = $(id).value + '°'; render(); });
  window.addEventListener('resize', render);
  window.addEventListener('pagehide', () => stop(true));
  window.FpView = { state, prepare, scan, stop, reset, render, roiRect, loadImage, loadStereo, enhance, reconstruct, selfTest, validateStereo };
  reset(); log('真实图像采集就绪。相机仅在点击准备并授权后打开；单图不会输出真实深度。');
})();
