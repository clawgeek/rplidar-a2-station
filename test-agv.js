/*!
 * AGV 地图构建工具 —— 专项测试 (Node)
 * 运动模型 / 激光 / 占用栅格 / 本地大模型(mock) / 视图冒烟
 */
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const A = require(path.join(__dirname, 'js/agv.js'));

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('[通过] ' + name); }
  catch (e) { failed++; console.log('[失败] ' + name + '  => ' + (e && e.message ? e.message : e)); }
}
function near(a, b, t) { assert.ok(Math.abs(a - b) <= (t || 1e-6), a + ' vs ' + b); }

const world = A.buildWorld();

async function run() {
  await test('差分驱动: 直行前进 x 增加, 原地转 theta 增加', () => {
    const sim = new A.AgvSim(world, { x: 0, y: 0, theta: 0 });
    sim.setVelocity(0.5, 0);
    sim.step(1);
    assert.ok(sim.x > 0.4 && sim.x < 0.6, 'x=' + sim.x);
    near(sim.y, 0, 1e-9);
    sim.setVelocity(0, 1.0);
    sim.step(1);
    assert.ok(Math.abs(sim.theta - 1.0) < 1e-6, 'theta=' + sim.theta);
  });

  await test('差分驱动: 朝墙行驶撞到后停止, 不穿墙', () => {
    const sim = new A.AgvSim(world, { x: 0, y: 0, theta: 0 });
    sim.setVelocity(0.8, 0);
    for (let i = 0; i < 200; i++) sim.step(0.05);
    assert.ok(sim.x < world.bounds.maxX, 'x=' + sim.x);
    assert.ok(Math.abs(sim.v) < 1e-9, '撞墙后应停止 v=' + sim.v);
  });

  await test('激光: 命中内部隔墙与北墙距离正确', () => {
    const sim = new A.AgvSim(world, { x: 0, y: 0, theta: 0 });
    const scan = sim.scan(360, 360);
    const hitRight = scan.find((s) => Math.abs(s.angle) < 0.02);
    assert.ok(hitRight, '应有朝右光束');
    near(hitRight.distance, 1.2, 0.05);                 // 命中纵向隔墙 x=1.2
    const sim60 = new A.AgvSim(world, { x: 0, y: 0, theta: 60 * Math.PI / 180 });
    const s60 = sim60.scan(90, 90).find((s) => Math.abs(s.angle) < 0.02);
    // 60° 朝北墙 y=5 的斜距 = 5 / sin(60°) ≈ 5.77
    near(s60.distance, 5 / Math.sin(60 * Math.PI / 180), 0.15);
  });

  await test('占用栅格: 尺寸/分辨率正确, 命中占位、路径可通行', () => {
    const grid = new A.OccupancyGrid(world.bounds, 0.1);
    assert.equal(grid.width, 100);
    assert.equal(grid.height, 100);
    const sim = new A.AgvSim(world, { x: 0, y: 0, theta: 0 });
    const scan = sim.scan(360, 360);
    grid.update({ x: sim.x, y: sim.y, theta: sim.theta }, scan);
    const s = grid.stats();
    assert.ok(s.observed > 0, '应有观测');
    assert.ok(s.observedRatio > 0, '覆盖率>0');
    const hitIdx = grid.cell(0, 3.1);                    // 圆柱(0.3,3.4,0.4) 命中点 y≈3.136
    assert.ok(hitIdx >= 0 && grid.logodds[hitIdx] > 0, '命中点应 occupied, lo=' + (hitIdx >= 0 ? grid.logodds[hitIdx] : 'cell无效'));
    const midIdx = grid.cell(0, 2.5);
    assert.ok(midIdx >= 0 && grid.logodds[midIdx] < 0, '路径应 free, lo=' + (midIdx >= 0 ? grid.logodds[midIdx] : 'cell无效'));
    const rel = grid.unexploredDirection({ x: sim.x, y: sim.y, theta: sim.theta });
    assert.ok(typeof rel === 'number' && Number.isFinite(rel), '应有未探索方向');
  });

  await test('占用栅格: 复位后全部未知', () => {
    const grid = new A.OccupancyGrid(world.bounds, 0.2);
    grid.reset();
    assert.ok(grid.logodds.every((v) => v === 0));
  });

  await test('本地大模型: generate 成功返回文本', async () => {
    const ass = new A.LocalAssistant({
      baseUrl: 'http://localhost:11434', model: 'test', mode: 'generate',
      fetchImpl: async (url, opts) => {
        assert.ok(url.startsWith('http://localhost:11434/api/generate'));
        const body = JSON.parse(opts.body);
        assert.equal(body.model, 'test');
        assert.ok(/AGV|建图/.test(body.prompt));
        return { ok: true, json: async () => ({ response: '建议继续探索右侧。' }) };
      },
    });
    const text = await ass.suggest('AGV 建图摘要测试');
    assert.match(text, /建议/);
  });

  await test('本地大模型: chat 模式返回 message.content', async () => {
    const ass = new A.LocalAssistant({
      baseUrl: 'http://localhost:11434', model: 'test', mode: 'chat',
      fetchImpl: async (url) => {
        assert.ok(url.endsWith('/api/chat'));
        return { ok: true, json: async () => ({ message: { content: '建议减速绕行。' } }) };
      },
    });
    const text = await ass.suggest('AGV 建图摘要测试');
    assert.match(text, /绕行/);
  });

  await test('本地大模型: 请求失败抛出错误, 规则降级返回非空', async () => {
    const ass = new A.LocalAssistant({
      baseUrl: 'http://localhost:11434', model: 'test',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    await assert.rejects(() => ass.suggest('AGV 建图摘要测试'), /ECONNREFUSED/);
    const summary = A.buildSummary(new A.OccupancyGrid(world.bounds, 0.2), new A.AgvSim(world, {}));
    const fb = ass.fallback(summary);
    assert.ok(typeof fb === 'string' && fb.length > 10, '降级建议非空');
  });

  await test('buildSummary 生成文本摘要且含位姿/建图统计', () => {
    const sim = new A.AgvSim(world, { x: 1, y: 1, theta: 0.5 });
    const grid = new A.OccupancyGrid(world.bounds, 0.2);
    grid.update({ x: sim.x, y: sim.y, theta: sim.theta }, sim.scan(180, 180));
    const s = A.buildSummary(grid, sim);
    assert.ok(/AGV 位姿/.test(s.text) && /建图统计/.test(s.text));
    assert.ok(typeof s.coverage === 'number' && s.coverage > 0);
  });

  await test('视图冒烟: 页面加载初始化不抛错', () => {
    function makeCtx() {
      const grad = { addColorStop() {} };
      return new Proxy({
        createLinearGradient: () => grad,
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
        putImageData() {}, drawImage() {},
      }, { get(t, p) { return p in t ? t[p] : () => {}; }, set() { return true; } });
    }
    class El {
      constructor(id) { this.id = id; this.style = {}; this.children = []; this.value = ''; this.textContent = ''; this.className = ''; this.checked = true; this.disabled = false; this._l = {}; this.firstChild = null; this.width = 600; this.height = 600; }
      addEventListener(t, fn) { (this._l[t] = this._l[t] || []).push(fn); }
      appendChild(c) { this.children.push(c); this.firstChild = c; }
      removeChild() {}
      getBoundingClientRect() { return { width: 600, height: 520 }; }
      getContext() { return makeCtx(); }
    }
    const reg = new Map();
    const DEFAULTS = { agvResolution: '0.10', agvFov: '360', agvBeams: '360', agvSpeed: '0.6',
      agvLlmUrl: 'http://localhost:11434', agvLlmModel: 'qwen2.5:7b', agvLlmMode: 'generate' };
    global.window = global;
    global.document = {
      getElementById(id) {
        if (!reg.has(id)) { const e = new El(id); if (DEFAULTS[id] !== undefined) e.value = DEFAULTS[id]; reg.set(id, e); }
        return reg.get(id);
      },
      createElement() { return new El('canvas'); },
    };
    global.addEventListener = () => {};
    global.requestAnimationFrame = () => 0;
    global.cancelAnimationFrame = () => {};
    global.devicePixelRatio = 1;
    global.performance = global.performance || { now: () => Date.now() };
    global.Agv = A;
    require(path.join(__dirname, 'js/agv-view.js'));
    const view = global.AgvView;
    assert.ok(view && view.state && view.state.sim && view.state.grid, '视图应初始化');
    const scan = view.state.sim.scan(360, 360);
    view.state.autoCruise = true;
    const a = view.autopilot(scan);
    assert.ok(Number.isFinite(a.v) && Number.isFinite(a.omega), '自动巡航输出有限');
    view.state.sim.setVelocity(a.v, a.omega);
    view.state.sim.step(0.05);
    view.state.grid.update({ x: view.state.sim.x, y: view.state.sim.y, theta: view.state.sim.theta }, scan);
    assert.ok(view.state.grid.stats().observed > 0, '推进后应有观测');
  });

  console.log('\nAGV 专项测试: ' + passed + ' 通过 / ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
}

run().catch((e) => { console.error('测试异常:', e); process.exit(2); });
