/*!
 * AGV 空间小车 · 地图构建工具 —— 核心模块
 * ----------------------------------------
 * 纯逻辑、无 DOM，可在 Node 中直接测试。
 *
 * 组成:
 *   buildWorld()      构建模拟环境 (walls/obstacles, 单位: 米, 中心为原点)
 *   AgvSim            差分驱动 AGV: 位姿积分 + 碰撞检测 + 2D 激光扫描
 *   OccupancyGrid     占用栅格建图 (log-odds 更新 + Bresenham 直线标记)
 *   LocalAssistant    本地大模型辅助 (Ollama /api/generate 或 /api/chat; 失败降级规则建议)
 *
 * 说明:
 *   - 模拟环境下小车位姿精确已知, 因此本模块直接以已知位姿做栅格建图,
 *     不含 SLAM 定位 / 扫描匹配 / 回环优化。
 *   - 本地大模型只接收文本摘要, 不接收大数组; 调用失败自动降级为规则建议。
 */

(function (global) {
  'use strict';

  // ---- 几何: 射线与线段/圆求交 (单位: 米) --------------------------------
  function rayToSegment(ox, oy, dx, dy, ax, ay, bx, by) {
    const s_dx = bx - ax, s_dy = by - ay;
    const denom = dx * s_dy - dy * s_dx;
    if (Math.abs(denom) < 1e-12) return null;
    const t = ((ax - ox) * s_dy - (ay - oy) * s_dx) / denom;
    const u = ((ax - ox) * dy - (ay - oy) * dx) / denom;
    if (t >= 0 && u >= 0 && u <= 1) return t;
    return null;
  }

  function rayToCircle(ox, oy, dx, dy, cx, cy, r) {
    const fx = ox - cx, fy = oy - cy;
    const b = 2 * (fx * dx + fy * dy);
    const c = fx * fx + fy * fy - r * r;
    const disc = b * b - 4 * c;
    if (disc < 0) return null;
    const t = (-b - Math.sqrt(disc)) / 2;
    return t >= 0 ? t : null;
  }

  /** 点到线段最近距离 */
  function pointSegmentDist(px, py, ax, ay, bx, by) {
    const abx = bx - ax, aby = by - ay;
    const len2 = abx * abx + aby * aby;
    let t = len2 ? ((px - ax) * abx + (py - ay) * aby) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const dx = px - (ax + t * abx), dy = py - (ay + t * aby);
    return Math.hypot(dx, dy);
  }

  // ---- 世界: 环境 --------------------------------------------------------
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

  /** 构建模拟环境 (单位: 米; 默认 10m x 10m 房间 + 内部障碍) */
  function buildWorld(options) {
    options = options || {};
    const half = options.half !== undefined ? options.half : 5;
    const S = half;
    const walls = [
      { ax: -S, ay: -S, bx: S, by: -S },
      { ax: S, ay: -S, bx: S, by: S },
      { ax: S, ay: S, bx: -S, by: S },
      { ax: -S, ay: S, bx: -S, by: -S },
    ];
    const obstacles = [
      // 内部隔墙(带缺口, 便于探索) — 用线段组
      { segs: [{ ax: -1.2, ay: -1.2, bx: 1.2, by: -1.2 }] },            // 横向隔墙(中偏下)
      { segs: [{ ax: 1.2, ay: -1.2, bx: 1.2, by: 1.2 }] },              // 纵向隔墙(右中)
      // 箱体
      { segs: rectSegs(-2.2, 2.6, 1.4, 0.9) },
      { segs: rectSegs(2.6, -2.8, 1.2, 0.8) },
      // 圆柱
      { circle: { cx: -2.6, cy: -2.8, r: 0.5 } },
      { circle: { cx: 3.2, cy: 2.6, r: 0.32 } },
      { circle: { cx: 0.3, cy: 3.4, r: 0.4 } },
    ];
    return { bounds: { minX: -S, minY: -S, maxX: S, maxY: S }, walls, obstacles };
  }

  // ---- AGV: 差分驱动小车 ------------------------------------------------
  class AgvSim {
    /**
     * @param {object} world  buildWorld() 返回值
     * @param {object} opts   { x,y,theta, radius, maxV, maxOmega, maxScanRange }
     */
    constructor(world, opts) {
      opts = opts || {};
      this.world = world;
      this.x = opts.x !== undefined ? opts.x : 0;
      this.y = opts.y !== undefined ? opts.y : 0;
      this.theta = opts.theta !== undefined ? opts.theta : 0;
      this.radius = opts.radius !== undefined ? opts.radius : 0.18;
      this.maxV = opts.maxV !== undefined ? opts.maxV : 0.8;
      this.maxOmega = opts.maxOmega !== undefined ? opts.maxOmega : 1.6;
      this.maxScanRange = opts.maxScanRange !== undefined ? opts.maxScanRange : 6;
      this.v = 0;
      this.omega = 0;
      this.trajectory = [{ x: this.x, y: this.y }];
      this.distance = 0;
    }

    setVelocity(v, omega) {
      this.v = Math.max(-this.maxV, Math.min(this.maxV, v));
      this.omega = Math.max(-this.maxOmega, Math.min(this.maxOmega, omega));
    }

    stop() { this.v = 0; this.omega = 0; }

    /** 圆形车体与墙/障碍碰撞检测 */
    collides(x, y) {
      const r = this.radius;
      for (const w of this.world.walls) {
        if (pointSegmentDist(x, y, w.ax, w.ay, w.bx, w.by) < r) return true;
      }
      for (const ob of this.world.obstacles) {
        if (ob.segs) {
          for (const s of ob.segs) if (pointSegmentDist(x, y, s.ax, s.ay, s.bx, s.by) < r) return true;
        }
        if (ob.circle) {
          if (Math.hypot(x - ob.circle.cx, y - ob.circle.cy) < r + ob.circle.r) return true;
        }
      }
      return false;
    }

    /** 位姿积分 + 碰撞检测 (撞到则停止) */
    step(dt) {
      if (dt <= 0) return;
      const nx = this.x + this.v * Math.cos(this.theta) * dt;
      const ny = this.y + this.v * Math.sin(this.theta) * dt;
      if (this.collides(nx, ny)) {
        this.v = 0; this.omega = 0;   // 撞墙: 停止, 不穿墙
        return;
      }
      this.x = nx; this.y = ny;
      this.theta = this.theta + this.omega * dt;
      // 归一化角度
      while (this.theta > Math.PI) this.theta -= 2 * Math.PI;
      while (this.theta < -Math.PI) this.theta += 2 * Math.PI;
      this.distance += Math.abs(this.v) * dt;
      const last = this.trajectory[this.trajectory.length - 1];
      if (Math.hypot(this.x - last.x, this.y - last.y) > 0.02) {
        this.trajectory.push({ x: this.x, y: this.y });
      }
    }

    /** 2D 激光扫描: 返回 [{angle(相对车头,rad), distance(m), valid}] */
    scan(numBeams, fovDeg) {
      const beams = numBeams || 360;
      const fov = fovDeg !== undefined ? fovDeg : 360;
      const out = [];
      const n = Math.max(4, Math.round(beams));
      for (let i = 0; i < n; i++) {
        const rel = (fov === 360 ? i * 360 / n : -fov / 2 + i * fov / (n - 1)) * Math.PI / 180;
        const ang = this.theta + rel;
        const dx = Math.cos(ang), dy = Math.sin(ang);
        let dist = this.maxScanRange;
        for (const w of this.world.walls) {
          const d = rayToSegment(this.x, this.y, dx, dy, w.ax, w.ay, w.bx, w.by);
          if (d !== null && d >= 0 && d < dist) dist = d;
        }
        for (const ob of this.world.obstacles) {
          if (ob.segs) {
            for (const s of ob.segs) {
              const d = rayToSegment(this.x, this.y, dx, dy, s.ax, s.ay, s.bx, s.by);
              if (d !== null && d >= 0 && d < dist) dist = d;
            }
          }
          if (ob.circle) {
            const d = rayToCircle(this.x, this.y, dx, dy, ob.circle.cx, ob.circle.cy, ob.circle.r);
            if (d !== null && d >= 0 && d < dist) dist = d;
          }
        }
        out.push({ angle: rel, distance: dist, valid: dist < this.maxScanRange });
      }
      return out;
    }

    reset(x, y, theta) {
      this.x = x !== undefined ? x : 0;
      this.y = y !== undefined ? y : 0;
      this.theta = theta !== undefined ? theta : 0;
      this.v = 0; this.omega = 0;
      this.distance = 0;
      this.trajectory = [{ x: this.x, y: this.y }];
    }
  }

  // ---- 占用栅格建图 -----------------------------------------------------
  class OccupancyGrid {
    /**
     * @param {object} bounds  {minX,minY,maxX,maxY} (米)
     * @param {number} resolution m/cell
     */
    constructor(bounds, resolution) {
      this.bounds = bounds;
      this.resolution = resolution;
      this.width = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) / resolution));
      this.height = Math.max(1, Math.ceil((bounds.maxY - bounds.minY) / resolution));
      this.logodds = new Float32Array(this.width * this.height); // 0=未知
      this.freeDelta = -0.35;
      this.occDelta = 0.7;
      this.clamp = 4;
      this._line = new Int32Array(this.width + this.height + 2);
    }

    cell(x, y) {
      const gx = Math.floor((x - this.bounds.minX) / this.resolution);
      const gy = Math.floor((y - this.bounds.minY) / this.resolution);
      return this.cellAt(gx, gy) ? gx + gy * this.width : -1;
    }

    cellAt(gx, gy) {
      return gx >= 0 && gy >= 0 && gx < this.width && gy < this.height;
    }

    _add(gx, gy, delta) {
      const idx = gx + gy * this.width;
      let v = this.logodds[idx] + delta;
      if (v > this.clamp) v = this.clamp;
      if (v < -this.clamp) v = -this.clamp;
      this.logodds[idx] = v;
    }

    /** Bresenham 直线: 标 free (不含终点), 终点标 occupied */
    _markLine(x0, y0, x1, y1) {
      let dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
      const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
      let err = dx + dy;
      let gx = x0, gy = y0;
      // 起点(车位置)标 free 一次
      if (this.cellAt(gx, gy)) this._add(gx, gy, this.freeDelta);
      while (!(gx === x1 && gy === y1)) {
        const e2 = 2 * err;
        if (e2 >= dy) { err += dy; gx += sx; }
        if (e2 <= dx) { err += dx; gy += sy; }
        if (!this.cellAt(gx, gy)) break;
        if (gx === x1 && gy === y1) this._add(gx, gy, this.occDelta);
        else this._add(gx, gy, this.freeDelta);
      }
    }

    /** 以已知位姿 + 激光扫描更新栅格 */
    update(pose, scan) {
      const res = this.resolution;
      const gx0 = Math.floor((pose.x - this.bounds.minX) / res);
      const gy0 = Math.floor((pose.y - this.bounds.minY) / res);
      if (!this.cellAt(gx0, gy0)) return;
      for (const s of scan) {
        if (s.distance <= 0) continue;
        const ang = pose.theta + s.angle;
        const hx = pose.x + s.distance * Math.cos(ang);
        const hy = pose.y + s.distance * Math.sin(ang);
        // 若超出边界, 截断到边界附近
        const cx = Math.max(this.bounds.minX, Math.min(this.bounds.maxX, hx));
        const cy = Math.max(this.bounds.minY, Math.min(this.bounds.maxY, hy));
        const gx1 = Math.floor((cx - this.bounds.minX) / res);
        const gy1 = Math.floor((cy - this.bounds.minY) / res);
        this._markLine(gx0, gy0, gx1, gy1);
      }
    }

    probability(idx) {
      const lo = this.logodds[idx];
      return 1 - 1 / (1 + Math.exp(lo));
    }

    /** 建图统计 */
    stats() {
      let free = 0, occupied = 0, unknown = 0;
      const total = this.logodds.length;
      for (let i = 0; i < total; i++) {
        const lo = this.logodds[i];
        if (lo === 0) unknown++;
        else if (lo > 0) occupied++;
        else free++;
      }
      return {
        total, free, occupied, unknown,
        observed: free + occupied,
        observedRatio: total ? (free + occupied) / total : 0,
        occupiedRatio: total ? occupied / total : 0,
      };
    }

    /** 最近未知区域的平均方向(相对车头, 弧度); 若无未知返回 null */
    unexploredDirection(pose) {
      let sx = 0, sy = 0, n = 0;
      const step = Math.max(1, Math.round(this.width / 60));
      for (let gy = 0; gy < this.height; gy += step) {
        for (let gx = 0; gx < this.width; gx += step) {
          if (this.logodds[gx + gy * this.width] === 0) {
            const wx = this.bounds.minX + (gx + 0.5) * this.resolution - pose.x;
            const wy = this.bounds.minY + (gy + 0.5) * this.resolution - pose.y;
            const d = Math.hypot(wx, wy);
            if (d > 0.3) { sx += wx / d; sy += wy / d; n++; }
          }
        }
      }
      if (!n) return null;
      let rel = Math.atan2(sy / n, sx / n) - pose.theta;
      while (rel > Math.PI) rel -= 2 * Math.PI;
      while (rel < -Math.PI) rel += 2 * Math.PI;
      return rel;
    }

    reset() { this.logodds.fill(0); }
  }

  // ---- 本地大模型辅助 ---------------------------------------------------
  class LocalAssistant {
    /**
     * @param {object} opts { baseUrl, model, mode('generate'|'chat'), timeoutMs, fetchImpl }
     */
    constructor(opts) {
      opts = opts || {};
      this.baseUrl = (opts.baseUrl || 'http://localhost:11434').replace(/\/+$/, '');
      this.model = opts.model || 'qwen2.5:7b';
      this.mode = opts.mode || 'generate';
      this.timeoutMs = opts.timeoutMs || 15000;
      this._fetch = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    }

    configure(opts) {
      if (opts.baseUrl) this.baseUrl = String(opts.baseUrl).replace(/\/+$/, '');
      if (opts.model) this.model = String(opts.model);
      if (opts.mode) this.mode = opts.mode;
    }

    _request(endpoint, body) {
      if (!this._fetch) return Promise.reject(new Error('当前环境无 fetch, 请用支持 fetch 的浏览器'));
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      return this._fetch(this.baseUrl + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      }).then((res) => {
        clearTimeout(timer);
        if (!res.ok) throw new Error('本地模型返回 ' + res.status);
        return res.json();
      }).catch((err) => { clearTimeout(timer); throw err; });
    }

    /** 连接测试: 返回模型列表(可用)或抛错 */
    async ping() {
      const data = await this._request('/api/tags', { method: 'GET' });
      return data && Array.isArray(data.models) ? data.models.map((m) => m.name) : [];
    }

    /** 用本地大模型生成建议 */
    async suggest(summaryText) {
      const prompt =
        '你是移动机器人地图构建助理。请根据以下建图摘要，用简洁中文给出 2~3 条可执行的下一步建议' +
        '（例如继续探索未覆盖区域、避开障碍、改变运动方向），不要编造数字，不超过 120 字：\n\n' + summaryText;
      if (this.mode === 'chat') {
        const data = await this._request('/api/chat', { model: this.model, messages: [{ role: 'user', content: prompt }], stream: false });
        const text = data && data.message && data.message.content;
        if (!text) throw new Error('本地模型无返回内容');
        return text.trim();
      }
      const data = await this._request('/api/generate', { model: this.model, prompt, stream: false });
      const text = data && data.response;
      if (!text) throw new Error('本地模型无返回内容');
      return text.trim();
    }

    /** 本地规则降级建议 (不依赖网络) */
    fallback(summary) {
      const parts = [];
      if (summary.unexploredRel !== null && summary.unexploredRel !== undefined) {
        const deg = Math.round(summary.unexploredRel * 180 / Math.PI);
        parts.push('未探索区域在当前朝向' + (deg >= 0 ? '右' : '左') + '约 ' + Math.abs(deg) + '°，可朝该方向继续探索');
      }
      if (summary.occupiedRatio > 0.35) parts.push('障碍占用偏高(' + Math.round(summary.occupiedRatio * 100) + '%)，建议降低车速或绕行');
      if (summary.coverage < 0.5) parts.push('当前覆盖率 ' + Math.round(summary.coverage * 100) + '%，建议继续巡航扩大覆盖');
      else parts.push('覆盖率 ' + Math.round(summary.coverage * 100) + '%，可尝试关闭自动巡航并人工补充');
      return parts.join('；') + '。(本地规则建议，未连接大模型)';
    }
  }

  /** 生成建图摘要文本 (供大模型/规则建议) */
  function buildSummary(grid, sim) {
    const s = grid.stats();
    const rel = grid.unexploredDirection({ x: sim.x, y: sim.y, theta: sim.theta });
    return {
      coverage: s.observedRatio,
      occupiedRatio: s.occupiedRatio,
      observedCells: s.observed,
      totalCells: s.total,
      pose: { x: +sim.x.toFixed(2), y: +sim.y.toFixed(2), theta: +sim.theta.toFixed(2) },
      travelled: +sim.distance.toFixed(2),
      unexploredRel: rel,
      text:
        'AGV 位姿 (米): x=' + sim.x.toFixed(2) + ', y=' + sim.y.toFixed(2) + ', 航向=' + (sim.theta * 180 / Math.PI).toFixed(0) + '°。' +
        '累计行驶 ' + sim.distance.toFixed(2) + ' 米。' +
        '建图统计: 总栅格 ' + s.total + ', 已观测 ' + s.observed +
        ' (' + (s.observedRatio * 100).toFixed(1) + '%), 障碍占用 ' + (s.occupiedRatio * 100).toFixed(1) + '%。' +
        (rel !== null
          ? '最近未探索区域在朝向' + (rel >= 0 ? '右' : '左') + '约 ' + Math.round(rel * 180 / Math.PI) + '°方向。'
          : '未发现未探索区域。'),
    };
  }

  const api = {
    buildWorld,
    rayToSegment, rayToCircle, pointSegmentDist,
    AgvSim, OccupancyGrid, LocalAssistant, buildSummary,
  };
  global.Agv = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
