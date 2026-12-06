# Gemini Banana Batch Studio

一个面向 `gemini.google.com` 网页端的 **Chrome Manifest V3 独立扩展插件**，专为电商 POD 印花提取（抠图）与批量裂变图生图设计。无需 API Key，直接复用你的 Google AI Pro / Gemini 网页端额度，实现**多文件夹导入 → 逐张图生图 → 精确 3:2 PNG 转换 → 按自定义命名直写本地指定目录**。

---

## 核心特性

1. **多文件夹批量导入**
   - 基于浏览器原生 File System Access API，点击 **「+ 添加文件夹」** 可连续挂载多个本地目录（自动递归扫描 `png / jpg / jpeg / webp` 并按自然数字顺序排序，支持随时移除单个目录），也支持散选单张图片。
2. **逐图 × 多提示词队列（1 对 N 裂变）**
   - 提示词输入框支持**每行 1 条提示词**：外层遍历每一张输入图，内层遍历每一行提示词，在当前 Gemini 对话中连续自动上传图片、填入指令、发送并等待出图完成。
3. **直写本地指定文件夹 + 自定义命名**
   - 授权输出目录后，生成的图片直接写入目标文件夹（不经过 `Downloads` 文件夹中转）。
   - 默认命名模板 `{name}-{i}`（如 `1-1.png` ~ `1-10.png`），支持变量：
     - `{name}`：原图文件名（不含扩展名）
     - `{i}`：当前原图的第几个变体序号（从 `1` 开始）
     - `{index}`：全局任务流水号
     - `{folder}`：原图所在目录名
     - `{preset}`：当前使用的预设名称
4. **断点续跑与自动 3:2 比例校准**
   - **跳过已存在文件**：发送前自动检查输出目录，存在同名文件立即跳过，中断后可直接续跑不浪费额度。
   - **自动转精确 3:2 PNG**：后台服务自动拉取 `=s0` 最高分辨率原图，落盘前通过本地 `<canvas>` 无拉伸裁剪/微补边对齐精确 `3:2` 比例并导出无损 PNG。
5. **自定义提示词预设库**
   - 内置 3 套 POD 常用预设：
     - `地垫印花提取 (3:2 抠图)`（1 条）
     - `POD 定位款裂变 (10变体)`（10 条，含 `>=5%` 安全边防裁切指令）
     - `POD 四方连续裂变 (10变体)`（10 条，含满版无缝循环指令）
   - 支持 **保存修改 / 另存新预设 / 删除 / 导出与导入 JSON**，持久保存在本地 `chrome.storage.local` 中。

---

## 安装步骤（Windows / macOS 通用）

1. 在 GitHub 页面点击 **Code → Download ZIP** 下载并解压（或 `git clone https://github.com/4869-yinxu/gemini-banana-batch-ext.git`）。
2. 打开 **Chrome** 或 **Microsoft Edge** 浏览器：
   - Chrome 地址栏输入 `chrome://extensions/`
   - Edge 地址栏输入 `edge://extensions/`
3. 开启右上角（或左侧）的 **「开发者模式」**。
4. 点击 **「加载已解压的扩展程序」**（Edge 为 **「加载解压缩的扩展」**），选中解压后的 `gemini-banana-batch-ext` 文件夹即可。

---

## 使用流程

1. 打开 [https://gemini.google.com/app](https://gemini.google.com/app) 并登录你的 Google 账号（建议在输入框下方切换至支持图像生成的模型）。
2. 页面右侧会自动出现 **Nano Banana Batch Studio** 悬浮面板（可拖拽移动、点击 `–` 折叠）：
   - 点击 **「+ 添加文件夹」** 添加 1 个或多个待处理图片文件夹。
   - 点击 **「选择输出文件夹」** 授权保存结果的本地目标文件夹。
   - 确认命名模板（默认 `{name}-{i}`）以及是否开启 **跳过已存在文件**、**自动转精确 3:2 PNG**。
   - 在 **提示词预设** 下拉框选择预设，或直接在文本框编辑（每行一条提示词）。
3. 点击 **「开始批量生成」**，期间可随时点击 **暂停 / 继续 / 停止**，下方实时显示执行进度与日志。

---

## 文件结构

```text
gemini-banana-batch-ext/
├── manifest.json   # Chrome Extension Manifest V3 配置
├── background.js   # 后台 Service Worker：绕过页面 CORS 拉取 =s0 最高清原图
├── presets.js      # 内置默认 POD 抠图与 10 变体裂变提示词预设
├── content.js      # 悬浮面板、多文件夹读取、逐图队列引擎与 3:2 Canvas 落盘
├── styles.css      # 面板深色毛玻璃样式
└── README.md       # 说明文档
```

---

## 注意事项

- 本插件基于 `gemini.google.com` 网页 DOM 自动化实现，不消耗 Gemini API 付费额度；若 Google 网页改版导致按钮选择器失效，需同步更新 `content.js` 中的选择器。
- `showDirectoryPicker` 为 Chrome / Edge 现代浏览器特性，请确保使用较新版本的桌面端 Chromium 内核浏览器。
