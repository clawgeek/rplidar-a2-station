# 传感器操作台 (DFR0445)

一套**浏览器端传感器操作台**，按功能拆分为**独立页面**（顶部导航跳转），每个功能参数已配置好、开箱即用。

> 严格实现 **Slamtec 官方 SDK**（`github.com/Slamtec/rplidar_sdk`）定义的串口协议，
> 通过 **Web Serial API** 与设备**直连**——无需应用中间件，Chrome/Edge 打开使用；操作系统仍须正确安装 USB 转串口驱动（如 CP210x），并取得串口权限。

## 📑 页面导航

| 页面 | 入口 | 说明 |
|------|------|------|
| **首页** | `index.html` | 导航 + 功能卡片，进入各工作台 |
| **AGV 地图构建工具** | `agv.html` | 空间小车（AGV）模拟 · 差分驱动 · 2D 激光 · 占用栅格建图 · 本地大模型辅助 |
| **空间扫描台** | `radar.html` | DFR0445 · RPLIDAR-A2 360° 激光扫描测距（Web Serial 直连 / 模拟演示） |

> 注：指纹采集页（`fingerprint.html`）已从导航与首页隐藏，文件保留但不再作为入口。

---

## ✨ 功能

| 模块 | 说明 |
|------|------|
| **360° 实时可视化** | Canvas 极坐标雷达图，距离着色（类 turbo 渐变）、光束扫线、多帧尾迹 |
| **连接管理** | Web Serial 端口选择 / **自动扫描** / 断开，115200 baud |
| **设备信息** | 型号、固件版本、硬件版本、序列号（`GET_DEVICE_INFO` 0x50） |
| **健康状态** | 正常/警告/故障 + 错误码（`GET_DEVICE_HEALTH` 0x52） |
| **扫描控制** | 开始/停止扫描（`SCAN` 0x20 / `STOP` 0x25）；A2 电机用 `SET_MOTOR_PWM` 0xF0，DTR 路径兼容 A1；「全部停止」一键同时停止扫描与电机 |
| **电机控制** | 一键「停止电机」/「全部停止」、PWM 滑块（0=停止）、快捷档位（停止/低速/中速/高速/默认）、目标转速 `0xA8`；显示量程切换 8/12/16/20m |
| **实时统计** | 点数/帧、扫描频率 Hz、转速 RPM、最小/最大/平均距离、质量、渲染 FPS |
| **实时读数** | 光束角、距离、角度、质量 |
| **数据导出** | 当前帧导出 **JSON** / **CSV** |
| **协议日志** | 全量命令/响应日志面板 |
| **模拟演示** | 无硬件时生成合成房间扫描（6m×6m + 箱体/圆柱障碍），完整演示界面 |
| **AGV 小车建图** | 差分驱动小车（WASD / 方向键 / 按钮 / 自动巡航），2D 激光扫描（360°/270°/180°，180–720 光束），占用栅格 log-odds 建图，轨迹与覆盖率统计。已知位姿建图，不含 SLAM 定位。 |
| **本地大模型辅助** | 可配置本地 Ollama 地址与模型（`/api/generate` 或 `/api/chat`），把建图摘要发给本地模型获取建议；连接失败自动降级为本地规则建议，不影响建图。 |

---

## 🚀 快速开始

### 1. 启动本地服务器

Web Serial API 要求安全上下文（`localhost` 或 `https`），**不能**直接用 `file://` 打开。
在本目录下启动任一静态服务器：

```bash
# Python
python -m http.server 8091

# 或 Node
npx http-server -p 8091
```

### 2. 打开界面

用 **Chrome 或 Edge** 访问：<http://localhost:8091>

- **首页** `index.html`：选择工作台（AGV 地图构建 / 空间扫描），各为独立页面
- **AGV 地图构建工具** `agv.html`：加载即开始模拟建图。用 **WASD / 方向键**或按钮控制小车，或点「自动巡航」让它自行探索；中央画布实时显示占用栅格地图、环境、激光束、轨迹与 AGV。左侧可调栅格分辨率 / 激光视野 / 光束数 / 车速。「本地大模型」填本地地址与模型（默认 `http://localhost:11434` + `qwen2.5:7b`），点「连接测试」验证、开启「建图时自动建议」或点「请求建议」获取下一步建议；模型不可用时自动降级为规则建议。
- **空间扫描台** `radar.html`：加载后默认进入**模拟演示**，界面立即可用；连接真实设备请点击「连接设备」。通过顶部导航切换到 AGV 页时，会先停止扫描、电机并断开，再跳转；不要用直接关闭页面代替硬件停止。

