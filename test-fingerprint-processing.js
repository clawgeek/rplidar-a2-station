'use strict';

const assert = require('node:assert/strict');
const { enhanceImage, photometricStereo, generateFingerprint } = require('./js/fingerprint.js');
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('[通过] ' + name);
}
function finite(array) { return Array.from(array).every(Number.isFinite); }
function near(actual, expected, tolerance = 1e-5) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} 与 ${expected} 差异超过 ${tolerance}`);
}
function rgbaImage(width, height, valueAt) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const k = (y * width + x) * 4;
      rgba[k] = rgba[k + 1] = rgba[k + 2] = valueAt(x, y);
      rgba[k + 3] = 255;
    }
  }
  return rgba;
}
const lights = [[0.6, 0, 0.8], [-0.6, 0, 0.8], [0, 0.6, 0.8], [0, -0.6, 0.8], [0, 0, 1]];
function render(width, height, normalAt, rho = 0.6, directions = lights) {
  return directions.map((light) => {
    const image = new Float32Array(width * height);
    const length = Math.hypot(...light);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const normal = normalAt(x, y);
        image[y * width + x] = rho * normal.reduce((sum, value, axis) => sum + value * light[axis] / length, 0);
      }
    }
    return image;
  });
}
function checkOutput(result) {
  const count = result.width * result.height;
  assert.equal(result.normals.length, count * 3);
  for (const name of ['albedo', 'heightMap', 'residual', 'valid']) assert.equal(result[name].length, count);
  for (const name of ['normals', 'albedo', 'heightMap', 'residual']) {
    assert.ok(result[name] instanceof Float32Array);
    assert.ok(finite(result[name]), name + ' 须全部有限');
  }
  assert.ok(result.valid instanceof Uint8Array);
  assert.equal(result.units, 'relative');
}

test('保留旧合成器导出兼容', () => {
  assert.ok(generateFingerprint({ width: 40, height: 40 }).points.length > 0);
});

test('纯色、黑白和透明图像不凭空生成纹理', () => {
  for (const value of [0, 64, 128, 255]) {
    const result = enhanceImage(rgbaImage(32, 30, () => value), 32, 30);
    assert.ok(finite(result.gray) && finite(result.enhanced));
    near(result.contrast, 0, 1e-7);
    near(result.sharpness, 0);
    near(result.clipping, value === 0 || value === 255 ? 1 : 0);
    for (let k = 0; k < result.gray.length; k++) near(result.enhanced[k], result.gray[k], 1e-7);
  }
  const transparent = new Uint8Array(8 * 8 * 4);
  const result = enhanceImage(transparent, 8, 8);
  assert.ok(result.enhanced.every((value) => value === 1));
});

test('严重模糊低对比输入不被增强成伪脊线', () => {
  const result = enhanceImage(rgbaImage(64, 48, (x) => 128 + Math.round(Math.cos(x / 18) * 2)), 64, 48);
  assert.ok(result.contrast < 0.01);
  for (let k = 0; k < result.gray.length; k++) near(result.enhanced[k], result.gray[k], 1e-7);
});

test('方向纹理增强来自输入，有限且限制在 0..1', () => {
  const result = enhanceImage(rgbaImage(64, 48, (x) => 128 + 48 * Math.cos(2 * Math.PI * x / 8)), 64, 48);
  assert.ok(result.contrast > 0.1 && result.sharpness > 0.05);
  assert.ok(result.gray.every((value) => value >= 0 && value <= 1));
  assert.ok(result.enhanced.every((value) => Number.isFinite(value) && value >= 0 && value <= 1));
  assert.ok(result.enhanced.some((value, k) => Math.abs(value - result.gray[k]) > 0.01));
  assert.ok(result.enhanced[24 * 64 + 24] > result.enhanced[24 * 64 + 28]);
});

test('图像尺寸、长度及非有限数据边界检查', () => {
  assert.throws(() => enhanceImage(new Uint8Array(4), 0, 1), /宽高/);
  assert.throws(() => enhanceImage(new Uint8Array(4), 2, 2), /长度/);
  assert.throws(() => enhanceImage([NaN, 0, 0, 255], 1, 1), /有限/);
  assert.throws(() => enhanceImage([-1, 0, 0, 255], 1, 1), /有限/);
  const one = enhanceImage(new Uint8Array([10, 20, 30, 255]), 1, 1);
  assert.ok(finite(one.gray) && finite(one.enhanced));
});

test('已知倾斜平面法线、反照率和相对高度梯度恢复', () => {
  const width = 25, height = 19, p = 0.17, q = -0.11;
  const length = Math.hypot(p, q, 1), normal = [-p / length, -q / length, 1 / length];
  const result = photometricStereo(render(width, height, () => normal), lights, width, height);
  checkOutput(result);
  assert.ok(result.valid.every((value) => value === 1));
  let sum = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const k = y * width + x;
      for (let axis = 0; axis < 3; axis++) near(result.normals[k * 3 + axis], normal[axis]);
      near(result.albedo[k], 0.6);
      near(result.residual[k], 0, 1e-6);
      near(result.heightMap[k], (x - (width - 1) / 2) * p + (y - (height - 1) / 2) * q, 2e-5);
      sum += result.heightMap[k];
    }
  }
  near(sum / (width * height), 0, 1e-6);
});

test('最少三光照、非单位方向和单行单列仍能恢复', () => {
  const selected = lights.slice(0, 3).map((light) => light.map((value) => value * 4));
  for (const [width, height] of [[9, 1], [1, 9], [1, 1]]) {
    const normal = [-0.1, 0.1, Math.sqrt(0.98)];
    const result = photometricStereo(render(width, height, () => normal, 0.5, selected), selected, width, height);
    checkOutput(result);
    assert.ok(result.valid.every((value) => value === 1));
    near(result.normals[0], normal[0]);
    if (width > 1) near(result.heightMap[1] - result.heightMap[0], -normal[0] / normal[2]);
    if (height > 1) near(result.heightMap[1] - result.heightMap[0], -normal[1] / normal[2]);
  }
});

test('曲面梯度采用泊松积分，而不是仅渲染法线', () => {
  const width = 20, height = 16;
  const normalAt = (x, y) => {
    const p = 0.012 * (x - 9.5), q = 0.016 * (y - 7.5), length = Math.hypot(p, q, 1);
    return [-p / length, -q / length, 1 / length];
  };
  const result = photometricStereo(render(width, height, normalAt), lights, width, height);
  checkOutput(result);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const k = y * width + x;
      if (x + 1 < width) near(result.heightMap[k + 1] - result.heightMap[k], 0.012 * (x + 0.5 - 9.5), 2e-5);
      if (y + 1 < height) near(result.heightMap[k + width] - result.heightMap[k], 0.016 * (y + 0.5 - 7.5), 2e-5);
    }
  }
});

test('秩不足、近共线病态光照和零向量被拒绝', () => {
  const images = [new Float32Array([0.4]), new Float32Array([0.4]), new Float32Array([0.4])];
  assert.throws(() => photometricStereo(images, [[0, 0, 1], [0, 0, 1], [0, 0, 1]], 1, 1), /秩不足/);
  assert.throws(() => photometricStereo(images, [[0, 0, 1], [1e-8, 0, 1], [0, 1e-8, 1]], 1, 1), /秩不足/);
  assert.throws(() => photometricStereo(images, [[0, 0, 0], lights[1], lights[2]], 1, 1), /不得为零/);
  assert.throws(() => photometricStereo(images, [[NaN, 0, 1], lights[1], lights[2]], 1, 1), /有限/);
});

test('暗区、饱和区和有效光照不足不产生假高度', () => {
  const width = 8, height = 7;
  for (const value of [0, 1]) {
    const images = lights.map(() => new Float32Array(width * height).fill(value));
    const result = photometricStereo(images, lights, width, height);
    checkOutput(result);
    assert.ok(result.valid.every((v) => v === 0));
    assert.ok(result.heightMap.every((v) => v === 0));
  }
  const images = render(width, height, () => [0, 0, 1]);
  images[0].fill(0); images[1].fill(1); images[2].fill(0);
  const result = photometricStereo(images, lights, width, height);
  assert.ok(result.valid.every((v) => v === 0));
});

test('冗余光照过滤单幅饱和观测，掩码空洞不跨区补高度', () => {
  const width = 11, height = 8, normal = [-0.1, 0, Math.sqrt(0.99)];
  const images = render(width, height, () => normal);
  images[0].fill(1);
  for (const image of images) for (let y = 0; y < height; y++) image[y * width + 5] = 0;
  const result = photometricStereo(images, lights, width, height);
  checkOutput(result);
  let leftSum = 0, rightSum = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const k = y * width + x;
      if (x === 5) { assert.equal(result.valid[k], 0); assert.equal(result.heightMap[k], 0); }
      else {
        assert.equal(result.valid[k], 1);
        near(result.normals[k * 3], normal[0]);
        if (x < 5) leftSum += result.heightMap[k]; else rightSum += result.heightMap[k];
      }
    }
  }
  near(leftSum, 0); near(rightSum, 0);
});

test('非 Lambertian 残差过高与背向法线被掩蔽', () => {
  const images = render(1, 1, () => [0, 0, 1]);
  images[4][0] = 0.1;
  const result = photometricStereo(images, lights, 1, 1, { maxResidual: 0.01 });
  assert.equal(result.valid[0], 0);
  assert.ok(result.residual[0] > 0.01);
  const backLights = [[0.6, 0, -0.8], [-0.6, 0, -0.8], [0, 0.6, -0.8]];
  const back = photometricStereo(render(1, 1, () => [0, 0, -1], 0.5, backLights), backLights, 1, 1);
  assert.equal(back.valid[0], 0);
});

test('光度立体输入边界和选项验证', () => {
  const images = render(2, 2, () => [0, 0, 1]);
  assert.throws(() => photometricStereo(images.slice(0, 2), lights.slice(0, 2), 2, 2), /至少/);
  assert.throws(() => photometricStereo(images, lights.slice(0, 3), 2, 2), /数量/);
  assert.throws(() => photometricStereo(images, lights, 2.5, 2), /宽高/);
  assert.throws(() => photometricStereo(images, lights, 3, 2), /匹配/);
  assert.throws(() => photometricStereo(images, lights, 2, 2, { iterations: 1.5 }), /整数/);
  assert.throws(() => photometricStereo(images, lights, 2, 2, { darkThreshold: 0.99 }), /暗阈值/);
  assert.throws(() => photometricStereo(images, lights, 2, 2, { tolerance: NaN }), /选项/);
  images[0][0] = NaN;
  assert.throws(() => photometricStereo(images, lights, 2, 2), /有限/);
  images[0][0] = 1.2;
  assert.throws(() => photometricStereo(images, lights, 2, 2), /有限/);
});

test('实际 Worker 入口处理计算消息并拒绝未知任务', () => {
  const fs = require('node:fs'), vm = require('node:vm');
  // Use an actual scope instance: a contextified global proxy is not a host Object instance.
  class WorkerGlobalScope {}
  const self = new WorkerGlobalScope();
  const scope = { Float32Array, Float64Array, Uint8Array, Uint8ClampedArray, WorkerGlobalScope, self };
  let message;
  self.postMessage = (data) => { message = data; };
  vm.createContext(scope);
  vm.runInContext(fs.readFileSync(require.resolve('./js/fingerprint.js'), 'utf8'), scope);
  assert.equal(typeof self.onmessage, 'function');
  self.onmessage({ data: { method: 'enhanceImage', args: [rgbaImage(8, 8, () => 128), 8, 8] } });
  assert.equal(message.result.enhanced.length, 64);
  self.onmessage({ data: { method: 'invalid', args: [] } });
  assert.match(message.error, /未知/);
});

console.log(`\n真实图像处理专项测试：${passed} 项通过`);
