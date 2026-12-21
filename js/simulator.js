/*!
 * RPLIDAR A2 数据模拟器
 * ---------------------
 * 在无真实硬件时生成与真实 RPLIDAR 同构的 360° 扫描帧，用于完整演示界面。
 * 模拟一个 6m x 6m 房间：四面墙 + 若干箱体/圆柱障碍 + 测量噪声 + 偶发无效读数。
 * 数据对象字段与 protocol.js 的解码节点一致: { angle, distance(mm), quality, start }
 */

(function (global) {
  'use strict';

  const MAX_RANGE = 16000;      // mm (A2 最大 16m)
  const POINTS_PER_FRAME = 720; // 每帧点数 (~8000/s ÷ ~11Hz)
  const FRAME_HZ = 11;

  /** 线段与射线求交, 返回距离(mm)或 null */
  function rayToSegment(ox, oy, dx, dy, ax, ay, bx, by) {
    const r_dx = dx, r_dy = dy;
    const s_dx = bx - ax, s_dy = by - ay;
    const denom = r_dx * s_dy - r_dy * s_dx;
    if (Math.abs(denom) < 1e-9) return null;
    const t = ((ax - ox) * s_dy - (ay - oy) * s_dx) / denom;
    const u = ((ax - ox) * r_dy - (ay - oy) * r_dx) / denom;
    if (t >= 0 && u >= 0 && u <= 1) return t * 1000; // mm
    return null;
  }

  /** 射线到圆的最近交点距离(mm) */
  function rayToCircle(ox, oy, dx, dy, cx, cy, r) {
    const fx = ox - cx, fy = oy - cy;
    const b = 2 * (fx * dx + fy * dy);
    const c = fx * fx + fy * fy - r * r;
    const disc = b * b - 4 * c;
    if (disc < 0) return null;
    const t = (-b - Math.sqrt(disc)) / 2;
    return t >= 0 ? t * 1000 : null;
  }

  function gaussian() {
    // Box-Muller
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  /** 房间几何（单位: 米, 中心为原点） */
  function buildRoom() {
    const S = 3; // 半宽 3m -> 6m x 6m
    const walls = [
      { ax: -S, ay: -S, bx: S, by: -S },   // 北
      { ax: S, ay: -S, bx: S, by: S },     // 东
      { ax: S, ay: S, bx: -S, by: S },     // 南
      { ax: -S, ay: S, bx: -S, by: -S },   // 西
    ];
    const obstacles = [
      // 箱体(线段组)
      { segs: rectSegs(0.9, 0.4, 0.7, 0.5) },          // 北侧箱
      { segs: rectSegs(-1.3, -0.6, 0.5, 0.9) },         // 西北长条
      { segs: rectSegs(0.2, -1.6, 1.1, 0.4) },          // 南侧箱
      { segs: rectSegs(-1.8, 1.5, 0.6, 0.6) },          // 西南角箱
      // 圆柱
      { circle: { cx: -0.5, cy: 0.9, r: 0.45 } },
      { circle: { cx: 1.7, cy: 1.3, r: 0.28 } },
      // 人形障碍(圆)
      { circle: { cx: -2.0, cy: -2.0, r: 0.22 } },
    ];
    return { walls, obstacles };
  }

  function rectSegs(cx, cy, w, h) {
    const x0 = cx - w / 2, x1 = cx + w / 2;
    const y0 = cy - h / 2, y1 = cy + h / 2;
    return [
      { ax: x0, ay: y0, bx: x1, by: y0 },
      { ax: x1, ay: y0, bx: x1, by: y1 },
      { ax: x1, ay: y1, bx: x0, by: y1 },
      { ax: x0, ay: y1, bx: x0, by: y0 },
    ];
  }

  class RPLidarSimulator {
    constructor() {
      this._timer = null;
      this._onFrame = null;
      this._room = buildRoom();
      this._angle = 0;
      this._frameIdx = 0;
    }

    onScanFrame(cb) { this._onFrame = cb; }

    start() {
      this._frameIdx = 0;
      const period = 1000 / FRAME_HZ;
      this._timer = setInterval(() => this._emit(), period);
      // 立即出一帧
      this._emit();
    }

    stop() {
      if (this._timer) { clearInterval(this._timer); this._timer = null; }
    }

    _emit() {
      const nodes = [];
      const step = 360 / POINTS_PER_FRAME;
      const baseA = this._frameIdx * step;
      for (let i = 0; i < POINTS_PER_FRAME; i++) {
        const angle = (baseA + i * step) % 360;
        const rad = angle * Math.PI / 180;
        const dx = Math.cos(rad), dy = Math.sin(rad);

        let dist = MAX_RANGE;
        for (const w of this._room.walls) {
          const d = rayToSegment(0, 0, dx, dy, w.ax, w.ay, w.bx, w.by);
          if (d !== null && d < dist) dist = d;
        }
        for (const ob of this._room.obstacles) {
          if (ob.segs) {
            for (const s of ob.segs) {
              const d = rayToSegment(0, 0, dx, dy, s.ax, s.ay, s.bx, s.by);
              if (d !== null && d < dist) dist = d;
            }
          }
          if (ob.circle) {
            const d = rayToCircle(0, 0, dx, dy, ob.circle.cx, ob.circle.cy, ob.circle.r);
            if (d !== null && d < dist) dist = d;
          }
        }

        // 噪声 + 无效读数
        let quality = 55 + Math.floor(Math.random() * 8);
        if (Math.random() < 0.03) { quality = 0; }               // 偶发无效
        let d = dist + gaussian() * 40;                          // 距离噪声
        if (quality === 0) d = 0;
        if (d < 150) { d = 0; quality = 0; }                     // 盲区

        nodes.push({
          angle,
          distance: Math.max(0, Math.min(MAX_RANGE, d)),
          quality,
          start: i === 0,
          valid: quality > 0,
        });
      }
      this._frameIdx++;
      if (this._onFrame) this._onFrame(nodes);
    }
  }

  const api = { RPLidarSimulator, MAX_RANGE, FRAME_HZ, POINTS_PER_FRAME };
  global.RPLidarSim = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
