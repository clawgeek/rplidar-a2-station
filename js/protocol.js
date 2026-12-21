/*!
 * RPLIDAR A2 (DFR0445) 浏览器端协议层
 * ----------------------------------------
 * 严格实现 Slamtec 官方 SDK (github.com/Slamtec/rplidar_sdk) 定义的串口协议，
 * 通过 Web Serial API 与设备直接通信（免驱动，无需安装任何驱动/中间件）。
 *
 * 协议依据（官方权威定义）:
 *   - sdk/include/sl_lidar_cmd.h        : 命令码 / 响应类型码 / 状态码 / 位字段
 *   - sdk/include/sl_lidar_protocol.h   : 请求包与响应头结构
 *   - sdk/src/sl_lidarprotocol_codec.cpp: 线上字节编解码（校验和、size_q30_subtype）
 *   - rplidar_interface_protocol_en.pdf : A1&A2 接口协议应用笔记（含 Figure 4-4 SCAN 帧格式）
 *
 * 线上格式要点（已在官方 codec + 协议文档中确认）:
 *   请求(无负载)   : 0xA5 <cmd>
 *   请求(带负载)   : 0xA5 <cmd> <size> <payload...> <checksum>
 *                      checksum = XOR(0xA5, cmd, size, payload...)
 *   响应描述符(7字节): 0xA5 0x5A <size_q30_subtype:u32 LE> <type:u8>
 *                      低30位 = 数据响应包长度; 高2位 = Send Mode(bit30=1 → Multiple/连续流)
 *   测量数据流     : 描述符只发一次, 之后测量节点以固定长度(传统SCAN=5字节)连续发送, 无独立头
 *   测量节点(5字节): <sync_quality> <angle_q6_checkbit:u16 LE> <distance_q2:u16 LE>
 *                      sync_quality : bit0=S(start), bit1=S̄(start逆), bit2..7=quality
 *                      angle_q6_checkbit : bit0=C(check必须=1), bit1..15=angle_q6
 *                      角度(°) = angle_q6 / 64 ; 距离(mm) = distance_q2 / 4
 *
 * 电机控制: USB 适配器上 DTR 低电平=电机启动, 高电平=电机停止 (低电平有效)。
 *           PWM 调速使用 0xF0 (仅当 accessory board 报告支持电机控制时)。
 */