### 3. 连接真实设备

1. 将 RPLIDAR A2 通过 USB 适配器接入电脑（自动生成 COM 串口）。
2. 点击 **「自动连接」**——程序通过 `navigator.serial.getPorts()` 枚举**已授权**串口并自动扫描，
   优先匹配 RPLIDAR 常见 USB 转串口适配器（**CP210x** `10C4:EA60`、**CH340** `1A86:7523`、**FTDI** `0403:*`），
   找到即直连，无需弹出选择框。
3. 若没有已授权端口，自动回退到端口选择器（弹出系统选择框手动挑选）。
4. 连接成功后自动读取设备信息/健康状态，点击 **「开始扫描」** 即见 360° 实时点云。
5. 点击 **「停止电机」** 会发送 PWM=0，并兼容设置 DTR 高；**「电机 PWM」** 滑块通过 0xF0 调速——**拖到 0 即停止电机**、拖离 0 即启动，滑块与「启动/停止电机」按钮状态自动联动。快捷档位：停止 / 低速 / 中速（官方确认启动值 708）/ 高速 / 默认（0xFFFF）。「转速」输入框通过 `0xA8` 设置目标 rpm（需固件 ≥1.17，以实测为准）。**「全部停止」** 一键同时停止扫描与电机（真实设备发送 STOP + PWM=0；模拟模式则直接退出模拟）。

> 💡 **嵌入式预览无法弹出端口选择框？** 用独立的 Chrome/Edge 窗口打开 <http://localhost:8091>，
> 连接一次并勾选「允许访问串口」后，下次即可直接点「自动连接」免弹框直连。
> 若设备未被列为已授权，先手动连接一次完成授权，或点击「连接设备」手动选择。

---

## 📡 浏览器要求

| 项目 | 要求 |
|------|------|
| 浏览器 | Chrome / Edge / Opera 89+（支持 Web Serial） |
| 连接方式 | `http://localhost` 或 `https://`（**不支持 file://**） |
| 硬件驱动 | 操作系统须正确识别 USB 转串口；CP210x 等适配器可能需要安装驱动（本仓库不含第三方驱动二进制，请从 Silicon Labs 官网自行获取） |

---

## 🔌 协议实现（官方 SDK 依据）

本实现逐字段对齐 Slamtec 官方 SDK 源码：

| 依据文件 | 内容 |
|----------|------|
| `sdk/include/sl_lidar_cmd.h` | 命令码（`STOP` 0x25 / `SCAN` 0x20 / `GET_DEVICE_INFO` 0x50 / `GET_DEVICE_HEALTH` 0x52 / `SET_MOTOR_PWM` 0xF0 …）、响应类型码（测量 0x81 / 设备信息 0x04 / 健康 0x06）、健康状态、测量节点位字段 |
| `sdk/include/sl_lidar_protocol.h` | 请求包结构、响应头结构（`A5 5A` + 4字节小端 `size_q30_subtype` + type） |
| `sdk/src/sl_lidarprotocol_codec.cpp` | 线上编解码：请求校验和 `XOR(0xA5, cmd, size, payload…)`、`size_q30_subtype` 低30位=payload长度、高2位=loop标志 |
| `rplidar_interface_protocol_en.pdf` | A1&A2 接口协议应用笔记 |

**核心线格式**

```
请求(无负载)  : 0xA5 <cmd>
请求(带负载)  : 0xA5 <cmd> <size> <payload...> <checksum>
                 checksum = XOR(0xA5, cmd, size, payload...)
响应头(7字节) : 0xA5 0x5A <size_q30_subtype:u32 LE> <type:u8>
                 低30位 = payload 长度；高2位 = flags(bit30 = loop)
测量节点(5字节): <sync_quality> <angle_q6_checkbit:u16 LE> <distance_q2:u16 LE>
                 sync_quality   : bit0=start, bit1=start逆, bit2..7=quality
                 angle_q6_checkbit : bit0=check(必须=1), bit1..15=angle_q6
                 角度(°) = angle_q6 / 64 ； 距离(mm) = distance_q2 / 4
```

**电机控制**：USB 适配器上 **DTR 低电平=电机启动、高电平=电机停止**（仅对 **A1** 有效）；**A2 必须用 `SET_MOTOR_PWM` 0xF0 命令**启动/调速——DTR 对 A2 无效（SDK 中 A2 走 `MotorCtrlSupportPwm`，见 `checkMotorCtrlSupport()` 与 `sl_lidar_cmd.h` 的 `SL_LIDAR_CMD_SET_MOTOR_PWM` 注释 "add for A2"）。启动命令：`A5 F0 02 C4 02 91`（PWM=708，Slamtec 技术支持确认值）。本实现连接后同时发 DTR 低 + 0xF0，兼容 A1/A2。

