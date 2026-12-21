/* ============================================================
   指纹算法 · 真实图像增强 + 标定光度立体 + 旧版合成演示
   纯算法模块, 无 DOM 依赖 (可在 Node 中直接测试)
   enhanceImage() / photometricStereo() 不调用合成链路。

   以下为保留兼容的合成演示链路（不是实测数据）:
     phaseAt()            指纹方向场(相位) —— 斗型/箕型/弓型
     generateFingerprint() 手指椭圆区域采样 -> 3D 点云 (x,y,z,intensity)
     detectMinutiae()      骨架化后检测脊线端点/分叉 (minutiae)
     project3D()           正交投影(绕Y旋转+绕X倾斜) + 高度/深度着色
   ============================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Fingerprint = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---- 指纹类型 ----------------------------------------------------------
  const TYPES = Object.freeze({ WHORL: 'whorl', LOOP: 'loop', ARCH: 'arch' });

  // ---- 确定性伪随机 (mulberry32, 可复现) ---------------------------------
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---- 相位场: 指纹方向模型 (x,y 归一化到 [-1,1]) ------------------------
  function phaseAt(x, y, type, cfg) {
    // 低频扰动: 使纹路自然弯曲(确定性)
    const px = Math.sin(x * 3.1 + cfg.s1) * 0.35 + Math.sin(x * 1.7 + y * 2.3 + cfg.s2) * 0.25;
    const py = Math.sin(y * 2.9 + cfg.s3) * 0.3 + Math.cos(y * 1.9 + x * 1.5 + cfg.s4) * 0.2;
    switch (type) {
      case TYPES.WHORL: { // 斗型: 同心椭圆环
        const r = Math.sqrt(x * x + y * y);
        return r * cfg.density + (px * 0.3 + py * 0.2);
      }
      case TYPES.LOOP: { // 箕型: 同心 + 一侧开口
        const dx = x - 0.16, dy = y + 0.08;
        const r = Math.sqrt(dx * dx + dy * dy * 1.18);
        let ph = r * cfg.density;
        if (y > 0.08) ph += 0.55 * (y - 0.08); // 下侧纹路渐平/开口
        return ph + px * 0.26 + py * 0.16;
      }
      case TYPES.ARCH: { // 弓型: 水平拱形(中心上拱)
        return (y + 0.38 * x * x) * cfg.density + px * 0.22;
      }
    }
    return 0;
  }

  /**
   * 生成指纹: 在手指椭圆区域内采样网格点, 输出 3D 点云与纹理网格。
   * @param {object} opts { type, width, height, density, seed }
   * @returns {object} { points:[{x,y,z,i}], grid:Float32Array, valid:Uint8Array,
   *                      width, height, ax, ay, cx, cy, minZ, maxZ }
   */
  function generateFingerprint(opts) {
    opts = opts || {};
    const type = opts.type || TYPES.WHORL;
    const width = Math.max(40, Math.round(opts.width || 160));
    const height = Math.max(40, Math.round(opts.height || 224));
    const density = opts.density || 9;
    const seed = (opts.seed >>> 0) || 1234;
    const rand = mulberry32(seed);
    const cfg = {
      density,
      s1: rand() * 6.283, s2: rand() * 6.283,
      s3: rand() * 6.283, s4: rand() * 6.283,
    };
    const ax = width * 0.44, ay = height * 0.46;
    const cx = width / 2, cy = height / 2;
    const grid = new Float32Array(width * height).fill(NaN);
    const valid = new Uint8Array(width * height);
    const points = [];
    let minZ = Infinity, maxZ = -Infinity;
    for (let j = 0; j < height; j++) {
      for (let i = 0; i < width; i++) {
        const nx = (i - cx) / ax;
        const ny = (j - cy) / ay;
        const rr = Math.sqrt(nx * nx + ny * ny);
        if (rr > 1.0) continue; // 椭圆外
        const I = Math.sin(phaseAt(nx, ny, type, cfg) * Math.PI);
        const env = Math.max(0, 1 - rr * rr * 0.5); // 手指曲面包络(边缘下降)
        const z = I * 0.5 * env + env * 0.32;       // 脊凸谷凹 + 曲面
        const k = j * width + i;
        grid[k] = I;
        valid[k] = 1;
        points.push({ x: i - cx, y: cy - j, z: z, i: (I + 1) / 2 });
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
    return { points, grid, valid, width, height, ax, ay, cx, cy, minZ, maxZ };
  }

  // ---- 骨架化 (Zhang-Suen 细化) ------------------------------------------
  // 输入: 二值脊线图 ridge(Uint8Array), 输出骨架 (原地)
  function skeletonize(ridge, w, h) {
    let changed = true, iter = 0;
    const idx = (x, y) => y * w + x;
    while (changed && iter < 64) {
      changed = false; iter++;
      // 两趟子迭代 (Zhang-Suen: 先删 P1, 后删 P2)
      for (let pass = 0; pass < 2; pass++) {
        const toDelete = [];
        for (let y = 1; y < h - 1; y++) {
          for (let x = 1; x < w - 1; x++) {
            const k = idx(x, y);
            if (!ridge[k]) continue;
            const p2 = ridge[idx(x, y - 1)], p3 = ridge[idx(x + 1, y - 1)];
            const p4 = ridge[idx(x + 1, y)], p5 = ridge[idx(x + 1, y + 1)];
            const p6 = ridge[idx(x, y + 1)], p7 = ridge[idx(x - 1, y + 1)];
            const p8 = ridge[idx(x - 1, y)], p9 = ridge[idx(x - 1, y - 1)];
            // 8 邻域脊线数
            const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
            if (B < 2 || B > 6) continue;
            // 0->1 跃迁数 (A)
            const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
            let A = 0;
            for (let q = 0; q < 8; q++) if (seq[q] === 0 && seq[q + 1] === 1) A++;
            if (A !== 1) continue;
            if (pass === 0) {
              if (p2 * p4 * p6 !== 0) continue;
              if (p4 * p6 * p8 !== 0) continue;
            } else {
              if (p2 * p4 * p8 !== 0) continue;
              if (p2 * p6 * p8 !== 0) continue;
            }
            toDelete.push(k);
          }
        }
        for (let i = 0; i < toDelete.length; i++) ridge[toDelete[i]] = 0;
        if (toDelete.length) changed = true;
      }
    }
    return ridge;
  }

  function _neighbors8(ridge, w, h, x, y) {
    const out = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (ridge[ny * w + nx]) out.push([nx, ny]);
      }
    }
    return out;
  }

  // 短枝修剪: 删除从端点出发、长度<=maxLen 且另一头为分叉的毛刺
  function pruneSpurs(ridge, w, h, maxLen) {
    for (let pass = 0; pass < 3; pass++) {
      const toDelete = [];
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const k = y * w + x;
          if (!ridge[k]) continue;
          if (_neighbors8(ridge, w, h, x, y).length !== 1) continue; // 仅端点
          // 从端点沿骨架走, 直到分叉/超长
          let cx0 = x, cy0 = y, prev = null, len = 0, hit = false;
          const path = [[x, y]];
          while (len <= maxLen) {
            const nb = _neighbors8(ridge, w, h, cx0, cy0);
            if (nb.length >= 3) { hit = true; break; } // 到达分叉
            const next = nb.find((n) => !prev || !(n[0] === prev[0] && n[1] === prev[1]));
            if (!next) break;
            prev = [cx0, cy0]; cx0 = next[0]; cy0 = next[1];
            path.push([cx0, cy0]); len++;
          }
          if (hit && len <= maxLen) for (const p of path) toDelete.push(p[1] * w + p[0]);
        }
      }
      if (!toDelete.length) break;
      for (const k of toDelete) ridge[k] = 0;
    }
    return ridge;
  }

  /**
   * 特征点检测: 对指纹纹理骨架化+短枝修剪后, 找脊线端点(邻域=1)与分叉点(邻域>=3)。
   * @returns {Array<{x,y,type}>} type: 'ridge_end'|'bifurcation'
   */
  function detectMinutiae(grid, valid, w, h) {
    // 二值化脊线
    const ridge = new Uint8Array(w * h);
    for (let k = 0; k < grid.length; k++) {
      if (valid[k] && grid[k] > 0.02) ridge[k] = 1;
    }
    skeletonize(ridge, w, h);
    pruneSpurs(ridge, w, h, 4);
    const raw = [];
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const k = y * w + x;
        if (!ridge[k]) continue;
        let n = 0;
        n += ridge[k - 1] + ridge[k + 1] + ridge[k - w] + ridge[k + w];
        n += ridge[k - w - 1] + ridge[k - w + 1] + ridge[k + w - 1] + ridge[k + w + 1];
        if (n === 1) raw.push({ x, y, type: 'ridge_end' });
        else if (n >= 3) raw.push({ x, y, type: 'bifurcation' });
      }
    }
    // 聚类去重 (半径 r 内合并, 取强度优先)
    const R = 6;
    const merged = [];
    const used = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      if (used[i]) continue;
      const a = raw[i];
      let bx = a.x, by = a.y, count = 1, kind = a.type;
      for (let j = i + 1; j < raw.length; j++) {
        if (used[j]) continue;
        const b = raw[j];
        const dx = b.x - a.x, dy = b.y - a.y;
        if (dx * dx + dy * dy <= R * R) { used[j] = 1; bx += b.x; by += b.y; count++; }
      }
      used[i] = 1;
      merged.push({ x: bx / count, y: by / count, type: kind });
    }
    return merged;
  }

  // ---- 3D 正交投影 -------------------------------------------------------
  // 先绕 Y 旋转(angleY), 再绕 X 倾斜(angleX), 正交投影到屏幕。
  function project3D(points, angleY, angleX, scale, cx, cy) {
    const cy0 = Math.cos(angleY), sy0 = Math.sin(angleY);
    const cx0 = Math.cos(angleX), sx0 = Math.sin(angleX);
    const out = new Array(points.length);
    let minD = Infinity, maxD = -Infinity;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      const xr = p.x * cy0 + p.z * sy0;
      const zr = -p.x * sy0 + p.z * cy0;
      const yr = p.y * cx0 - zr * sx0;
      const depth = p.y * sx0 + zr * cx0;
      out[i] = {
        x: cx + xr * scale,
        y: cy - yr * scale,
        z: p.z,
        d: depth,
      };
      if (depth < minD) minD = depth;
      if (depth > maxD) maxD = depth;
    }
    return { pts: out, minD, maxD };
  }

  // ---- 颜色映射: 高度 z + 深度 depth -> [r,g,b] --------------------------
  // 深蓝(谷/远) -> 青 -> 暖黄(脊/近)
  function colorFor(z, depth, zMin, zMax, dMin, dMax) {
    const zt = zMax > zMin ? (z - zMin) / (zMax - zMin) : 0.5;
    const dt = dMax > dMin ? (depth - dMin) / (dMax - dMin) : 0.5;
    const t = Math.max(0, Math.min(1, zt * 0.78 + dt * 0.22));
    // 三段渐变
    let r, g, b;
    if (t < 0.5) {
      const k = t / 0.5;
      r = 20 + 20 * k; g = 70 + 120 * k; b = 160 + 90 * k;
    } else {
      const k = (t - 0.5) / 0.5;
      r = 40 + 190 * k; g = 190 + 60 * k; b = 250 - 190 * k;
    }
    return [r | 0, g | 0, b | 0];
  }

  function imageSize(width, height) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
        !Number.isSafeInteger(width * height) || width * height > 16777216) {
      throw new RangeError('图像宽高必须为正整数，像素总数不得超过 16777216');
    }
    return width * height;
  }

  // 积分图实现截断边界的局部均值，避免边界重复采样放大纹理。
  function localMean(values, width, height, radius) {
    const stride = width + 1;
    const integral = new Float64Array(stride * (height + 1));
    for (let y = 0; y < height; y++) {
      let row = 0;
      for (let x = 0; x < width; x++) {
        row += values[y * width + x];
        integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + row;
      }
    }
    const out = new Float32Array(values.length);
    for (let y = 0; y < height; y++) {
      const y0 = Math.max(0, y - radius), y1 = Math.min(height, y + radius + 1);
      for (let x = 0; x < width; x++) {
        const x0 = Math.max(0, x - radius), x1 = Math.min(width, x + radius + 1);
        out[y * width + x] = (integral[y1 * stride + x1] - integral[y0 * stride + x1] -
          integral[y1 * stride + x0] + integral[y0 * stride + x0]) / ((x1 - x0) * (y1 - y0));
      }
    }
    return out;
  }

  /**
   * 真实 RGBA 的简化方向增强：局部均值/方差归一化、结构张量、零直流方向 Gabor。
   * 固定 8 像素周期、12 个方向，不估计脊线频率，不是完整 Hong 1998 复现。
   * 只过滤输入信号，不调用合成器；无纹理区不增强。透明像素按白底合成。
   * contrast=原灰度标准差；sharpness=原灰度 RMS 梯度；clipping=近黑/近白占比。
   */
  function enhanceImage(rgba, width, height) {
    const count = imageSize(width, height);
    if (!rgba || rgba.length !== count * 4) throw new RangeError('RGBA 数据长度与宽高不符');
    const gray = new Float32Array(count), square = new Float32Array(count);
    let sum = 0, sum2 = 0, clipped = 0;
    for (let k = 0; k < count; k++) {
      const offset = k * 4;
      for (let c = 0; c < 4; c++) {
        if (!Number.isFinite(rgba[offset + c]) || rgba[offset + c] < 0 || rgba[offset + c] > 255) {
          throw new RangeError('RGBA 值必须为 0..255 的有限数');
        }
      }
      const alpha = rgba[offset + 3] / 255;
      const value = ((0.2126 * rgba[offset] + 0.7152 * rgba[offset + 1] +
        0.0722 * rgba[offset + 2]) / 255) * alpha + 1 - alpha;
      gray[k] = value; square[k] = value * value;
      sum += value; sum2 += value * value;
      if (value <= 0.01 || value >= 0.99) clipped++;
    }
    const mean = localMean(gray, width, height, 8);
    const meanSquare = localMean(square, width, height, 8);
    const normalized = new Float32Array(count), strength = new Float32Array(count);
    const xx = new Float32Array(count), xy = new Float32Array(count), yy = new Float32Array(count);
    let gradientEnergy = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const k = y * width + x;
        const deviation = Math.sqrt(Math.max(0, meanSquare[k] - mean[k] * mean[k]));
        // 对低对比区域软门控，避免将量化噪声或严重模糊强行拉成脊线。
        strength[k] = Math.max(0, Math.min(1, (deviation - 0.015) / 0.06));
        const adjusted = 0.5 + 0.16 * (gray[k] - mean[k]) / Math.max(0.04, deviation);
        normalized[k] = Math.max(0, Math.min(1, gray[k] + strength[k] * (adjusted - gray[k])));
        const gx = (gray[y * width + Math.min(width - 1, x + 1)] -
          gray[y * width + Math.max(0, x - 1)]) * 0.5;
        const gy = (gray[Math.min(height - 1, y + 1) * width + x] -
          gray[Math.max(0, y - 1) * width + x]) * 0.5;
        xx[k] = gx * gx; xy[k] = gx * gy; yy[k] = gy * gy;
        gradientEnergy += gx * gx + gy * gy;
      }
    }
    const tensorXX = localMean(xx, width, height, 4);
    const tensorXY = localMean(xy, width, height, 4);
    const tensorYY = localMean(yy, width, height, 4);
    const radius = 5, bins = 12, kernels = [];
    for (let bin = 0; bin < bins; bin++) {
      const angle = bin * Math.PI / bins, kernel = [];
      let dc = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const across = dx * Math.cos(angle) + dy * Math.sin(angle);
          const along = -dx * Math.sin(angle) + dy * Math.cos(angle);
          const value = Math.exp(-(across * across / 8 + along * along / 18)) * Math.cos(2 * Math.PI * across / 8);
          kernel.push(value); dc += value;
        }
      }
      dc /= kernel.length;
      let norm = 0;
      for (let j = 0; j < kernel.length; j++) { kernel[j] -= dc; norm += Math.abs(kernel[j]); }
      kernels.push(kernel.map((value) => value / norm));
    }
    const enhanced = new Float32Array(normalized);
    for (let y = radius; y < height - radius; y++) {
      for (let x = radius; x < width - radius; x++) {
        const k = y * width + x;
        if (!strength[k]) continue;
        const a = tensorXX[k] - tensorYY[k], b = 2 * tensorXY[k];
        const coherence = Math.hypot(a, b) / (tensorXX[k] + tensorYY[k] + 1e-12);
        const angle = (0.5 * Math.atan2(b, a) + Math.PI) % Math.PI;
        const kernel = kernels[Math.round(angle * bins / Math.PI) % bins];
        let response = 0, j = 0;
        for (let dy = -radius; dy <= radius; dy++) {
          for (let dx = -radius; dx <= radius; dx++) response += kernel[j++] * normalized[(y + dy) * width + x + dx];
        }
        enhanced[k] = Math.max(0, Math.min(1, normalized[k] + 0.7 * strength[k] * coherence * response));
      }
    }
    return { width, height, gray, enhanced,
      contrast: Math.sqrt(Math.max(0, sum2 / count - (sum / count) ** 2)),
      sharpness: Math.sqrt(gradientEnergy / count), clipping: clipped / count };
  }

  // 对称 3×3 法方程求逆，并用无穷范数条件数上界拒绝病态光照。
  function invertLighting(matrix, maxCondition) {
    const [a, b, c, d, e, f] = matrix;
    const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d;
    const D = a * f - c * c, E = b * c - a * e, F = a * d - b * b;
    const det = a * A + b * B + c * C;
    if (!(det > 0) || !Number.isFinite(det)) return null;
    const inverse = [A / det, B / det, C / det, D / det, E / det, F / det];
    const matrixNorm = Math.max(Math.abs(a) + Math.abs(b) + Math.abs(c),
      Math.abs(b) + Math.abs(d) + Math.abs(e), Math.abs(c) + Math.abs(e) + Math.abs(f));
    const inverseNorm = Math.max(Math.abs(inverse[0]) + Math.abs(inverse[1]) + Math.abs(inverse[2]),
      Math.abs(inverse[1]) + Math.abs(inverse[3]) + Math.abs(inverse[4]),
      Math.abs(inverse[2]) + Math.abs(inverse[4]) + Math.abs(inverse[5]));
    return Number.isFinite(inverseNorm) && matrixNorm * inverseNorm <= maxCondition ? inverse : null;
  }

  function lightingMatrix(lights) {
    const matrix = [0, 0, 0, 0, 0, 0];
    for (const [x, y, z] of lights) {
      matrix[0] += x * x; matrix[1] += x * y; matrix[2] += x * z;
      matrix[3] += y * y; matrix[4] += y * z; matrix[5] += z * z;
    }
    return matrix;
  }

  // 最小化有效相邻像素的高度差与梯度差：图拉普拉斯（自然 Neumann 边界）。
  // 共轭梯度迭代不引入补纹理；无效像素保持 0，各连通区域分别去均值。
  function integrateNormals(normals, valid, width, height, iterations, tolerance) {
    const count = valid.length, rhs = new Float64Array(count), degree = new Uint8Array(count);
    const heightMap = new Float32Array(count);
    function edges(visit) {
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const k = y * width + x;
          if (!valid[k]) continue;
          if (x + 1 < width && valid[k + 1]) visit(k, k + 1, 0);
          if (y + 1 < height && valid[k + width]) visit(k, k + width, 1);
        }
      }
    }
    edges((i, j, axis) => {
      const delta = -0.5 * (normals[i * 3 + axis] / normals[i * 3 + 2] +
        normals[j * 3 + axis] / normals[j * 3 + 2]);
      rhs[i] -= delta; rhs[j] += delta; degree[i]++; degree[j]++;
    });
    const z = new Float64Array(count), r = new Float64Array(rhs), direction = new Float64Array(rhs);
    const product = new Float64Array(count);
    let rr = 0;
    for (const value of r) rr += value * value;
    const target = Math.max(1e-24, rr * tolerance * tolerance);
    for (let iteration = 0; iteration < iterations && rr > target; iteration++) {
      for (let k = 0; k < count; k++) product[k] = degree[k] * direction[k];
      edges((i, j) => { product[i] -= direction[j]; product[j] -= direction[i]; });
      let denominator = 0;
      for (let k = 0; k < count; k++) denominator += direction[k] * product[k];
      if (!(denominator > 1e-30)) break;
      const alpha = rr / denominator;
      let nextRR = 0;
      for (let k = 0; k < count; k++) {
        z[k] += alpha * direction[k]; r[k] -= alpha * product[k]; nextRR += r[k] * r[k];
      }
      const beta = nextRR / rr;
      for (let k = 0; k < count; k++) direction[k] = r[k] + beta * direction[k];
      rr = nextRR;
    }
    const visited = new Uint8Array(count);
    for (let start = 0; start < count; start++) {
      if (!valid[start] || visited[start]) continue;
      const component = [start];
      visited[start] = 1;
      let sum = 0;
      for (let at = 0; at < component.length; at++) {
        const k = component[at], x = k % width;
        sum += z[k];
        const neighbors = [];
        if (x > 0) neighbors.push(k - 1);
        if (x + 1 < width) neighbors.push(k + 1);
        if (k >= width) neighbors.push(k - width);
        if (k + width < count) neighbors.push(k + width);
        for (const j of neighbors) {
          if (valid[j] && !visited[j]) { visited[j] = 1; component.push(j); }
        }
      }
      const mean = sum / component.length;
      for (const k of component) heightMap[k] = z[k] - mean;
    }
    return heightMap;
  }

  /**
   * 已标定、等辐照度光照的 Lambertian 最小二乘光度立体。
   * images 必须是已配准、相同曝光、线性强度 0..1（不是 gamma 编码或增强图）。
   * lights 为朝向光源的方向，内部单位化；无曝光/光强校准、透视校正或绝对尺度恢复。
   * options: darkThreshold=.01, saturationThreshold=.99, minNz=.05,
   * maxResidual=.08（有效观测 RMS）, maxCondition=1e5（法方程条件数上界）,
   * iterations=500（泊松共轭梯度上限）, tolerance=1e-6（相对残差）。
   * 无效像素的法线、反照率、高度为 0；valid 才是有效性依据。
   */
  function photometricStereo(images, lights, width, height, options) {
    const count = imageSize(width, height);
    if (!Array.isArray(images) || images.length < 3 || !Array.isArray(lights) || lights.length !== images.length) {
      throw new RangeError('至少需要三幅图像，且图像数量必须与光照方向数量一致');
    }
    options = options || {};
    const readOption = (name, fallback, min, max) => {
      const value = options[name] === undefined ? fallback : options[name];
      if (!Number.isFinite(value) || value < min || value > max) throw new RangeError('无效的选项：' + name);
      return value;
    };
    const dark = readOption('darkThreshold', 0.01, 0, 1);
    const saturation = readOption('saturationThreshold', 0.99, 0, 1);
    const minNz = readOption('minNz', 0.05, 0.0001, 1);
    const maxResidual = readOption('maxResidual', 0.08, 0, 1);
    const maxCondition = readOption('maxCondition', 1e5, 1, 1e8);
    const iterations = readOption('iterations', 500, 1, 10000);
    const tolerance = readOption('tolerance', 1e-6, 1e-10, 0.1);
    if (dark >= saturation || !Number.isInteger(iterations)) throw new RangeError('暗阈值须低于饱和阈值，迭代次数须为整数');
    for (const image of images) {
      if (!(image instanceof Float32Array) || image.length !== count) throw new RangeError('图像须为与宽高匹配的 Float32Array');
      for (const value of image) {
        if (!Number.isFinite(value) || value < 0 || value > 1) throw new RangeError('图像强度须为 0..1 的有限数');
      }
    }
    const directions = lights.map((light) => {
      if (!light || light.length !== 3 || !Array.from(light).every(Number.isFinite)) throw new RangeError('光照方向须为三个有限数');
      const length = Math.hypot(light[0], light[1], light[2]);
      if (!Number.isFinite(length) || length < 1e-12) throw new RangeError('光照方向不得为零或数值溢出');
      return Array.from(light, (value) => value / length);
    });
    const fullInverse = invertLighting(lightingMatrix(directions), maxCondition);
    if (!fullInverse) throw new RangeError('光照方向秩不足或条件数过高，无法恢复三维法线');
    const normals = new Float32Array(count * 3), albedo = new Float32Array(count);
    const residual = new Float32Array(count), valid = new Uint8Array(count);
    for (let k = 0; k < count; k++) {
      const usable = [], usedLights = [], rhs = [0, 0, 0];
      for (let j = 0; j < images.length; j++) {
        const value = images[j][k];
        if (value <= dark || value >= saturation) continue;
        usable.push(j); usedLights.push(directions[j]);
        for (let axis = 0; axis < 3; axis++) rhs[axis] += directions[j][axis] * value;
      }
      if (usable.length < 3) continue;
      const inverse = usable.length === images.length ? fullInverse : invertLighting(lightingMatrix(usedLights), maxCondition);
      if (!inverse) continue;
      const [a, b, c, d, e, f] = inverse;
      const gx = a * rhs[0] + b * rhs[1] + c * rhs[2];
      const gy = b * rhs[0] + d * rhs[1] + e * rhs[2];
      const gz = c * rhs[0] + e * rhs[1] + f * rhs[2];
      const rho = Math.hypot(gx, gy, gz);
      let error = 0;
      for (const j of usable) {
        const light = directions[j];
        error += (light[0] * gx + light[1] * gy + light[2] * gz - images[j][k]) ** 2;
      }
      const rms = Math.sqrt(error / usable.length);
      residual[k] = Number.isFinite(rms) ? rms : 0;
      if (!Number.isFinite(rho) || rho <= 1e-8 || gz / rho < minNz || !Number.isFinite(rms) || rms > maxResidual) continue;
      normals[k * 3] = gx / rho; normals[k * 3 + 1] = gy / rho; normals[k * 3 + 2] = gz / rho;
      albedo[k] = rho; valid[k] = 1;
    }
    const heightMap = integrateNormals(normals, valid, width, height, iterations, tolerance);
    return { normals, albedo, heightMap, residual, valid, width, height, units: 'relative' };
  }

  return {
    TYPES,
    mulberry32,
    phaseAt,
    generateFingerprint,
    skeletonize,
    detectMinutiae,
    project3D,
    colorFor,
    enhanceImage,
    photometricStereo,
  };
});

// 专用计算 Worker：避免增强/泊松积分阻塞页面停止按钮。
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = function (event) {
    try {
      const job = event.data;
      if (!job || !['enhanceImage', 'photometricStereo'].includes(job.method)) throw new Error('未知计算任务');
      const result = self.Fingerprint[job.method].apply(null, job.args);
      self.postMessage({ result });
    } catch (error) { self.postMessage({ error: error.message }); }
  };
}
