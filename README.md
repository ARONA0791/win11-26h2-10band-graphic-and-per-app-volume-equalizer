# VolumeForge · Windows 11 音量均衡器

一个 Fluent Design 风格的 Windows 11 音频控制台：**十段图形均衡器 + 应用级混音器 + 输出设备切换**，界面无边框、跟随深浅色主题，全部用系统原生 Core Audio（WASAPI）驱动，不安装任何驱动。

> 仓库地址：<https://github.com/ARONA0791/win11-26h2-10band-graphic-and-per-app-volume-equalizer>

![均衡器](docs/screenshots/均衡器.png)

## 功能

| 模块 | 能力 |
| --- | --- |
| 十段均衡器 | 31Hz–16kHz 十个倍频程频段，±12dB；曲线与推子双向联动，节点可直接在曲线上拖动；8 组预置（平直/流行/摇滚/电子/低音增强/人声/古典/夜间）；前级增益补偿；一键写入系统级均衡配置或导出 APO 配置文件 |
| 应用混音器 | 逐应用独立音量与静音，应用真实图标、实时电平表、会话合并（同一程序多进程只显示一条）；主输出大滑杆 + 静音 + 历史电平条 |
| 输出设备 | 枚举全部活动播放设备，显示当前默认设备，一键切换（系统拒绝时给出提示） |
| 外壳 | 无边框窗口 + 自绘标题栏、Windows 11 风格圆角与强调色渐变、全局热键、单实例、窗口记忆 |

![应用混音器](docs/screenshots/应用混音器.png)
![输出设备](docs/screenshots/输出设备.png)

## 快速开始

### 方式一：直接用打包好的成品

```
G:\VolumeForge\VolumeForge\VolumeForge.exe
```

免安装（便携版），双击即用。

### 方式二：从源码运行

```bash
git clone https://github.com/ARONA0791/win11-26h2-10band-graphic-and-per-app-volume-equalizer.git
cd win11-26h2-10band-graphic-and-per-app-volume-equalizer

npm install          # 安装 Electron 与打包器
npm start            # 开发模式启动
npm run dist         # 打包便携版到 dist/
```

也可以完全不用 Electron，用系统自带浏览器做外壳：

```bash
python launcher.py           # 拉起音频服务 + Edge --app 窗口
```

## 运行要求

- Windows 11（21H2 及以上均可，包含 24H2 / 26H2）；Windows 10 亦可运行
- **Python 3.9+**（后端只用标准库 `ctypes`，无需 pip 安装任何包）
- 打包版内置 Electron 运行时，无需另装 Node.js

> 若想做成完全绿色免依赖：把任意便携版 Python 放到 `VolumeForge\python\python.exe`，程序会优先使用它；也可用环境变量 `VF_PYTHON` 指定解释器路径。

## 系统级均衡：Equalizer APO

Windows 本身没有对第三方开放的软件 EQ 接口，系统级音频处理必须通过 APO（Audio Processing Object）驱动完成。因此：

- **应用混音器、主音量、设备切换**：直接调用 Core Audio，开箱即用；
- **均衡曲线**：应用会把当前曲线与预前级写成 `GraphicEQ` / `Preamp` 指令，写入 [Equalizer APO](https://sourceforge.net/projects/equalizerapo/) 的 `config.txt`，由它在音频引擎里做全系统实时滤波。

未安装 APO 时，均衡器仍可完整编辑、保存、导出配置，只是暂不作用于系统声音；装好 APO 后回到应用点一次「应用到系统」即可。

> 写入 `C:\Program Files\EqualizerAPO\config` 需要管理员权限，权限不足时应用会提示以管理员身份重启。

## 快捷键

| 组合键 | 作用 |
| --- | --- |
| `Ctrl + Alt + ↑` / `↓` | 主音量 +2% / -2% |
| `Ctrl + Alt + M` | 主输出静音开关 |

## 技术实现

```
src/
├─ main.js          Electron 主进程：启动 Python 服务、无边框窗口、全局热键、保存对话框
├─ preload.js       最小化暴露给渲染进程的桥接 API
├─ server.py        本地 HTTP 服务（127.0.0.1 随机端口）：静态资源 + JSON API
├─ ui/              纯 HTML/CSS/JS 界面（无框架、无构建步骤）
│  ├─ index.html
│  ├─ styles.css    Fluent 设计语言：主题变量、毛玻璃面板、自定义滑杆
│  └─ app.js        均衡曲线绘制（Canvas 单调插值）、推子/滑杆手势、状态轮询
└─ audio/
   └─ audio_core.py  Core Audio 互操作内核（ctypes + COM 虚表调用）
```

**音频内核**用 `ctypes` 手工实现 COM 互操作，直接调用 WASAPI 的以下接口：

- `IMMDeviceEnumerator` / `IMMDevice` —— 设备枚举与默认设备
- `IAudioEndpointVolume` —— 主音量、静音
- `IAudioSessionManager2` / `IAudioSessionControl2` / `ISimpleAudioVolume` —— 按进程的应用会话、独立音量与静音
- `IAudioMeterInformation` —— 真实峰值电平
- `IPropertyStore` —— 设备友好名称
- `IPolicyConfig` —— 切换默认播放设备（部分系统版本会拒绝，已做降级处理）

进程图标通过 `ExtractIconEx` + GDI 取帧，再用标准库 `zlib` 手写 PNG 编码输出 base64，不依赖 Pillow。

**性能**：一次完整快照约 8–9ms，峰值采样约 5ms；界面以 150ms 间隔拉取电平、1.2s 间隔拉取完整状态，空闲时 CPU 占用接近于零。

## 已知限制

- 系统级 EQ 依赖 Equalizer APO（原因见上）。
- 默认设备切换依赖未公开的 `IPolicyConfig` 接口，在部分系统/驱动组合下会返回 `ERROR_NOT_SUPPORTED`，此时应用会提示改用系统声音设置。
- 应用音量按进程名合并，同一程序的多条音频会话会一起调节。

## License

MIT