`0xF0` 负载为 16 位小端附件板 PWM/转速设定（`sl_lidar_payload_motor_pwm_t`），**0=停止电机**，`0xFFFF`=SDK `DEFAULT_MOTOR_SPEED`（默认速度）。A2 数据手册（LD208 A2M8）说明 MOTOCTL 为 ~25 kHz PWM，占空比 0% 即停止；具体转速与 PWM 值因设备而异，需实测闭环，界面档位仅为典型值。`0xA8`（`HQ_MOTOR_SPEED_CTRL`，fw≥1.17）负载为 16 位目标 rpm（`sl_lidar_payload_hq_spd_ctrl_t`），附件板不一定支持，以实测为准。

---

## 📂 文件结构

```
rplidar-a2-station/
├── index.html              # 首页（导航 + 功能卡片）
├── agv.html                # AGV 地图构建工具（空间小车模拟建图）
├── radar.html              # 空间扫描台（RPLIDAR 360° 激光扫描测距）
├── fingerprint.html        # 指纹采集页（已从导航隐藏，文件保留）
├── css/style.css           # 深色仪表盘主题 + 导航 + 首页 + AGV/指纹台样式
├── js/protocol.js          # 协议层（官方 SDK 实现）
├── js/simulator.js         # 模拟器（合成房间扫描）
├── js/app.js               # 雷达台应用逻辑 + 雷达渲染 + 统计 + 导出
├── js/agv.js               # AGV 核心：运动/激光/栅格建图/本地大模型（纯逻辑可测）
├── js/agv-view.js          # AGV 页面视图：控制/渲染/大模型面板/日志
├── js/fingerprint.js       # 真实图像增强 / 光度立体 / Worker 入口；旧合成器仅保留兼容
├── js/fingerprint-view.js  # 相机生命周期 / 手动 ROI / 后台计算取消 / 相对表面查看
├── test-agv.js             # AGV 运动/激光/栅格/大模型 mock 测试
├── test-autoconnect.js     # 雷达自动连接 / 扫描数据 / 切页前停机测试
├── test-fingerprint.js     # 真实采集页面与任务生命周期测试
├── test-fingerprint-processing.js # 算法数值与 Worker 入口测试
└── README.md
```

## ⚠️ 注意事项

- **安全上下文**：必须通过 `http://localhost` / `https://` 访问，`file://` 下 Web Serial 不可用（模拟演示仍可用）。
- **自动连接**：基于 `getPorts()` 枚举已授权串口，仅识别**已被授权**的端口；首次使用请先在独立 Chrome/Edge 窗口手动连接一次以授权。端口选择器取消不会被视为故障，界面保持「未连接」并给出指引。
- **电机时序**：连接成功后发送 0xF0 默认 PWM 启动 A2，同时置 DTR 低兼容 A1；断开时停止扫描、发送 PWM=0 并置 DTR 高。「全部停止」按钮在控制区一键执行相同序列，避免只停扫描仍见电机转动。
- **扫描模式**：默认使用传统 `SCAN`（0x20，5字节节点），兼容全部 A2 固件版本，最稳健。
- **导航与能力边界**：首页 / AGV 地图构建工具 / 空间扫描台为独立页面。指纹采集页（`fingerprint.html`）已从导航与首页隐藏，文件保留但不再作为入口；旧合成器只保留为兼容测试函数，不被采集页调用。RPLIDAR A2 为二维环境雷达，不提供微观指纹深度。AGV 模拟采用已知位姿直接建图，不含 SLAM 定位、扫描匹配或回环优化；本地大模型仅接收文本摘要，不接收大数组。
- **扫描数据绑定**：真实设备连接后必须调用 `dev.onScanFrame(onFrame)` 将测量帧绑定到界面渲染回调，否则协议层虽解码但地图不显示（模拟器在 `enableSim()` 中绑定，真实设备在 `openPort()` 中绑定）。首帧到达时界面会输出「收到首帧扫描: N 点, 其中有效 M 点」确认日志。
- 如需 **express 高速模式**（`0x82`）或 **HQ 模式**（`0x83`），可在 `js/protocol.js` 的 `startScan()` 处扩展。

## 指纹研究依据与实现边界（2026-10-31 核查）