(function (global) {
  'use strict';

  // ---- 命令码 (SL_LIDAR_CMD_*) -------------------------------------------
  const CMD = Object.freeze({
    STOP: 0x25,                 // 停止扫描
    SCAN: 0x20,                 // 传统连续扫描 (A2 最稳, 5字节节点)
    FORCE_SCAN: 0x21,           // 强制扫描
    RESET: 0x40,                // 软复位
    GET_DEVICE_INFO: 0x50,      // 设备信息 -> ANS 0x04
    GET_DEVICE_HEALTH: 0x52,    // 健康状态 -> ANS 0x06
    GET_SAMPLERATE: 0x59,       // 采样率 -> ANS 0x15 (fw>=1.17)
    HQ_MOTOR_SPEED_CTRL: 0xA8,  // 目标转速 rpm (payload:u16) (fw>=1.17)
    EXPRESS_SCAN: 0x82,         // 高速扫描 (payload: mode u8 + flags u16 + param u16)
    HQ_SCAN: 0x83,              // HQ 扫描 (fw>=1.24)
    GET_LIDAR_CONF: 0x84,
    SET_LIDAR_CONF: 0x85,
    SET_MOTOR_PWM: 0xF0,        // A2 accessory board 电机 PWM (payload:u16)
    GET_ACC_BOARD_FLAG: 0xFF,   // 查询 accessory board 能力 -> ANS 0xFF
  });

  // ---- 响应类型码 (SL_LIDAR_ANS_TYPE_*) ----------------------------------
  const ANS = Object.freeze({
    DEVINFO: 0x04,
    DEVHEALTH: 0x06,
    MEASUREMENT: 0x81,               // 传统测量 (5字节节点)
    MEASUREMENT_CAPSULED: 0x82,      // express 压缩节点
    MEASUREMENT_HQ: 0x83,            // HQ 节点 (8字节)
    MEASUREMENT_CAPSULED_ULTRA: 0x84,
    MEASUREMENT_DENSE_CAPSULED: 0x85,
    MEASUREMENT_ULTRA_DENSE_CAPSULED: 0x86,
    SAMPLE_RATE: 0x15,
    ACC_BOARD_FLAG: 0xFF,
  });

  // ---- 健康状态 (SL_LIDAR_STATUS_*) --------------------------------------
  const STATUS = Object.freeze({ OK: 0, WARNING: 1, ERROR: 2 });

  // ---- 通用常量 ----------------------------------------------------------
  const BAUD_RATE = 115200;
  // A2 电机启动 PWM 值 (官方确认可用的 SET_MOTOR_PWM 0xF0 负载, 0x02C4=708)
  const DEFAULT_MOTOR_PWM = 0x02C4;
  const SYNC1 = 0xA5;
  const SYNC2 = 0x5A;
  const SIZE_MASK = 0x3FFFFFFF;
  const LOOP_FLAG = 0x1;          // Send Mode bit30: 1=Multiple(连续流)
  const LEGACY_NODE_BYTES = 5;    // 传统测量节点长度

  // ---- 已知型号名 (常见映射, 仅供参考) -----------------------------------
  const MODEL_NAMES = {
    0x00: 'RPLIDAR A1',
    0x01: 'RPLIDAR A2',
    0x02: 'RPLIDAR A3',
    0x03: 'RPLIDAR S1',
    0x04: 'RPLIDAR S2',
    0x05: 'RPLIDAR S3',
  };

  /** 生成请求包字节序列 */
  function buildRequest(cmd, payload) {
    const hasPayload = payload && payload.length > 0;
    if (!hasPayload) {
      return Uint8Array.from([SYNC1, cmd & 0xFF]);
    }
    const size = payload.length & 0xFF;
    const bytes = [SYNC1, cmd & 0xFF, size];
    for (let i = 0; i < payload.length; i++) bytes.push(payload[i] & 0xFF);
    // checksum = XOR(所有前序字节)
    let checksum = 0;
    for (let i = 0; i < bytes.length; i++) checksum ^= bytes[i];
    bytes.push(checksum & 0xFF);
    return Uint8Array.from(bytes);
  }

  /**
   * 流式响应解析器（状态机）。
   *
   * 状态流转:
   *   WAIT_SYNC     : 搜索 0xA5 0x5A 描述符头
   *   READ_HEADER   : 读 7 字节(2 sync + 4 size_q30_subtype + 1 type)
   *   READ_PAYLOAD  : 单次响应, 读 size 字节后交付并回到 WAIT_SYNC
   *   STREAM_MEAS   : 连续测量流(描述符只发一次, 之后每 chunk 字节解析为节点, 无独立头)
   */
  class StreamParser {
    /**
     * @param {function} onFrame  非测量帧回调 { type, payload }
     * @param {function} onNodes  测量节点批回调 (nodes[])
     */
    constructor(onFrame, onNodes) {
      this._onFrame = onFrame;
      this._onNodes = onNodes;
      this._buf = [];
      this._state = 0;           // 0=WAIT_SYNC 1=READ_PAYLOAD 2=STREAM_MEAS
      this._expected = 0;
      this._type = 0;
      this._chunk = LEGACY_NODE_BYTES;
    }

    /** 清空缓冲并回到 WAIT_SYNC（在停止扫描 / 发起单次查询前调用） */
    resync() {
      this._buf = [];
      this._state = 0;
      this._expected = 0;
    }

    push(chunk) {
      for (let i = 0; i < chunk.length; i++) this._buf.push(chunk[i]);
      this._drain();
    }

    _drain() {
      const buf = this._buf;
      while (true) {
        if (this._state === 0) {
          // WAIT_SYNC
          const i = this._findSync(0);
          if (i < 0) { this._keepTail(true); return; }
          if (i > 0) buf.splice(0, i);
          if (buf.length < 7) { this._keepTail(); return; }

          const sizeField = ((buf[2] | (buf[3] << 8) | (buf[4] << 16) | (buf[5] << 24)) >>> 0);
          const size = sizeField & SIZE_MASK;
          const flags = (sizeField >>> 30) & 0x3;
          const type = buf[6];
          buf.splice(0, 7);

          if ((flags & LOOP_FLAG) !== 0) {
            // Multiple response -> 连续测量流, 描述符只发一次
            this._state = 2;
            this._chunk = size > 0 ? size : LEGACY_NODE_BYTES;
            continue;
          }
          this._state = 1;
          this._expected = size;
          this._type = type;
          continue;
        } else if (this._state === 1) {
          // READ_PAYLOAD
          if (buf.length < this._expected) { this._keepTail(); return; }
          const payload = Uint8Array.from(buf.slice(0, this._expected));
          buf.splice(0, this._expected);
          this._state = 0;
          try { this._onFrame({ type: this._type, payload }); } catch (e) {}
          continue;
        } else {
          // STREAM_MEAS: 每 chunk 字节解析为一个节点(传统SCAN=5字节/点)
          const chunk = this._chunk;
          const n = Math.floor(buf.length / chunk);
          if (n === 0) { this._keepTail(); return; }
          const nodes = [];
          for (let i = 0; i < n; i++) {
            const node = decodeLegacyNode(buf, i * chunk);
            if (node.valid) nodes.push(node);
          }
          buf.splice(0, n * chunk);
          if (nodes.length) { try { this._onNodes(nodes); } catch (e) {} }
          continue;
        }
      }
    }

    _keepTail(keepSingleA5) {
      const buf = this._buf;
      if (keepSingleA5 && buf.length && buf[buf.length - 1] === SYNC1) {
        this._buf = [SYNC1];
      } else {
        this._buf = buf.slice();
      }
    }

    _findSync(from) {
      const buf = this._buf;
      for (let i = from; i < buf.length - 1; i++) {
        if (buf[i] === SYNC1 && buf[i + 1] === SYNC2) return i;
      }
      return -1;
    }
  }

  /** 解码传统测量节点 (5字节, SL_LIDAR_RESP_MEASUREMENT) */
  function decodeLegacyNode(p, offset) {
    const syncQuality = p[offset];
    const s = syncQuality & 0x01;
    const sInverse = (syncQuality >> 1) & 0x01;
    const quality = syncQuality >> 2;
    const checkBit = p[offset + 1] & 0x01;
    const angleQ6 = (p[offset + 1] >> 1) | (p[offset + 2] << 7); // 15bit
    const angle = angleQ6 / 64.0;
    const distanceQ2 = p[offset + 3] | (p[offset + 4] << 8);
    const distance = distanceQ2 / 4.0; // mm
    return {
      start: s === 1,
      quality,
      angle,
      distance,
      valid: (s !== sInverse) && (checkBit === 1),
    };
  }

  /** 解码设备信息 (20字节: model u8, fw u16 LE, hw u8, serial[16]) */
  function decodeDeviceInfo(payload) {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const model = payload[0];
    const fw = dv.getUint16(1, true);
    const hw = payload[3];
    let serial = '';
    for (let i = 4; i < 20 && i < payload.length; i++) {
      serial += payload[i].toString(16).padStart(2, '0').toUpperCase();
    }
    return {
      model,
      modelName: MODEL_NAMES[model] || ('型号 0x' + model.toString(16).padStart(2, '0')),
      firmware: (fw >> 8) + '.' + (fw & 0xFF),
      firmwareRaw: fw,
      hardware: hw,
      serial,
    };
  }

  /** 解码健康状态 (3字节: status u8, error_code u16 LE) */
  function decodeHealth(payload) {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    return { status: payload[0], errorCode: dv.getUint16(1, true) };
  }

  /** 解码采样率 (4字节: std u16 LE, express u16 LE) */
  function decodeSampleRate(payload) {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    return {
      stdDurationUs: dv.getUint16(0, true),
      expressDurationUs: dv.getUint16(2, true),
    };
  }

  /** 解码 accessory board 能力 (4字节: support_flag u32 LE) */
  function decodeAccBoardFlag(payload) {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    return { motorCtrlSupport: (dv.getUint32(0, true) & 0x1) === 1 };
  }

  /**
   * RPLidar 设备驱动：封装串口读写、协议收发、设备状态与扫描回调。
   */
  class RPLidar {
    /**
     * @param {SerialPort} port Web Serial 端口
     */
    constructor(port) {
      this.port = port;
      this._reader = null;
      this._writer = null;
      this._running = false;
      this._pending = new Map();   // ansType -> {resolve, timer}
      this._onScanFrame = null;    // 用户设置: 每帧回调
      this._scanNodes = [];        // 当前累积的节点(一帧)
      this.info = null;
      this.health = null;
      this.sampleRate = null;
      this.accBoard = null;
      this._parser = new StreamParser(
        (f) => this._onFrame(f),
        (nodes) => this._onNodes(nodes)
      );
    }

    // ---- 内部：串口读写 ---------------------------------------------------
    async _write(data) {
      await this._writer.write(data);
    }

    _onFrame(frame) {
      // 单次响应: 交给等待者
      const waiter = this._pending.get(frame.type);
      if (waiter) {
        this._pending.delete(frame.type);
        clearTimeout(waiter.timer);
        waiter.resolve(frame.payload);
      }
    }

    _onNodes(nodes) {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (node.start && this._scanNodes.length > 0) {
          // 一帧(360°)完成
          const frame = this._scanNodes;
          this._scanNodes = [node];
          if (this._onScanFrame) this._onScanFrame(frame);
        } else {
          this._scanNodes.push(node);
        }
      }
    }

    // ---- 公共 API ---------------------------------------------------------
    async open() {
      if (this._running) throw new Error('已连接');
      this._running = true;
      await this.port.open({ baudRate: BAUD_RATE });
      // 电机启动 (DTR 低电平有效)
      await this.setSignals({ dataTerminalReady: false });
      this._reader = this.port.readable.getReader();
      this._writer = this.port.writable.getWriter();
      this._readLoop();
      await new Promise((r) => setTimeout(r, 120));
      return this;
    }

    async _readLoop() {
      try {
        while (this._running) {
          const { value, done } = await this._reader.read();
          if (done) break;
          if (value) this._parser.push(value);
        }
      } catch (e) { /* 读异常: 交由断开处理 */ }
    }

    async setSignals(opts) {
      if (typeof this.port.setSignals === 'function') {
        await this.port.setSignals(opts);
      }
    }

    /** 发送命令并等待指定响应类型的 payload (先重同步解析器) */
    async sendWithResponse(cmd, ansType, payload, timeoutMs = 3000) {
      this._parser.resync();
      await this._write(buildRequest(cmd, payload));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this._pending.delete(ansType);
          reject(new Error('响应超时 (0x' + ansType.toString(16) + ')'));
        }, timeoutMs);
        this._pending.set(ansType, { resolve, timer });
      });
    }

    /** 发送仅发送命令 (无响应) */
    async sendCommand(cmd, payload) {
      await this._write(buildRequest(cmd, payload));
    }

    async reset() {
      await this.sendCommand(CMD.RESET);
      await new Promise((r) => setTimeout(r, 500));
    }

    async getInfo() {
      const p = await this.sendWithResponse(CMD.GET_DEVICE_INFO, ANS.DEVINFO);
      this.info = decodeDeviceInfo(p);
      return this.info;
    }

    async getHealth() {
      const p = await this.sendWithResponse(CMD.GET_DEVICE_HEALTH, ANS.DEVHEALTH);
      this.health = decodeHealth(p);
      return this.health;
    }

    async getSampleRate() {
      try {
        const p = await this.sendWithResponse(CMD.GET_SAMPLERATE, ANS.SAMPLE_RATE, null, 1500);
        this.sampleRate = decodeSampleRate(p);
        return this.sampleRate;
      } catch (e) { return null; } // 旧固件不支持
    }

    async getAccBoardFlag() {
      try {
        const p = await this.sendWithResponse(CMD.GET_ACC_BOARD_FLAG, ANS.ACC_BOARD_FLAG, null, 1500);
        this.accBoard = decodeAccBoardFlag(p);
        return this.accBoard;
      } catch (e) { return null; }
    }

    async motorStart() {
      await this.setSignals({ dataTerminalReady: false }); // A1: DTR 低=启动
      try { await this.setMotorPwm(DEFAULT_MOTOR_PWM); } catch (e) {} // A2: 0xF0 PWM 启动 (DTR 对 A2 无效)
      await new Promise((r) => setTimeout(r, 30));
    }

    async motorStop() {
      await this.setSignals({ dataTerminalReady: true });  // A1: DTR 高=停止
      try { await this.setMotorPwm(0); } catch (e) {}      // A2: 0xF0 PWM=0 停止
      await new Promise((r) => setTimeout(r, 30));
    }

    /** PWM 调速 (需 accessory board 支持; pwm 0~0xFFFF, 0xFFFF=默认) */
    async setMotorPwm(pwm) {
      const p = new Uint8Array(2);
      new DataView(p.buffer).setUint16(0, pwm & 0xFFFF, true);
      await this.sendCommand(CMD.SET_MOTOR_PWM, p);
    }

    /** 目标转速 (rpm, 需 fw>=1.17) */
    async setMotorRpm(rpm) {
      const p = new Uint8Array(2);
      new DataView(p.buffer).setUint16(0, rpm & 0xFFFF, true);
      await this.sendCommand(CMD.HQ_MOTOR_SPEED_CTRL, p);
    }

    async startScan() {
      this._scanNodes = [];
      await this.sendCommand(CMD.SCAN);
    }

    async stopScan() {
      await this.sendCommand(CMD.STOP);
      this._parser.resync();
      await new Promise((r) => setTimeout(r, 100));
    }

    onScanFrame(cb) { this._onScanFrame = cb; }

    async close() {
      this._running = false;
      try { await this.stopScan(); } catch (e) {}
      try { await this.motorStop(); } catch (e) {}
      try {
        if (this._reader) { this._reader.releaseLock(); this._reader = null; }
        if (this._writer) { this._writer.releaseLock(); this._writer = null; }
        await this.port.close();
      } catch (e) {}
    }
  }

  // ---- 导出 --------------------------------------------------------------
  const api = {
    CMD, ANS, STATUS,
    BAUD_RATE,
    buildRequest,
    StreamParser,
    RPLidar,
    decodeLegacyNode,
    decodeDeviceInfo,
    decodeHealth,
    decodeSampleRate,
    decodeAccBoardFlag,
    MODEL_NAMES,
    DEFAULT_MOTOR_PWM,
  };

  global.RPLidarProto = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