1. [Split-and-Knit 源码](https://github.com/ApoorvaSrivastav/Split-and-Knit-3D-Fingerprint-Capture-with-a-Single-Camera)，[论文 DOI](https://doi.org/10.1145/3571600.3571618)。已实际读取 `Code/README.md`、`Code/Pipeline/PS.m`：MATLAB 流水线读取 7 幅图、白光/红外光照标定矩阵，计算法线并采用 Chellappa / Shapelet 重建。论文将白光细纹与 NIR 整体形状分开再融合；本项目未复现其 U-Net 光分离、NIR 与融合，不宣称同等精度。根目录未见统一 LICENSE，未复制其实现，后续复用须核查逐文件许可及作者授权。
2. [Fingerprint-Enhancement-Python](https://github.com/Utkarsh-Deshmukh/Fingerprint-Enhancement-Python)，已读实际 `fingerprint_image_enhancer.py`、README 与 BSD-2-Clause LICENSE。参考其分割→方向→频率→Gabor 流程；本项目为独立轻量 JS 实现，未复制 Python 代码。若将来引入原代码须保留版权及免责声明。
3. Hong, Wan, Jain (1998), *Fingerprint Image Enhancement: Algorithm and Performance Evaluation*, IEEE TPAMI 20(8), 777–789，[DOI:10.1109/34.709565](https://doi.org/10.1109/34.709565)。本实现只做局部归一化、结构张量与 12 方向固定 8 px 周期 Gabor，不包含自适应频率估计、完整分割和认证质量评价。增强不能证明纹理是指纹，也不能恢复没有被拍到的细节。
4. Xie, Song, Chung (2013), *Real-time three-dimensional fingerprint acquisition via a new photometric stereo means*，[DOI:10.1117/1.OE.52.10.103103](https://doi.org/10.1117/1.OE.52.10.103103)。单相机多 LED 与校准是关键。本项目仅实现经典 Lambertian 最小二乘基线及掩码泊松积分，不是该文双层 Hanrahan–Krueger 模型。

### 标定输入接口

本地 JSON：`{width,height,linear:true,registered:true,equalIrradiance:true,lights:[[lx,ly,lz],...],images:[[I0,I1,...],...]}`。
宽高各 2..128，3..16 幅；每幅含 width×height 个行优先线性强度 0..1。光源方向朝向光源、满秩且非病态。三项 true 只是采集者的前置条件声明，不是软件自动校准。输入不能直接填 gamma JPEG 灰度，也不能是增强后的图像。拍摄时须固定手指与相机，统一曝光并校正光强；实际皮肤非 Lambertian，会降低基线可信度。

输出 `normals,albedo,heightMap,residual,valid,units:'relative'`。过滤暗/饱和观测、低 nz 及高拟合残差；各有效连通区域去均值。高度是正交像素坐标下的相对尺度，没有内外参、尺度标尺或微观深度校验，不输出 mm / µm。最少三灯的恰定系统无法单靠残差检测全部异常。未做自动手部识别、全手多视角重建、自动配准、身份识别或活体检测。

### 验证

```bash
node test-fingerprint.js
node test-fingerprint-processing.js
node test-autoconnect.js
node test-agv.js
```

2026-10-31 实跑全套回归：**88 项全部通过** —— 算法与 Worker 入口 14 项、采集视图 24 项、雷达连接与停机切页 **40 项**（含新增「全部停止」7 项、PWM 档位/滑块联动/转速 0xA8 共 10 项）、AGV 专项 **10 项**（差分驱动、撞墙不穿墙、激光几何、占用栅格、本地大模型 mock 与降级、buildSummary、视图冒烟）；四个产品 JS 语法检查通过，页面与关键 JS/CSS 资源 HTTP 200。

视图测试使用模拟相机与画布，覆盖权限拒绝、延迟授权后停止、倒计时取消、冻结帧增强、导入、重建、Worker 取消与清空；算法测试验证已知平面/曲面法线和高度梯度，以及暗区、饱和、病态光照等边界。AGV 页已通过**真实 Chromium（playwright-core，无头）视觉验收**：画布正常渲染（722×520）、前进+自动巡航后覆盖率升至 43.4% / 已观测 4336 格、障碍与环境正确绘制、统计面板实时刷新、本地大模型不可用时自动降级为规则建议且无未捕获异常。以上不是实际微距相机/标定 LED 真机验收，也非真实 RPLIDAR 电机/实车验收；真实手指脊线可见性、三维误差、电机 PWM 实际转速仍需硬件与实测数据验证。
