// PDF.js 已本地化到 src/vendor/，打包后的应用无需联网即可渲染 PDF。
// 升级方式：见 README「升级 PDF.js」。
import * as pdfjsLib from './vendor/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';

const invoke = window.__TAURI__?.core?.invoke;
const $ = (id) => document.getElementById(id);

// 流畅模式（低配电脑）：由 index.html 首屏脚本按硬件/本地设置预先加在 <html> 上。
const PERF_KEY = 'perf-mode';
const rootEl = document.documentElement;
let perfMode = rootEl.classList.contains('perf');

const state = {
  pdfDoc: null,
  name: '',
  path: '',
  pageNum: 1,
  scale: 1.2,
  fitScale: null,
  extractedText: '',
  extractedPage: null,
  extractedColumns: [], // 竖排识别文字栏：按列聚簇的结果（含几何，供悬停高亮）
  pageEls: [],
  tocItems: null,
  tocPage: 0,             // 双栏目录当前页（0-based）
  tocPages: 1,            // 双栏目录总页数
  vp1Cache: [],           // 各页 scale=1 视口缓存（页面尺寸恒定，避免重建时异步取页导致闪白）
  vp1Fetched: new Set(),  // 已实际上报过真实 viewport 的页索引（其余先用首页尺寸占位，渲染到该页时再校正）
  zooming: false,         // 缩放手势进行中（期间跳过懒渲染、不清理页面，避免闪白）
  zoomAnchor: null,       // 缩放锚点：鼠标下的页 + 页内分数(0..1)，缩放时保持该 PDF 点不动
  zoomAnchorClient: null, // 锚点在视口中的位置（跟随鼠标缩放）
  rtl: false,             // 竖排古籍阅读模式：页面水平从右往左连续排列（第 1 页在最右）
  pro: false,             // 是否已激活 Pro（解锁导出三件套）
  sidebarPinned: false,   // 悬浮翻译栏是否固定（固定后点击 PDF 画布不收起）
  highlightOn: true,      // 高亮开关（跨会话记忆）：false 时隐藏当前列/行高亮
  renderedPages: new Set(), // 当前已渲染（占用画布内存）的页面索引
  _openEpoch: 0,          // 打开文档代次：快速连续打开时丢弃过期的异步结果
  _indicatorPage: -1,     // 上次写入页码指示的页码（用于跳过滚动时的重复 DOM 写入）
  _indicatorTotal: -1,
  _firstDiagDone: false,
};

// 工具栏重排触发器（由 initToolbarOverflow 注入；阅读器显示时强制重排一次）。
let requestToolbarRelayout = null;

// ===== 全局提示气泡（Toast） =====
// 悬浮在窗口底部居中，用 popover 进入顶层（modal 对话框打开时同样可见），
// 不参与工具栏布局，也不会再挤压/折叠工具栏按钮。
const statusState = { timer: null, hover: false, tone: '', text: '', defaultTimeout: 0 };

function statusTone(text) {
  if (/(失败|错误|无效|无法|未找到|未配置|缺少|尚未|请先|不支持|异常|超时|格式|未能)/.test(text)) return 'error';
  if (/(完成|成功|已复制|已导出|已保存|已提取|已激活|已翻译|已生成|已更新)/.test(text)) return 'success';
  if (/(正在|…|\.\.\.)/.test(text)) return 'progress';
  return 'info';
}

function statusIcon(tone) {
  if (tone === 'error') return '#icon-close';
  if (tone === 'progress') return '#icon-reading';
  return '#icon-check';
}

function hideStatus() {
  clearTimeout(statusState.timer);
  statusState.timer = null;
  statusState.text = '';
  statusState.tone = '';
  const el = $('status');
  if (!el) return;
  el.classList.add('hidden');
  if (typeof el.hidePopover === 'function') {
    try { if (el.matches(':popover-open')) el.hidePopover(); } catch { /* 非 popover 环境忽略 */ }
  }
}

function setStatus(msg, opts) {
  const el = $('status');
  if (!el) return;
  const text = msg == null ? '' : String(msg).trim();
  if (!text) { hideStatus(); return; }
  const tone = (opts && opts.tone) || statusTone(text);
  if (statusState.tone !== tone) {
    el.classList.remove('info', 'success', 'error', 'progress');
    el.classList.add(tone);
    statusState.tone = tone;
  }
  const icon = $('status-icon');
  if (icon) icon.setAttribute('href', statusIcon(tone));
  const textEl = $('status-text');
  if (textEl && textEl.textContent !== text) textEl.textContent = text;
  if (el.classList.contains('hidden')) el.classList.remove('hidden');
  if (typeof el.showPopover === 'function') {
    try { if (!el.matches(':popover-open')) el.showPopover(); } catch { /* 非 popover 环境忽略 */ }
  }
  statusState.text = text;
  const timeout = opts && opts.timeout != null
    ? opts.timeout
    : (tone === 'progress' ? 15000 : tone === 'error' ? 6500 : 3600);
  statusState.defaultTimeout = timeout;
  clearTimeout(statusState.timer);
  statusState.timer = null;
  if (timeout > 0 && !statusState.hover) {
    statusState.timer = setTimeout(() => hideStatus(), timeout);
  }
}

function setEnabled(ids, on) { ids.forEach((id) => { $(id).disabled = !on; }); }

// 切换流畅模式：更新 <html> class、本地记忆、观察器边距，并释放/重绘受影响页面。
function applyPerfMode(on, persist) {
  perfMode = !!on;
  rootEl.classList.toggle('perf', perfMode);
  if (persist) {
    try { localStorage.setItem(PERF_KEY, perfMode ? '1' : '0'); } catch { /* 忽略存储失败 */ }
  }
  const cb = $('cfg-perf-mode');
  if (cb) cb.checked = perfMode;
  createPageObserver();
  if (perfMode && state.pdfDoc) {
    // 开启时释放视野外页面已占用的画布内存；视野内页面保持不动，避免闪烁。
    const vrect = $('viewer').getBoundingClientRect();
    for (const i of [...state.renderedPages]) {
      const wrap = state.pageEls && state.pageEls[i];
      if (!wrap) continue;
      const r = wrap.getBoundingClientRect();
      const visible = state.rtl
        ? (r.right >= vrect.left && r.left <= vrect.right)
        : (r.bottom >= vrect.top && r.top <= vrect.bottom);
      if (!visible) clearPage(i);
    }
  }
  if (state.pdfDoc) refreshVisiblePages();
}

// 竖排浮动目录里的翻译进度条：翻译全文导出时后端逐段上报 { done, total }。
function setTocProgress(done, total) {
  const wrap = $('toc-progress');
  if (!wrap) return;
  const fill = wrap.querySelector('.toc-progress-fill');
  const percent = total > 0 ? Math.round(done / total * 100) : 0;
  const active = percent > 0 && percent < 100;
  wrap.style.display = active ? '' : 'none';
  if (fill) fill.style.height = active ? percent + '%' : '0%';
  // 翻译进行中进度条顶替「无书签」提示位；结束后恢复提示（CSS 里 .progressing 隐藏提示）。
  const hint = $('toc-hint');
  if (hint) hint.classList.toggle('progressing', active);
}

// 追踪布局/缩放问题：把关键状态写入 diag.log（带时间戳，便于看先后顺序）。
function logDiag(msg) {
  if (invoke) { try { invoke('log_diag', { msg: `[${Date.now() % 100000}] ${msg}` }); } catch { /* 忽略 */ } }
}

// ===== 授权（Pro 门控） =====

// 把授权状态渲染到设置里的状态行（无状态参数时重新拉取）。
function renderLicenseUi(s) {
  const el = $('license-status');
  if (el) {
    if (s && s.pro) {
      el.textContent = 'Pro 已激活' + (s.activated_at ? `（${new Date(s.activated_at * 1000).toLocaleDateString()}）` : '');
    } else {
      el.textContent = (s && s.message) ? s.message : '免费版';
    }
  }
}

// 从后端拉取授权状态，同步到 state.pro 与工具栏角标。
async function refreshLicenseStatus() {
  if (!invoke) return;
  try {
    const s = await invoke('get_license_status');
    state.pro = !!(s && s.pro);
    updateProBadges();
    renderLicenseUi(s);
    return s;
  } catch { /* 拉取失败按免费处理 */ state.pro = false; updateProBadges(); return null; }
}

// 导出按钮不按 Pro 状态改图标：未激活时点击导出再弹激活提示。
function updateProBadges() {
  // 保留占位，供将来需要按 Pro 状态调整界面时使用。
}

// 用激活码在线激活；成功返回 true，失败弹提示并返回 false。
async function activateLicense(code) {
  if (!invoke) return false;
  try {
    const s = await invoke('activate_license', { code });
    if (s && s.pro) {
      state.pro = true;
      updateProBadges();
      renderLicenseUi(s);
      setStatus('激活成功，Pro 已解锁');
      return true;
    }
    setStatus('激活失败：' + ((s && s.message) || '未知错误'));
    return false;
  } catch (err) {
    setStatus('激活失败：' + err);
    return false;
  }
}

// 打开激活对话框（先填充已填过的激活码，便于用户续填）。
function openActivate() {
  const code = $('license-code') && $('license-code').value.trim();
  if (code) $('activate-code').value = code;
  $('activate-msg').textContent = '';
  $('activate').showModal();
}

// 提交激活：读码 → 调后端 → 成功后关闭对话框。
async function submitActivate() {
  const code = $('activate-code').value.trim();
  if (!code) { $('activate-msg').textContent = '请输入激活码'; return; }
  $('activate-msg').textContent = '正在激活…';
  const ok = await activateLicense(code);
  if (ok) {
    $('activate-msg').textContent = '';
    if ($('license-code')) $('license-code').value = code;
    $('activate').close();
  } else {
    $('activate-msg').textContent = $('status-text').textContent || '激活失败';
  }
}

// Pro 门控：未激活时弹出激活框并返回 false；已激活直接返回 true。
function requirePro() {
  if (state.pro) return true;
  setStatus('导出 Word / 文本 / 译文为 Pro 版专属，请先激活');
  openActivate();
  return false;
}

// ── 高亮开关 + 高亮位置记忆 ──

// 高亮是否显示（开关，跨会话记忆）。使用新键 v2：旧键曾保存过关闭状态，
// 会导致恢复高亮功能后仍默认不显示，这里重置为默认开启。
const HIGHLIGHT_KEY = 'highlight-on-v2';
try {
  localStorage.removeItem('highlight-on');
  state.highlightOn = localStorage.getItem(HIGHLIGHT_KEY) !== '0';
} catch { /* 默认开启 */ }

// 记录某本书的高亮位置（竖排=列 / 横排=行），按 PDF 路径键控，跨会话记忆。
function cursorKey(kind) { return 'hl-cursor-' + kind + '-' + (state.path || ''); }
function readCursor(kind) {
  try {
    const s = localStorage.getItem(cursorKey(kind));
    if (!s) return null;
    const o = JSON.parse(s);
    return (o && typeof o.page === 'number' && typeof o.index === 'number') ? o : null;
  } catch { return null; }
}
function saveCursor(kind, page, index) {
  if (!state.path) return;
  try { localStorage.setItem(cursorKey(kind), JSON.stringify({ page, index })); } catch { /* 忽略 */ }
}

// 打开/关闭高亮（工具栏按钮）。关闭时隐藏当前列/行高亮，但不影响导航；开启时恢复。
function toggleHighlight() {
  state.highlightOn = !state.highlightOn;
  try { localStorage.setItem(HIGHLIGHT_KEY, state.highlightOn ? '1' : '0'); } catch { /* 忽略 */ }
  const btn = $('btn-highlight');
  if (btn) {
    btn.classList.toggle('active', state.highlightOn);
    btn.title = state.highlightOn ? '关闭高亮' : '打开高亮';
    btn.setAttribute('aria-label', btn.title);
  }
  updateNavButtonTitles();
  if (state.highlightOn) {
    refreshColCurrent();
    refreshLineCurrent();
  } else {
    clearColCurrent();
    clearLineCurrent();
  }
}

// 缺少 API Key：弹窗提示 + 教程链接，可直达设置（替代原来仅状态栏一行字）。
function showNoKeyDialog(msg) {
  $('no-key-msg').textContent = msg;
  $('no-key').showModal();
}

function closeNoKeyDialog() {
  $('no-key').close();
}

async function noKeyOpenSettings() {
  closeNoKeyDialog();
  await openSettings();
}

// 首次用本地 OCR 提取文字时，弹一次提示：可改用 API 提高精度、更好识别竖排古籍。
const LOCAL_OCR_HINT_KEY = 'local-ocr-hint-shown';

function showLocalOcrHint() {
  $('local-ocr-hint').showModal();
}

function closeLocalOcrHint() {
  $('local-ocr-hint').close();
}

async function localOcrOpenSettings() {
  closeLocalOcrHint();
  await openSettings();
}

// 导出前统一校验密钥：缺 Key 弹窗并返回 false，否则返回 true。
// mode：'native'（导出 Word，按识别引擎查 OCR Key）/ 'translated'（导出译文，查翻译 Key）。
async function ensureExportKey(mode) {
  try {
    const cfg = await invoke('get_config');
    if (mode === 'translated') {
      if (!cfg.translate || !cfg.translate.api_key) {
        showNoKeyDialog('请先在「设置」里填写翻译 API Key，再导出译文');
        return false;
      }
      return true;
    }
    const o = cfg.ocr || {};
    const w = cfg.word || {};
    const engine = o.mode === 'llm' ? 'vlm' : o.mode === 'glm' ? 'glm-ocr' : 'null';
    if (engine === 'vlm' && !(w.api_key || w.api_base)) {
      showNoKeyDialog('请先在「设置 → OCR 模型」填写 VLM 的 API Key / Base URL；或改用本地引擎（离线可用、精度较低）');
      return false;
    }
    if (engine === 'glm-ocr' && !w.glm_api_key) {
      showNoKeyDialog('未填写 GLM-OCR Key。请先在「设置 → OCR 模型」填写；或改用本地引擎（离线可用、精度较低）');
      return false;
    }
  } catch { /* 读配置失败不阻断导出，交给后端报错 */ }
  return true;
}

// 设置分页切换：高亮对应分类，显示对应面板。
function switchSettingsTab(name) {
  document.querySelectorAll('.settings-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === name);
  });
  document.querySelectorAll('.settings-panel').forEach((p) => {
    p.classList.toggle('active', p.dataset.panel === name);
  });
}


// 后台扫描件规范化完成后，读取临时文件里的规范化 PDF 重新加载当前文档（大文件黑块修复）。
// 用 path 比对，避免切换文档后旧文档的后台结果覆盖新文档；临时文件用完即删。
{
  const listen = window.__TAURI__?.event?.listen;
  if (listen) {
    listen('pdf-normalized', async (e) => {
      const payload = e.payload || {};
      const normPath = payload.normalized_path;
      const cleanup = () => {
        if (normPath && invoke) invoke('remove_temp_file', { path: normPath }).catch(() => {});
      };
      if (!normPath) return;
      if (!state.pdfDoc || (payload.path && payload.path !== state.path)) { cleanup(); return; }
      const page = state.pageNum;
      const targetPath = state.path;
      const oldDoc = state.pdfDoc;
      try {
        setStatus('正在应用扫描件优化…');
        const bytes = await invoke('read_pdf', { path: normPath });
        if (!state.pdfDoc || state.path !== targetPath) { cleanup(); return; }
        const docRef = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
        if (!state.pdfDoc || state.path !== targetPath) {
          try { docRef.destroy(); } catch { /* ignore */ }
          cleanup();
          return;
        }
        state.pdfDoc = docRef;
        if (oldDoc && oldDoc !== docRef && typeof oldDoc.destroy === 'function') {
          Promise.resolve(oldDoc.destroy()).catch(() => {});
        }
        state.vp1Cache = [];
        state.vp1Fetched.clear();
        await rebuildPages();
        if (page > 1) goTo(page); else updatePageIndicator(1);
        setStatus('扫描件优化已应用');
      } catch (err) {
        setStatus('扫描件优化失败：' + err);
      } finally {
        cleanup();
      }
    });
  }
}

// 译文导出进度：后端逐段并发翻译时上报 { done, total }，状态栏显示实时进度。
{
  const listen = window.__TAURI__?.event?.listen;
  if (listen) {
    listen('translate-progress', (e) => {
      const p = e.payload;
      if (p && typeof p.done === 'number' && typeof p.total === 'number') {
        setStatus(`正在翻译全文… ${p.done}/${p.total}`);
        setTocProgress(p.done, p.total);
      }
    });
  }
}

// 原生 Word 导出进度：后端逐页/逐段上报 { done, total, phase }，
// phase=extract 显示「正在导出 X/Y 页」，phase=translate 显示「正在翻译 X/Y 段」。
{
  const listen = window.__TAURI__?.event?.listen;
  if (listen) {
    listen('export-native-progress', (e) => {
      const p = e.payload;
      if (p && typeof p.done === 'number' && typeof p.total === 'number') {
        setStatus(p.phase === 'translate'
          ? `正在翻译 ${p.done}/${p.total} 段`
          : `正在导出 ${p.done}/${p.total} 页`);
      }
    });
  }
}

// 读取配置里的排版方向：'auto'（逐本自动检测）/ 'horizontal'（强制横排）/ 'vertical'（强制竖排）。
async function loadOrientationSetting() {
  try {
    const cfg = await invoke('get_config');
    const o = cfg && cfg.viewer && cfg.viewer.orientation;
    return o === 'horizontal' || o === 'vertical' ? o : 'auto';
  } catch { return 'auto'; }
}

// 读取配置里的竖排目录位置（top / left / double），并应用到 body class。返回位置字符串。
async function applyTocPosition() {
  let pos = 'top';
  try {
    const cfg = await invoke('get_config');
    pos = (cfg && cfg.viewer && cfg.viewer.toc_position) || 'top';
  } catch { /* 保持默认 top */ }
  if (pos !== 'left' && pos !== 'double') pos = 'top';
  document.body.classList.toggle('toc-top', pos === 'top');
  document.body.classList.toggle('toc-left', pos === 'left');
  document.body.classList.toggle('toc-double', pos === 'double');
  applyTocHeight();
  return pos;
}

// 目录高度（顶部位置）本地保存，拖拽调节后记忆。
const TOC_HEIGHT_KEY = 'toc-height';
function applyTocHeight() {
  let h = 0;
  try { h = parseFloat(localStorage.getItem(TOC_HEIGHT_KEY)) || 0; } catch { h = 0; }
  const panel = $('toc-panel');
  if (panel && h > 0) panel.style.setProperty('--toc-height', h + 'px');
}
function saveTocHeight(h) {
  try { localStorage.setItem(TOC_HEIGHT_KEY, String(h)); } catch { /* 忽略 */ }
}

// 自动检测书籍排版方向（横排/竖排）：采样若干页文本层，综合多种信号投票。
// (1) 90° 旋转文字项：竖排 PDF 的文字项常带 90° 旋转（|b| > |a|）。
// (2) 最近邻方向：每个正文项找距离最近的其它正文项——竖排文字的最近邻在上下
//     （同列），横排文字的最近邻在左右（同行）。最近邻不依赖 PDF 内容流输出顺序，
//     可避免竖排书内容流按行乱序输出时被误判为横排。
// 返回 true=竖排 / false=横排 / null=无法判定（文本太少/信号混合，交给图像投影法）。
async function detectVertical(doc) {
  if (!doc) return null;
  const n = doc.numPages;
  // 采样页码：短文档从头采样；长文档在正文区间均匀取若干页（避开封面/目录等前置页）。
  const samplePages = [];
  if (n <= 6) {
    for (let p = 1; p <= n; p++) samplePages.push(p);
  } else {
    const start = Math.max(6, Math.floor(n * 0.08));
    const end = Math.min(n, Math.max(start + 1, Math.floor(n * 0.65)));
    const count = Math.min(6, Math.max(2, end - start + 1));
    for (let k = 0; k < count; k++) {
      const p = Math.max(1, Math.min(n, Math.round(start + (end - start) * (k / Math.max(1, count - 1)))));
      if (!samplePages.includes(p)) samplePages.push(p);
    }
    samplePages.sort((a, b) => a - b);
  }
  let vert = 0, horiz = 0;
  let emptyPages = 0;
  for (const p of samplePages) {
    try {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const vp1 = page.getViewport({ scale: 1 });
      // 排除页眉页脚，减少少量横排页眉对正文方向的干扰。
      const items = bodyItems(extractTextItems(tc.items || []), vp1);
      if (items.length < 4) {
        // 连续多页无文字 → 很可能是扫描版；立即返回，避免打开时白解析多页。
        emptyPages++;
        if (emptyPages >= 2 && vert + horiz === 0) return null;
        continue;
      }
      emptyPages = 0;

      // 信号 (1)：90° 旋转文字项，权重加倍（竖排 PDF 的强特征）。
      let rot = 0;
      for (const it of items) if (it.rotated) rot++;
      if (rot > 0) vert += rot * 2;

      // 信号 (2)：正文项的最近邻方向（排除旋转项，其包围盒几何不直观）。
      const pts = items.filter((it) => !it.rotated).map((it) => ({
        x: (it.x0 + it.x1) / 2,
        y: it.y,
        size: it.size || 8,
      }));
      // 抽样上限，避免超大文本层 O(n²) 过慢。
      const stride = pts.length > 180 ? Math.ceil(pts.length / 180) : 1;
      const sample = stride > 1 ? pts.filter((_, k) => k % stride === 0) : pts;
      for (let i = 0; i < sample.length; i++) {
        const a = sample[i];
        let bestD2 = Infinity, bx = 0, by = 0;
        for (let j = 0; j < sample.length; j++) {
          if (i === j) continue;
          const b = sample[j];
          const dx = b.x - a.x, dy = b.y - a.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD2) { bestD2 = d2; bx = Math.abs(dx); by = Math.abs(dy); }
        }
        if (!Number.isFinite(bestD2) || bestD2 <= 0) continue;
        const dist = Math.sqrt(bestD2);
        if (dist > Math.max(a.size, 8) * 6) continue; // 孤立项（图注等）不计票
        if (by > bx * 1.5) vert++;
        else if (bx > by * 1.5) horiz++;
      }
      // 让出主线程，避免大文档打开时检测拖慢首屏。
      await new Promise((r) => setTimeout(r, 0));
    } catch { /* 采样页失败则跳过 */ }
  }
  const total = vert + horiz;
  if (total < 30) return null;   // 文本太少（多为扫描件），无法可靠判定
  const ratio = vert / total;
  if (ratio >= 0.5) return true;
  // 只有横排信号非常明确时才直接判横排；0.25~0.5 之间视为不确定，
  // 交给扫描页投影再复核，避免把竖排误判成横排。
  if (ratio <= 0.25) return false;
  return null;
}

// ===== 扫描版（无文本层）排版方向检测：图像投影法 =====
// 不依赖 OCR，纯几何判断：把页面二值化成「墨迹/空白」，分别沿行、列统计墨迹投影，
// 数每条轴上的「墨迹连段数」。横排书：行投影被行间距切成多段（一行一段），列投影几乎连续；
// 竖排书：列投影被列间距切成多段（一列一段），行投影几乎连续。
// 泛黄纸底用 Otsu 自适应阈值，四周空白边距按内容范围裁剪，抗干扰强、且与字号/字体无关。
// 返回 true=竖排 / false=横排 / null=页面空白或图文混合、无法判定。

// Otsu 全局二值化阈值：兼容白底与泛黄纸底。
function otsuThreshold(gray) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = -1, bestVar = 0, bestLo = 0, bestHi = 0;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > bestVar) { bestVar = v; best = t; bestLo = t; bestHi = t; }
    else if (best >= 0 && v === bestVar) bestHi = t;
  }
  // 纯黑白扫描页（0/255）在多个阈值下方差相同，取平台中点避免算出阈值 0 而漏掉所有墨迹。
  return best < 0 ? 128 : ((bestLo + bestHi) >> 1);
}

// 数 profile[start..end] 里「墨迹连段」的数量；profile[i] >= minInk 视为有墨迹。
function countRuns(profile, start, end, minInk) {
  let runs = 0, inRun = false;
  for (let i = start; i <= end; i++) {
    const ink = profile[i] >= minInk;
    if (ink && !inRun) { runs++; inRun = true; }
    else if (!ink) inRun = false;
  }
  return runs;
}

// 单页投影检测：渲染 → 二值化 → 行/列墨迹投影 → 比较两轴连段数。
async function detectVerticalByProjection(page) {
  // 投影法低分辨率即可，比整页高质量 OCR 快得多；后台检测用更低分辨率减少卡顿。
  const vp1 = page.getViewport({ scale: 1 });
  const maxEdge = Math.max(vp1.width, vp1.height);
  // 大尺寸扫描页（如 1634×2400pt）必须允许缩小渲染，否则 1:1 画布会非常慢且容易拍成纯黑白。
  const scale = Math.max(0.1, (perfMode ? 600 : 900) / maxEdge);
  const canvas = await pageToCanvas(page, scale);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data } = img;
  const W = canvas.width, H = canvas.height, N = W * H;
  const gray = new Uint8Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    gray[i] = (data[p] * 299 + data[p + 1] * 587 + data[p + 2] * 114) / 1000 | 0;
  }
  const th = otsuThreshold(gray);
  const row = new Uint32Array(H), col = new Uint32Array(W);
  for (let y = 0; y < H; y++) {
    const base = y * W;
    for (let x = 0; x < W; x++) {
      if (gray[base + x] < th) { row[y]++; col[x]++; }
    }
  }
  // 忽略贯穿整页的边框线 / 界行线：横贯整页的横线会让列投影的列缝连成一片，
  // 纵贯整页的竖线会让行投影糊满，导致竖排古籍被误判（带边框时尤甚）。
  const ruleRow = Math.max(1, W * 0.85);
  const ruleCol = Math.max(1, H * 0.85);
  for (let y = 0; y < H; y++) if (row[y] >= ruleRow) row[y] = 0;
  for (let x = 0; x < W; x++) if (col[x] >= ruleCol) col[x] = 0;

  // 内容范围：去掉四周空白边距（避免页边距被误判成「连段」）。
  const rowTh = Math.max(3, H * 0.01 | 0), colTh = Math.max(3, W * 0.01 | 0);
  let top = 0, bottom = H - 1, left = 0, right = W - 1;
  while (top < H && row[top] < rowTh) top++;
  while (bottom > top && row[bottom] < rowTh) bottom--;
  while (left < W && col[left] < colTh) left++;
  while (right > left && col[right] < colTh) right--;
  // 页边框/界行等贯穿线条会在所有列缝里留下恒定墨迹。以内容区峰值为基准取相对阈值（12%），
  // 避免密集带框刻本（如《太平御览》）的列缝被固定 1% 阈值糊成一条，导致竖排漏判。
  let maxRow = 0, maxCol = 0;
  for (let y = top; y <= bottom; y++) if (row[y] > maxRow) maxRow = row[y];
  for (let x = left; x <= right; x++) if (col[x] > maxCol) maxCol = col[x];
  const runRowTh = Math.max(rowTh, Math.floor(maxRow * 0.12));
  const runColTh = Math.max(colTh, Math.floor(maxCol * 0.12));
  const rowRuns = countRuns(row, top, bottom, runRowTh);
  const colRuns = countRuns(col, left, right, runColTh);
  // 内容量校验：正文页应占页面相当比例。空白页/窄条注文/单栏目录等稀疏页的连段数不可靠，
  // 判为 null（不作数），由上层继续往后找正文页。
  const contentW = right - left + 1, contentH = bottom - top + 1;
  const contentArea = contentW * contentH;
  const pageArea = W * H;
  let totalInk = 0;
  for (let y = 0; y < H; y++) totalInk += row[y];
  logDiag(`[proj] rowRuns=${rowRuns} colRuns=${colRuns} box=${left},${top}-${right},${bottom} area=${(contentArea / pageArea * 100).toFixed(1)}% ink=${(totalInk / pageArea * 100).toFixed(2)}% scale=${scale.toFixed(2)}`);
  if (contentArea < pageArea * 0.25) return null;   // 内容区不足页面 1/4（空白/窄条）→ 不作数
  if (totalInk < pageArea * 0.005) return null;     // 墨迹过少 → 同样不作数
  // 方向判定。夹批/眉批（评本）会在行方向额外制造大量墨迹段，使 rowRuns 虚高；
  // 现代竖排/表格页字符按行对齐，字符行缝也会让 rowRuns 高于 colRuns。
  // 因此列投影分节数本身是更可靠的竖排信号：横排书通常只有 1~6 列分节，
  // 竖排正文/表格通常有 10 列以上。列数 >=10 直接判竖排，避免被行段数反压。
  // 宽行距/大字本竖排可能只有 4~7 列，保留旧规则：列数显著多于行段数，或少列但不少于行段数。
  if (colRuns >= 10) return true;
  if (rowRuns >= 3 && rowRuns > colRuns * 1.8) return false;   // 行投影显著更多 → 横排
  if (colRuns >= 4 && (colRuns >= rowRuns * 1.5 || (colRuns >= 8 && colRuns >= rowRuns))) return true;
  return null;                                               // 图文混合/不确定
}

// 扫描版兜底检测入口：跳过前置页，从第 6 页起跳页采样到 ~80 页，对有效结果**多数投票**。
// 前置页（封面/目录/凡例/图咏/出版说明）常为横排或图文混排，会把方向带偏——若只取第一个有效页，
// 一旦第 6 页是横排前置页就会误判（如红楼梦三家评本）。多采几页投票后，正文竖排自然胜出。
// 稀疏/空白页会被 detectVerticalByProjection 判为 null 并跳过，不计票。
async function detectVerticalScanned(doc, isCancelled) {
  if (!doc) return null;
  const n = doc.numPages;
  // 在正文区间均匀采样（短文档逐页少量采样；长文档避开前置页并覆盖中前部正文）。
  const pages = [];
  const want = perfMode ? 3 : 5;
  if (n <= want) {
    for (let p = 1; p <= n; p++) pages.push(p);
  } else {
    const start = Math.max(1, Math.floor(n * 0.08));
    const end = Math.min(n, Math.max(start + 1, Math.floor(n * 0.68)));
    for (let k = 0; k < want; k++) {
      const p = Math.max(1, Math.min(n, Math.round(start + (end - start) * (k / Math.max(1, want - 1)))));
      if (!pages.includes(p)) pages.push(p);
    }
    pages.sort((a, b) => a - b);
  }

  let vert = 0, horiz = 0;
  // 后台扫描时避免与阅读器正在渲染/滚动抢夺主线程：等页面空闲再采样。
  const waitForIdle = async () => {
    for (let k = 0; k < 30; k++) {
      if (isCancelled && isCancelled()) return false;
      if (!scrollActive && !state.zooming && !renderRunning && renderPending.size === 0) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  };
  for (let i = 0; i < pages.length; i++) {
    if (isCancelled && isCancelled()) return null;
    if (!(await waitForIdle())) return null;
    let verdict = null;
    try {
      const page = await doc.getPage(pages[i]);
      verdict = await detectVerticalByProjection(page);
    } catch { /* 采样页失败则跳过 */ }
    if (verdict === true) vert++;
    else if (verdict === false) horiz++;
    else continue; // 空白/稀疏/图文混合页不作数（不计票）

    // 领先方即便剩余页全部投给对方也无法被反超时，提前终止以省去无谓的整页渲染。
    const remaining = pages.length - i - 1;
    if (vert - horiz > remaining) return true;
    if (horiz - vert > remaining) return false;
    await new Promise((r) => setTimeout(r, 0)); // 让出主线程
  }
  if (vert > horiz) return true;
  if (horiz > vert) return false;
  return null;
}

// 排版方向缓存编码（与 Rust 侧 orientation.rs 约定一致）。
const ORIENT_VERTICAL = 1, ORIENT_HORIZONTAL = 0, ORIENT_UNKNOWN = -1;

// 解析一本书的排版方向：设置里的「排版方向」手动覆盖优先；自动模式下先读本地缓存
// （导入/上次打开时已识别），未命中才现场检测并写回。
// 返回 { detected: true=竖排 / false=横排 / null=未判定, pending: 是否需要后台扫描页投影检测 }。
async function resolveOrientation(path, doc) {
  // 设置里的「排版方向」手动覆盖优先，但**不写回**该书缓存：手动指定只是临时的全局覆盖，
  // 切回「自动」后仍按缓存 / 现场检测重新判定，而不是被之前手动选的方向「记住」。
  const setting = await loadOrientationSetting();
  if (setting === 'vertical') return { detected: true, pending: false };
  if (setting === 'horizontal') return { detected: false, pending: false };

  // 自动：优先用本地缓存，未命中再现场检测并写回缓存。
  const cached = await invoke('get_orientation', { path }).catch(() => null);
  if (cached === ORIENT_VERTICAL) return { detected: true, pending: false };
  if (cached === ORIENT_HORIZONTAL) return { detected: false, pending: false };
  if (cached === ORIENT_UNKNOWN) return { detected: null, pending: false };

  // 文本层检测只读少量页文本、速度很快；若无法判定（扫描页/混合排版），
  // 不在打开阶段阻塞渲染整页做投影检测，先按横排显示，交给后台检测后再切换。
  const detected = await detectVertical(doc);
  if (detected !== null) {
    const code = detected ? ORIENT_VERTICAL : ORIENT_HORIZONTAL;
    invoke('set_orientation', { path, code }).catch(() => {});
    return { detected, pending: false };
  }
  return { detected: null, pending: true };
}

// 翻页按钮提示随排版方向与高亮开关变化：竖排高亮开启时 ←/→ 用于移动当前列高亮。
function updateNavButtonTitles() {
  const prev = $('btn-prev'), next = $('btn-next');
  if (!prev || !next) return;
  if (!state.rtl) {
    prev.title = '上一页（← / ↑）';
    next.title = '下一页（→ / ↓）';
  } else if (state.highlightOn) {
    prev.title = '上一页（↑）';
    next.title = '下一页（↓）';
  } else {
    prev.title = '上一页（→ / ↑）';
    next.title = '下一页（← / ↓）';
  }
}

// 应用排版方向结果（重新排布页面并保持当前页）；opts.page 指定保持显示的页。
async function applyOrientationResult(rtl, opts) {
  if (!state.pdfDoc) return;
  const page = Math.max(1, Math.min((opts && opts.page) || state.pageNum || 1, state.pdfDoc.numPages));
  state.rtl = !!rtl;
  $('pdf-pages').classList.toggle('rtl', state.rtl);
  document.body.classList.toggle('rtl', state.rtl);
  $('btn-fit').title = state.rtl ? '适应高度' : '适应宽度';
  updateNavButtonTitles();
  await applyTocPosition();
  if (state.tocItems) renderToc(state.tocItems);
  resetZoomState();
  // 方向切换后重新按新的方向适应视口（横排适应宽度、竖排适应高度）。
  const viewer = $('viewer');
  const refVp = state.vp1Cache && (state.vp1Cache[page - 1] || state.vp1Cache[0]);
  if (refVp) {
    const fs = state.rtl
      ? fitScaleForHeight(viewer.clientHeight, refVp.height)
      : fitScaleFor(viewer.clientWidth, refVp.width);
    if (fs != null) state.fitScale = fs;
  }
  await rebuildPages();
  const wrap = state.pageEls[page - 1];
  if (wrap) {
    if (state.rtl) wrap.scrollIntoView({ inline: 'end', block: 'nearest', behavior: 'auto' });
    else wrap.scrollIntoView({ block: 'start', behavior: 'auto' });
  }
  updatePageIndicator(page);
  if (!opts || opts.cursor !== false) {
    if (state.rtl) colAutoDetect(); else lineAutoDetect();
  }
}

// 扫描页方向的后台投影检测：不阻塞打开，完成后写回缓存并在需要时切到竖排。
function scheduleBackgroundOrientation(path, doc) {
  const run = async () => {
    if (!path || state.pdfDoc !== doc) return;
    let detected = null;
    try {
      detected = await detectVerticalScanned(doc, () => state.pdfDoc !== doc);
    } catch { return; }
    if (state.pdfDoc !== doc) return;
    const code = detected === true ? ORIENT_VERTICAL : detected === false ? ORIENT_HORIZONTAL : ORIENT_UNKNOWN;
    invoke('set_orientation', { path, code }).catch(() => {});
    if (detected === null) return;
    if (state.rtl === detected) return; // 与当前显示一致，无需重排
    await applyOrientationResult(detected, { notify: false });
    setStatus(detected ? '已识别为竖排，切换为竖排阅读模式' : '已识别为横排，切换为横排阅读模式');
  };
  if (window.requestIdleCallback) window.requestIdleCallback(() => { run(); }, { timeout: 2200 });
  else setTimeout(run, 900);
}

// ── 上次阅读页记忆 + 切换文档时清空旧画面 ──

// 把当前文档的阅读页写回后端（按 PDF 路径键控）。
let lastPageTimer = null;
function flushLastPage() {
  if (lastPageTimer) { clearTimeout(lastPageTimer); lastPageTimer = null; }
  if (!state.pdfDoc || !state.path) return;
  if (!(state.pageNum >= 1)) return;
  invoke('set_last_page', { path: state.path, page: state.pageNum }).catch(() => {});
}

// 滚动/翻页稳定后延迟写回，避免每个滚动帧都落盘。
function saveLastPageDebounced() {
  if (lastPageTimer) clearTimeout(lastPageTimer);
  lastPageTimer = setTimeout(flushLastPage, 600);
}

// 清空当前文档视图与状态（打开新文档前调用），避免旧 PDF 的渲染画面在异步读取
// 新文件期间短暂闪现（「打开新书时旧书一闪而过」）。
function clearDocumentView() {
  renderPending.clear();
  clearTimeout(fitRenderTimer);
  fitRenderTimer = null;
  viewportHydrateToken++;
  if (pageObserver) { try { pageObserver.disconnect(); } catch { /* ignore */ } }
  const container = $('pdf-pages');
  if (container) container.innerHTML = '';
  state.pageEls = [];
  state.renderedPages.clear();
  const oldDoc = state.pdfDoc;
  state.pdfDoc = null;
  // 主动销毁旧文档，释放 PDF.js 的 worker 页缓存/内存，避免反复打开大 PDF 内存越积越多。
  if (oldDoc && typeof oldDoc.destroy === 'function') {
    try { Promise.resolve(oldDoc.destroy()).catch(() => {}); } catch { /* ignore */ }
  }
  state.vp1Cache = [];
  state.vp1Fetched.clear();
  state._indicatorPage = -1;
  state._indicatorTotal = -1;
  state._firstDiagDone = false;
  // 新打开 PDF 默认收起目录，不继承上一次的展开/收起状态。
  $('toc-panel').classList.add('collapsed');
}

// 打开 PDF 对话框：选择文件后走公共加载流程（与书架点击书籍共用）。
async function openPdf() {
  try {
    setStatus('正在打开文件…');
    const result = await invoke('open_pdf');
    if (!result) { setStatus(''); return; } // 用户取消选择

    await loadPdfDocument(result.path, result.name);
    invoke('record_recent', { path: result.path, name: nameFromPath(result.path) }).catch(() => {});
  } catch (err) {
    reportOpenError('打开失败：' + err);
  }
}

// 打开失败提示：全局 Toast 在书架和阅读器下都可见。
function reportOpenError(msg) {
  setStatus(msg);
}

// 用户手册：跳转在线指南页（外部浏览器打开，不再内置 PDF）。
const MANUAL_URL = 'http://yuanjingzh.cn/activate/guide.html';
function openManual() {
  $('settings').close();
  invoke('open_external', { url: MANUAL_URL }).catch((err) => setStatus('打开用户手册失败：' + err));
}

// 大文件阈值：超过后改用 PDF.js 区间读取（按需从磁盘取字节），避免整本读进 IPC/内存把 WebView2 撑爆。
const LARGE_PDF_MEMORY_LIMIT = 128 * 1024 * 1024;

// 加载并渲染一份 PDF：小文件整本二进制读取；大文件走区间传输按需读取。
// 由 openPdf（对话框）与 openBook（书架点击）共用。
async function loadPdfDocument(path, name) {
  const epoch = ++state._openEpoch;
  flushLastPage();       // 记住上一文档的阅读页
  clearDocumentView();   // 立即清空旧画面，避免读取新文件期间旧 PDF 一闪而过
  // 立即切到阅读器并提示，避免停留在书架等待读取/解析（大文件打开时界面看似卡住）。
  showViewer();
  setStatus('正在打开…');
  await loadPdfData(path, name, epoch);
}

// 用路径加载并渲染 PDF（openPdf / 书架共用）。
async function loadPdfData(path, name, epoch) {
  clearDocumentView(); // 兜底清空旧画面（loadPdfDocument 已清过，幂等）
  let doc;
  const size = await invoke('pdf_file_size', { path });
  if (epoch && epoch !== state._openEpoch) return;
  if (!(size > 5)) throw new Error('不是有效的 PDF 文件');
  if (size > LARGE_PDF_MEMORY_LIMIT) {
    // 超大字扫描件（如 1GB+ 古籍）：只读文件头校验 PDF 魔数，其余字节按页面按需拉取。
    const head = new Uint8Array(await invoke('read_pdf_range', { path, begin: 0, end: 5 }));
    if (epoch && epoch !== state._openEpoch) return;
    if (head.length < 5 || head[0] !== 0x25 || head[1] !== 0x50 || head[2] !== 0x44 || head[3] !== 0x46 || head[4] !== 0x2d) {
      throw new Error('不是有效的 PDF 文件（缺少 %PDF- 文件头）');
    }
    const transport = new TauriRangeTransport(path, size);
    doc = await pdfjsLib.getDocument({ range: transport, disableAutoFetch: true, disableStream: true }).promise;
  } else {
    // 常规大小：二进制读取（ArrayBuffer），避免 base64 往返。
    const bytes = await invoke('read_pdf', { path });
    if (epoch && epoch !== state._openEpoch) return;
    doc = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
  }
  if (epoch && epoch !== state._openEpoch) {
    try { Promise.resolve(doc.destroy()).catch(() => {}); } catch { /* ignore */ }
    return;
  }
  state.pdfDoc = doc;
  state.name = name;
  state.path = path;
  state.pageNum = 1;
  // 读取上次阅读页，供尾部直接跳转。
  const restorePage = path
    ? await invoke('get_last_page', { path }).catch(() => null)
    : null;
  state.fitScale = null;
  state.scale = 1.2;
  state.extractedText = '';
  state.extractedPage = null;
  state.extractedColumns = [];
  clearColHighlight();
  clearColCurrent();
  state.colsByPage = new Map();
  state.colCursor = null;
  clearLineCurrent();
  state.linesByPage = new Map();
  state.lineCursor = null;
  state.tocItems = null;
  state.vp1Cache = [];
  state.vp1Fetched.clear();
  state._indicatorPage = -1;
  state._indicatorTotal = -1;
  state._firstDiagDone = false;
  $('toc-list').innerHTML = '';
  $('toc-generate').style.display = 'none';
  $('toc-hint').style.display = 'none';
  $('text-content').textContent = '尚未提取。';
  $('text-content').classList.remove('markdown');
  $('translation').textContent = '';
  $('translation').classList.remove('markdown');
  $('btn-copy').disabled = true;

  setEnabled([
    'btn-prev', 'btn-next', 'page-input',
    'btn-zoom-out', 'btn-zoom-in', 'btn-fit',
    'btn-extract', 'btn-extract-pages', 'btn-export', 'btn-export-word', 'btn-export-word-tr', 'btn-translate', 'btn-toc',
  ], true);

  // 清掉上一文档可能残留的缩放状态。
  resetZoomState();

  // 判断横排/竖排：按本地缓存/文本层快速检测决定；扫描页投影检测放到后台，不阻塞打开。
  const orient = await resolveOrientation(path, state.pdfDoc);
  if (epoch && epoch !== state._openEpoch) return;
  const detected = orient.detected;
  state.rtl = detected === true;
  $('pdf-pages').classList.toggle('rtl', state.rtl);
  document.body.classList.toggle('rtl', state.rtl); // 竖排时目录/翻译栏左右互换
  await applyTocPosition(); // 应用竖排目录位置（top/left）
  resetSidebarLayout(); // 新文档：清理悬浮翻译栏的固定/展开状态，回到干净初始态
  // 新文档默认进入阅读模式（隐藏翻译栏、画布占满宽度）。它与初始「翻译栏收起」的
  // 视觉一致，同时保证第一次点「阅读模式」能立即退出阅读模式并弹出翻译栏——
  // 否则首次进入时按钮未点亮、点一下只重复了「收起」而无可见变化。
  document.body.classList.add('reading');
  $('btn-reading').classList.add('active');
  // 竖排按高度适应、横排按宽度适应，按钮提示随排版方向切换。
  $('btn-fit').title = state.rtl ? '适应高度' : '适应宽度';
  updateNavButtonTitles();

  // 切到阅读器视图后再取尺寸：从书架打开时 reader 仍隐藏，此时 clientWidth/Height 为 0，
  // 会得到 null 的 fitScale，且竖排模式下 scrollWidth=0 导致初始滚动停在最左端（=最后一页）。
  showViewer();

  // 默认适应视口：常规竖排按宽度适应、古籍（RTL）按高度适应，横向连续阅读且无纵向滚动条。
  const docRef = state.pdfDoc;
  const totalPages = docRef.numPages;
  const p1 = await docRef.getPage(1);
  if (epoch && epoch !== state._openEpoch) return;
  const vp1 = p1.getViewport({ scale: 1 });
  // 先用首页尺寸为全部页面建立占位视口（不等待逐页解析），首屏可立即布局与渲染；
  // 其余页的真实尺寸在后台校正：绝大多数 PDF 各页同尺寸，占位准确，异形页会随后修正。
  state.vp1Cache = new Array(totalPages).fill(vp1);
  state.vp1Fetched = new Set([0]);
  if (restorePage && restorePage > 1 && restorePage <= totalPages) {
    try {
      const rp = await docRef.getPage(restorePage);
      state.vp1Cache[restorePage - 1] = rp.getViewport({ scale: 1 });
      state.vp1Fetched.add(restorePage - 1);
    } catch { /* 读取失败保持首页占位尺寸 */ }
  }
  state.fitScale = state.rtl
    ? fitScaleForHeight($('viewer').clientHeight, vp1.height)
    : fitScaleFor($('viewer').clientWidth, vp1.width);
  logDiag(`[open] clientWidth=${$('viewer').clientWidth} clientHeight=${$('viewer').clientHeight} vp1=${vp1.width.toFixed(1)}x${vp1.height.toFixed(1)} rtl=${state.rtl} detect=${detected} fitScale=${state.fitScale}`);

  await rebuildPages();
  const viewer = $('viewer');
  if (restorePage && restorePage > 1 && restorePage <= docRef.numPages) {
    await jumpToPage(restorePage, false); // 直接定位到上次阅读页（无滑动动画）
  } else {
    if (state.rtl) {
      // 第 1 页在最右，初始滚动到最右端。
      viewer.scrollLeft = viewer.scrollWidth;
      viewer.scrollTop = 0;
    } else {
      viewer.scrollTop = 0;
    }
    updatePageIndicator();
  }
  if (state.rtl) colAutoDetect();
  else lineAutoDetect();
  // 扫描页/文本不足：后台做图像投影检测，识别出竖排时自动切换。
  if (orient.pending && state.pdfDoc === docRef) scheduleBackgroundOrientation(path, docRef);
  setStatus(detected === true ? '检测到竖排排版，已切换竖排阅读模式'
    : detected === false || orient.pending ? ''
    : '未能识别排版方向，默认按横排显示；竖排古籍请在设置开启');
}

const devicePixel = () => {
  const d = window.devicePixelRatio || 1;
  // 流畅模式同时限制 DPR 上限，避免 2K/4K 屏上为大页面分配超大画布。
  return perfMode ? Math.min(d, 1.5) : d;
};

// 渲染倍率上限：大页面（扫描书 / 长页）在 HiDPI 下按 devicePixelRatio 渲染会得到超大画布，
// 部分 WebView2 / Chromium 会因此首帧合成成黑块（GPU 纹理上限）。限制画布长边不超过
// MAX_RENDER_EDGE 设备像素，超出则按比例降低渲染倍率；小画布不受影响。
const MAX_RENDER_EDGE = 4096;
const MAX_RENDER_EDGE_PERF = 2200;
function renderScale(cssW, cssH) {
  const d = devicePixel();
  const maxEdge = perfMode ? MAX_RENDER_EDGE_PERF : MAX_RENDER_EDGE;
  const edge = Math.max(cssW, cssH) * d;
  if (edge <= maxEdge) return d;
  // 极大页面（长图/超长页）允许降到 1 以下，确保画布长边真正不超过上限，避免超大画布卡死。
  return Math.max(0.25, maxEdge / Math.max(cssW, cssH));
}

// 滚动中降清渲染：滚动时用低 DPR 快速出图（扫描页降分辨率几乎无感），
// 停下后再把可见页高清重绘，避免渲染块把滚动动画卡掉帧、出现空白页追赶。
let scrollActive = false;
let scrollSettleTimer = null;
let hdRefreshTimer = null;
let fitRenderTimer = null;
let viewportHydrateToken = 0;

function markScrollActivity() {
  if (!scrollActive) scrollActive = true;
  clearTimeout(scrollSettleTimer);
  scrollSettleTimer = setTimeout(() => {
    scrollActive = false;
    refreshVisiblePages();
  }, 140);
}

// 滚动停止后：把当前可见页中「低清渲染」的重绘为高清
// （仅检查已渲染页，避免每帧遍历整本文档的所有页面）。
function refreshVisiblePages() {
  if (!state.pdfDoc || state.zooming) return;
  const scale = currentScale();
  const vrect = $('viewer').getBoundingClientRect();
  for (const i of [...state.renderedPages]) {
    const wrap = state.pageEls && state.pageEls[i];
    if (!wrap || wrap.dataset.rendered !== '1' || wrap.dataset.rendering === '1') continue;
    const r = wrap.getBoundingClientRect();
    const visible = state.rtl
      ? (r.right >= vrect.left && r.left <= vrect.right)
      : (r.bottom >= vrect.top && r.top <= vrect.bottom);
    if (!visible) continue;
    const renderedDpr = parseFloat(wrap.dataset.dpr || '0');
    const vp1 = state.vp1Cache && state.vp1Cache[i];
    const fullD = vp1 ? renderScale(vp1.width * scale, vp1.height * scale) : devicePixel();
    if (renderedDpr >= fullD - 0.05) continue; // 已是高清，无需重绘
    delete wrap.dataset.rendered;
    state.renderedPages.delete(i);
    enqueuePageRender(i);
  }
}

function currentScale() {
  return state.fitScale || state.scale;
}

// 计算「适应宽度」的缩放倍率。viewer 尚未布局完成（clientWidth≈0）或页面宽异常时返回 null，
// 避免用负数/近零倍率把页面缩成一条细线。
function fitScaleFor(clientWidth, vpWidth) {
  if (!(clientWidth > 48) || !(vpWidth > 0)) return null;
  const s = (clientWidth - 48) / vpWidth;
  return s > 0 ? s : null;
}

// 计算「适应高度」的缩放倍率（竖排古籍 RTL 模式用）：页面横向连续排列，纵向不再滚动。
// -50 = 上下内边距 40 + 底部横向滚动条 10；页面在容器内垂直居中（CSS margin:auto 0），
// 上下留白一致且收窄，不再下宽上窄。
function fitScaleForHeight(clientHeight, vpHeight) {
  if (!(clientHeight > 50) || !(vpHeight > 0)) return null;
  const viewer = $('viewer');
  const cs = viewer ? getComputedStyle(viewer) : null;
  const pad = cs ? (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) : 0;
  // 上下留白按窗口高度百分比（4%）预留，但不低于容器上下内边距：
  // 替代原固定 50px，小窗口下不再留白过大；且保证页面不高于内容区、适应后无纵向滚动。
  const margin = Math.max(clientHeight * 0.04, pad);
  const s = (clientHeight - margin) / vpHeight;
  return s > 0 ? s : null;
}

// 竖排容器纵向居中依赖「容器高度 = viewer 内容区高度」；min-height:100% 在个别 WebView2 下
// 会解析成含内边距的 clientHeight，导致容器比内容区高、适应高度后仍能纵向滚动。
// 这里显式按内容区高度设置 min-height，保证适应/更小时无纵向溢出。
function syncRtlMinHeight() {
  const viewer = $('viewer');
  const container = $('pdf-pages');
  if (!viewer || !container) return;
  if (!state.rtl) { container.style.minHeight = ''; return; }
  const cs = getComputedStyle(viewer);
  const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const contentH = viewer.clientHeight - pad;
  container.style.minHeight = contentH > 0 ? contentH + 'px' : '';
}

// 为每一页创建占位容器（含正确 CSS 尺寸的 1×1 空 canvas），保证滚动条高度正确；
// 实际像素由 IntersectionObserver 在页进入视野时懒加载——未渲染的页不占画布内存。
async function rebuildPages(preRendered) {
  if (!state.pdfDoc) return;
  const container = $('pdf-pages');
  if (pageObserver) pageObserver.disconnect();

  const n = state.pdfDoc.numPages;
  const scale = currentScale();
  logDiag(`[rebuild] scale=${scale} fitScale=${state.fitScale} state.scale=${state.scale} n=${n}`);
  // 通常情况下 loadPdfData 已用首页尺寸初始化好占位缓存；兜底也只在必要时取首页视口，
  // 不逐页等待（大文档上千页时逐页取会显著拖慢打开）。异形页在渲染进入视野时校正尺寸。
  if (!state.vp1Cache || state.vp1Cache.length !== n) {
    let vp1 = null;
    try { vp1 = (await state.pdfDoc.getPage(1)).getViewport({ scale: 1 }); } catch { /* ignore */ }
    state.vp1Cache = new Array(n).fill(vp1 || { width: 595, height: 842 });
    state.vp1Fetched = new Set(vp1 ? [0] : []);
  }
  const vps = state.vp1Cache;
  const pre = preRendered || new Map();

  // 页间距随缩放等比放大：让 transform 预览（整块等比缩放）与重绘布局完全一致，
  // 锚点换算 anchor.x/cur*target 才能精确成立，缩放时鼠标指向的内容不漂移。
  container.style.setProperty('--page-gap', (18 * scale) + 'px');

  container.innerHTML = '';
  clearColHighlight(); // 页面重建会销毁高亮层，同步复位高亮状态（避免残留旧列）
  renderPending.clear(); // 页面已重建，清掉旧页面遗留的待渲染索引
  state.renderedPages.clear();
  const frag = document.createDocumentFragment();
  state.pageEls = new Array(n);
  // 竖排古籍（RTL）：DOM 顺序反转——第 n 页在最左、第 1 页在最右；state.pageEls 仍按页码索引。
  const indices = Array.from({ length: n }, (_, i) => i);
  if (state.rtl) indices.reverse();
  indices.forEach((i) => {
    const vp1 = vps[i];
    const w = vp1.width * scale;
    const h = vp1.height * scale;
    const wrap = document.createElement('div');
    wrap.className = 'pdf-page';
    wrap.dataset.index = String(i);

    const canvas = document.createElement('canvas');
    // 懒分配：占位阶段用 1×1 位图，仅设置 CSS 尺寸（不分配整页像素内存）。
    // CSS 尺寸与渲染阶段同样取整，避免首次渲染时出现 ≤1px 的尺寸差异触发无谓重排。
    canvas.width = 1;
    canvas.height = 1;
    canvas.style.width = Math.floor(w) + 'px';
    canvas.style.height = Math.floor(h) + 'px';

    // 已预渲染的页面直接填入清晰位图（提交缩放时无缝切换，避免闪白）。
    const bitmap = pre.get(i);
    if (bitmap) {
      const d = renderScale(w, h);
      canvas.width = Math.floor(w * d);
      canvas.height = Math.floor(h * d);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      wrap.dataset.rendered = '1';
      wrap.dataset.dpr = String(d); // 预渲染用的是完整 DPR，标记为高清
      state.renderedPages.add(i);
    }

    wrap.appendChild(canvas);
    frag.appendChild(wrap);
    state.pageEls[i] = wrap;
    if (pageObserver) pageObserver.observe(wrap);
  });
  container.appendChild(frag);
  $('zoom-info').textContent = Math.round(scale * 100) + '%';
  syncRtlMinHeight();
  refreshColCurrent();
  refreshLineCurrent();
  // 后台补全各页真实尺寸（优先当前页附近），修正占位尺寸差异，滚动不再跳动。
  scheduleViewportHydration(state.pdfDoc);
}

function isPageVisible(i) {
  const wrap = state.pageEls && state.pageEls[i];
  if (!wrap) return false;
  const r = wrap.getBoundingClientRect();
  const v = $('viewer').getBoundingClientRect();
  return state.rtl
    ? (r.right >= v.left && r.left <= v.right)
    : (r.bottom >= v.top && r.top <= v.bottom);
}

// 后台补全真实视口尺寸时修正页面占位大小（保持滚动锚点）；异形页若已渲染则按新尺寸重绘。
function patchPageViewport(i, vp1) {
  const wrap = state.pageEls && state.pageEls[i];
  if (!wrap) return;
  const scale = currentScale();
  const canvas = wrap.querySelector('canvas');
  if (!canvas) return;
  const visible = isPageVisible(i);
  const hadBitmap = wrap.dataset.rendered === '1' || wrap.dataset.rendering === '1';
  setCanvasCssSize(canvas, vp1.width * scale, vp1.height * scale);
  if (hadBitmap) {
    clearPage(i);
    if (visible) enqueuePageRender(i);
  }
}

// 后台逐页补全真实尺寸：顺序从当前页向两侧扩散；与滚动/渲染抢资源时让路。
// 只通过 getPage 取 viewport（不渲染页面），大文档也不会把 worker 堵死。
async function hydrateViewports(doc, token) {
  if (!doc) return;
  const n = doc.numPages;
  const cur = Math.max(0, Math.min(n - 1, (state.pageNum || 1) - 1));
  const pending = [];
  for (let i = 0; i < n; i++) if (!state.vp1Fetched.has(i)) pending.push(i);
  pending.sort((a, b) => Math.abs(a - cur) - Math.abs(b - cur));
  let processed = 0;
  for (const i of pending) {
    if (token !== viewportHydrateToken || state.pdfDoc !== doc) return;
    if (state.vp1Fetched.has(i)) continue;
    // 正在滚动/渲染可见页时先让位，避免后台解析影响阅读流畅度。
    let waited = 0;
    while (token === viewportHydrateToken && state.pdfDoc === doc
      && (state.zooming || scrollActive || renderRunning || renderPending.size > 0) && waited < 12) {
      await new Promise((r) => setTimeout(r, 80));
      waited++;
    }
    if (token !== viewportHydrateToken || state.pdfDoc !== doc) return;
    if (state.vp1Fetched.has(i)) continue;
    try {
      const page = await doc.getPage(i + 1);
      const vp = page.getViewport({ scale: 1 });
      if (token !== viewportHydrateToken || state.pdfDoc !== doc) return;
      if (state.vp1Fetched.has(i)) continue;
      state.vp1Fetched.add(i);
      const prev = state.vp1Cache && state.vp1Cache[i];
      if (prev && Math.abs(prev.width - vp.width) < 0.5 && Math.abs(prev.height - vp.height) < 0.5) continue;
      state.vp1Cache[i] = vp;
      state._metricsFor = null;
      patchPageViewport(i, vp);
      processed++;
    } catch { state.vp1Fetched.add(i); }
    if ((processed & 7) === 0) await new Promise((r) => setTimeout(r, 0));
  }
}

function scheduleViewportHydration(doc) {
  if (!doc) return;
  const token = ++viewportHydrateToken;
  const kick = () => {
    if (token !== viewportHydrateToken || state.pdfDoc !== doc) return;
    hydrateViewports(doc, token);
  };
  if (window.requestIdleCallback) window.requestIdleCallback(kick, { timeout: 800 });
  else setTimeout(kick, 80);
}

// ===== 滚动锚点保护 =====
// 页面占位尺寸与实际尺寸不一致时（尤其是各页宽度不一的竖排扫描本），
// 更新页面尺寸会让后续页面整体位移，表现为阅读中「滑着滑着跳走」。
// 这里在改尺寸前后记录视口中心所在页及其页内分数，改完把滚动位置修正回去。
function withScrollAnchor(change) {
  const viewer = $('viewer');
  if (!viewer || !state.pageEls || !state.pageEls.length) { change(); return; }
  const vrect = viewer.getBoundingClientRect();
  const cx = vrect.left + vrect.width / 2;
  const cy = vrect.top + vrect.height / 2;
  const idx = Math.max(0, Math.min(state.pageEls.length - 1, (viewportCenterPage() || 1) - 1));
  const el = state.pageEls[idx];
  let r = el ? el.getBoundingClientRect() : null;
  let anchored = false, fx = 0, fy = 0;
  if (r && r.width > 0 && r.height > 0) {
    fx = (cx - r.left) / r.width;
    fy = (cy - r.top) / r.height;
    anchored = true;
  }
  change();
  if (!anchored || !el || !el.isConnected) return;
  r = el.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return;
  const dx = (r.left + fx * r.width) - cx;
  const dy = (r.top + fy * r.height) - cy;
  if (Math.abs(dx) > 0.75 || Math.abs(dy) > 0.75) {
    const prev = viewer.style.scrollBehavior;
    viewer.style.scrollBehavior = 'auto';
    viewer.scrollLeft += dx;
    viewer.scrollTop += dy;
    viewer.style.scrollBehavior = prev;
    // 竖排平滑滚动进行中时同步目标位置，避免修正后动画又把人拉回旧目标。
    if (rtlScrollTarget !== null) rtlScrollTarget += dx;
  }
}

// 设置 canvas 的 CSS 尺寸；若布局尺寸真的变化则保持阅读锚点不动。
function setCanvasCssSize(canvas, width, height) {
  const nw = Math.floor(width) + 'px';
  const nh = Math.floor(height) + 'px';
  if (canvas.style.width === nw && canvas.style.height === nh) return;
  withScrollAnchor(() => {
    canvas.style.width = nw;
    canvas.style.height = nh;
  });
}

// 渲染第 i 页（0-based）的 canvas 位图。
async function renderPageCanvas(i) {
  const wrap = state.pageEls && state.pageEls[i];
  if (!wrap || wrap.dataset.rendered === '1' || wrap.dataset.rendering === '1') return;
  wrap.dataset.rendering = '1';
  const token = (wrap._renderToken || 0) + 1;
  wrap._renderToken = token;
  let renderErr = null;
  let myTask = null;
  try {
    const canvas = wrap.querySelector('canvas');
    const page = await state.pdfDoc.getPage(i + 1);
    wrap._page = page; // 记录页面代理，离开视野时 cleanup 释放 PDF.js 页级缓存
    if (wrap._renderToken !== token) return; // 页面已离开视野/被清理，放弃本次渲染
    const scale = currentScale();
    const viewport = page.getViewport({ scale });
    // 渲染时顺带得到该页真实尺寸，补进视口缓存，减少后台逐页解析的工作。
    if (state.vp1Cache && state.vp1Cache.length > i && !state.vp1Fetched.has(i) && scale > 0) {
      state.vp1Fetched.add(i);
      state.vp1Cache[i] = { width: viewport.width / scale, height: viewport.height / scale };
      state._metricsFor = null;
    }
    // 滚动中用低 DPR 渲染（更快，扫描页几乎无感），停下后 refreshVisiblePages 会高清重绘。
    const d = renderScale(viewport.width, viewport.height);
    const effD = (scrollActive && !state.zooming) ? Math.min(d, 1) : d;
    const W = Math.floor(viewport.width * effD);
    const H = Math.floor(viewport.height * effD);

    // 升级重绘（可见画布上已有旧位图，典型如滚动中的低清图 → 停止后的高清图）：
    // 先渲染到离屏画布，完成后再一次性贴回可见画布，避免低清→高清过渡时出现逐块刷新闪屏。
    const upgrade = canvas.width > 1 && canvas.height > 1 && !!wrap.dataset.dpr;
    const target = upgrade ? document.createElement('canvas') : canvas;
    target.width = W;
    target.height = H;
    if (!upgrade) {
      setCanvasCssSize(canvas, viewport.width, viewport.height);
    }
    const ctx = target.getContext('2d');
    // 先铺白底：部分 WebView2 会把「透明画布」合成成黑色块，铺白底可避免大画布首帧黑屏。
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    ctx.setTransform(effD, 0, 0, effD, 0, 0);
    const task = page.render({ canvasContext: ctx, viewport });
    myTask = task;
    wrap._renderTask = task;
    await task.promise;
    if (wrap._renderTask === task) wrap._renderTask = null;
    if (wrap._renderToken !== token) return; // 渲染期间被清理，丢弃结果

    // 升级重绘：把离屏成品一次性贴回可见画布（同步、原子，无中间态）。
    if (upgrade) {
      canvas.width = W;
      canvas.height = H;
      setCanvasCssSize(canvas, viewport.width, viewport.height);
      canvas.getContext('2d').drawImage(target, 0, 0);
    }
    wrap.dataset.rendered = '1';
    wrap.dataset.dpr = String(effD); // 记录本页当前渲染用的 DPR，供 refresh 判断是否需高清重绘
    state.renderedPages.add(i);
    if (effD < d) {
      // 低清结果在滚动停止后才完成时，补一次高清重绘检查。
      clearTimeout(hdRefreshTimer);
      hdRefreshTimer = setTimeout(() => { if (!scrollActive) refreshVisiblePages(); }, 220);
    }
  } catch (err) {
    if (wrap._renderToken === token) renderErr = String((err && err.message) || err);
  } finally {
    if (myTask && wrap._renderTask === myTask) wrap._renderTask = null;
    if (wrap._renderToken === token) delete wrap.dataset.rendering;
  }
  // 诊断（仅第一页、每份文档首次渲染）：判断内容是否真的被画出来，写入本地日志
  // 用于定位「大页面打开黑屏」。其余重绘不再重复采样/写日志，减少开销。
  if (i === 0 && wrap._renderToken === token && !state._firstDiagDone) {
    state._firstDiagDone = true;
    logFirstPageDiag(wrap, renderErr);
  }
}

let _webglSupport = null;
// 第一页渲染诊断：把关键信息写入 `%APPDATA%/PDFReader/diag.log`（不显示在界面上）。
async function logFirstPageDiag(wrap, renderErr) {
  try {
    const canvas = wrap.querySelector('canvas');
    const w = canvas.width, h = canvas.height;
    let dark = 0, samples = 0, edge = '?', center = '?';
    try {
      // 缩小到 64×64 再采样：整屏 getImageData 会强制 GPU→CPU 读回大画布（最高 4096×4096，
      // 约 67MB），页面每次重渲染都跑一次会导致明显卡顿；缩小后既保留「是否黑屏/空白」信号，
      // 又几乎零开销，不影响缩放流畅度。
      const S = 64;
      const small = document.createElement('canvas');
      small.width = S; small.height = S;
      const sctx = small.getContext('2d');
      sctx.drawImage(canvas, 0, 0, w, h, 0, 0, S, S);
      const img = sctx.getImageData(0, 0, S, S).data;
      for (let p = 0; p < img.length; p += 4) {
        if (img[p] < 100 && img[p + 1] < 100 && img[p + 2] < 100) dark++;
        samples++;
      }
      const px = (x, y) => { const k = (y * S + x) * 4; return `${img[k]},${img[k + 1]},${img[k + 2]}`; };
      edge = px(Math.min(4, S - 1), Math.min(4, S - 1));
      center = px(S >> 1, S >> 1);
    } catch { /* getImageData 可能失败，忽略 */ }
    if (_webglSupport === null) {
      try { _webglSupport = !!document.createElement('canvas').getContext('webgl'); } catch { _webglSupport = false; }
    }
    const webgl = _webglSupport;
    const pct = samples ? (100 * dark / samples).toFixed(1) : '0';
    const msg = `[诊断] name=${state.name} size=${w}x${h} dpr=${devicePixel().toFixed(2)} webgl=${webgl} dark=${dark}/${samples}(${pct}%) edge=(${edge}) center=(${center}) renderErr=${renderErr || 'none'}`;
    if (invoke) { try { await invoke('log_diag', { msg }); } catch { /* 忽略日志写入失败 */ } }
  } catch { /* 诊断本身出错时静默忽略 */ }
}

// 页面进入视野时渲染 canvas。
// 注：PDF 文本层已移除——本应用的文本层不可选中/不可复制，提取文字直接读取 PDF.js
// textContent，不再为每页构建上千个隐藏 span（低配机滚动明显更流畅）。
async function renderPageAt(i) {
  if (!state.pageEls || !state.pageEls[i]) return;
  // 缩放手势期间整页跳过渲染：缩小会一次性露出多页，逐页画 canvas（主线程重活）会让
  // rAF 动画掉帧；新露出的页面先显示占位白块，提交缩放后由 observer 重新触发统一重渲染。
  if (state.zooming) return;
  await renderPageCanvas(i);
}

// 页面远离视野时清空其位图以释放内存（占位尺寸保留）。
function clearPage(i) {
  renderPending.delete(i);
  const wrap = state.pageEls && state.pageEls[i];
  if (!wrap) return;
  // 取消进行中的渲染，避免页已离开视野仍占用 CPU。
  wrap._renderToken = (wrap._renderToken || 0) + 1;
  const task = wrap._renderTask;
  if (task) { try { task.cancel(); } catch { /* ignore */ } wrap._renderTask = null; }
  delete wrap.dataset.rendering;

  const canvas = wrap.querySelector('canvas');
  if (canvas && (canvas.width > 1 || canvas.height > 1)) {
    // 归零到 1×1 而非 0×0：部分 WebView2 会把 0×0 画布合成成黑色块；
    // 1×1 透明位图缩放后仍透出白色背景，且立即释放整页像素内存。
    canvas.width = 1;
    canvas.height = 1;
  }
  // 释放 PDF.js 页级缓存（操作符列表/图像缓存），大文档连续滚动时内存不会持续增长。
  const pageProxy = wrap._page;
  wrap._page = null;
  if (pageProxy && typeof pageProxy.cleanup === 'function') {
    try { pageProxy.cleanup(); } catch { /* ignore */ }
  }
  delete wrap.dataset.rendered;
  delete wrap.dataset.dpr;
  state.renderedPages.delete(i);
}

// 渲染队列：滚动/缩放时页面进入视野，不立即并发渲染（多页同时画 canvas 会让滚动掉帧），
// 而是入队、每帧只渲染最靠近视口中心的一页，串行推进、逐帧让位。
const renderPending = new Set();
let renderRunning = false;

function enqueuePageRender(i) {
  if (!state.pageEls || !state.pageEls[i]) return;
  renderPending.add(i);
  pumpPageRenders();
}

function pumpPageRenders() {
  if (renderRunning) return;
  renderRunning = true;
  (async () => {
    try {
      while (renderPending.size && !state.zooming) {
        const i = pickRenderTarget();
        if (i == null) { renderPending.clear(); break; }
        renderPending.delete(i);
        // renderPageAt 内部（PDF.js 分块渲染）已逐帧让出主线程，这里不再额外让帧，
        // 提高串行吞吐，避免滚动快时空白页追赶。
        await renderPageAt(i);
      }
      if (state.zooming) renderPending.clear(); // 缩放期间跳过，提交后 observer 会重新入队
    } finally {
      renderRunning = false;
    }
  })();
}

// 从待渲染集合里选最该先画的一页：已与视口相交的优先，其次离视口中心最近。
function pickRenderTarget() {
  const vrect = $('viewer').getBoundingClientRect();
  const cx = vrect.left + vrect.width / 2;
  const cy = vrect.top + vrect.height / 2;
  let best = null, bestScore = Infinity;
  for (const i of renderPending) {
    const el = state.pageEls && state.pageEls[i];
    if (!el || el.dataset.rendered === '1' || el.dataset.rendering === '1') continue;
    const r = el.getBoundingClientRect();
    const visible = state.rtl
      ? (r.right >= vrect.left && r.left <= vrect.right)
      : (r.bottom >= vrect.top && r.top <= vrect.bottom);
    const dx = r.left + r.width / 2 - cx;
    const dy = r.top + r.height / 2 - cy;
    const score = (visible ? 0 : 1e6) + dx * dx + dy * dy;
    if (score < bestScore) { bestScore = score; best = i; }
  }
  return best;
}

// 页面进入「视野 + 预加载边距」时入队渲染，离开时释放；流畅模式缩小预加载边距省内存。
function onPageIntersect(entries) {
  // 缩放手势期间完全跳过懒渲染/清理：transform 预览每帧都在改变页面的视觉位置，
  // 观察器会随之每帧触发；提交后由 commitZoom 统一重建可见页。
  if (state.zooming) return;
  for (const e of entries) {
    const i = Number(e.target.dataset.index);
    if (e.isIntersecting) enqueuePageRender(i);
    else clearPage(i);
  }
}

let pageObserver = null;
function createPageObserver() {
  if (!window.IntersectionObserver) return;
  if (pageObserver) { try { pageObserver.disconnect(); } catch { /* ignore */ } }
  const margin = perfMode ? '60% 60%' : '100% 120%';
  pageObserver = new IntersectionObserver(onPageIntersect, { root: $('viewer'), rootMargin: margin });
  if (state.pageEls && state.pageEls.length) {
    for (const el of state.pageEls) if (el) pageObserver.observe(el);
  }
}
createPageObserver();

// 竖排古籍（RTL）模式的当前页：页面从右往左排列，读数位置取视口右缘。
function rtlCurrentPage() {
  const viewer = $('viewer');
  const n = state.pdfDoc.numPages;
  // 已滚到最左端（书末）：当前页为最后一页。
  if (viewer.scrollLeft <= 1) return n;
  const rightEdge = viewer.scrollLeft + viewer.clientWidth - 16;
  const pages = state.pageEls;
  // offsetLeft 随页码递增而递减（第 1 页最右、第 n 页最左），
  // 二分找「左缘 <= 右缘」的最小页码，避免每帧 O(n) 扫描大书导致滚动卡顿。
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pages[mid].offsetLeft <= rightEdge) hi = mid;
    else lo = mid + 1;
  }
  return Math.min(lo + 1, n);
}

// 视口中间的页（提取文字用）：竖排取水平中间、横排取垂直中间，而非阅读起始位置。
function viewportCenterPage() {
  if (!state.pdfDoc) return 1;
  const viewer = $('viewer');
  const n = state.pdfDoc.numPages;
  const pages = state.pageEls;
  if (!pages || !pages.length) return state.pageNum || 1;

  if (state.rtl) {
    const centerX = viewer.scrollLeft + viewer.clientWidth / 2;
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pages[mid].offsetLeft <= centerX) hi = mid;
      else lo = mid + 1;
    }
    return Math.min(lo + 1, n);
  }
  const centerY = viewer.scrollTop + viewer.clientHeight / 2;
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pages[mid].offsetTop + pages[mid].offsetHeight >= centerY) hi = mid;
    else lo = mid + 1;
  }
  return Math.min(lo + 1, n);
}

// 根据滚动位置更新「当前页」指示。
function updatePageIndicator(forcePage) {
  if (!state.pdfDoc) return;
  let current;
  if (forcePage) {
    current = forcePage;
  } else if (state.rtl) {
    current = rtlCurrentPage();
  } else {
    const viewer = $('viewer');
    const top = viewer.scrollTop + 16; // 视口顶部对应内容位置（含 padding）
    const pages = state.pageEls;
    const n = pages.length;
    // offsetTop 随页码递增，二分找「底部 >= 视口顶」的最小页码，避免 O(n) 扫描。
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pages[mid].offsetTop + pages[mid].offsetHeight >= top) hi = mid;
      else lo = mid + 1;
    }
    current = Math.min(lo + 1, n);
  }
  state.pageNum = current;
  const total = state.pdfDoc.numPages;
  const pageChanged = state._indicatorPage !== current;
  if (!forcePage && !pageChanged && state._indicatorTotal === total) return;
  state._indicatorPage = current;
  state._indicatorTotal = total;
  const inputEl = $('page-input');
  if (inputEl && document.activeElement !== inputEl) inputEl.value = String(current);
  const totalEl = $('page-total');
  const totalText = '/ ' + total;
  if (totalEl && totalEl.textContent !== totalText) totalEl.textContent = totalText;
  highlightToc(current);
  saveLastPageDebounced(); // 滚动/翻页稳定后记住当前页，下次打开直接跳回
}

// 目录高亮缓存：目录重渲染时清空，避免每次页码变化都重新 querySelectorAll + 遍历。
let tocRowEls = [];
let tocActiveIndex = -1;
function resetTocHighlightCache() { tocRowEls = []; tocActiveIndex = -1; }

// 高亮目录中当前页对应的条目（最后一个页码 <= 当前页的项）。
function highlightToc(current) {
  const items = state.tocItems;
  if (!items || !items.length) return;
  let active = -1;
  for (let i = 0; i < items.length; i++) {
    const p = items[i].pageIdx;
    if (p == null) continue;
    if (p + 1 <= current) active = i;
    else break;
  }
  if (active === tocActiveIndex) return;
  tocActiveIndex = active;
  if (!tocRowEls.length) tocRowEls = [...$('toc-list').querySelectorAll('.toc-item')];
  tocRowEls.forEach((r, i) => r.classList.toggle('active', i === active));
}

// 页面跳转滑动：固定时长（约 260ms）缓动到目标位置——无论跨多少页都只滑一小段，
// 既有滑动的手感，又不会像原生 smooth 滚动那样按距离耗时、逐页长滑。连点目录时取消上一段。
let pageJumpAnim = null;
function cancelPageJump() {
  if (pageJumpAnim) { cancelAnimationFrame(pageJumpAnim); pageJumpAnim = null; }
}

// 先瞬时 scrollIntoView 读出精确目标位置（含 scroll-padding），再立刻还原并缓动过去。
// 这样既保留 scrollIntoView 的对齐语义，又把「跳变」变成一小段滑动。
function slideToEl(el, opts) {
  cancelPageJump();
  cancelRtlScroll();
  const viewer = $('viewer');
  const sl0 = viewer.scrollLeft, st0 = viewer.scrollTop;
  const prevBehavior = viewer.style.scrollBehavior;
  viewer.style.scrollBehavior = 'auto';
  el.scrollIntoView(opts); // 瞬时定位，读出精确目标
  const sl1 = viewer.scrollLeft, st1 = viewer.scrollTop;
  viewer.scrollLeft = sl0;
  viewer.scrollTop = st0;
  viewer.style.scrollBehavior = prevBehavior;
  const dl = sl1 - sl0, dt = st1 - st0;
  if (!dl && !dt) return; // 已在目标位置
  const dur = 260, t0 = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - t0) / dur);
    const e = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t; // easeInOutQuad
    viewer.scrollLeft = sl0 + dl * e;
    viewer.scrollTop = st0 + dt * e;
    if (t < 1) pageJumpAnim = requestAnimationFrame(step);
    else pageJumpAnim = null;
  };
  pageJumpAnim = requestAnimationFrame(step);
}

// 跳转到第 n 页（1-based）。animate=true 用一小段缓动滑动（目录/翻页/页码输入）；
// animate=false 直接定位（打开文档时恢复上次阅读页，不应有滑动动画）。
async function jumpToPage(n, animate) {
  if (!state.pdfDoc) return;
  const clamped = Math.min(Math.max(1, n), state.pdfDoc.numPages);
  const wrap = state.pageEls[clamped - 1];
  if (!wrap) return;
  cancelRtlScroll(); // 停止滚轮缓动，交给跳转接管
  // 先渲染目标页再跳转，避免滑过去时仍是空白。
  await renderPageAt(clamped - 1);
  if (animate) {
    if (state.rtl) {
      // 竖排古籍：目标页右对齐到视口右侧（阅读起点），避免上一页留在右侧把页码指示拉回上一页。
      slideToEl(wrap, { inline: 'end', block: 'nearest', behavior: 'auto' });
    } else {
      // 横排：目标页垂直居中到视口。
      slideToEl(wrap, { block: 'center', behavior: 'auto' });
    }
    // 翻页/跳转后，菜单栏页码由滚动事件按「最右/最上」阅读位置实时更新，不强行等于被居中的目标页。
  } else if (state.rtl) {
    // 打开恢复阅读页：右对齐到阅读位置（第 1 页在最右）。
    wrap.scrollIntoView({ inline: 'end', block: 'nearest', behavior: 'auto' });
  } else {
    wrap.scrollIntoView({ block: 'start', behavior: 'auto' });
  }
  if (!animate) updatePageIndicator(clamped); // 无动画定位（恢复阅读页）时直接反映目标页
}

async function goTo(n) {
  await jumpToPage(n, true);
}

// 长按翻页：按下立即翻一页，按住约 380ms 后以 ~140ms 间隔连续翻；松开/移出即停。
// 串行化（busy 标志）避免快速连点时 jumpToPage 的异步渲染乱序、页码指示倒退。
function bindPageStepper(btnId, delta) {
  const btn = $(btnId);
  if (!btn) return;
  let holdTimer = null, repeatTimer = null, target = 0, busy = false, suppressClick = false;

  const stop = () => {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    if (repeatTimer) { clearInterval(repeatTimer); repeatTimer = null; }
  };
  const step = async () => {
    if (busy || !state.pdfDoc) return;
    target = Math.min(Math.max(1, target + delta), state.pdfDoc.numPages);
    busy = true;
    try { await jumpToPage(target, true); }
    finally { busy = false; }
  };

  btn.addEventListener('pointerdown', () => {
    suppressClick = true;
    stop();
    target = state.pageNum;
    step();
    holdTimer = setTimeout(() => { repeatTimer = setInterval(step, 140); }, 380);
  });
  btn.addEventListener('pointerup', stop);
  btn.addEventListener('pointerleave', () => { suppressClick = false; stop(); });
  btn.addEventListener('pointercancel', () => { suppressClick = false; stop(); });
  // 鼠标的 click 在 pointerup 后触发，已由 pointerdown 处理，这里忽略避免多翻一页；
  // 键盘 Enter/Space 激活时无 pointerdown，走这里单步翻一页。
  btn.addEventListener('click', () => {
    if (suppressClick) { suppressClick = false; return; }
    target = state.pageNum;
    step();
  });
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}

// 缩放（跟随鼠标、内容固定）：手势期间用 transform 实时预览（GPU 合成、高刷屏丝滑、锚点内容
// 不动），短 debounce 后一次性「重排 + 原子贴回高清位图 + 还原滚动」，把鼠标下的内容点还原到
// 鼠标处。提交时先离屏预渲染可见页，再在同一帧内同步清掉 transform、推进布局、贴回位图、算准
// 滚动——预览与最终态同一套坐标，中间无交换跳变，也不闪白。
let zoomEpoch = 0;          // 缩放手势代次：丢弃过期的异步渲染，避免旧倍率位图覆盖新布局
let zoomBase = 1;           // 手势开始时的布局倍率（无页面命中时按容器坐标换算锚点）
let zoomTarget = 1;         // 目标倍率（相对已提交 scale 的乘数）
let zoomDisplay = 1;        // 当前预览显示倍率（向 zoomTarget 平滑逼近）
let zoomAnimId = null;      // 预览动画的 rAF 句柄
let zoomPrevT = 0;          // 上一动画帧时间戳（帧率无关指数平滑）
let zoomCommitTimer = null; // 手势结束后的提交 debounce（收敛触发为主，此为兜底）
let zoomCommitting = false;   // commitZoom 是否在进行中（离屏预渲染期间）
let zoomCommitPending = false; // 提交进行中又收到新提交请求，结束后补跑一次

const MIN_SCALE = 0.05; // 最小缩放倍率：允许超大页面（长图/海报）继续缩小，而非卡在 30%

// 把离屏位图按倍率贴回第 i 页画布（同步、原子，无中间空白帧）。
function blitPageBitmap(i, scale, bmp) {
  const wrap = state.pageEls[i];
  const canvas = wrap.querySelector('canvas');
  const vp1 = state.vp1Cache[i];
  const d = renderScale(vp1.width * scale, vp1.height * scale);
  canvas.width = Math.floor(vp1.width * scale * d);
  canvas.height = Math.floor(vp1.height * scale * d);
  // CSS 尺寸取整，与 renderPageCanvas 里 Math.floor(viewport.width) 保持一致：
  // 否则提交后懒渲染会再把宽度抹平成整数，整列页面往下移个零点几像素（终点轻微跳一下）。
  canvas.style.width = Math.floor(vp1.width * scale) + 'px';
  canvas.style.height = Math.floor(vp1.height * scale) + 'px';
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  wrap.dataset.rendered = '1';
  wrap.dataset.dpr = String(d);
  state.renderedPages.add(i);
}

// 把所有页的布局尺寸推进到倍率 scale（不重建 DOM，只改画布 CSS 尺寸 + 清文本层）。
// 旧位图先保留作占位（CSS 拉伸，不闪白），标记待重渲染，稍后由 commitZoom 贴回预渲染
// 位图或收尾的 enqueuePageRender（结束后）换成新倍率高清位图；无位图的页保持 1×1 空白。
function rescalePages(scale) {
  const container = $('pdf-pages');
  container.style.setProperty('--page-gap', (18 * scale) + 'px');
  renderPending.clear();
  state.renderedPages.clear();
  const vps = state.vp1Cache;
  for (let i = 0; i < state.pageEls.length; i++) {
    const wrap = state.pageEls[i];
    const w = vps[i].width * scale;
    const h = vps[i].height * scale;
    const canvas = wrap.querySelector('canvas');
    const hadBitmap = wrap.dataset.rendered === '1';
    if (!hadBitmap) {
      canvas.width = 1;
      canvas.height = 1;
    }
    delete wrap.dataset.rendered;
    canvas.style.width = Math.floor(w) + 'px';
    canvas.style.height = Math.floor(h) + 'px';
  }
}

// 复位缩放相关状态（打开新文档 / 适应宽度 / 手势收尾时调用）。
function resetZoomState() {
  clearTimeout(zoomCommitTimer);
  zoomCommitTimer = null;
  zoomEpoch++;
  zoomBase = 1;
  zoomTarget = 1;
  zoomDisplay = 1;
  if (zoomAnimId) { cancelAnimationFrame(zoomAnimId); zoomAnimId = null; }
  zoomPrevT = 0;
  cancelRtlScroll();
  cancelPageJump(); // 缩放/适应/开新书时接管滚动，停掉目录跳转滑动
  state.zooming = false;
  state.zoomAnchor = null;
  state.zoomAnchorClient = null;
  const container = $('pdf-pages');
  if (container) { container.style.transform = ''; container.style.transformOrigin = ''; container.classList.remove('zooming'); }
}

// 临时关闭 smooth 滚动，精确设置滚动位置（提交缩放时用，避免平滑滚动干扰定位）。
function setScrollInstant(el, left, top) {
  const prev = el.style.scrollBehavior;
  el.style.scrollBehavior = 'auto';
  el.scrollLeft = left;
  el.scrollTop = top;
  el.style.scrollBehavior = prev;
}

// 缩放后把鼠标下的 PDF 点放回鼠标位置。用「页 + 页内分数」精确定位：页面居中布局下，
// 容器本地坐标混入了不随缩放线性变化的居中边距，页内分数随页面等比缩放，定位才精确。
// 以「画布铺满窗口」为分界、按轴各自处理：比窗口大的轴正常锚定（到边缘自动夹紧），
// 即「严格保持鼠标指向的 PDF 点不动」；比窗口小的轴浏览器会把 scroll 夹到 0、页面由
// CSS 居中，即「自适应居中」。分界正是「内容铺满窗口」，无需额外判断。
function repositionAfterScale() {
  const viewer = $('viewer');
  const a = state.zoomAnchor;
  const m = state.zoomAnchorClient;
  if (!a || !m) return;
  void viewer.offsetHeight; // 强制布局 flush，确保 resize 后的尺寸/滚动范围已结算
  const vrect = viewer.getBoundingClientRect();
  const maxL = Math.max(0, viewer.scrollWidth - viewer.clientWidth);
  const maxT = Math.max(0, viewer.scrollHeight - viewer.clientHeight);
  let sl, st;
  const pageEl = a.page != null && state.pageEls ? state.pageEls[a.page] : null;
  if (pageEl) {
    const prect = pageEl.getBoundingClientRect();
    sl = viewer.scrollLeft + ((prect.left - vrect.left) + a.fx * prect.width) - m.x;
    st = viewer.scrollTop + ((prect.top - vrect.top) + a.fy * prect.height) - m.y;
  } else {
    // 未命中页面（点在页间空白）时的退化：容器坐标 ×(目标倍率 / 手势起始倍率)。
    const crect = $('pdf-pages').getBoundingClientRect();
    sl = viewer.scrollLeft + (crect.left - vrect.left + (a.x / zoomBase) * currentScale()) - m.x;
    st = viewer.scrollTop + (crect.top - vrect.top + (a.y / zoomBase) * currentScale()) - m.y;
  }
  // 数值防御：异常 rect/除零产生 NaN/Infinity，或越界时夹紧，避免把滚动打到文档尽头。
  if (!Number.isFinite(sl)) sl = viewer.scrollLeft;
  if (!Number.isFinite(st)) st = viewer.scrollTop;
  sl = Math.max(0, Math.min(maxL, sl));
  st = Math.max(0, Math.min(maxT, st));
  logDiag(`[zoom-pos] page=${a.page != null ? a.page : '-'} fx=${a.fx == null ? '-' : a.fx.toFixed(3)} fy=${a.fy == null ? '-' : a.fy.toFixed(3)} scale=${currentScale().toFixed(3)} sl=${sl.toFixed(0)} st=${st.toFixed(0)} dL=${(sl - viewer.scrollLeft).toFixed(0)} dT=${(st - viewer.scrollTop).toFixed(0)} maxL=${maxL} maxT=${maxT}`);
  setScrollInstant(viewer, sl, st);
}

function zoom(factor, clientX, clientY) {
  if (!state.pdfDoc) return;
  const viewer = $('viewer');
  const cur = currentScale();
  const target = Math.min(5, Math.max(MIN_SCALE, cur * zoomTarget * factor));
  const newTarget = target / cur;
  if (Math.abs(newTarget - zoomTarget) < 0.001) return;

  zoomEpoch++;
  // 停止进行中的滚轮/目录跳转滑动，避免其继续改写 scroll 与缩放锚定打架、页面乱滑。
  cancelRtlScroll();
  cancelPageJump();

  // 手势第一步：记录鼠标下的 PDF 锚点（所在页 + 页内分数 0..1）与鼠标视口位置，
  // 后续每步都按该点还原。页面居中布局下容器本地坐标混入了不随缩放线性变化的居中边距，
  // 页内分数随页面等比缩放，定位精确；点在页间空白时退化为容器坐标法。
  if (!state.zoomAnchor) {
    state.zooming = true;
    zoomBase = cur;
    $('pdf-pages').classList.add('zooming'); // 提升为独立合成层，让 transform 预览走 GPU
    const vrect = viewer.getBoundingClientRect();
    const mx = clientX != null ? clientX - vrect.left : viewer.clientWidth / 2;
    const my = clientY != null ? clientY - vrect.top : viewer.clientHeight / 2;
    const crect = $('pdf-pages').getBoundingClientRect();
    const anchor = {
      x: mx - (crect.left - vrect.left), // 容器本地坐标（无页面命中时的退化锚点）
      y: my - (crect.top - vrect.top),
    };
    // 记录视口/容器/滚动/鼠标，供预览期间解析地算出「提交后锚点会落在哪」（含滚动夹紧），
    // 从而反推 transform-origin，使预览终点与提交布局严格一致（缩小露边/居中时不再跳一下）。
    anchor.mx = mx;
    anchor.my = my;
    anchor.vleft = vrect.left;
    anchor.vtop = vrect.top;
    anchor.sl = viewer.scrollLeft;
    anchor.st = viewer.scrollTop;
    anchor.cw = crect.width;
    anchor.ch = crect.height;
    anchor.contentW = viewer.clientWidth - 40;  // 视口内容区宽（去左右 padding）
    anchor.contentH = viewer.clientHeight - 40; // 视口内容区高（去上下 padding）
    const el = document.elementFromPoint(vrect.left + mx, vrect.top + my);
    const pageEl = el && el.closest ? el.closest('.pdf-page') : null;
    if (pageEl) {
      const prect = pageEl.getBoundingClientRect();
      if (prect.width > 0 && prect.height > 0) {
        anchor.page = Number(pageEl.dataset.index);
        anchor.fx = (mx - (prect.left - vrect.left)) / prect.width;
        anchor.fy = (my - (prect.top - vrect.top)) / prect.height;
        anchor.pageLeft = prect.left - crect.left; // 页在容器中的本地位置（cur 倍率）
        anchor.pageTop = prect.top - crect.top;
      }
    }
    state.zoomAnchor = anchor;
    state.zoomAnchorClient = { x: mx, y: my };
  }

  zoomTarget = newTarget;
  $('zoom-info').textContent = Math.round(target * 100) + '%';

  // 手势期间 transform 实时预览：按轴选择 origin（锚定鼠标 or 贴边/居中），
  // 使预览终点与提交后的布局严格一致，缩小到「画布露边/居中」时不再跳一下。
  setZoomPreviewOrigin();
  startZoomPreview();

  // 收尾提交由预览动画收敛时触发（见 stepZoomPreview）；此处仅留一个长兜底计时器，
  // 防止极端情况下收敛未触发导致永不提交。1500ms 远大于最坏收敛时长（约 0.6s），正常不会走到。
  clearTimeout(zoomCommitTimer);
  zoomCommitTimer = setTimeout(() => { commitZoom(); }, 1500);
}

// ===== 竖排（RTL）滚轮平滑滚动 =====
// 纵向滚轮映射成横向 scrollLeft：用 rAF 缓动平滑逼近目标位置，代替瞬时跳变，
// 鼠标滚轮（离散格）滚动时更有惯性、更丝滑；触控板小增量下几乎无感。
let rtlScrollTarget = null;  // null = 未在动画中
let rtlScrollAnim = null;
let rtlScrollPrevT = 0;

function nudgeRtlScroll(delta) {
  cancelPageJump(); // 滚轮手动滚动接管，停掉目录跳转滑动
  const viewer = $('viewer');
  const max = Math.max(0, viewer.scrollWidth - viewer.clientWidth);
  if (rtlScrollTarget === null) rtlScrollTarget = viewer.scrollLeft;
  rtlScrollTarget = Math.max(0, Math.min(max, rtlScrollTarget - delta));
  if (rtlScrollAnim === null) {
    rtlScrollPrevT = 0;
    rtlScrollAnim = requestAnimationFrame(stepRtlScroll);
  }
}

function stepRtlScroll(now) {
  rtlScrollAnim = null;
  const viewer = $('viewer');
  const dt = rtlScrollPrevT ? Math.min(now - rtlScrollPrevT, 64) : 16;
  rtlScrollPrevT = now;
  const k = 1 - Math.exp(-dt / 100); // 时间常数 100ms，帧率无关
  const next = viewer.scrollLeft + (rtlScrollTarget - viewer.scrollLeft) * k;
  if (Math.abs(rtlScrollTarget - next) < 0.5) {
    viewer.scrollLeft = rtlScrollTarget;
    rtlScrollTarget = null;
    return;
  }
  viewer.scrollLeft = next;
  rtlScrollAnim = requestAnimationFrame(stepRtlScroll);
}

// 取消平滑滚动（翻页 / 适应 / 缩放提交 / 打开新书时避免动画继续覆盖滚动位置）。
function cancelRtlScroll() {
  if (rtlScrollAnim) { cancelAnimationFrame(rtlScrollAnim); rtlScrollAnim = null; }
  rtlScrollTarget = null;
  rtlScrollPrevT = 0;
}

// 把第 pageNo（1-based）页以 scale 渲染到离屏 canvas，返回该 canvas（供提交缩放前预渲染）。
async function renderToOffscreen(pageNo, scale) {
  const page = await state.pdfDoc.getPage(pageNo);
  const viewport = page.getViewport({ scale });
  const d = renderScale(viewport.width, viewport.height);
  const off = document.createElement('canvas');
  off.width = Math.floor(viewport.width * d);
  off.height = Math.floor(viewport.height * d);
  const ctx = off.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, off.width, off.height);
  ctx.setTransform(d, 0, 0, d, 0, 0);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return off;
}

// 当前在视野内的页面索引（0-based）。
function visiblePageIndices() {
  const vrect = $('viewer').getBoundingClientRect();
  const out = [];
  for (let i = 0; i < state.pageEls.length; i++) {
    const r = state.pageEls[i].getBoundingClientRect();
    const visible = state.rtl
      ? (r.right >= vrect.left && r.left <= vrect.right)
      : (r.bottom >= vrect.top && r.top <= vrect.bottom);
    if (visible) out.push(i);
  }
  return out;
}

// 预计算 scale=1 下全部页面的内容度量（最大页宽/高、整列总高、整行总宽），供缩放预览期间
// 解析地推算滚动夹紧边界；缓存键为 vp1Cache 引用，文档重建后自动失效。
function contentMetricsAtScale1() {
  if (state._metricsFor !== state.vp1Cache) {
    const vps = state.vp1Cache || [];
    let maxW = 0, maxH = 0, totalH = 0, rowW = 0;
    for (let i = 0; i < vps.length; i++) {
      const v = vps[i];
      maxW = Math.max(maxW, v.width);
      maxH = Math.max(maxH, v.height);
      totalH += v.height;
      rowW += v.width;
    }
    // 横排（LTR）每页 margin-bottom 一个 gap（含最后一页），容器另加固定 padding-bottom 16px；
    // 竖排（RTL）用 flex gap，只在页与页之间（N-1 个）、无 padding-bottom。16px 固定值在调用处另加。
    const n = Math.max(0, vps.length);
    state._metrics = {
      maxW, maxH,
      totalH: totalH + n * 18,                  // LTR 整列总高（含所有 margin-bottom）
      rowW: rowW + Math.max(0, n - 1) * 18,     // RTL 整行总宽（flex gap）
    };
    state._metricsFor = state.vp1Cache;
  }
  return state._metrics || { maxW: 0, maxH: 0, totalH: 0, rowW: 0 };
}

// 计算并设置 transform-origin。解析地算出「提交后锚点会落在哪」：按轴对滚动做 [0,max] 夹紧
// （内容小于视口时自动贴边/居中），再反推 origin，使 transform 预览每一帧都与最终布局一致。
// 这样缩小到「画布露边/居中」时，滚动夹紧在预览中就已平滑发生，提交瞬间不再跳一下。
function setZoomPreviewOrigin() {
  const a = state.zoomAnchor;
  if (!a) return;
  const k = zoomDisplay;
  const denom = 1 - k;
  if (denom < 1e-4) {
    // k≈1（尚未缩放）：transform 近乎恒等，origin 取值无所谓，直接锚定鼠标。
    $('pdf-pages').style.transformOrigin = `${a.x}px ${a.y}px`;
    return;
  }
  const s = zoomBase * k;          // 当前视觉倍率
  const m = contentMetricsAtScale1();
  const pad = 20;                  // 视口四周 padding
  const clampScroll = (v, hi) => (v < 0 ? 0 : v > hi ? hi : v);

  const vp = a.page != null ? state.vp1Cache[a.page] : null;
  if (!vp) {
    // 无页面命中（点在页间空白/边距）：退化为容器坐标按倍率线性缩放，同样解析地复现
    // 提交后的滚动夹紧，缩小露边/居中时同样不跳。此时锚点没有「页内分数」，只按 a.x/a.y 线性缩。
    let maxL, maxT;
    if (state.rtl) {
      maxL = Math.max(0, m.rowW * s - a.contentW);
      maxT = Math.max(0, m.maxH * s - a.contentH);
    } else {
      maxL = Math.max(0, m.maxW * s - a.contentW);
      maxT = Math.max(0, m.totalH * s + 16 - a.contentH); // +16 = 容器固定 padding-bottom
    }
    const usl = pad + a.x * k - a.mx;
    const ust = pad + a.y * k - a.my;
    const csl = clampScroll(usl, maxL);
    const cst = clampScroll(ust, maxT);
    const ox = (a.sl - csl) / denom;
    const oy = (a.st - cst) / denom;
    $('pdf-pages').style.transformOrigin = `${ox}px ${oy}px`;
    return;
  }

  const pw = vp.width * s;
  const ph = vp.height * s;
  let pageLeft_s, pageTop_s, usl, maxL, ust, maxT;
  if (state.rtl) {
    // 竖排：横向整行滚动，纵向页面 margin:auto 0 居中。
    pageLeft_s = a.pageLeft * k;
    usl = pad + pageLeft_s + a.fx * pw - a.mx;
    maxL = Math.max(0, m.rowW * s - a.contentW);
    // 竖排页面垂直居中相对的是「视口内容高度」而非手势起始时的容器高度（缩到铺满时容器会变矮），
    // 用 a.contentH 才能让预览的居中位置与提交后的 margin:auto 0 居中一致，避免上下跳一下。
    pageTop_s = Math.max(0, (a.contentH - ph) / 2);
    ust = pad + pageTop_s + a.fy * ph - a.my;
    maxT = Math.max(0, m.maxH * s - a.contentH);
  } else {
    // 横排：页面水平 margin:0 auto 居中，纵向整列滚动。
    pageLeft_s = Math.max(0, (a.cw - pw) / 2);
    usl = pad + pageLeft_s + a.fx * pw - a.mx;
    maxL = Math.max(0, m.maxW * s - a.cw);
    pageTop_s = a.pageTop * k;
    ust = pad + pageTop_s + a.fy * ph - a.my;
    maxT = Math.max(0, m.totalH * s + 16 - a.contentH); // +16 = 容器固定 padding-bottom
  }

  const csl = clampScroll(usl, maxL);
  const cst = clampScroll(ust, maxT);
  // 反推 origin：使 transform 把锚点（容器本地 a.x/a.y）恰好映射到「夹紧后」的最终视口位置。
  const ox = (a.sl - csl + pageLeft_s + a.fx * pw - k * a.x) / denom;
  const oy = (a.st - cst + pageTop_s + a.fy * ph - k * a.y) / denom;
  $('pdf-pages').style.transformOrigin = `${ox}px ${oy}px`;
}

// 启动/继续缩放预览动画：每帧把 zoomDisplay 向 zoomTarget 平滑逼近，直到收敛。
// 帧率无关的指数平滑（时间常数 80ms），60Hz 与 144Hz 手感一致。
function startZoomPreview() {
  if (zoomAnimId) return; // 动画已在跑，会继续逼近新目标
  zoomPrevT = 0;
  zoomAnimId = requestAnimationFrame(stepZoomPreview);
}

function stepZoomPreview(now) {
  zoomAnimId = null;
  const dt = zoomPrevT ? Math.min(now - zoomPrevT, 64) : 16; // 限制 dt，后台切回不跳变
  zoomPrevT = now;
  const k = 1 - Math.exp(-dt / 80);
  zoomDisplay += (zoomTarget - zoomDisplay) * k;
  // origin 随当前预览倍率按轴切换：内容一旦缩到「小于视口」就贴边/居中，
  // 切换点正好在「铺满视口」处（唯一布局位置），因此切换无跳变。
  setZoomPreviewOrigin();
  if (Math.abs(zoomTarget - zoomDisplay) < 0.0015) {
    // 预览已精确收敛到目标倍率：定格到精确值并立即收尾提交。这样预览终点与提交布局严格一致，
    // 无「终点差一点」的跳变；且提交的离屏预渲染发生在动画停止之后，不再与 rAF 抢主线程掉帧。
    zoomDisplay = zoomTarget;
    $('pdf-pages').style.transform = `scale(${zoomDisplay})`;
    clearTimeout(zoomCommitTimer);
    zoomCommitTimer = null;
    commitZoom();
    return;
  }
  $('pdf-pages').style.transform = `scale(${zoomDisplay})`;
  zoomAnimId = requestAnimationFrame(stepZoomPreview);
}

// 缩放手势结束：按目标倍率重排 + 原子贴回高清位图 + 还原锚点，恢复清晰度与正确滚动范围。
// 提交前先把可见页离屏预渲染；预渲染完成后，在同一同步块内清掉 transform 预览、推进布局、
// 贴回位图、算准滚动——中间不跨帧，浏览器只画一次，预览到最终态无交换跳变、不闪白。
async function commitZoom() {
  if (!state.pdfDoc || !state.zooming) return; // 无进行中的手势（如兜底计时器迟到）则忽略
  // 上一次提交（离屏预渲染）尚未结束：标记待补跑，结束后由 finally 接管，避免并发预渲染争抢主线程。
  if (zoomCommitting) { zoomCommitPending = true; return; }
  zoomCommitting = true;
  try {
    const epoch = zoomEpoch;
    const container = $('pdf-pages');
    const target = Math.min(5, Math.max(MIN_SCALE, currentScale() * zoomTarget));

    // 预渲染可见页（含上下相邻页，防边界漏白）到离屏位图。
    const indices = visiblePageIndices();
    const set = new Set(indices);
    for (const i of indices) { set.add(i - 1); set.add(i + 1); }
    const pre = new Map();
    await Promise.all(
      [...set].filter((i) => i >= 0 && i < state.pdfDoc.numPages).map(async (i) => {
        try { pre.set(i, await renderToOffscreen(i + 1, target)); }
        catch { /* 预渲染失败则退化为懒加载 */ }
      }),
    );

    // 期间若又有新的缩放手势 / 复位，放弃本次过时的提交，由新提交接管。
    if (epoch !== zoomEpoch) return;

    // 以下为同一同步块：清预览 transform → 推进布局 → 贴回高清 → 还原滚动，原子完成。
    state.fitScale = null;
    state.scale = target;
    container.style.transform = '';
    container.style.transformOrigin = '';
    container.classList.remove('zooming');
    rescalePages(target);
    for (const [i, bmp] of pre) {
      if (state.pageEls[i]) blitPageBitmap(i, target, bmp);
    }
    repositionAfterScale();

    // 收尾：复位手势态，重建可见页文本层，补齐未预渲染页的 canvas。
    state.zooming = false;
    state.zoomAnchor = null;
    state.zoomAnchorClient = null;
    if (zoomAnimId) { cancelAnimationFrame(zoomAnimId); zoomAnimId = null; }
    zoomTarget = 1;
    zoomDisplay = 1;
    zoomPrevT = 0;
    for (const i of visiblePageIndices()) {
      if (state.pageEls[i]) enqueuePageRender(i);
    }
    updatePageIndicator();
  } finally {
    zoomCommitting = false;
    if (zoomCommitPending) {
      zoomCommitPending = false;
      commitZoom();
    }
  }
}

async function fitWidth() {
  if (!state.pdfDoc) return;
  resetZoomState();
  const viewer = $('viewer');
  function hasValidVp(v) { return !!(v && v.width > 0 && v.height > 0); }
  // 以画面中心的页面为基准适应（而非第 1 页）：不同页尺寸可能不同，中心页才代表当前视口。
  const centerIdx = viewportCenterPage() - 1;
  let vp1 = state.vp1Cache && state.vp1Cache[centerIdx];
  if (!hasValidVp(vp1) || !state.vp1Fetched.has(centerIdx)) {
    try {
      vp1 = (await state.pdfDoc.getPage(centerIdx + 1)).getViewport({ scale: 1 });
      state.vp1Cache[centerIdx] = vp1;
      state.vp1Fetched.add(centerIdx);
      state._metricsFor = null;
    } catch { /* 获取失败则用现有缓存 */ }
  }
  if (!hasValidVp(vp1)) return;
  // 古籍（RTL）按高度适应，其余按宽度适应。
  const fs = state.rtl
    ? fitScaleForHeight(viewer.clientHeight, vp1.height)
    : fitScaleFor(viewer.clientWidth, vp1.width);
  logDiag(`[fitWidth] center=${centerIdx + 1} clientWidth=${viewer.clientWidth} clientHeight=${viewer.clientHeight} vp1=${vp1.width.toFixed(1)}x${vp1.height.toFixed(1)} rtl=${state.rtl} fitScale=${fs} scale=${state.scale}`);
  if (fs == null) return; // viewer 尚未布局完成，跳过本次重排，避免页面缩成一条
  state.fitScale = fs;
  // 优先原地缩放现有页面（保留旧位图占位、不重建 DOM）：窗口拖动缩放时更流畅，大文档不再卡顿。
  if (state.pageEls.length === state.pdfDoc.numPages && state.pageEls.length > 0) {
    rescalePages(fs);
    $('zoom-info').textContent = Math.round(fs * 100) + '%';
    const wrap = state.pageEls[centerIdx];
    if (wrap) {
      if (state.rtl) wrap.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'auto' });
      else wrap.scrollIntoView({ block: 'center', behavior: 'auto' });
    }
    syncRtlMinHeight();
    refreshColCurrent();
    refreshLineCurrent();
    updatePageIndicator();
    // 窗口拖动缩放会连续触发 fitWidth：等停稳后再重绘可见页，避免反复重渲染卡顿。
    clearTimeout(fitRenderTimer);
    fitRenderTimer = setTimeout(() => {
      fitRenderTimer = null;
      if (!state.pdfDoc) return;
      for (const i of visiblePageIndices()) enqueuePageRender(i);
    }, 120);
    return;
  }
  await rebuildPages();
  // 让中心页保持居中（它才是本次适应的参照页）。
  const wrap = state.pageEls[centerIdx];
  if (wrap) {
    if (state.rtl) wrap.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'auto' });
    else wrap.scrollIntoView({ block: 'center', behavior: 'auto' });
  }
}

// ---------- 结构化提取（布局分析 + 双栏阅读顺序 + 标题层级） ----------

function median(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// 数学字体：LaTeX 数学字体（Computer Modern Math 系列、AMS、MathType 等）。
// 用于识别公式区域（正文一般用普通字体，公式用数学字体）。
function isMathFont(name) {
  const n = (name || '').toLowerCase();
  return /(cmmi|cmsy|cmex|cmr|msam|msbm|math|symbol|stix|mtmi|mtsy|mtex)/.test(n);
}

// 从 PDF 文本层提取原始文本项（未聚行），字段 { str, x0, x1, y, size, bold, italic, math, rotated, xw }。
// rotated：文字项是否 90° 旋转（竖排 PDF 常见）；xw：该字形在页面里的水平跨度（用于竖排列聚簇）。
function extractTextItems(items) {
  const list = [];
  for (const it of items) {
    if (!('str' in it) || !it.str.trim()) continue;
    const t = it.transform;
    const x = t[4], y = t[5];
    const a = t[0] || 0, b = t[1] || 0;
    const c = t[2] || 0, d = t[3] || 0;
    const rotated = Math.abs(b) > Math.abs(a); // 与 detectVertical 同一判定：|b|>|a| 视为 90° 旋转
    // 水平字形宽度：旋转时字体高度即水平跨度，未旋转时用 advance 宽度。
    const xw = rotated ? (it.height || it.width || 0) : (it.width || it.height || 0);
    // 用文字矩阵方向计算字形完整包围盒：基线方向 u 沿 advance 铺开，字形向上方向 v 承载字高。
    // 这样旋转 90° 的竖排文字也能覆盖整列首尾字符，不再只按基线 y 计算导致上下漏高亮。
    const len = Math.hypot(a, b) || 1;
    const ux = a / len, uy = b / len;
    const clen = Math.hypot(c, d) || len;
    const vx = c / clen, vy = d / clen;
    const adv = it.width || 0;
    const size = it.height || len;
    // 竖排旋转时字形高度方向是水平的：横向估算收紧到约一字宽，避免高亮左右留白过大；
    // 未旋转时保留较宽裕的上下界（顶部留白/底部下沉覆盖）。
    const asc = rotated ? size * 0.82 : size * 1.0;
    const desc = rotated ? size * 0.18 : size * 0.4;
    const ex = x + ux * adv, ey = y + uy * adv;
    const bxs = [x + vx * asc, x - vx * desc, ex + vx * asc, ex - vx * desc];
    const bys = [y + vy * asc, y - vy * desc, ey + vy * asc, ey - vy * desc];
    list.push({
      str: it.str,
      x0: x,
      x1: x + (it.width || 0),
      y,
      size,
      bold: /bold/i.test(it.fontName || ''),
      italic: /italic|oblique/i.test(it.fontName || ''),
      math: isMathFont(it.fontName),
      rotated,
      xw,
      bx0: Math.min(...bxs),
      bx1: Math.max(...bxs),
      by0: Math.min(...bys),
      by1: Math.max(...bys),
    });
  }
  return list;
}

// 页眉/页脚（书名、页码）通常落在页面上下边缘，检测列/行时按比例排除，避免高亮到页眉页脚。
const HEADER_FOOTER_MARGIN = 0.06;
function bodyItems(items, vp1) {
  const m = vp1.height * HEADER_FOOTER_MARGIN;
  return items.filter((it) => it.y >= m && it.y <= vp1.height - m);
}

// 把竖排页的文本项按「列」聚簇：同一列内字符 x0 基本一致、沿 y 自上而下堆叠，
// 相邻列之间留出明显的列缝。返回列数组（从右到左 = 竖排阅读顺序），
// 每列 { x0, x1, y0, y1, text, size, items }；不足两列（或无法可靠分列）返回 []。
// 几何为 PDF 用户坐标（y 向上，原点左下），供「识别文字栏」悬停时在画布上高亮对应列。
function detectVerticalColumns(items) {
  const n = items.length;
  if (n < 4) return [];
  // 水平字形宽度：旋转竖排取 height、未旋转取 width；异常项回退到字号。
  const widths = items.map((i) => i.xw || 0).filter((w) => w > 0);
  const charW = median(widths) || median(items.map((i) => i.size)) || 8;
  if (!(charW > 0)) return [];

  // 按 x0 升序，列缝 = 相邻项 x0 间距明显大于一个字符宽（列内 x0 抖动远小于此）。
  const sorted = items.slice().sort((a, b) => a.x0 - b.x0);
  const gapTol = charW * 0.9;
  const clusters = [];
  let cur = [sorted[0]];
  for (let k = 1; k < sorted.length; k++) {
    if (sorted[k].x0 - sorted[k - 1].x0 > gapTol) {
      clusters.push(cur);
      cur = [];
    }
    cur.push(sorted[k]);
  }
  clusters.push(cur);

  // 过滤孤点列（单字/夹批噪声，非正文列）。
  const cols = clusters.filter((c) => c.length >= 2);
  if (cols.length < 2) return [];

  return cols
    .map((c) => {
      const byY = c.slice().sort((a, b) => b.y - a.y); // PDF y 向上 → 降序即自上而下
      const xs = c.map((i) => i.x0);
      const colW = median(c.map((i) => i.xw || 0).filter((w) => w > 0)) || charW;
      // 列内 x0 应几乎一致（一列一字宽）；若横向铺开超过 1.5 字宽，说明是横排文本被误聚，
      // 判为无效列（例如把横排书强制切成竖排时，避免把整栏文字当成「一列」）。
      const xSpread = Math.max(...xs) - Math.min(...xs);
      if (xSpread > charW * 1.5) return null;
      // 旋转字形相对基线原点向一侧铺开，取原点中点为列心、宽度一字宽更稳；
      // 未旋转（字符正立堆叠）时 x0 即左缘，直接用 [min, max+colW]。
      const rot = c.filter((i) => i.rotated).length > c.length / 2;
      const centerX = (Math.min(...xs) + Math.max(...xs)) / 2;
      const x0Fallback = rot ? centerX - colW / 2 : Math.min(...xs);
      const x1Fallback = rot ? centerX + colW / 2 : Math.max(...xs) + colW;
      // 用字形真实包围盒取列几何：覆盖首尾字符的字高/升降部，避免上下两端高亮漏盖。
      const colSize = median(c.map((i) => i.size)) || charW;
      const padY = colSize * 0.22;
      const bx0 = Math.min(...c.map((i) => (i.bx0 != null ? i.bx0 : x0Fallback)));
      const bx1 = Math.max(...c.map((i) => (i.bx1 != null ? i.bx1 : x1Fallback)));
      const by0 = Math.min(...c.map((i) => (i.by0 != null ? i.by0 : i.y - colSize * 0.4))) - padY;
      const by1 = Math.max(...c.map((i) => (i.by1 != null ? i.by1 : i.y + colSize * 1.0))) + padY;
      return {
        x0: bx0,
        x1: bx1,
        y0: by0,
        y1: by1,
        size: colSize,
        text: byY.map((i) => i.str).join('').trim(),
        items: byY,
      };
    })
    .filter((c) => c && c.text)
    .sort((a, b) => b.x0 - a.x0); // 竖排从右往左阅读
}

// 检测双栏的垂直栏缝：把文本项「左缘 + 右缘」投影到 x 轴，在页面中央区域找一段
// 既无词开始、也无词结束的低值「谷」。通栏标题/摘要的单词横跨栏缝（左缘在左、右缘在右），
// 不会在栏缝处留下边缘，因此该方法天然不受通栏内容干扰。
function detectColumnSplit(items) {
  const n = items.length;
  if (n < 12) return null;
  const minX = Math.min(...items.map((i) => i.x0));
  const maxX = Math.max(...items.map((i) => i.x1));
  const width = maxX - minX;
  if (width <= 0) return null;

  const B = 120;
  const edge = new Array(B).fill(0); // 每个 bin：以该位置为左缘或右缘的文本项数
  for (const it of items) {
    const a = Math.max(0, Math.min(B - 1, Math.floor(((it.x0 - minX) / width) * (B - 1))));
    const b = Math.max(0, Math.min(B - 1, Math.floor(((it.x1 - minX) / width) * (B - 1))));
    edge[a]++;
    edge[b]++;
  }

  const lo = Math.floor(B * 0.15);
  const hi = Math.floor(B * 0.85);
  const thresh = Math.max(2, n * 0.01);
  // 收集中央区域的低值连续段作为候选栏缝。
  const gaps = [];
  let runStart = -1;
  for (let k = lo; k <= hi; k++) {
    if (edge[k] <= thresh) {
      if (runStart < 0) runStart = k;
    } else if (runStart >= 0) {
      if (k - runStart >= 2) gaps.push([runStart, k - runStart]);
      runStart = -1;
    }
  }
  if (runStart >= 0 && hi + 1 - runStart >= 2) gaps.push([runStart, hi + 1 - runStart]);
  if (!gaps.length) return null;

  // 双栏等宽，栏缝应在页面中央附近：取离中央最近、且两侧都有足够内容的缝。
  const centerPx = minX + width / 2;
  let best = null;
  for (const [gs, len] of gaps) {
    const c = minX + ((gs + len / 2) / B) * width;
    let left = 0;
    let right = 0;
    for (let k = 0; k < gs; k++) left += edge[k];
    for (let k = gs + len; k < B; k++) right += edge[k];
    if (left < n * 0.3 || right < n * 0.3) continue; // 两侧都要有内容，避免单栏/半边页误判
    const d = Math.abs(c - centerPx);
    if (!best || d < best.d) best = { center: c, d };
  }
  return best ? { center: best.center } : null;
}

// 把一栏内（或整页）的文本项按 y 聚成行，返回 { y, text, size, bold, italic, x0, x1 }。
// 传入 center 时会在栏缝处把「左右两栏同 y」的行拆成两行。
function buildLines(items, center) {
  const list = items.slice();
  if (!list.length) return [];
  // PDF 坐标系 y 向上，页面顶部 y 更大 → 降序即自上而下；同 y 内按 x 升序。
  list.sort((a, b) => b.y - a.y || a.x0 - b.x0);
  const yTol = median(list.map((i) => i.size)) * 0.5;
  const rows = [];
  for (const it of list) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.y - it.y) <= yTol) {
      last.items.push(it);
      last.y = (last.y * (last.items.length - 1) + it.y) / last.items.length;
    } else {
      rows.push({ y: it.y, items: [it] });
    }
  }
  // 栏缝判定阈值：约 1.2 倍基准字号（词间空隙远小于此，栏缝远大于此）。
  const gapTol = center != null ? median(list.map((i) => i.size)) * 1.2 : Infinity;
  const lines = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x0 - b.x0);
    const parts = splitRow(row.items, center, gapTol);
    for (const part of parts) {
      // 公式（数学字体项）不进入正文文本：无论显示公式还是行内上下标/符号，
      // 一律剔除，避免公式乱码或 LaTeX 碎片混进提取与翻译结果。
      // 文字版 PDF 若需识别公式，由云端引擎整页转图片走 GLM（见 extractCurrentPage）。
      const text = part.filter((i) => !i.math).map((i) => i.str).join(' ').trim();
      const lineSize = Math.max(...part.map((i) => i.size));
      const lineY0 = Math.min(...part.map((i) => (i.by0 != null ? i.by0 : i.y - (i.size || 8) * 0.4)));
      const lineY1 = Math.max(...part.map((i) => (i.by1 != null ? i.by1 : i.y + (i.size || 8) * 1.0)));
      lines.push({
        y: part[0].y,
        text,
        size: lineSize,
        bold: part.some((i) => i.bold),
        italic: part.some((i) => i.italic),
        x0: Math.min(...part.map((i) => (i.bx0 != null ? i.bx0 : i.x0))),
        x1: Math.max(...part.map((i) => (i.bx1 != null ? i.bx1 : i.x1))),
        y0: lineY0,
        y1: lineY1,
      });
    }
  }
  return lines.filter((l) => l.text);
}

// 把一行的文本项在栏缝处拆开：若某空隙横跨栏缝且足够宽，则视为左右两栏，拆成两段；
// 否则保持整行（通栏标题/摘要等）。
function splitRow(items, center, gapTol) {
  if (center == null) return [items];
  for (let k = 0; k < items.length - 1; k++) {
    if (items[k].x1 <= center && center <= items[k + 1].x0) {
      const gap = items[k + 1].x0 - items[k].x1;
      return gap > gapTol ? [items.slice(0, k + 1), items.slice(k + 1)] : [items];
    }
  }
  return [items];
}

// 正文基准字号：按文字量加权的字号中位数。
function bodyFontSize(lines) {
  const arr = lines.map((l) => ({ size: l.size, w: l.text.length }))
    .sort((a, b) => a.size - b.size);
  const total = arr.reduce((s, a) => s + a.w, 0);
  let acc = 0;
  for (const a of arr) { acc += a.w; if (acc >= total / 2) return a.size; }
  return arr.length ? arr[Math.floor(arr.length / 2)].size : 10;
}

// 由字号（+ 加粗 / 篇幅）推断标题层级：0=正文，1/2/3=一级/二级/三级标题。
function headingLevel(size, bold, textLen, body) {
  if (!(body > 0)) return 0;
  const r = size / body;
  if (r >= 1.4) return 1;
  if (r >= 1.2) return 2;
  if (r >= 1.1) return 3;
  if (bold && r >= 1.0 && textLen <= 80) return 3;
  return 0;
}

// 把 PDF 字号（近似 pt）归一化到 0.5pt 精度，并限制在合理区间。
function roundSize(s) {
  if (!(s > 0)) return 0;
  const pt = Math.round(s * 2) / 2;
  return Math.min(72, Math.max(4, pt));
}

// 判断一行是否居中（左右留白接近且都较大）。
function isCentered(line, minX, maxX) {
  const width = maxX - minX;
  if (width <= 0) return false;
  const lineW = line.x1 - line.x0;
  const left = line.x0 - minX;
  const right = maxX - line.x1;
  return lineW < width * 0.7 && left > width * 0.12 && Math.abs(left - right) < width * 0.08;
}

// 正文块的左缘：取各行 x0 的中位数（对悬挂缩进 / 缩进更稳健）。
function blockLeftEdge(lines) {
  const xs = lines.map((l) => l.x0).sort((a, b) => a - b);
  return xs.length ? xs[Math.floor(xs.length / 2)] : 0;
}

// 对一页的文本层做布局分析，返回结构化块
// [{ level, text, size, bold, italic, center, indent }]。
// 注意：PDF.js 的 textContent 给出的 fontName 是内部加载名（g_d0_f1 之类），拿不到
// BaseFont——按字体名识别公式区域不可行。文字版 PDF 要识别公式时，走整页转图片的
// 云端识别（GLM 版面解析），见 extractCurrentPage / extractPages 的 cloud 分支。
function layoutAnalysis(tc) {
  const items = extractTextItems(tc.items || []);
  if (!items.length) return [];
  const split = detectColumnSplit(items);
  const lines = buildLines(items, split ? split.center : null);
  return blocksFromLines(lines, split);
}

// 段内行拼接：普通行以单个空格连接；行尾连字符（英文单词跨行）去掉后直连，
// 避免出现多余换行，使段落与原文一致。
function joinPara(parts) {
  let out = parts[0] || '';
  for (let i = 1; i < parts.length; i++) {
    const prev = parts[i - 1];
    const cur = parts[i];
    if (/[A-Za-z0-9]-$/.test(prev) && /^[a-z]/.test(cur)) {
      out = out.slice(0, -1) + cur; // 跨行连字符：去掉后直接连接
    } else {
      out += ' ' + cur;
    }
  }
  return out;
}

// 对「已按自上而下排序、且左右栏已拆开」的行列表做布局分析，返回结构化块
// [{ level, text, size, bold, italic, center, indent }]。
// 行对象形如 { y, text, size, bold, italic, x0, x1 }。
// split 为栏缝中心（单栏为 null）；顺序为自上而下（单栏）或「通栏 → 左栏 → 右栏」（双栏）。
// 双栏论文按列优先顺序重排为单栏；正文行合并成段落（段内不换行），
// 段落边界由「标题 / 居中行 / 空行 / 首行缩进」判定；标题层级（大纲）保持不变。
function blocksFromLines(lines, split) {
  if (!lines.length) return [];

  let groups;
  if (split) {
    const full = [], left = [], right = [];
    const fullIdx = [];
    let firstCol = lines.length;
    let lastCol = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const spans = line.x0 < split.center && line.x1 > split.center;
      if (spans) {
        full.push(line);
        fullIdx.push(i);
      } else if ((line.x0 + line.x1) / 2 < split.center) {
        left.push(line);
        if (i < firstCol) firstCol = i;
        if (i > lastCol) lastCol = i;
      } else {
        right.push(line);
        if (i < firstCol) firstCol = i;
        if (i > lastCol) lastCol = i;
      }
    }
    // 通栏行按垂直位置放回两栏前后，避免「页尾的通栏段落」被提前到两栏之前：
    // 栏区之前 → 左栏 → 右栏 → 栏区之内 → 栏区之后。用原序列下标而非 y 值
    // 判断前后，兼容 PDF（y 向上）与 OCR（y 向下）两种坐标系。
    const above = full.filter((_, k) => fullIdx[k] < firstCol);
    const below = full.filter((_, k) => fullIdx[k] > lastCol);
    const within = full.filter((_, k) => fullIdx[k] >= firstCol && fullIdx[k] <= lastCol);
    groups = [above, left, right, within, below];
  } else {
    groups = [lines];
  }

  const body = bodyFontSize(lines);
  const blocks = [];

  for (const group of groups) {
    if (!group.length) continue;
    const gMinX = Math.min(...group.map((l) => l.x0));
    const gMaxX = Math.max(...group.map((l) => l.x1));
    const leftEdge = blockLeftEdge(group);
    // 正常行距：组内相邻行的 y 差中位数（y 可为向上或向下坐标，取绝对值）。
    const pitches = [];
    for (let k = 1; k < group.length; k++) pitches.push(Math.abs(group[k - 1].y - group[k].y));
    const pitch = median(pitches) || body * 1.2;
    // 首行缩进阈值：约半个基准字号（首行缩进通常 ≥ 0.5em，对齐抖动 < 0.3em）。
    const indentTol = Math.max(3, body * 0.5);

    let para = null;
    let prevIndent = 0;
    const flush = () => {
      if (!para) return;
      blocks.push({
        level: para.level,
        text: joinPara(para.parts),
        size: roundSize(para.size),
        bold: para.bold,
        italic: para.italic,
        center: para.center,
        indent: para.center ? 0 : para.indent > 1 ? para.indent : 0,
      });
      para = null;
    };

    for (let k = 0; k < group.length; k++) {
      const line = group[k];
      const lvl = headingLevel(line.size, line.bold, line.text.length, body);
      const center = isCentered(line, gMinX, gMaxX);
      // 左缩进：相对正文块左缘的偏移（仅当明显偏移且非居中时保留）。
      const indent = center ? 0 : Math.max(0, Math.round((line.x0 - leftEdge) * 2) / 2);
      const gap = k > 0 ? Math.abs(group[k - 1].y - line.y) : 0;

      // 段落边界：标题 / 居中行 / 空行（行距明显变大）/ 首行缩进（左缘明显右移）。
      const isBreak =
        lvl > 0 ||
        center ||
        (k > 0 && gap > pitch * 1.8) ||
        (k > 0 && indent > indentTol && prevIndent <= indentTol);

      if (isBreak) {
        flush();
        if (lvl > 0 || center) {
          // 标题 / 居中行单独成块，不并入段落，保证大纲级别不变。
          blocks.push({
            level: lvl,
            text: line.text,
            size: roundSize(line.size),
            bold: line.bold,
            italic: line.italic,
            center,
            indent: 0,
          });
          prevIndent = indent;
          continue;
        }
      }

      if (!para) {
        para = {
          level: lvl, center, indent,
          size: line.size, bold: line.bold, italic: line.italic,
          parts: [line.text],
        };
      } else {
        para.parts.push(line.text);
        if (line.size > para.size) para.size = line.size;
        para.bold = para.bold || line.bold;
        para.italic = para.italic || line.italic;
      }
      prevIndent = indent;
    }
    flush();
  }
  return blocks;
}

// 把 OCR 返回的逐行包围盒（像素坐标）换算成 pt 行对象并做布局分析，
// 让扫描页也能还原字号 / 行距 / 居中 / 双栏 / 标题层级。
// OCR 无法提供加粗 / 斜体信息，这两项始终为 false。
function ocrLinesToBlocks(lines, ocrScale) {
  const s = ocrScale || 1;
  const rows = [];
  for (const l of lines || []) {
    const text = (l.text || '').trim();
    const h = (l.h || 0) / s;
    if (!text || !(h > 0)) continue;
    rows.push({
      y: (l.y || 0) / s,
      text,
      size: h,
      bold: false,
      italic: false,
      x0: (l.x || 0) / s,
      x1: ((l.x || 0) + (l.w || 0)) / s,
    });
  }
  // OCR 行 y 向下、升序即自上而下，可直接交给布局分析。
  rows.sort((a, b) => a.y - b.y);
  const split = detectColumnSplit(rows);
  return blocksFromLines(rows, split);
}

// 计算 OCR 用渲染倍率：目标约 180 DPI，最长边不超过 3000px。
function ocrScale(page) {
  let scale = 2.5;
  const vp = page.getViewport({ scale });
  const maxEdge = Math.max(vp.width, vp.height);
  if (maxEdge > 3000) scale *= 3000 / maxEdge;
  return scale;
}

// 把页面按指定倍率渲染到离屏 canvas，返回 canvas 本身（供 OCR 或裁剪插图复用）。
// 命名用 pageToCanvas 以区别于上面的 renderPageCanvas(i)（分页懒加载渲染）。
async function pageToCanvas(page, scale) {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  // 铺白底：透明画布在部分 WebView2 里会合成成黑块，且导出 JPEG 时透明区会变黑。
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas;
}

// 渲染页面用于 OCR / 云端解析，返回 { canvas, dataUrl, scale }。
// cloud=true：最长边压到 2000px 并以 JPEG(q0.85) 发送——超大扫描件的 PNG 可达数 MB，
// 云端（GLM / 大模型）会因图片过大而拒绝；压缩后体积小一个数量级，且对 OCR 精度影响很小。
// cloud=false（本地 OCR）：保持 PNG + 180 DPI 目标不变。
// `scale` 为实际渲染倍率（像素/磅），供前端把 GLM-OCR 返回的像素包围盒换算回页坐标。
async function pageToOcrImage(page, cloud) {
  let scale = ocrScale(page);
  if (cloud) {
    const vp = page.getViewport({ scale });
    const maxEdge = Math.max(vp.width, vp.height);
    if (maxEdge > 2000) scale *= 2000 / maxEdge;
  }
  const canvas = await pageToCanvas(page, scale);
  const dataUrl = cloud ? canvas.toDataURL('image/jpeg', 0.85) : canvas.toDataURL('image/png');
  return { canvas, dataUrl, scale };
}

// 按 0~1000 归一化 bbox 从整页 canvas 裁剪出插图，返回 PNG data URL。
// 外扩 2% 余量以容错视觉模型定位偏差，越界时裁剪到页内。
function cropFigure(canvas, bbox) {
  const [x0, y0, x1, y1] = bbox;
  const W = canvas.width;
  const H = canvas.height;
  const pad = 0.02;
  let cx0 = (x0 / 1000) * W;
  let cy0 = (y0 / 1000) * H;
  let cx1 = (x1 / 1000) * W;
  let cy1 = (y1 / 1000) * H;
  const dx = (cx1 - cx0) * pad;
  const dy = (cy1 - cy0) * pad;
  cx0 = Math.max(0, cx0 - dx);
  cy0 = Math.max(0, cy0 - dy);
  cx1 = Math.min(W, cx1 + dx);
  cy1 = Math.min(H, cy1 + dy);
  const w = Math.max(1, Math.round(cx1 - cx0));
  const h = Math.max(1, Math.round(cy1 - cy0));
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  out.getContext('2d').drawImage(canvas, cx0, cy0, w, h, 0, 0, w, h);
  return out.toDataURL('image/png');
}

// 有界并发的 map：最多同时跑 limit 个异步任务，保持结果顺序。
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (i < items.length) {
        const idx = i++;
        results[idx] = await fn(items[idx], idx);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

// 判断一行是否为 Markdown 标题（# …，允许 # 后无空格），返回 { level, text } 或 null。
function parseMdHeading(line) {
  let s = String(line || '').trim();
  // 大模型可能用 HTML 标题标签 <h1>…</h1> 标记小节。
  const htag = /^<h([1-6])[^>]*>([\s\S]*?)<\/h\1>$/i.exec(s);
  if (htag) {
    return { level: Math.min(Number(htag[1]), 3), text: htag[2].trim() };
  }
  // 剥掉可能包在 # 外的其它 HTML 标签（<b>## 6</b> / <strong>## 6</strong> 等），
  // 否则 # 无法匹配到行首，会原样漏进正文。
  s = s.replace(/<\/?[a-zA-Z][^>]*>/g, '');
  // 若整行被 Markdown 强调包裹（`**## 5 ...**` / `__## 5 ...__` / `*## 5 ...*`），
  // 先剥掉这层让 # 能匹配到行首，否则 # 会原样漏进正文；标题内部的强调
  // （`## **5 ...**`）交给 stripInlineMd 处理。
  const wrapped = /^([*_]{1,2})([\s\S]+?)\1$/.exec(s);
  if (wrapped) s = wrapped[2].trim();
  const m = /^(#{1,6})\s*(.+)$/.exec(s);
  if (!m) return null;
  return { level: Math.min(m[1].length, 3), text: m[2].trim() };
}

// 提取整篇文档为「每页的结构化块数组」（pagesBlocks[i] = blocks）。
// withOcr=false：仅文本层（快速，侧栏「提取文字」用）；
// withOcr=true：文本层 + 扫描页 OCR（导出 / 目录用，OCR 页有界并发）。
// 把 GLM-OCR 返回的 Markdown 解析成导出块列表。
// GLM 的 md_results 里：`#` 开头是标题、`|…|` 是表格、`$$…$$`（可能跨行）是块级公式、
// `$…$` 是行内公式（原样保留，交给 Rust 转 OMML/Unicode）、偶有 `<sub>`/`<sup>` 等 HTML。
// 这里把它们还原成结构化 {level, text, table}，避免 #、HTML 标签、竖线等原样落进文档。
function parseMarkdownBlocks(md) {
  const lines = String(md || '').split('\n');
  const blocks = [];
  const base = () => ({ level: 0, text: '', size: 0, bold: false, italic: false, center: false, indent: 0 });

  // 追加文本块；center / indent 来自当前上下文（<div align="center"> 居中、列表缩进）。
  const pushText = (text, level, center, indent) => {
    const t = stripInlineMd(text);
    if (!t) return;
    const b = { ...base(), text: t, level: level || 0 };
    if (center) b.center = true;
    if (indent) b.indent = indent;
    blocks.push(b);
  };

  let i = 0;
  let centering = false; // 是否处于 <div align="center"> 区块内
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // 居中区块起止：<div align="center"> / <center> 开启，</div> / </center> 关闭。
    if (/^<div\s+[^>]*align\s*=\s*["']?center["']?[^>]*>\s*$/i.test(trimmed) || /^<center>\s*$/i.test(trimmed)) {
      centering = true;
      i++;
      continue;
    }
    if (/^<\/div>\s*$/i.test(trimmed) || /^<\/center>\s*$/i.test(trimmed)) {
      centering = false;
      i++;
      continue;
    }

    // 块级公式：$$…$$（允许跨行，GLM 常把公式独占数行）。
    if (/^\s*\$\$/.test(line)) {
      const seg = collectDisplayMath(lines, i);
      pushText(seg.text, 0, centering);
      i = seg.next;
      continue;
    }

    // 标题：# / ## / ### …（允许 # 后无空格）。
    const h = parseMdHeading(line);
    if (h) {
      pushText(h.text, h.level, centering);
      i++;
      continue;
    }

    // 标题标记独占一行（GLM 偶发把 `##` 与标题文字拆成两行）：把下一行非空文本合并成标题。
    const markerOnly = /^(#{1,6})\s*$/.exec(trimmed);
    if (markerOnly) {
      const level = Math.min(markerOnly[1].length, 3);
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      // 下一行本身是标题/表格/块级公式则不再合并，直接丢弃本行标记。
      if (j < lines.length && !/^(#{1,6})\s|\$\$|\|/.test(lines[j].trim())) {
        pushText(lines[j], level, centering);
        i = j + 1;
      } else {
        i++;
      }
      continue;
    }

    // 诊断：以 # 开头却未被识别成标题的行，用于定位 ## 泄漏的确切格式。
    if (/^\s*#/.test(line)) {
      logDiag('[glm-hash-leak] ' + JSON.stringify(line));
    }

    // Markdown 表格：连续以 | 开头的行。
    if (/^\s*\|/.test(line)) {
      const rows = [];
      let j = i;
      while (j < lines.length && /^\s*\|/.test(lines[j])) {
        const cells = parseMdTableRow(lines[j]);
        if (cells) rows.push(cells);
        j++;
      }
      // 去掉分隔行（|---|、|:---:|）。
      const data = rows.filter((r) => !r.every((c) => /^:?-{2,}:?$/.test(c.trim())));
      if (data.length) blocks.push({ ...base(), table: data });
      i = j;
      continue;
    }

    // 有序列表：`1. ` / `2. ` … 保留序号文字，左缩进一级（18pt）。
    if (/^\d{1,3}[.)]\s+\S/.test(trimmed)) {
      pushText(trimmed, 0, centering, 18);
      i++;
      continue;
    }

    // 无序列表：`- ` / `* ` / `+ ` … 保留项目符号，左缩进一级。
    if (/^[-*+]\s+\S/.test(trimmed)) {
      pushText(trimmed, 0, centering, 18);
      i++;
      continue;
    }

    // 普通文本行。
    pushText(line, 0, centering);
    i++;
  }
  return blocks;
}

// 收集从 lines[start]（以 $$ 开头）起的块级公式，跨行直到闭合的 $$。
// GLM 的块级公式有两种写法：① `$$…$$` 同一行；② `$$` 独占一行（开、闭各占一行，
// 中间是多行 LaTeX）。旧逻辑只认第一种，遇到第二种会一路吞到页尾，把后面的 `## 标题`
// 全部并进公式里——这正是 `##` 泄漏的根因。这里按起始行形态区分两种模式。
function collectDisplayMath(lines, start) {
  let buf = '';
  let j = start;
  const blockMode = /^\s*\$\$\s*$/.test(lines[start]);
  for (; j < lines.length; j++) {
    const line = lines[j];
    buf += (buf ? '\n' : '') + line;
    if (blockMode) {
      // 独占一行：遇到下一行「仅 $$」即闭合。
      if (j > start && /^\s*\$\$\s*$/.test(line)) break;
    } else {
      // 同一行：遇到第二个 $$ 即闭合。
      const first = line.indexOf('$$');
      if (line.indexOf('$$', first + 2) !== -1) break;
    }
  }
  return { text: buf, next: j + 1 };
}

// 把一行 | a | b | 拆成单元格数组，去首尾因 | 边界产生的空单元。
function parseMdTableRow(line) {
  const cells = line.trim().split('|');
  if (cells.length && cells[0].trim() === '') cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.map((c) => stripInlineMd(c.trim()));
}

// 去掉行内 Markdown/HTML：**加粗**、*斜体*、`code`、<sub>/<sup>（转 Unicode 上下标）、
// 其它 HTML 标签直接丢弃；`$…$` 公式原样保留。
function stripInlineMd(s) {
  let t = String(s || '');
  t = t.replace(/<sub>(.*?)<\/sub>/gi, (_, c) => toUnicodeScript(c, false));
  t = t.replace(/<sup>(.*?)<\/sup>/gi, (_, c) => toUnicodeScript(c, true));
  t = t.replace(/<[^>]+>/g, '');                          // 其余 HTML 标签丢弃
  t = t.replace(/\*\*(.+?)\*\*/g, '$1');                  // **加粗**
  t = t.replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1$2'); // *斜体*
  t = t.replace(/`([^`]+)`/g, '$1');                      // 行内代码
  t = t.replace(/^#{1,6}\s*/, '');                        // 兜底：剥掉漏网的标题 # 标记
  t = t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
  return t.trim();
}

// 把字符串逐字符转成 Unicode 上下标（仅常见字母/数字/符号），任一字符无对应时整体退回原串。
function toUnicodeScript(s, isSup) {
  const sup = {
    '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
    '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', 'n': 'ⁿ', 'i': 'ⁱ',
    'a': 'ᵃ', 'b': 'ᵇ', 'c': 'ᶜ', 'd': 'ᵈ', 'e': 'ᵉ', 'f': 'ᶠ', 'g': 'ᵍ', 'h': 'ʰ',
    'j': 'ʲ', 'k': 'ᵏ', 'l': 'ˡ', 'm': 'ᵐ', 'o': 'ᵒ', 'p': 'ᵖ', 'r': 'ʳ', 's': 'ˢ',
    't': 'ᵗ', 'u': 'ᵘ', 'v': 'ᵛ', 'w': 'ʷ', 'x': 'ˣ', 'y': 'ʸ', 'z': 'ᶻ',
  };
  const sub = {
    '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
    '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
    'a': 'ₐ', 'e': 'ₑ', 'h': 'ₕ', 'i': 'ᵢ', 'j': 'ⱼ', 'k': 'ₖ', 'l': 'ₗ', 'm': 'ₘ',
    'n': 'ₙ', 'o': 'ₒ', 'p': 'ₚ', 'r': 'ᵣ', 's': 'ₛ', 't': 'ₜ', 'u': 'ᵤ', 'v': 'ᵥ', 'x': 'ₓ',
  };
  const map = isSup ? sup : sub;
  let out = '';
  for (const ch of s) {
    const v = map[ch];
    if (v === undefined) return s;
    out += v;
  }
  return out;
}

async function extractPages(withOcr) {
  const total = state.pdfDoc.numPages;
  const pagesBlocks = new Array(total);
  const ocrPages = [];
  // 云端 OCR（GLM / 大模型）对超大图片敏感，需压缩；本地 OCR 保持原样。
  const cfg = await invoke('get_config');
  const cloud = cfg.ocr.mode === 'glm' || cfg.ocr.mode === 'llm';

  for (let i = 0; i < total; i++) {
    const page = await state.pdfDoc.getPage(i + 1);
    const tc = await page.getTextContent();
    const hasText = (tc.items || []).some((it) => 'str' in it && it.str.trim());
    // 云端引擎：文字版 PDF 也整页转图片走 GLM / 大模型识别——文本层拿不到真实
    // 字体名，公式只是数学字体碎片、无法可靠聚类；GLM 版面解析对公式/版面更可靠。
    if (hasText && !cloud) {
      pagesBlocks[i] = layoutAnalysis(tc);
    } else {
      pagesBlocks[i] = [];
      if (withOcr || cloud) ocrPages.push(i);
    }
    // 每处理几页让出主线程，避免大文档提取时界面完全卡死（低配机尤其明显）。
    if ((i & 3) === 3) await new Promise((r) => setTimeout(r, 0));
  }

  if (ocrPages.length) {
    let done = 0;
    setStatus(`正在识别页面… 0 / ${ocrPages.length}`);
    const ocrLimit = perfMode ? 2 : 4;
    const results = await mapWithConcurrency(ocrPages, ocrLimit, async (pageIdx) => {
      const page = await state.pdfDoc.getPage(pageIdx + 1);
      const scale = ocrScale(page); // 本地 OCR 包围盒换算用（cloud 时无包围盒，不依赖它）
      const { dataUrl: png } = await pageToOcrImage(page, cloud);
      const result = await invoke('ocr_image', { request: { png_data_url: png } });
      done++;
      setStatus(`正在识别页面… ${done} / ${ocrPages.length}`);
      if (result && result.lines && result.lines.length) {
        return ocrLinesToBlocks(result.lines, scale);
      }
      // 大模型 / GLM OCR 返回 Markdown（含 # 标题、| 表格、$$…$$ 公式、行内 $…$）：
      // 解析成结构化块，避免 #、HTML 标签、竖线等原样落进文档。
      return result && result.text && result.text.trim()
        ? parseMarkdownBlocks(result.text)
        : [];
    });
    ocrPages.forEach((pageIdx, k) => { pagesBlocks[pageIdx] = results[k]; });
  }
  return pagesBlocks;
}

// 提取整篇文档为扁平的块列表（顺序即页序）。
async function extractDocument(withOcr) {
  const pagesBlocks = await extractPages(withOcr);
  const blocks = [];
  for (let i = 0; i < pagesBlocks.length; i++) blocks.push(...(pagesBlocks[i] || []));
  return blocks;
}

// 云端版面解析：逐页把渲染图发给视觉大模型，返回扁平的导出项列表。
// 每项是正文 {level,text,...}、表格 {table} 或图片 {image} 之一（顺序即页序；
// 单页内按「正文 → 表格 → 图片(带图题)」排列）。
async function extractDocumentCloud() {
  const total = state.pdfDoc.numPages;
  let done = 0;
  setStatus(`云端解析页面… 0 / ${total}`);

  const results = await mapWithConcurrency(
    Array.from({ length: total }, (_, i) => i),
    2,
    async (pageIdx) => {
      const page = await state.pdfDoc.getPage(pageIdx + 1);
      // 同一 canvas 既用于发送（压缩后），也用于按归一化 bbox 裁剪插图，保证坐标一致。
      const { canvas, dataUrl: png } = await pageToOcrImage(page, true);
      const extracted = await invoke('extract_page', { request: { png_data_url: png } });
      done++;
      setStatus(`云端解析页面… ${done} / ${total}`);

      let pendingLevel = 0;
      for (const t of extracted.paragraphs || []) {
        const text = (t || '').trim();
        if (!text) continue;
        // 大模型偶发用 Markdown 标题（## …）标记小节，剥掉 # 并转成大纲级别；
        // 顺带清理加粗 / 斜体 / 上下标 HTML，行内 $…$ 公式原样保留。
        // 标题标记独占一项（`##` 与标题拆成两项）时，把级别记下套到下一项。
        const markerOnly = /^(#{1,6})\s*$/.exec(text);
        if (markerOnly) {
          pendingLevel = Math.min(markerOnly[1].length, 3);
          continue;
        }
        const h = parseMdHeading(text);
        if (!h && /#/.test(text)) {
          // 诊断：记录未被识别成标题、但仍含 # 的原始段落，便于定位 ## 泄漏的确切格式。
          logDiag('[cloud-hash-leak] ' + JSON.stringify(text));
        }
        const level = h ? h.level : pendingLevel;
        pendingLevel = 0;
        const cleaned = stripInlineMd(h ? h.text : text);
        if (cleaned) {
          pageItems.push({ level, text: cleaned, size: 0, bold: false, italic: false, center: false, indent: 0 });
        }
      }
      for (const tbl of extracted.tables || []) {
        const rows = (tbl.rows || []).map((r) => (r || []).map((c) => c || ''));
        if (rows.length) {
          pageItems.push({ level: 0, text: '', size: 0, bold: false, italic: false, center: false, indent: 0, table: rows });
        }
      }
      for (const fig of extracted.figures || []) {
        if (Array.isArray(fig.bbox) && fig.bbox.length >= 4) {
          const figPng = cropFigure(canvas, fig.bbox);
          pageItems.push({ level: 0, text: '', size: 0, bold: false, italic: false, center: true, indent: 0, image: { png_data_url: figPng } });
        }
        const caption = (fig.caption || '').trim();
        if (caption) {
          pageItems.push({ level: 0, text: caption, size: 0, bold: false, italic: false, center: true, indent: 0 });
        }
      }
      return pageItems;
    },
  );

  const items = [];
  for (const pageItems of results) items.push(...(pageItems || []));
  return items;
}

// 把云端导出项拍平成纯文本（表格按行用制表符连接、图片用占位符），供 .txt 导出。
function cloudItemsToText(items) {
  const lines = [];
  for (const it of items) {
    if (it.table) {
      for (const row of it.table) lines.push(row.join('\t'));
      lines.push('');
    } else if (it.image) {
      lines.push('[图片]');
    } else if (it.text && it.text.trim()) {
      lines.push(it.text.trim());
    }
  }
  return lines.join('\n').trim();
}

// GLM 的 vertical_text 块常是「一段多列」的大块（如 5 列合成一个 bbox）。用图像投影识别出的
// 真实单列几何切分这些大块：高亮落到单列，侧栏也按列展示（文字按各列纵向重叠长度比例分配）。
function refineGlmColumns(glmCols, visualCols) {
  if (!visualCols || visualCols.length < 2) return glmCols;
  const out = [];
  for (const c of glmCols) {
    const parts = [];
    for (const v of visualCols) {
      const ox = Math.min(c.x1, v.x1) - Math.max(c.x0, v.x0);
      if (ox <= 0) continue;
      const vw = Math.max(1, v.x1 - v.x0);
      if (ox < vw * 0.45 && ox < (c.x1 - c.x0) * 0.2) continue;
      const iy0 = Math.max(c.y0, v.y0), iy1 = Math.min(c.y1, v.y1);
      const overlapY = iy1 - iy0;
      if (overlapY <= 0 || overlapY < (v.y1 - v.y0) * 0.12) continue;
      parts.push({
        x0: Math.max(c.x0, v.x0),
        x1: Math.min(c.x1, v.x1),
        y0: iy0,
        y1: iy1,
        weight: overlapY,
      });
    }
    if (parts.length < 2) { out.push(c); continue; }
    parts.sort((a, b) => b.x0 - a.x0); // 竖排从右往左
    const chars = Array.from(c.text || '');
    const totalW = parts.reduce((s, p) => s + p.weight, 0) || parts.length;
    let pos = 0;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const take = i === parts.length - 1
        ? chars.length - pos
        : Math.max(0, Math.round(chars.length * (p.weight / totalW)));
      const text = chars.slice(pos, pos + take).join('').trim();
      pos += take;
      if (text) out.push({ x0: p.x0, x1: p.x1, y0: p.y0, y1: p.y1, text });
    }
  }
  const refined = out.filter((c) => c.text);
  return refined.length >= 2 ? refined.sort((a, b) => b.x0 - a.x0) : glmCols;
}

// 提取「当前页」文字；本地引擎下扫描页（无文本层）按 withOcr 决定是否 OCR；
// 云端引擎（GLM / 大模型）下所有页——包括文字版 PDF——都整页转图片识别，
// 因为文本层的公式只是数学字体碎片、字体名不可得，GLM 版面解析更可靠。
async function extractCurrentPage(withOcr, pageNo) {
  const page = await state.pdfDoc.getPage(pageNo || state.pageNum);
  const tc = await page.getTextContent();
  const hasText = (tc.items || []).some((it) => 'str' in it && it.str.trim());
  const cfg = await invoke('get_config');
  const cloud = cfg.ocr.mode === 'glm' || cfg.ocr.mode === 'llm';
  if (hasText && !cloud) {
    const blocks = layoutAnalysis(tc);
    // 竖排页：额外按列聚簇，保留列几何供「识别文字栏」悬停高亮对应栏。
    if (state.rtl) {
      const columns = detectVerticalColumns(extractTextItems(tc.items || []));
      if (columns.length >= 2) return { blocks, columns };
    }
    return blocks;
  }
  if (!withOcr && !cloud) return [];

  // 扫描页走云端 OCR 时，缺 Key 直接弹窗（否则会落到后端报错、只显示状态栏一行字）。
  if (cloud && !(await ensureExportKey('native'))) return [];
  const { dataUrl: png, scale } = await pageToOcrImage(page, cloud);
  const result = await invoke('ocr_image', { request: { png_data_url: png } });
  logDiag(`[extract] ocr result: text=${result && result.text ? result.text.length : '-'} cols=${result && result.columns ? result.columns.length : '-'} lines=${result && result.lines ? result.lines.length : '-'} scale=${scale.toFixed(3)}`);
  // GLM-OCR 竖排列（带包围盒）→ 按列展示 + 悬停高亮对应栏。
  if (result && result.columns && result.columns.length >= 2) {
    const blocks = result.text && result.text.trim() ? parseMarkdownBlocks(result.text) : [];
    const vp1 = page.getViewport({ scale: 1 });
    const columns = result.columns
      .map((c) => {
        // GLM-OCR 的 bbox_2d 是相对发送图片的像素坐标（实测 893×1459 图上 y 可达 1348），
        // 用渲染倍率 scale 换算回页面 pt，再留少量视觉余量。
        const padX = Math.max(1, c.w * 0.02);
        const padY = Math.max(3, c.w * 0.18, c.h * 0.015);
        const px0 = Math.max(0, c.x - padX);
        const px1 = Math.min(vp1.width * scale, c.x + c.w + padX);
        const pyTop = Math.max(0, c.y - padY);
        const pyBot = Math.min(vp1.height * scale, c.y + c.h + padY);
        return {
          // 像素坐标（左上原点、y 向下）→ PDF 用户坐标（pt、y 向上）
          x0: px0 / scale,
          x1: px1 / scale,
          y1: vp1.height - pyTop / scale,
          y0: vp1.height - pyBot / scale,
          text: (c.text || '').trim(),
        };
      })
      .filter((c) => c.text)
      .sort((a, b) => b.x0 - a.x0); // 竖排从右往左阅读
    if (columns.length >= 2) {
      // 用图像投影切出的真实单列几何细化 GLM 的大块包围盒，保证悬停高亮精确到单列。
      let visualCols = null;
      try { visualCols = await getPageColumns(pageNo); } catch { visualCols = null; }
      return { blocks, columns: refineGlmColumns(columns, visualCols) };
    }
  }
  // 本地 OCR 返回逐行包围盒 → 还原排版；大模型 / GLM OCR 返回 Markdown 文本。
  if (result && result.lines && result.lines.length) {
    return ocrLinesToBlocks(result.lines, scale);
  }
  return result && result.text && result.text.trim()
    ? parseMarkdownBlocks(result.text)
    : [];
}

// 把提取结果写回状态并渲染到侧栏（原文/提取文本面板），返回 { text, columns, pageNo }。
function applyExtractResult(pageNo, result) {
  const columns = result && result.columns ? result.columns : [];
  const blocks = result && result.columns ? result.blocks : result;
  const blockText = (blocks || []).map((b) => b.text).join('\n').trim();
  const columnText = columns.map((c) => c.text).join('\n').trim();
  state.extractedText = blockText || columnText;
  state.extractedPage = pageNo;
  state.extractedColumns = columns.map((c) => ({ ...c, page: pageNo }));
  logDiag(`[extract] render: cols=${columns.length} textLen=${state.extractedText.length}`);
  if (columns.length) {
    renderExtractedColumns(state.extractedColumns);
  } else {
    $('text-content').innerHTML =
      state.extractedText ? renderMarkdown(state.extractedText) : '（当前页未识别到文字）';
    $('text-content').classList.toggle('markdown', !!state.extractedText);
  }
  $('text-content').classList.remove('muted');
  return { text: state.extractedText, columns, pageNo };
}

// 提取指定页（OCR/文本层）并渲染到侧栏；供「提取文字」按钮与「翻译」自动提取共用。
async function extractPageToState(pageNo) {
  const result = await extractCurrentPage(true, pageNo);
  return applyExtractResult(pageNo, result);
}

async function extractText() {
  if (!state.pdfDoc) return;
  // 首次用本地引擎提取文字时，弹一次提示：可改用 API 提高精度、更好识别竖排古籍。
  try {
    const cfg = await invoke('get_config');
    const mode = (cfg.ocr && cfg.ocr.mode) ? cfg.ocr.mode : 'local';
    if (mode === 'local' && !localStorage.getItem(LOCAL_OCR_HINT_KEY)) {
      try { localStorage.setItem(LOCAL_OCR_HINT_KEY, '1'); } catch { /* 忽略 */ }
      showLocalOcrHint();
    }
  } catch { /* 读配置失败忽略提示 */ }
  showSidebar();
  const pageNo = viewportCenterPage();
  setStatus(`正在提取第 ${pageNo} 页文字…`);
  try {
    const extracted = await extractPageToState(pageNo);
    setStatus(extracted.text ? `已提取第 ${pageNo} 页文字` : '当前页未识别到文字');
  } catch (err) {
    logDiag('[extract] ERROR ' + (err && err.message ? err.message : String(err)));
    setStatus('提取失败：' + err);
  }
}

// 把竖排列渲染进「识别文字栏」：每列一个块（从右往左），悬停时在 PDF 上高亮对应列。
function renderExtractedColumns(columns) {
  const el = $('text-content');
  el.classList.remove('markdown');
  el.innerHTML = columns.map((c) => (
    `<div class="extract-col" data-page="${c.page}" data-x0="${c.x0}" data-x1="${c.x1}" data-y0="${c.y0}" data-y1="${c.y1}" title="点击定位到 PDF 对应列">` +
    `<span class="extract-col-text">${escapeHtml(c.text)}</span></div>`
  )).join('');
}

// 悬停高亮当前高亮层（单例），避免每次移动都新建 DOM。
let colHighlightEl = null;
let colHighlightKey = null;

function clearColHighlight() {
  if (colHighlightEl) {
    try { colHighlightEl.remove(); } catch { /* 已随页面重建移除 */ }
    colHighlightEl = null;
  }
  colHighlightKey = null;
}

// 创建统一的高亮层：PDF 坐标 → CSS 像素，外扩 2px（避免边框压住首尾字形）并限制在页面内。
function createHighlightLayer(className, pageNo, x0, x1, y0, y1) {
  const wrap = state.pageEls && state.pageEls[pageNo - 1];
  const vp1 = state.vp1Cache && state.vp1Cache[pageNo - 1];
  if (!wrap || !vp1) return null;
  const scale = currentScale();
  if (!(scale > 0)) return null;
  const cx0 = Math.max(0, Math.min(vp1.width, x0));
  const cx1 = Math.max(0, Math.min(vp1.width, x1));
  const cy0 = Math.max(0, Math.min(vp1.height, y0));
  const cy1 = Math.max(0, Math.min(vp1.height, y1));
  if (!(cx1 > cx0 && cy1 > cy0)) return null;
  const pageW = vp1.width * scale, pageH = vp1.height * scale;
  // 顶部多留一点距离避免边框贴字；底部多延伸一点覆盖字形下沉部分；左右留白收窄。
  const padX = 1, padTop = 4, padBottom = 6;
  const left = Math.max(0, cx0 * scale - padX);
  const right = Math.min(pageW, cx1 * scale + padX);
  const top = Math.max(0, (vp1.height - cy1) * scale - padTop);
  const bottom = Math.min(pageH, (vp1.height - cy0) * scale + padBottom);
  if (right - left <= 0 || bottom - top <= 0) return null;
  const div = document.createElement('div');
  div.className = className;
  div.style.left = left + 'px';
  div.style.top = top + 'px';
  div.style.width = (right - left) + 'px';
  div.style.height = (bottom - top) + 'px';
  wrap.appendChild(div);
  return div;
}

// 在指定页（1-based）上高亮一列（几何为 PDF 用户坐标，y 向上）。
// 注意：不重置 colHighlightKey——同列内移动时由调用方用 key 去重，避免反复重建闪烁。
function showColHighlight(pageNo, x0, x1, y0, y1) {
  if (colHighlightEl) { try { colHighlightEl.remove(); } catch { /* 已随页面重建移除 */ } colHighlightEl = null; }
  colHighlightEl = createHighlightLayer('col-highlight', pageNo, x0, x1, y0, y1);
}

// ===== 竖排列导航：↓/↑ 或点击在列间移动，始终高亮当前列，读竖排古籍不串行 =====
let colCurrentEl = null;
let colCurrentPage = 0;
let colNavBusy = false;
let colScrollAnim = null;
let cursorAutoDetectToken = 0;

function clearColCurrent() {
  if (colCurrentEl) { try { colCurrentEl.remove(); } catch { /* 已随页面重建移除 */ } colCurrentEl = null; }
  colCurrentPage = 0;
}

// 在指定页（1-based）的列上绘制常亮高亮（几何为 PDF 用户坐标，y 向上）。
function showColCurrent(pageNo, col) {
  clearColCurrent();
  if (!state.highlightOn) return;
  colCurrentEl = createHighlightLayer('col-current', pageNo, col.x0, col.x1, col.y0, col.y1);
  if (colCurrentEl) colCurrentPage = pageNo;
}

// 页面重建/缩放后按当前光标重新定位常亮高亮（旧元素已随重建销毁）。
function refreshColCurrent() {
  if (!state.colCursor) return;
  const cols = state.colsByPage ? state.colsByPage.get(state.colCursor.page) : null;
  if (cols && cols.length) showColCurrent(state.colCursor.page, cols[state.colCursor.index]);
}

// 平滑滚动 viewer 到指定 scrollLeft/scrollTop（rAF 缓动，帧率无关）。
function animateViewerScroll(targetLeft, targetTop) {
  const viewer = $('viewer');
  cancelRtlScroll();
  if (colScrollAnim) cancelAnimationFrame(colScrollAnim);
  const l0 = viewer.scrollLeft, t0 = viewer.scrollTop;
  const tStart = performance.now();
  const DUR = 240;
  const ease = (k) => 1 - Math.pow(1 - k, 3); // easeOutCubic
  function step(now) {
    const k = Math.min(1, (now - tStart) / DUR);
    const e = ease(k);
    viewer.scrollLeft = l0 + (targetLeft - l0) * e;
    viewer.scrollTop = t0 + (targetTop - t0) * e;
    if (k < 1) colScrollAnim = requestAnimationFrame(step);
    else colScrollAnim = null;
  }
  colScrollAnim = requestAnimationFrame(step);
}

// 把某列平滑滚动到视野（横向居中、纵向顶对齐留白）。
function colScrollTo(pageNo, col) {
  const viewer = $('viewer');
  const wrap = state.pageEls && state.pageEls[pageNo - 1];
  const vp1 = state.vp1Cache && state.vp1Cache[pageNo - 1];
  if (!wrap || !vp1) return;
  const scale = currentScale();
  const vrect = viewer.getBoundingClientRect();
  const prect = wrap.getBoundingClientRect();
  const colCenterX = prect.left + ((col.x0 + col.x1) / 2) * scale;
  const colTop = prect.top + (vp1.height - col.y1) * scale;
  // 整页在横向已经完全可见（如适应高度的双页合拍刻本）时不要再横向滚动去居中单列，
  // 否则会把前一页移进视口右侧，导致页码被读成上一页、自动高亮也跟着跳页。
  const pageFitsX = prect.left >= vrect.left - 1 && prect.right <= vrect.right + 1;
  const targetLeft = pageFitsX
    ? viewer.scrollLeft
    : Math.max(0, Math.min(viewer.scrollWidth - viewer.clientWidth,
        viewer.scrollLeft + (colCenterX - (vrect.left + vrect.width / 2))));
  const targetTop = Math.max(0, Math.min(viewer.scrollHeight - viewer.clientHeight,
    viewer.scrollTop + (colTop - vrect.top - 24)));
  animateViewerScroll(targetLeft, targetTop);
}

// 设为某页第 index 列（0-based，右→左顺序），并高亮 + 滚动。
function colGoTo(pageNo, index) {
  const cols = state.colsByPage ? state.colsByPage.get(pageNo) : null;
  if (!cols || index < 0 || index >= cols.length) return false;
  state.colCursor = { page: pageNo, index };
  saveCursor('col', pageNo, index);
  showColCurrent(pageNo, cols[index]);
  colScrollTo(pageNo, cols[index]);
  return true;
}

// 取某页（1-based）竖排列（缓存）：优先文本层（精确带文字），否则图像识别列缝（仅位置）。
async function getPageColumns(pageNo) {
  if (!state.colsByPage) state.colsByPage = new Map();
  if (!state.colsByPage.has(pageNo)) {
    let cols = [];
    try {
      const page = await state.pdfDoc.getPage(pageNo);
      const vp1 = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const hasText = (tc.items || []).some((it) => 'str' in it && it.str.trim());
      if (hasText) {
        cols = detectVerticalColumns(bodyItems(extractTextItems(tc.items || []), vp1));
      }
      // 文本层分列不足或横向覆盖不够（可能漏列）时，回退到图像识别列缝。
      let cover = 0;
      if (cols.length >= 2) {
        const x0 = Math.min(...cols.map((c) => c.x0));
        const x1 = Math.max(...cols.map((c) => c.x1));
        cover = (x1 - x0) / vp1.width;
      }
      if (cols.length < 2 || cover < 0.6) cols = await detectColumnsFromImage(pageNo);
    } catch (e) {
      cols = [];
      logDiag('[cols] 列识别失败：' + (e && e.message ? e.message : String(e)));
    }
    state.colsByPage.set(pageNo, cols);
  }
  return state.colsByPage.get(pageNo);
}

// 对一维墨量数组做中值滤波（窗宽 2*win+1），压掉「界行」等孤立细线的尖峰，
// 让上下分栏（正文/校勘记）之间的空隙能可靠断开，而不是被一条横线把两栏粘成一栏。
function medianFilterY(rowInk, H, win) {
  const out = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    const arr = [];
    for (let k = -win; k <= win; k++) {
      const yy = y + k;
      if (yy >= 0 && yy < H) arr.push(rowInk[yy]);
    }
    arr.sort((a, b) => a - b);
    out[y] = arr[Math.floor(arr.length / 2)];
  }
  return out;
}

// 检测页面的水平文字带（如「正文」在上、「校勘记」在下），返回 [{ top, bottom }]（canvas 坐标，自上而下）。
// 单带页（整页一大块正文）返回单元素；无字页返回空数组。
function detectTextBands(rowInk, H) {
  if (H < 10) return [];
  const win = Math.max(4, Math.round(H * 0.03));
  const sm = medianFilterY(rowInk, H, win);
  const nonzero = [];
  for (let y = 0; y < H; y++) if (sm[y] > 0) nonzero.push(sm[y]);
  if (!nonzero.length) return [];
  nonzero.sort((a, b) => a - b);
  const med = nonzero[Math.floor(nonzero.length / 2)];
  const thresh = Math.max(2, med * 0.2);
  const bands = [];
  let start = -1;
  for (let y = 0; y <= H; y++) {
    const on = y < H && sm[y] >= thresh;
    if (on && start < 0) start = y;
    if (!on && start >= 0) { bands.push([start, y]); start = -1; }
  }
  // 合并间距极小的相邻带，去掉噪声碎带。
  const merged = [];
  for (const [a, b] of bands) {
    const last = merged[merged.length - 1];
    if (last && a - last[1] < Math.max(3, H * 0.02)) last[1] = b;
    else merged.push([a, b]);
  }
  return merged.filter(([a, b]) => b - a > H * 0.04).map(([a, b]) => ({ top: a, bottom: b }));
}

// 剔除页面最左/最右的竖排标题（书名/卷名，通常只有 2~4 个字）。
// 标题特征（满足其一即可）：
//   1) 位于列块最左/最右、明显短于正文列；
//   2) 弱墨：书名/卷名只印寥寥数字，整列墨量密度（墨量/列高）远低于正文，
//      即使它上下跨度大（版心把书名印在上、页码印在下）也照样剔除。
// 正文块内部的短列（段末列）与夹注列墨量密度正常，不会被误剔。
function stripEdgeTitles(cols) {
  if (cols.length < 3) return cols;
  cols.sort((a, b) => a.x0 - b.x0);
  const heights = cols.map((c) => c.y1 - c.y0);
  const medH = median(heights);
  if (medH <= 0) return cols;
  const densities = cols.map((c) => (c.ink || 0) / (c.y1 - c.y0 || 1));
  const medDensity = median(densities);
  const gapArr = [];
  for (let i = 0; i < cols.length - 1; i++) gapArr.push(cols[i + 1].x0 - cols[i].x1);
  const medGap = median(gapArr);
  const bigGap = medGap * 3 + 2;
  // 标题列判定：被大缝隔开的短列、极短列、或弱墨列（墨量密度不足中位数 3 成）。
  const isTitle = (h, gap, d) =>
    (h < medH * 0.6 && gap > bigGap) || h < medH * 0.3 ||
    (medDensity > 0 && d < medDensity * 0.3);
  const drop = new Set();
  for (let i = 0; i < cols.length - 1; i++) {
    if (isTitle(heights[i], gapArr[i], densities[i])) drop.add(i);
    else break;
  }
  for (let j = cols.length - 1; j > 0; j--) {
    if (isTitle(heights[j], gapArr[j - 1], densities[j])) drop.add(j);
    else break;
  }
  if (!drop.size) return cols;
  const kept = cols.filter((_, k) => !drop.has(k));
  return kept.length >= 1 ? kept : cols;
}

// 在某个水平带内做 x 轴墨量投影，切出竖排列。
// 用「峰谷」切分：找列心峰，峰间谷深相对较高峰 < 0.4 即判为列缝（比全局阈值稳，窄缝也能分开）。
// 返回 [{ x0, x1, y0, y1 }]（canvas 坐标，y 自上而下，自右向左排序），y0/y1 为每列自身的墨迹范围。
function columnsInBand(lum, W, top, bottom) {
  const H = Math.round(lum.length / W);
  const colInk = new Float32Array(W);
  for (let y = top; y < bottom; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) colInk[x] += lum[row + x];
  }
  // 页框/界行等贯穿整带的竖线会在 x 投影中形成 80% 以上饱和列，先清零，
  // 否则带边框的刻本（如《左传》）会把边界线与相邻文字列粘在一起。
  const ruleH = (bottom - top) * 0.8;
  for (let x = 0; x < W; x++) if (colInk[x] >= ruleH) colInk[x] = 0;
  const win = 3, sm = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    let s = 0, c = 0;
    for (let k = -win; k <= win; k++) { const xx = x + k; if (xx >= 0 && xx < W) { s += colInk[xx]; c++; } }
    sm[x] = s / c;
  }
  const maxSm = Math.max(...sm);
  if (maxSm <= 0) return [];

  // 1. 峰（列心）：局部极大值，且高于最小峰高。
  // 0.05：让正文旁的小字/夹注列（弱墨，但仍是正文内容）也能被检出为峰，
  // 否则峰高低于 0.08*maxSm 时被当噪声滤掉，与相邻正文列粘成一列（「5、6 列合并」）。
  const peakMin = Math.max(3, maxSm * 0.05);
  const peaks = [];
  for (let x = 1; x < W - 1; x++) {
    if (sm[x] >= sm[x - 1] && sm[x] >= sm[x + 1] && sm[x] >= peakMin) peaks.push(x);
  }
  if (peaks.length < 2) return [];

  // 2. 列缝：相邻峰之间取谷，谷深 < 较高峰 * 0.4 才切分。
  //    用较高峰做基准（而非较低峰）：书名/卷名等弱墨列与正文相邻时，若按弱峰算，
  //    阈值会低到连深谷都切不开，导致标题列与正文列粘成一列（「前两列合并」）。
  const gaps = [];
  for (let i = 0; i < peaks.length - 1; i++) {
    const a = peaks[i], b = peaks[i + 1];
    let vmin = sm[a], vx = a;
    for (let x = a; x <= b; x++) if (sm[x] < vmin) { vmin = sm[x]; vx = x; }
    const lo = Math.max(sm[a], sm[b]);
    if (vmin < lo * 0.4) gaps.push(vx);
  }
  if (!gaps.length) return [];

  // 3. 按列缝切成列，取每列紧贴字形的 x 墨迹范围（去掉列缝两侧空白、界行竖线等噪声）。
  const edges = [-1, ...gaps, W];
  let cols = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const a = edges[i] + 1, b = edges[i + 1] - 1;
    if (b - a < 3) continue;
    let x0 = a;
    while (x0 <= b && sm[x0] < 2) x0++;
    let x1 = b;
    while (x1 >= a && sm[x1] < 2) x1--;
    if (x0 > x1) continue;
    cols.push({ x0, x1 });
  }
  if (cols.length < 2) return [];

  // 4. 每列纵向墨迹范围：高亮精确覆盖每列自身内容，而不是整带统一高度。
  //    同时累计整列墨量（供 stripEdgeTitles 识别弱墨标题列）。
  for (const c of cols) {
    let y0 = -1, y1 = -1;
    let totalInk = 0;
    let lastInkY = -1, maxGap = 0;
    for (let y = top; y < bottom; y++) {
      const row = y * W;
      let ink = 0;
      for (let x = c.x0; x <= c.x1; x++) ink += lum[row + x];
      if (ink > 0) {
        if (y0 < 0) y0 = y;
        if (lastInkY >= 0 && y - lastInkY - 1 > maxGap) maxGap = y - lastInkY - 1;
        lastInkY = y;
        y1 = y;
        totalInk += ink;
      }
    }
    // 记录内部最大空白占比：书名/页码等位于同一列但中间大段空白的边缘栏，不应算作正文列。
    const rawH = y1 > y0 ? (y1 - y0) : 1;
    c.internalGapRatio = maxGap / rawH;
    const padPx = Math.max(2, Math.round((c.x1 - c.x0) * 0.35));
    c.y0 = Math.max(0, (y0 >= 0 ? y0 : top) - padPx);
    c.y1 = Math.min(H, (y1 >= 0 ? y1 : bottom) + padPx);
    c.ink = totalInk;
  }

  // 5. 跳过页面最左/最右的标题列。
  cols = stripEdgeTitles(cols);

  return cols.sort((a, b) => b.x0 - a.x0);
}

// 图像识别竖排列：低清渲染后先按水平文字带把「正文/校勘记」等上下分栏拆开，再在每栏内按
// 「x 轴墨量投影」切出每一列（自动滤掉界行竖线/横条噪声）。这样上下两栏在 x 上即使有错位，
// 也不会把相邻两列粘成一条「双栏」。仅给几何位置（x0,x1,y0,y1，PDF 用户坐标 y 向上），不给文字。
async function detectColumnsFromImage(pageNo) {
  const page = await state.pdfDoc.getPage(pageNo);
  const vp1 = page.getViewport({ scale: 1 });
  // 单页竖排版用 640px（紧排古籍如《太平御览》列宽很窄，440px 容易粘连）；
  // 双页合拍的刻本（宽高比 > 1.05，如《左传》）整页缩放会再减半，因此放大到 ~860px。
  const targetW = vp1.width > vp1.height * 1.05 ? 860 : 640;
  const scale = targetW / vp1.width;
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(vp.width));
  canvas.height = Math.max(1, Math.round(vp.height));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;

  const W = canvas.width, H = canvas.height, N = W * H;
  const d = ctx.getImageData(0, 0, W, H).data;
  // 固定亮度阈值在泛黄/偏暗的扫描本（如《左传》）上会把整页纸底都判成墨迹；
  // 先用 Otsu 自适应阈值，再把灰度图就地转成 0/1 墨迹图复用。
  const lum = new Uint8Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    lum[i] = (d[p] * 299 + d[p + 1] * 587 + d[p + 2] * 114) / 1000 | 0;
  }
  const th = otsuThreshold(lum);
  const rowInk = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const i = row + x;
      const ink = lum[i] < th ? 1 : 0;
      lum[i] = ink;
      rowInk[y] += ink;
    }
  }

  // 上下分栏（正文/校勘记），并把每带夹到内容区（排除最外侧少量页眉页脚）。
  const crop = Math.round(H * 0.04);
  let bands = detectTextBands(rowInk, H);
  if (!bands.length) return [];
  if (bands.length === 1) {
    bands = [{ top: Math.max(bands[0].top, crop), bottom: Math.min(bands[0].bottom, H - crop) }];
  } else {
    bands = bands
      .map((b) => ({ top: Math.max(b.top, crop), bottom: Math.min(b.bottom, H - crop) }))
      .filter((b) => b.bottom - b.top > H * 0.04);
  }
  if (!bands.length) return [];

  // 带自上而下、带内列自右向左 = 竖排阅读顺序（先读完正文，再读校勘记）。
  const cols = [];
  for (const band of bands) {
    const bandCols = columnsInBand(lum, W, band.top, band.bottom);
    for (const c of bandCols) {
      const x0 = c.x0 / scale;
      const x1 = c.x1 / scale;
      const y1 = vp1.height - c.y0 / scale;
      const y0 = vp1.height - c.y1 / scale;
      const wPt = x1 - x0, hPt = y1 - y0;
      // 过滤插图/装饰线产生的巨型伪列，以及过窄/过短的碎列。
      if (wPt < vp1.width * 0.012 || wPt > vp1.width * 0.12) continue;
      if (hPt < vp1.height * 0.2) continue;
      // 扫描黑边/书脊阴影常被投影误判成最左/最右的「伪列」：过滤中心紧贴页面边缘的窄列。
      const centerX = (x0 + x1) / 2;
      if (centerX < vp1.width * 0.03 || centerX > vp1.width * 0.97) continue;
      // 书名/页码同列但中间大段空白（内部空白占比过高）→ 不是正文列。
      if ((c.internalGapRatio || 0) > 0.22) continue;
      cols.push({ x0, x1, y0, y1 });
    }
  }
  // 至少识别出 2 列才当作可导航的竖排正文；插图页等识别不到正文列，返回空。
  return cols.length >= 2 ? cols : [];
}

// 按阅读顺序移动到下一列（delta=+1）或上一列（delta=-1），跨页自动接续、跳过无列页。
async function colNavigate(delta) {
  if (!state.pdfDoc || !state.rtl || colNavBusy) return;
  colNavBusy = true;
  try {
    const n = state.pdfDoc.numPages;
    let page = state.colCursor ? state.colCursor.page : (rtlCurrentPage() || 1);
    let index = state.colCursor ? state.colCursor.index : (delta > 0 ? -1 : 0);
    let seek = null; // null=按 index 递进；'first'/'last'=跳到某页首/末列（跨页）
    for (let guard = 0; guard <= n * 2; guard++) {
      if (page < 1 || page > n) break;
      const cols = await getPageColumns(page);
      if (cols && cols.length) {
        const target = seek === 'first' ? 0 : seek === 'last' ? cols.length - 1 : index + delta;
        if (target >= 0 && target < cols.length) { colGoTo(page, target); return; }
        if (target < 0) { seek = 'last'; page -= 1; }
        else { seek = 'first'; page += 1; }
      } else {
        page += delta > 0 ? 1 : -1;
        seek = delta > 0 ? 'first' : 'last';
      }
    }
  } finally {
    colNavBusy = false;
  }
}

// 打开竖排书 / 翻页后自动识别当前页列并高亮（不滚动，保持整页视图）。
// 若上次曾在此页高亮过某列，恢复到那一列（跨会话记忆高亮位置）。
async function colAutoDetect(pageNoOverride) {
  if (!state.rtl || !state.pdfDoc) return;
  const page = pageNoOverride || rtlCurrentPage() || 1;
  const token = ++cursorAutoDetectToken;
  const docRef = state.pdfDoc;
  if (colCurrentPage && colCurrentPage !== page) clearColCurrent();
  const cols = await getPageColumns(page);
  if (token !== cursorAutoDetectToken || state.pdfDoc !== docRef || !state.rtl) return;
  if (cols && cols.length) {
    const saved = readCursor('col');
    const useSaved = saved && saved.page === page;
    const index = useSaved ? Math.min(Math.max(0, saved.index), cols.length - 1) : 0;
    state.colCursor = { page, index };
    saveCursor('col', page, index);
    showColCurrent(page, cols[index]);
  } else if (state.colCursor && state.colCursor.page !== page) {
    state.colCursor = null;
    clearColCurrent();
  }
}

// 打开横排书 / 翻页后恢复上次高亮的行（跨会话记忆；文本层无法聚行时自然无高亮）。
async function lineAutoDetect(pageNoOverride) {
  if (state.rtl || !state.pdfDoc) return;
  const page = pageNoOverride || state.pageNum || 1;
  const token = ++cursorAutoDetectToken;
  const docRef = state.pdfDoc;
  if (lineCurrentPage && lineCurrentPage !== page) clearLineCurrent();
  const lines = await getPageLines(page);
  if (token !== cursorAutoDetectToken || state.pdfDoc !== docRef || state.rtl) return;
  if (lines && lines.length) {
    const saved = readCursor('line');
    const useSaved = saved && saved.page === page;
    const index = useSaved ? Math.min(Math.max(0, saved.index), lines.length - 1) : 0;
    state.lineCursor = { page, index };
    saveCursor('line', page, index);
    showLineCurrent(page, lines[index]);
  } else if (state.lineCursor && state.lineCursor.page !== page) {
    state.lineCursor = null;
    clearLineCurrent();
  }
}

// 滚动/翻页动画停止后，若当前页变化则自动识别并更新常亮列/行高亮（防抖，避免滚动中疯狂识别）。
let cursorSyncTimer = null;
function scheduleCursorSync() {
  if (cursorSyncTimer) clearTimeout(cursorSyncTimer);
  cursorSyncTimer = setTimeout(() => {
    cursorSyncTimer = null;
    if (!state.pdfDoc || !state.highlightOn) return;
    if (scrollActive || state.zooming) { scheduleCursorSync(); return; }
    if (state.rtl) {
      const page = rtlCurrentPage() || 1;
      if (!state.colCursor || state.colCursor.page !== page) colAutoDetect(page);
    } else {
      const page = state.pageNum || 1;
      if (!state.lineCursor || state.lineCursor.page !== page) lineAutoDetect(page);
    }
  }, 220);
}

// ===== 横排行导航：↓/↑ 逐行移动，高亮当前行并翻译该行 =====
let lineCurrentEl = null;
let lineCurrentPage = 0;
let lineNavBusy = false;
let lineTranslateTimer = null;
let lineNoKeyHint = false;

function clearLineCurrent() {
  if (lineCurrentEl) { try { lineCurrentEl.remove(); } catch { /* 已随页面重建移除 */ } lineCurrentEl = null; }
  lineCurrentPage = 0;
}

// 在指定页（1-based）上高亮一行（几何为 PDF 用户坐标，y 向上）。
function showLineCurrent(pageNo, line) {
  clearLineCurrent();
  if (!state.highlightOn) return;
  lineCurrentEl = createHighlightLayer('line-current', pageNo, line.x0, line.x1, line.y0, line.y1);
  if (lineCurrentEl) lineCurrentPage = pageNo;
}

// 页面重建/缩放后按当前光标重新定位当前行高亮。
function refreshLineCurrent() {
  if (!state.lineCursor) return;
  const lines = state.linesByPage ? state.linesByPage.get(state.lineCursor.page) : null;
  if (lines && lines.length) showLineCurrent(state.lineCursor.page, lines[state.lineCursor.index]);
}

// 把当前行滚到视野纵向中上部（横向不滚动）。
function lineScrollTo(pageNo, line) {
  const viewer = $('viewer');
  const wrap = state.pageEls && state.pageEls[pageNo - 1];
  const vp1 = state.vp1Cache && state.vp1Cache[pageNo - 1];
  if (!wrap || !vp1) return;
  const scale = currentScale();
  const vrect = viewer.getBoundingClientRect();
  const prect = wrap.getBoundingClientRect();
  const lineCenterY = prect.top + (vp1.height - (line.y0 + line.y1) / 2) * scale;
  const targetTop = Math.max(0, Math.min(viewer.scrollHeight - viewer.clientHeight,
    viewer.scrollTop + (lineCenterY - (vrect.top + vrect.height * 0.4))));
  animateViewerScroll(viewer.scrollLeft, targetTop);
}

function lineGoTo(pageNo, index) {
  const lines = state.linesByPage ? state.linesByPage.get(pageNo) : null;
  if (!lines || index < 0 || index >= lines.length) return false;
  state.lineCursor = { page: pageNo, index };
  saveCursor('line', pageNo, index);
  showLineCurrent(pageNo, lines[index]);
  lineScrollTo(pageNo, lines[index]);
  scheduleLineTranslate(lines[index].text);
  return true;
}

// 把横排页文本项按「行」聚簇（同一行 y 基本一致），排除页眉页脚。
// 双栏页在栏缝处拆开，只返回各栏内的行段；顺序为「通栏 → 左栏 → 右栏」，栏内自上而下。
// 每行 { x0, x1, y0, y1, text }，几何为 PDF 用户坐标（y 向上）。
function detectHorizontalLines(items, vp1) {
  const body = bodyItems(items, vp1);
  if (body.length < 2) return [];
  const split = detectColumnSplit(body);
  // 复用 buildLines：以基准字号的一半为行容差聚行，并在栏缝处把左右两栏拆开。
  const raw = buildLines(body, split ? split.center : null);

  let ordered;
  if (split) {
    const full = [], left = [], right = [];
    for (const l of raw) {
      if (l.x0 < split.center && l.x1 > split.center) full.push(l);        // 通栏（标题/摘要）
      else if ((l.x0 + l.x1) / 2 < split.center) left.push(l);
      else right.push(l);
    }
    const byY = (a, b) => b.y - a.y;
    full.sort(byY); left.sort(byY); right.sort(byY);
    ordered = full.concat(left, right); // 列优先阅读顺序
  } else {
    ordered = raw; // 单栏已自顶向下
  }

  return ordered.map((l) => {
    const size = l.size || 8;
    // buildLines 用空格连接英文词；去掉 CJK 字间的空格，中文阅读/翻译更自然。
    const text = l.text.replace(/([　-〿一-鿿＀-￯])\s+(?=[　-〿一-鿿＀-￯])/g, '$1');
    return {
      x0: l.x0, x1: l.x1,
      // 用字形包围盒，完整覆盖字顶与字底（首行/末行不再漏高亮）。
      y0: l.y0 != null ? l.y0 : l.y - size * 0.4,
      y1: l.y1 != null ? l.y1 : l.y + size * 1.0,
      text,
    };
  }).filter((l) => l.text);
}

// 取某页（1-based）横排行（缓存）：基于 PDF 文本层聚行。
async function getPageLines(pageNo) {
  if (!state.linesByPage) state.linesByPage = new Map();
  if (!state.linesByPage.has(pageNo)) {
    let lines = [];
    try {
      const page = await state.pdfDoc.getPage(pageNo);
      const vp1 = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      if ((tc.items || []).some((it) => 'str' in it && it.str.trim())) {
        lines = detectHorizontalLines(extractTextItems(tc.items || []), vp1);
      }
    } catch { lines = []; }
    state.linesByPage.set(pageNo, lines);
  }
  return state.linesByPage.get(pageNo);
}

// 按阅读顺序移动到下一行（delta=+1）或上一行（delta=-1），跨页接续、跳过无行页。
async function lineNavigate(delta) {
  if (!state.pdfDoc || state.rtl || lineNavBusy) return;
  lineNavBusy = true;
  try {
    const n = state.pdfDoc.numPages;
    let page = state.lineCursor ? state.lineCursor.page : (viewportCenterPage() || 1);
    let index = state.lineCursor ? state.lineCursor.index : (delta > 0 ? -1 : 0);
    let seek = null;
    for (let guard = 0; guard <= n * 2; guard++) {
      if (page < 1 || page > n) break;
      const lines = await getPageLines(page);
      if (lines && lines.length) {
        const target = seek === 'first' ? 0 : seek === 'last' ? lines.length - 1 : index + delta;
        if (target >= 0 && target < lines.length) { lineGoTo(page, target); return; }
        if (target < 0) { seek = 'last'; page -= 1; }
        else { seek = 'first'; page += 1; }
      } else {
        page += delta > 0 ? 1 : -1;
        seek = delta > 0 ? 'first' : 'last';
      }
    }
  } finally {
    lineNavBusy = false;
  }
}

// 翻译当前行（防抖后执行），结果写进翻译栏；无 Key 时提示一次、不打断阅读。
function scheduleLineTranslate(text) {
  clearTimeout(lineTranslateTimer);
  if (!text) return;
  lineTranslateTimer = setTimeout(() => translateLineText(text), 320);
}

async function translateLineText(text) {
  let cfg;
  try { cfg = await invoke('get_config'); } catch { cfg = null; }
  if (!cfg || !cfg.translate || !cfg.translate.api_key) {
    if (!lineNoKeyHint) { lineNoKeyHint = true; setStatus('未填写翻译 API Key，已跳过行翻译（设置里可填）'); }
    return;
  }
  showSidebar();
  $('translation').classList.add('markdown');
  $('translation').classList.add('muted');
  $('translation').innerHTML = '翻译中…';
  $('btn-copy').disabled = true;
  try {
    const result = await invoke('translate_stream', {
      request: { text, source_lang: 'auto', target_lang: cfg.translate.target_lang || '中文' },
    });
    const finalText = result.translated_text || '';
    $('translation').innerHTML = renderMarkdown(finalText);
    $('translation').classList.remove('muted');
    $('btn-copy').disabled = false;
    setStatus('已翻译当前行');
  } catch (err) {
    $('translation').classList.remove('muted');
    setStatus('翻译失败：' + err);
  }
}

// ---------- 页面提取（抽取指定页为独立 PDF） ----------

// 解析页码范围输入："1-3,5,7-9" → 去重、排序后的 1-based 页码数组；非法输入返回 null。
function parsePageRange(input, total) {
  const parts = String(input || '').split(/[,，;；\s]+/).filter(Boolean);
  if (!parts.length) return null;
  const set = new Set();
  for (const part of parts) {
    const m = /^(\d+)\s*[-–—~]\s*(\d+)$/.exec(part);
    if (m) {
      let a = Number(m[1]);
      let b = Number(m[2]);
      if (a > b) [a, b] = [b, a];
      for (let p = a; p <= b; p++) set.add(p);
    } else if (/^\d+$/.test(part)) {
      set.add(Number(part));
    } else {
      return null;
    }
  }
  const pages = [...set].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
  return pages.length ? pages : null;
}

function openExtractPages() {
  if (!state.pdfDoc) return;
  // 默认填当前页，方便「只抽当前这一页」。
  $('extract-pages-range').value = String(state.pageNum);
  $('extract-pages').showModal();
}

function closeExtractPages() {
  $('extract-pages').close();
}

async function exportPagesToPdf() {
  const total = state.pdfDoc.numPages;
  const raw = $('extract-pages-range').value.trim();
  // 留空按当前页处理。
  const pages = raw ? parsePageRange(raw, total) : [state.pageNum];
  if (!pages) {
    setStatus('页码范围格式无效，例如 1-3,5,7-9');
    return;
  }
  closeExtractPages();
  const label = pages.length === 1
    ? `第${pages[0]}页`
    : `第${pages[0]}-${pages[pages.length - 1]}页`;
  const name = (state.name || '文档').replace(/\.pdf$/i, '') + `（${label}）.pdf`;
  setStatus('正在提取页面…');
  try {
    const saved = await invoke('extract_pages', {
      path: state.path,
      pages,
      suggestedName: name,
    });
    setStatus(`已导出：${saved}`);
  } catch (err) {
    setStatus('提取失败：' + err);
  }
}

// 混合提取（文本层 + 扫描页 OCR）整篇文档并导出为 .txt。
// 当 OCR 方式为「大模型 / GLM」时走云端版面解析（去公式、去页眉页脚、表格还原）。
async function exportText() {
  if (!state.pdfDoc) return;
  if (!requirePro()) return;
  const btn = $('btn-export');
  btn.disabled = true;
  try {
    if (!(await ensureExportKey('native'))) return;
    const cfg = await invoke('get_config');
    let full;
    if (cfg.ocr.mode === 'llm') {
      try {
        const items = await extractDocumentCloud();
        full = cloudItemsToText(items);
      } catch (err) {
        setStatus(`云端解析失败（${err}），已回退本地提取`);
        const blocks = await extractDocument(true);
        full = blocks.map((b) => b.text).join('\n').trim();
      }
    } else {
      const blocks = await extractDocument(true);
      full = blocks.map((b) => b.text).join('\n').trim();
    }
    if (!full) { setStatus('未提取到任何文字'); return; }

    $('text-content').innerHTML = renderMarkdown(full);
    $('text-content').classList.add('markdown');
    $('text-content').classList.remove('muted');
    const name = (state.name || '文档').replace(/\.pdf$/i, '') + '.txt';
    const saved = await invoke('export_text', { request: { text: full, suggested_name: name } });
    setStatus(`已导出：${saved}`);
  } catch (err) {
    setStatus('导出失败：' + err);
  } finally {
    btn.disabled = false;
  }
}

// 用 pdfomml 把原始 PDF 直接转成「翻译版」.docx：正文翻译成目标语言，公式/插图保留，
// 公式格式与「导出 Word（原生）」一致（由设置里的公式格式决定）。
async function exportWordTranslatedNative(pages) {
  if (!state.pdfDoc) return;
  if (!requirePro()) return;
  const btn = $('btn-export-word-tr');
  btn.disabled = true;
  try {
    if (!(await ensureExportKey('translated'))) return;
    const base = (state.name || '文档').replace(/\.pdf$/i, '');
    const name = base + pageRangeSuffix(pages) + '（译文）.docx';
    setStatus('正在翻译并导出…');
    const saved = await invoke('export_word_translated_native', {
      path: state.path,
      suggestedName: name,
      pages: pages || null,
    });
    setStatus(`已导出：${saved}`);
  } catch (err) {
    setStatus('导出失败：' + err);
  } finally {
    btn.disabled = false;
    setTocProgress(0, 1); // 翻译结束（无论成败）收起目录里的进度条
  }
}

// 用 pdfomml 把原始 PDF 直接转成带 Word 原生可编辑公式（OMML）的 .docx。
// 把解析后的升序页码数组压回 pdfomml 的 `--pages` 紧凑格式（如 1-3,5,7-9）。
function compressPageRange(pages) {
  const out = [];
  let start = pages[0];
  let prev = pages[0];
  for (let i = 1; i <= pages.length; i++) {
    const cur = pages[i];
    if (cur === prev + 1) { prev = cur; continue; }
    out.push(start === prev ? String(start) : `${start}-${prev}`);
    start = prev = cur;
  }
  return out.join(',');
}

// 按导出页码范围生成文件名后缀：全部 → 无；单页 → 第X页；多页 → 紧凑范围 + 页（如 1-3页）。
function pageRangeSuffix(pages) {
  if (!pages) return '';
  const trimmed = String(pages).trim();
  if (!trimmed) return '';
  // 整串是纯数字（无连字符）即单页
  if (/^\d+$/.test(trimmed)) return '第' + trimmed + '页';
  return trimmed + '页';
}

// 整份 PDF 交给 pdfomml 处理，引擎在「设置 → OCR 模型」里选：
// 本地（公式留图）/ 大模型 VLM / GLM-OCR。`pages` 为 null 时导出全部。
async function exportWordNative(pages) {
  if (!state.pdfDoc) return;
  if (!requirePro()) return;
  const btn = $('btn-export-word');
  btn.disabled = true;
  try {
    if (!(await ensureExportKey('native'))) return;
    const base = (state.name || '文档').replace(/\.pdf$/i, '');
    const name = base + pageRangeSuffix(pages) + '.docx';
    setStatus('正在导出…');
    const saved = await invoke('export_word_native', {
      path: state.path,
      suggestedName: name,
      pages: pages || null,
    });
    setStatus(`已导出：${saved}`);
  } catch (err) {
    setStatus('导出失败：' + err);
  } finally {
    btn.disabled = false;
  }
}

// 导出 Word（原生 / 译文）前先让用户选页码范围（留空 = 全部）。
// mode：'native'（导出 Word）或 'translated'（导出译文），提交时据此分发。
async function openExportRange(mode) {
  if (!state.pdfDoc) return;
  if (!requirePro()) return;
  if (!(await ensureExportKey(mode))) return;
  state.exportRangeMode = mode;
  $('export-native-range').value = '';
  $('export-native-total').textContent = state.pdfDoc.numPages;
  $('export-native-range-dialog').showModal();
}

function closeExportNativeRange() {
  $('export-native-range-dialog').close();
}

function submitExportNativeRange() {
  const total = state.pdfDoc.numPages;
  const raw = $('export-native-range').value.trim();
  const run = state.exportRangeMode === 'translated' ? exportWordTranslatedNative : exportWordNative;
  if (!raw) {
    closeExportNativeRange();
    run(null);
    return;
  }
  const pages = parsePageRange(raw, total);
  if (!pages) {
    setStatus('页码范围格式无效，例如 1-3,5,7-9');
    return;
  }
  closeExportNativeRange();
  run(compressPageRange(pages));
}

function getSelectedText() {
  const sel = window.getSelection();
  return sel ? sel.toString().trim() : '';
}

// ---------- 目录（书签 / 标题导航） ----------

// 把 PDF 书签 dest 解析成 0-based 页码。
async function resolveDestPage(dest) {
  if (!dest) return null;
  try {
    let d = dest;
    if (typeof d === 'string') d = await state.pdfDoc.getDestination(d);
    if (Array.isArray(d) && d[0]) return await state.pdfDoc.getPageIndex(d[0]);
  } catch { /* 解析失败按无页码处理 */ }
  return null;
}

// 读取 PDF 内置书签目录（无书签时返回 null）。
async function getOutline() {
  try {
    const outline = await state.pdfDoc.getOutline();
    if (!outline || !outline.length) return null;
    const items = [];
    async function walk(nodes, depth) {
      for (const n of nodes) {
        items.push({
          title: (n.title || '').trim(),
          pageIdx: await resolveDestPage(n.dest),
          level: Math.min(depth, 3),
        });
        if (n.items && n.items.length) await walk(n.items, depth + 1);
      }
    }
    await walk(outline, 1);
    return items.length ? items : null;
  } catch {
    return null;
  }
}

// 无书签时：从字号启发式识别的标题生成目录（扫描页走 OCR，较慢）。
async function generateToc() {
  const btn = $('toc-generate');
  btn.disabled = true;
  setStatus('正在分析标题生成目录…');
  try {
    const pagesBlocks = await extractPages(true);
    const items = [];
    for (let i = 0; i < pagesBlocks.length; i++) {
      for (const b of pagesBlocks[i] || []) {
        if (b.level > 0 && b.text.trim()) {
          items.push({ title: b.text.trim(), pageIdx: i, level: b.level });
        }
      }
    }
    state.tocItems = items;
    renderToc(items);
    $('toc-generate').style.display = 'none';
    $('toc-hint').style.display = 'none';
    setStatus(items.length ? '目录已生成' : '未识别到标题');
  } catch (err) {
    setStatus('目录生成失败：' + err);
  } finally {
    btn.disabled = false;
  }
}

// 阿拉伯数字逐位转汉字：0→〇、1-9→一…九（不加十百等位数，如 567→五六七）。
const CN_DIGITS = ['〇', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
function toChineseDigits(str) {
  return String(str).replace(/\d/g, (d) => CN_DIGITS[Number(d)]);
}

// ===== 精简 Markdown 渲染 =====
// 支持：标题（章节）、粗体/斜体（标记）、行内代码/代码块、行内公式 $...$、块级公式 $$...$$/\[...\]、
// 无序/有序列表、引用、分隔线、链接。公式用 KaTeX 渲染。
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 用 KaTeX 渲染一段公式；KaTeX 未加载或渲染失败时回退为转义文本（斜体样式）。
function renderMath(tex, display) {
  if (window.katex) {
    try {
      return window.katex.renderToString(tex, { displayMode: display, throwOnError: false });
    } catch { /* 渲染失败回退 */ }
  }
  return (display ? '<div class="math-block">' : '<span class="math">') + escapeHtml(tex) + (display ? '</div>' : '</span>');
}

// 判断 LaTeX 是否只是「文献引用上标」：^1、^{1}、^[1]、^{[1,2]}、^[1-3] 等。
// OCR 常把正文里的引用上标（如 ¹ / [1]）误识别成公式。是则返回上标内容，否则 null。
function citationSuperscript(latex) {
  const t = latex.trim();
  const m = t.match(/^\^\s*\{?(\[?[0-9][0-9,\-–—\s]*\]?)\}?$/);
  if (!m) return null;
  return m[1].trim();
}

// 行内元素：先提取公式占位，转义其余文本，再按「代码 → 粗体 → 斜体 → 链接」替换，最后还原公式。
function renderInline(s) {
  const math = [];
  let t = String(s).replace(/\$([^$\n]+)\$/g, (m, tex) => {
    // 引用上标（^1 / ^{[1]} 等）恢复成 HTML 上标，而不是渲染成公式。
    const sup = citationSuperscript(tex);
    math.push(sup !== null ? `<sup>${escapeHtml(sup)}</sup>` : renderMath(tex, false));
    return '\u0000' + (math.length - 1) + '\u0000';
  });
  t = escapeHtml(t);
  t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  t = t.replace(/\u0000(\d+)\u0000/g, (m, i) => math[Number(i)]);
  return t;
}

function renderMarkdown(text) {
  if (!text) return '';
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  let out = '';
  let para = [];
  let inCode = false;
  let codeBuf = [];
  let listType = null;
  let inBlockMath = false;
  let mathBuf = [];

  const flushPara = () => {
    if (para.length) { out += '<p>' + para.map(renderInline).join('<br>') + '</p>'; para = []; }
  };
  const flushList = () => { if (listType) { out += '</' + listType + '>'; listType = null; } };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');

    if (/^\s*```/.test(line)) {
      flushPara(); flushList();
      if (inCode) {
        out += '<pre><code>' + escapeHtml(codeBuf.join('\n')) + '</code></pre>';
        codeBuf = []; inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) { codeBuf.push(raw); continue; }

    // 块级公式：$$ 单独一行 → 进入/退出多行公式模式
    if (/^\s*\$\$\s*$/.test(line)) {
      flushPara(); flushList();
      if (inBlockMath) {
        out += renderMath(mathBuf.join('\n'), true);
        mathBuf = []; inBlockMath = false;
      } else {
        inBlockMath = true;
        mathBuf = [];
      }
      continue;
    }

    // 正在多行公式中：累积内容
    if (inBlockMath) { mathBuf.push(line); continue; }

    if (!line.trim()) { flushPara(); flushList(); continue; }

    // 块级公式：单行 $$...$$ 或 \[...\]
    const bm = line.match(/^\s*\$\$(.+)\$\$\s*$/) || line.match(/^\s*\\\[(.+)\\\]\s*$/);
    if (bm) { flushPara(); flushList(); out += renderMath(bm[1], true); continue; }

    // 块级公式开始：以 $$ 开头、同一行未闭合（$$ 后跟内容的多行开始）
    if (/^\s*\$\$/.test(line)) {
      flushPara(); flushList();
      inBlockMath = true;
      const rest = line.replace(/^\s*\$\$/, '').trim();
      mathBuf = rest ? [rest] : [];
      continue;
    }

    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flushPara(); flushList(); out += `<h${h[1].length}>${renderInline(h[2])}</h${h[1].length}>`; continue; }

    if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) { flushPara(); flushList(); out += '<hr>'; continue; }

    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const type = ol ? 'ol' : 'ul';
      if (listType !== type) { flushList(); out += `<${type}>`; listType = type; }
      out += `<li>${renderInline((ul || ol)[1])}</li>`;
      continue;
    }

    const q = line.match(/^\s*>\s?(.*)$/);
    if (q) { flushPara(); flushList(); out += `<blockquote>${renderInline(q[1])}</blockquote>`; continue; }

    flushList();
    para.push(line);
  }

  // 若块级公式未闭合，渲染已累积内容。
  if (inBlockMath) {
    out += renderMath(mathBuf.join('\n'), true);
  }

  if (inCode) out += '<pre><code>' + escapeHtml(codeBuf.join('\n')) + '</code></pre>';
  flushList();
  flushPara();
  return out;
}


// 创建单个目录条目按钮。
function createTocItem(it) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'toc-item';
  const verticalToc = state.rtl && (document.body.classList.contains('toc-top') || document.body.classList.contains('toc-double'));
  if (verticalToc) row.style.paddingTop = (12 + (it.level - 1) * 16) + 'px';
  else row.style.paddingLeft = (12 + (it.level - 1) * 16) + 'px';
  const label = document.createElement('span');
  label.className = 'toc-title';
  label.textContent = verticalToc ? toChineseDigits(it.title) : it.title;
  const pg = document.createElement('span');
  pg.className = 'toc-page';
  pg.textContent = it.pageIdx == null
    ? ''
    : (verticalToc ? toChineseDigits(it.pageIdx + 1) : String(it.pageIdx + 1));
  row.appendChild(label);
  row.appendChild(pg);
  row.addEventListener('click', () => {
    if (it.pageIdx != null) goTo(it.pageIdx + 1);
    // 竖排浮动目录：选中条目后自动收起目录。
    if (state.rtl && (document.body.classList.contains('toc-top') || document.body.classList.contains('toc-double'))) {
      const panel = $('toc-panel');
      if (!panel.classList.contains('collapsed')) panel.classList.add('collapsed');
    }
  });
  return row;
}

function renderToc(items) {
  const list = $('toc-list');
  list.innerHTML = '';
  resetTocHighlightCache();
  if (!items.length) {
    const d = document.createElement('div');
    d.className = 'toc-hint';
    d.textContent = '未找到目录项。';
    list.appendChild(d);
    return;
  }
  const doubleMode = state.rtl && document.body.classList.contains('toc-double');
  if (doubleMode) {
    renderTocDouble(items);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const it of items) frag.appendChild(createTocItem(it));
  list.appendChild(frag);
  highlightToc(state.pageNum || 1);
}

// 双栏模式：先渲染到测量页测出每页容量（flex-wrap 自动换行），再分成多页渲染。
function renderTocDouble(items) {
  const list = $('toc-list');
  list.innerHTML = '';
  resetTocHighlightCache();
  const measure = document.createElement('div');
  measure.className = 'toc-sheet';
  for (const it of items) measure.appendChild(createTocItem(it));
  list.appendChild(measure);

  requestAnimationFrame(() => {
    // 按 offsetTop 分行，2 行一页。
    const rows = [];
    let cur = [];
    let prevTop = null;
    for (const el of measure.querySelectorAll('.toc-item')) {
      const top = el.offsetTop;
      if (prevTop === null || Math.abs(top - prevTop) < 8) cur.push(el);
      else { rows.push(cur); cur = [el]; }
      prevTop = top;
    }
    if (cur.length) rows.push(cur);
    const pages = [];
    for (let i = 0; i < rows.length; i += 2) pages.push(rows.slice(i, i + 2).flat());

    // 重新渲染成页。
    list.innerHTML = '';
    for (const pageEntries of pages) {
      const sheet = document.createElement('div');
      sheet.className = 'toc-sheet';
      for (const el of pageEntries) sheet.appendChild(el);
      list.appendChild(sheet);
    }
    state.tocPages = pages.length;
    state.tocPage = 0;
    resetTocHighlightCache();
    updateTocPager();
    list.scrollLeft = 0;
    highlightToc(state.pageNum || 1);
  });
}

// 双栏翻页：index 0-based。
function goTocPage(index) {
  const n = state.tocPages || 1;
  const clamped = Math.min(Math.max(0, index), n - 1);
  state.tocPage = clamped;
  const list = $('toc-list');
  // vertical-rl 横向滚动方向与常规相反：scrollLeft=0 在最右，向左滚动为负值。
  list.scrollLeft = -clamped * list.clientWidth;
  updateTocPager();
}

function updateTocPager() {
  const n = state.tocPages || 1;
  $('toc-page-info').textContent = (state.tocPage + 1) + ' / ' + n;
  $('toc-page-prev').disabled = state.tocPage <= 0;
  $('toc-page-next').disabled = state.tocPage >= n - 1;
}

// 侧边栏展开/收起后 viewer 宽度变化，若处于「适应宽度」则重排页面。
function refitAfterResize() {
  setTimeout(() => {
    if (state.pdfDoc && state.fitScale) fitWidth();
  }, 220);
}

async function openToc() {
  if (!state.pdfDoc) return;
  const panel = $('toc-panel');
  panel.classList.remove('collapsed');
  refitAfterResize(); // 展开后 viewer 变窄，重排（独立于目录加载）
  if (!state.tocItems) {
    const list = $('toc-list');
    list.innerHTML = '<div class="toc-hint">正在读取目录…</div>';
    const outline = await getOutline();
    if (outline) {
      state.tocItems = outline;
      $('toc-generate').style.display = 'none';
      $('toc-hint').style.display = 'none';
      renderToc(outline);
    } else {
      $('toc-generate').style.display = '';
      $('toc-hint').style.display = '';
      list.innerHTML = ''; // 提示统一走 #toc-hint，避免与列表内重复显示
    }
  }
}

function closeToc() {
  $('toc-panel').classList.add('collapsed');
  refitAfterResize();
}

function toggleToc() {
  if (!state.pdfDoc) return;
  if ($('toc-panel').classList.contains('collapsed')) openToc();
  else closeToc();
}

async function translate() {
  // 缺翻译 Key 直接弹窗（先于文本检查，一按翻译就提示，不依赖是否已选中文字）。
  let cfg;
  try { cfg = await invoke('get_config'); } catch { cfg = null; }
  if (!cfg || !cfg.translate || !cfg.translate.api_key) {
    showNoKeyDialog('请先在「设置」里填写翻译 API Key，再开始翻译');
    return;
  }
  let text = getSelectedText();
  if (!text) {
    if (!state.pdfDoc) { setStatus('请先打开 PDF，或选中一段文字'); return; }
    const pageNo = viewportCenterPage();
    // 直接点「翻译」时不再提示先提取：若当前页还没提取过，自动提取文字后再翻译。
    if (!state.extractedText || state.extractedPage !== pageNo) {
      showSidebar();
      setStatus(`正在提取第 ${pageNo} 页文字…`);
      try {
        const extracted = await extractPageToState(pageNo);
        text = extracted.text;
      } catch (err) {
        logDiag('[extract] ERROR ' + (err && err.message ? err.message : String(err)));
        setStatus('提取失败：' + err);
        return;
      }
      if (!text) { setStatus('当前页未识别到文字，无法翻译'); return; }
    } else {
      text = state.extractedText;
    }
  }
  showSidebar();
  setStatus('模型思考中…');
  $('translation').classList.add('markdown');
  $('translation').classList.add('muted');
  $('translation').innerHTML = '大模型思考中…';
  $('btn-copy').disabled = true;

  // 流式接收增量译文，节流刷新显示（逐 chunk 重渲染整篇 Markdown 开销很大，长译文会卡顿）。
  let acc = '';
  let firstChunk = false;
  let renderTimer = null;
  let lastRenderAt = 0;
  const flushTranslation = () => {
    if (!firstChunk) return;
    lastRenderAt = performance.now();
    const el = $('translation');
    el.innerHTML = renderMarkdown(acc);
    el.scrollTop = el.scrollHeight;
  };
  const scheduleTranslationRender = () => {
    if (renderTimer) return;
    const wait = Math.max(0, 80 - (performance.now() - lastRenderAt));
    renderTimer = setTimeout(() => {
      renderTimer = null;
      flushTranslation();
    }, wait);
  };
  const listen = window.__TAURI__?.event?.listen;
  const unlisten = listen
    ? await listen('translate-chunk', (e) => {
        if (!firstChunk) {
          firstChunk = true;
          setStatus('正在生成译文…');
          $('translation').classList.remove('muted');
          $('translation').innerHTML = '';
        }
        acc += e.payload || '';
        scheduleTranslationRender();
      })
    : null;

  try {
    const result = await invoke('translate_stream', {
      request: {
        text,
        source_lang: 'auto',
        target_lang: cfg.translate.target_lang || '中文',
      },
    });
    const finalText = result.translated_text || acc;
    // 流式渲染节流计时器还在等待时取消，直接渲染最终结果。
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
    firstChunk = true;
    $('translation').innerHTML = renderMarkdown(finalText);
    $('translation').classList.remove('muted');
    $('btn-copy').disabled = false;
    setStatus('翻译完成');
  } catch (err) {
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
    setStatus('翻译失败：' + err);
  } finally {
    if (unlisten) unlisten();
  }
}

async function copyTranslation() {
  const text = $('translation').textContent;
  try {
    await navigator.clipboard.writeText(text);
    setStatus('已复制到剪贴板');
  } catch {
    setStatus('复制失败，请手动选择：' + text);
  }
}

// 对话框可拖动：按住标题栏拖动整个 <dialog>。原生 modal 靠 inset+margin:auto 居中，
// 首次拖动时切换为显式 left/top 定位；拖动中限制在视口内，避免拖出屏幕无法找回。
// 关闭时复位定位，下次打开重新居中。
function makeDialogDraggable(dialog, handle) {
  let drag = null;
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const rect = dialog.getBoundingClientRect();
    dialog.style.margin = '0';
    dialog.style.right = 'auto';
    dialog.style.bottom = 'auto';
    dialog.style.left = rect.left + 'px';
    dialog.style.top = rect.top + 'px';
    drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    try { handle.setPointerCapture(e.pointerId); } catch { /* 捕获失败不阻塞拖动 */ }
  });
  handle.addEventListener('pointermove', (e) => {
    if (!drag) return;
    e.preventDefault();
    const rect = dialog.getBoundingClientRect();
    const maxX = Math.max(0, window.innerWidth - rect.width);
    const maxY = Math.max(0, window.innerHeight - rect.height);
    dialog.style.left = Math.max(0, Math.min(e.clientX - drag.dx, maxX)) + 'px';
    dialog.style.top = Math.max(0, Math.min(e.clientY - drag.dy, maxY)) + 'px';
  });
  const end = () => { drag = null; };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  // 关闭后清掉显式定位，下次 showModal 重新居中。
  dialog.addEventListener('close', () => {
    dialog.style.left = dialog.style.top = dialog.style.right = dialog.style.bottom = '';
    dialog.style.margin = '';
  });
}

async function openSettings() {
  const cfg = await invoke('get_config');
  const baseUrl = (cfg.translate && cfg.translate.base_url) || '';
  $('cfg-base-url').value = baseUrl;
  $('cfg-api-key').value = (cfg.translate && cfg.translate.api_key) || '';
  $('cfg-model').value = cfg.translate.model || 'deepseek-v4-flash';
  $('cfg-target-lang').value = cfg.translate.target_lang;
  const orient = (cfg.viewer && cfg.viewer.orientation) || 'auto';
  $('cfg-orientation').value = (orient === 'horizontal' || orient === 'vertical') ? orient : 'auto';
  $('cfg-toc-position').value = (cfg.viewer && cfg.viewer.toc_position) || 'top';
  const w = cfg.word || {};
  $('cfg-word-base').value = w.api_base || '';
  $('cfg-word-key').value = w.api_key || '';
  $('cfg-word-model').value = w.model || '';
  $('cfg-word-format').value = (w.formula_format === 'mathtype') ? 'mathtype' : 'omml';
  const o = cfg.ocr || {};
  const glmKey = w.glm_api_key || o.glm_api_key || '';
  let engine = o.mode;
  if (engine !== 'local' && engine !== 'llm' && engine !== 'glm') engine = 'local';
  $('cfg-engine').value = engine;
  $('cfg-ocr-lang').value = o.lang || 'auto';
  $('cfg-ocr-model').value = o.model || '';
  $('cfg-ocr-detail').value = (o.detail === 'high' || o.detail === 'low') ? o.detail : 'auto';
  // GLM-OCR 的 Key 在「公式识别」与「文字提取」之间共用。
  $('cfg-glm-key').value = glmKey;
  updateEngineVisibility();
  await refreshLicenseStatus(); // 刷新 Pro 状态显示
  const perfCb = $('cfg-perf-mode');
  if (perfCb) perfCb.checked = perfMode;
  switchSettingsTab('model'); // 每次打开回到「模型配置」
  $('settings').showModal();
}

async function saveConfig() {
  try {
    const engine = $('cfg-engine').value;   // local / llm / glm
    const sharedGlmKey = $('cfg-glm-key').value.trim();
    await invoke('set_config', {
      config: {
        translate: {
          provider: 'openai-compatible',
          base_url: $('cfg-base-url').value.trim(),
          api_key: $('cfg-api-key').value.trim(),
          model: $('cfg-model').value.trim(),
          source_lang: 'auto',
          target_lang: $('cfg-target-lang').value.trim() || '中文',
        },
        ocr: {
          mode: engine || 'local',
          model: $('cfg-ocr-model').value.trim(),
          detail: $('cfg-ocr-detail').value || 'auto',
          glm_api_key: sharedGlmKey,   // 与 word.glm_api_key 共用同一把 GLM-OCR Key
          lang: $('cfg-ocr-lang').value || 'auto',
        },
        viewer: {
          orientation: $('cfg-orientation').value || 'auto',
          toc_position: $('cfg-toc-position').value || 'top',
        },
        word: {
          api_base: $('cfg-word-base').value.trim(),
          api_key: $('cfg-word-key').value.trim(),
          model: $('cfg-word-model').value.trim(),
          glm_api_key: sharedGlmKey,
          formula_format: $('cfg-word-format').value || 'omml',
        },
      },
    });
    $('settings').close();
    await applyTocPosition(); // 目录位置可能变化，更新 body class
    // 若已打开文档，按新的排版方向设置即时重排并回到当前页。
    if (state.pdfDoc) {
      const docRef = state.pdfDoc;
      const orient = await resolveOrientation(state.path, docRef);
      await applyOrientationResult(orient.detected === true, { page: state.pageNum });
      if (orient.pending && state.pdfDoc === docRef) scheduleBackgroundOrientation(state.path, docRef);
    }
    setStatus('设置已保存');
  } catch (err) {
    setStatus('保存失败：' + err);
  }
}

// 「OCR 模型」设置：按统一识别引擎动态显示 / 隐藏 API 字段，避免无关配置干扰。
function updateEngineVisibility() {
  const eng = $('cfg-engine').value;   // local / llm / glm
  const isLocal = eng === 'local';
  const isLlm = eng === 'llm';
  const isGlm = eng === 'glm';          // 显式 GLM = 需用户填写 Key
  $('vlm-fields').classList.toggle('hidden', !isLlm);          // VLM 仅大模型
  $('glm-fields').classList.toggle('hidden', !isGlm);          // GLM Key 仅 GLM
  $('cfg-ocr-lang-row').classList.toggle('hidden', !isLocal);  // 本地 OCR 语言
  $('cfg-ocr-model-row').classList.toggle('hidden', !isLlm);   // 大模型模型名
  $('cfg-ocr-detail-row').classList.toggle('hidden', !isLlm);  // 大模型清晰度
  // GLM 未填 Key 时提示填写，或改选本地（离线、精度较低）。
  const glmKeyEmpty = !($('cfg-glm-key').value || '').trim();
  $('glm-key-hint').classList.toggle('hidden', !(isGlm && glmKeyEmpty));
}

// 悬浮翻译栏是否生效：竖排 + 顶部/双栏目录（目录与翻译栏均为浮层）；左侧目录与横排保持原布局。
function isFloatingSidebar() {
  return state.rtl && !document.body.classList.contains('toc-left');
}

// 固定翻译栏：固定后点击 PDF 画布不再收起。
function setSidebarPinned(v) {
  state.sidebarPinned = v;
  $('sidebar').classList.toggle('pinned', v);
  $('btn-sidebar-pin').classList.toggle('active', v);
}
function toggleSidebarPin() {
  setSidebarPinned(!state.sidebarPinned);
  if (state.sidebarPinned) {
    $('sidebar').classList.remove('collapsed');
    document.body.classList.add('sidebar-open');
  }
}
function collapseSidebar() {
  setSidebarPinned(false);
  $('sidebar').classList.add('collapsed');
  document.body.classList.remove('sidebar-open');
}
// 打开新文档时清理侧栏状态（固定/展开）与翻译栏，回到干净的初始收起态。
function resetSidebarLayout() {
  setSidebarPinned(false);
  document.body.classList.remove('sidebar-open');
  // 无论横排/竖排、停靠/悬浮，新文档都默认收起翻译栏，避免继承上一个文件的展开状态。
  $('sidebar').classList.add('collapsed');
}

// 阅读模式：隐藏翻译面板，画布占满剩余宽度（重新适应宽度会保留当前页）。
// 悬浮翻译栏不参与布局，阅读模式仅收起浮层、退出时重新展开，无需重排画布。
function toggleReadingMode() {
  const on = document.body.classList.toggle('reading');
  $('btn-reading').classList.toggle('active', on);
  if (isFloatingSidebar()) {
    if (on) collapseSidebar();
    else showSidebar(); // 退出阅读模式：重新展开翻译栏
  } else if (state.pdfDoc) {
    if (on) {
      fitWidth();
    } else if ($('sidebar').classList.contains('collapsed')) {
      // 翻译栏原本是收起的：展开它会有宽度过渡，等过渡结束再重排画布。
      showSidebar();
      refitAfterResize();
    } else {
      // 翻译栏本就展开：display:none 撤销后立即可见，直接重排。
      fitWidth();
    }
  }
}

// 展开翻译栏（点击「提取文字」/「翻译」时自动弹出），并退出阅读模式。
// 悬浮态浮在 PDF 上展开、不改画布布局；横排/左侧目录则取消 reading 的隐藏。
function showSidebar() {
  const wasReading = document.body.classList.contains('reading');
  $('sidebar').classList.remove('collapsed');
  document.body.classList.remove('reading');
  $('btn-reading').classList.remove('active');
  if (isFloatingSidebar()) {
    document.body.classList.add('sidebar-open');
  } else if (wasReading && state.pdfDoc && state.fitScale) {
    // 横排/左侧目录下翻译栏参与布局（占宽度）：从阅读模式展开后需重新适应宽度。
    refitAfterResize();
  }
}

// ===== 书架首页（书架 / 最近阅读 / 收藏） =====

let currentFolder = null;   // null = 书架根；否则为当前浏览的文件夹绝对路径
let favSet = new Set();     // 当前收藏路径集合（渲染时同步，供星标高亮）

// FNV-1a 32 位哈希，作为封面缩略图的磁盘缓存键（十六进制）。
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

// 从路径取展示名（文件去 .pdf、目录取目录名）。
function nameFromPath(path) {
  const base = String(path).split(/[\\/]/).pop() || path;
  return base.replace(/\.pdf$/i, '');
}

function showShelf() {
  flushLastPage(); // 回到书架前记住当前文档的阅读页
  document.body.classList.add('shelf-mode');
  const b = $('bookshelf');
  if (b) { b.classList.remove('view-in'); void b.offsetWidth; b.classList.add('view-in'); }
  renderShelf();
}
function showViewer() {
  const wasShelf = document.body.classList.contains('shelf-mode');
  document.body.classList.remove('shelf-mode');
  // 仅在「书架 → 阅读器」切换时重放进场动画并丢弃封面队列；已在阅读器内则幂等，
  // 避免打开文档时（loadPdfDocument 提前切视图 + loadPdfData 再次调用）重复触发动画。
  if (wasShelf) {
    const m = document.querySelector('main');
    if (m) { m.classList.remove('view-in'); void m.offsetWidth; m.classList.add('view-in'); }
    thumbQueue.length = 0; // 丢弃待生成封面（卡片即将重建），避免与正文加载抢资源
    // 工具栏从 display:none 恢复显示后需要重新计算一次溢出收纳。
    if (typeof requestToolbarRelayout === 'function') requestAnimationFrame(() => requestToolbarRelayout());
  }
}

// 书架里的临时提示统一走全局 Toast（书架和阅读器下都可见）。
function shelfStatus(msg) {
  setStatus(msg);
}

// 渲染整个书架：书架区（根或文件夹内）+ 最近阅读 + 收藏。
async function renderShelf() {
  try {
    const lib = await invoke('get_library');
    await refreshFromLibrary(lib);
  } catch (err) {
    $('shelf-empty').classList.remove('hidden');
    $('shelf-empty').textContent = '读取书架失败：' + err;
  }
  updateShelfTitle();
}

// 用后端返回的 Library 刷新书架界面（书架/最近阅读/收藏三块）。
async function refreshFromLibrary(lib) {
  favSet = new Set(lib.favorites || []);
  const inFolder = !!currentFolder;
  let shelfEntries = lib.books || [];
  if (inFolder) {
    const fc = await invoke('list_folder', { path: currentFolder });
    shelfEntries = (fc && fc.entries) || [];
  }
  renderGrid('shelf-grid', shelfEntries, { showStar: true, showRemove: !inFolder, sortable: !inFolder });
  $('shelf-empty').textContent = inFolder
    ? '此文件夹内没有 PDF 或子文件夹。'
    : '书架还是空的，点击「添加书籍」或「添加文件夹」开始整理。';
  $('shelf-empty').classList.toggle('hidden', shelfEntries.length > 0);
  renderBreadcrumb();

  const recent = lib.recent || [];
  renderGrid('recent-grid', recent.map((r) => ({ path: r.path, name: r.name, is_folder: false })), { showStar: true, showRemove: true, removeRecent: true });
  $('recent-section').classList.toggle('hidden', recent.length === 0);

  const favs = (lib.favorites || []).map((path) => ({ path, name: nameFromPath(path), is_folder: false }));
  renderGrid('fav-grid', favs, { showStar: true });
  $('fav-section').classList.toggle('hidden', favs.length === 0);
}

function renderGrid(id, entries, opts) {
  const grid = $(id);
  grid.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const e of entries || []) frag.appendChild(renderBookCard(e, opts));
  grid.appendChild(frag);
  if (opts && opts.sortable) enableShelfDragSort(grid);
}

// 封面拖动排序：用 Pointer 事件自实现（不能用 HTML5 拖拽——Tauri 的窗口级文件
// 拖放会拦截 WebView2 的 DnD 事件，dragstart 根本不触发）。手机桌面图标式交互：
// 按下后位移超过阈值进入拖动，克隆一份卡片「浮」在页面最顶层跟手移动（放大 +
// 投影的抬起感），原卡片变成半透明虚线占位、随落点在网格里实时腾位；松手后
// 浮层消失、若顺序有变化调用 reorder_shelf 持久化，并吞掉本次 click（拖完不应开书）。
// 仅书架顶层可用——文件夹内条目按文件系统顺序展示，无法持久化排序。
function enableShelfDragSort(grid) {
  grid.classList.add('sortable');
  logDiag('[shelf] 拖动排序已启用（' + grid.id + '，' + grid.children.length + ' 张卡片）');
  for (const card of grid.children) {
    card.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button')) return; // 星标 / 移除按钮上的按下不参与拖动
      // 阻止按住文字/封面后浏览器启动原生文本选择、图片拖拽抢占手势
      e.preventDefault();
      const sx = e.clientX;
      const sy = e.clientY;
      let moved = false;
      let ghost = null;
      let gdx = 0, gdy = 0;
      const orderBefore = [...grid.children].map((c) => c.dataset.path).join('\n');
      // 抬起：克隆一份浮在最顶层跟手，原卡片退为占位
      const startDrag = () => {
        moved = true;
        const rect = card.getBoundingClientRect();
        gdx = sx - rect.left;
        gdy = sy - rect.top;
        ghost = card.cloneNode(true);
        ghost.classList.remove('dragging', 'sorting-source');
        ghost.classList.add('shelf-card-ghost');
        ghost.style.width = rect.width + 'px';
        ghost.style.height = rect.height + 'px';
        ghost.style.left = rect.left + 'px';
        ghost.style.top = rect.top + 'px';
        document.body.appendChild(ghost);
        requestAnimationFrame(() => ghost && ghost.classList.add('lifted'));
        card.classList.add('sorting-source');
        logDiag('[shelf] 开始拖动：' + (card.dataset.path || '').split(/[\\/]/).pop());
      };
      const onMove = (ev) => {
        if (!moved) {
          if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return; // 区分点击与拖动
          startDrag();
        } else {
          ghost.style.left = (ev.clientX - gdx) + 'px';
          ghost.style.top = (ev.clientY - gdy) + 'px';
        }
        // 指针下的落点判定（浮层 pointer-events:none 不会挡住命中）
        const hit = document.elementFromPoint(ev.clientX, ev.clientY);
        const target = hit && hit.closest('.shelf-card');
        if (target && target.parentElement === grid && target !== card) {
          const rect = target.getBoundingClientRect();
          // 网格自左向右排列：指针落在卡片前半 → 插到它前面，否则插到它后面
          const before = ev.clientX - rect.left < rect.width / 2;
          grid.insertBefore(card, before ? target : target.nextSibling);
        }
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (!moved) return;
        if (ghost) ghost.remove();
        card.classList.remove('sorting-source');
        // 拖动后的 click 不触发（否则会顺手打开拖到的那本书）
        card.addEventListener('click', (ce) => ce.stopPropagation(), { capture: true, once: true });
        const paths = [...grid.children].map((c) => c.dataset.path);
        if (paths.join('\n') === orderBefore) return; // 顺序没变不写盘
        logDiag('[shelf] 保存排序：' + paths.length + ' 项');
        invoke('reorder_shelf', { paths }).catch((err) => {
          logDiag('[shelf] 排序保存失败：' + (err && err.message ? err.message : err));
          shelfStatus('排序保存失败');
        });
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }
}

function renderBookCard(entry, opts) {
  opts = opts || {};
  const card = document.createElement('div');
  card.className = 'shelf-card';
  card.dataset.path = entry.path;

  const cover = document.createElement('div');
  cover.className = 'cover';
  const nameEl = document.createElement('div');
  nameEl.className = 'name';
  nameEl.textContent = entry.name || '';
  nameEl.title = entry.name || '';
  card.appendChild(cover);
  card.appendChild(nameEl);

  if (entry.is_folder) {
    cover.classList.add('cover-folder');
    cover.dataset.path = entry.path;
    cover.dataset.folder = '1';
    cover.innerHTML = '<svg class="icon folder-icon"><use href="#icon-folder"/></svg>';
    const badge = document.createElement('div');
    badge.className = 'folder-badge';
    badge.innerHTML = '<svg class="icon"><use href="#icon-folder"/></svg>';
    cover.appendChild(badge);
    thumbObserver.observe(cover);
    card.addEventListener('click', () => enterFolder(entry.path));
  } else {
    cover.classList.add('cover-book');
    cover.dataset.path = entry.path;
    thumbObserver.observe(cover);
    card.addEventListener('click', () => openBook(entry.path, entry.name));
  }

  if (opts.showStar && !entry.is_folder) {
    const star = document.createElement('button');
    star.className = 'fav-star';
    const fav = favSet.has(entry.path);
    star.title = fav ? '取消收藏' : '收藏';
    star.setAttribute('aria-label', star.title);
    star.innerHTML = '<svg class="icon"><use href="#icon-star"/></svg>';
    star.classList.toggle('on', fav);
    star.addEventListener('click', (e) => { e.stopPropagation(); toggleFavorite(entry.path); });
    card.appendChild(star);
  }

  if (opts.showRemove) {
    const rm = document.createElement('button');
    rm.className = 'shelf-remove';
    rm.title = opts.removeRecent ? '从最近阅读移除' : '从书架移除';
    rm.innerHTML = '<svg class="icon"><use href="#icon-close"/></svg>';
    rm.addEventListener('click', (e) => {
      e.stopPropagation();
      if (opts.removeRecent) removeRecentEntry(entry.path);
      else removeBook(entry.path);
    });
    card.appendChild(rm);
  }

  return card;
}

function renderBreadcrumb() {
  const bc = $('shelf-breadcrumb');
  bc.innerHTML = '';
  if (!currentFolder) return;
  const sep = document.createElement('span');
  sep.className = 'crumb-sep';
  sep.textContent = '/';
  bc.appendChild(sep);
  const cur = document.createElement('span');
  cur.className = 'crumb-cur';
  cur.textContent = nameFromPath(currentFolder);
  cur.title = currentFolder;
  bc.appendChild(cur);
}

// 书架标题随滚动切换：书架 → 最近阅读 → 收藏（某区块顶部越过书架头即切换）。
// rAF 节流 + 状态去重，避免滚动时每帧多次触发布局读取与 DOM 写入。
let shelfTitleRaf = 0;
let shelfTitleLastKey = '';
function scheduleUpdateShelfTitle() {
  if (shelfTitleRaf) return;
  shelfTitleRaf = requestAnimationFrame(() => {
    shelfTitleRaf = 0;
    updateShelfTitle();
  });
}

function updateShelfTitle() {
  const body = document.querySelector('.shelf-body');
  if (!body) return;
  const bodyTop = body.getBoundingClientRect().top;
  const sections = [
    { el: $('shelf-section'), text: '书架', icon: 'icon-home' },
    { el: $('recent-section'), text: '最近阅读', icon: 'icon-open' },
    { el: $('fav-section'), text: '收藏', icon: 'icon-star' },
  ];
  let cur = sections[0];
  for (const s of sections) {
    if (!s.el || s.el.classList.contains('hidden')) continue;
    if (s.el.getBoundingClientRect().top <= bodyTop + 1) cur = s;
  }
  const showCrumb = cur.text === '书架';
  const key = `${cur.text}|${cur.icon}|${showCrumb ? (currentFolder || '') : ''}`;
  if (key === shelfTitleLastKey) return;
  shelfTitleLastKey = key;
  const textEl = $('shelf-title-text');
  const iconEl = $('shelf-title-icon');
  if (textEl) textEl.textContent = cur.text;
  if (iconEl) iconEl.setAttribute('href', '#' + cur.icon);
  // 仅在书架根（标题为「书架」）显示子目录面包屑；滚到「最近阅读/收藏」时隐藏。
  const bc = $('shelf-breadcrumb');
  if (bc) bc.classList.toggle('hidden', !showCrumb);
}

function enterFolder(path) {
  currentFolder = path;
  renderShelf();
}

async function addBooks() {
  try {
    const lib = await invoke('add_books_dialog');
    renderShelf();
    // 后台预识别新加入书籍的排版方向（队列会跳过已缓存的）。
    enqueueOrientation((lib.books || []).filter((b) => !b.is_folder).map((b) => b.path));
  } catch (err) { shelfStatus('添加失败：' + err); }
}
async function addFolder() {
  try {
    const before = await invoke('get_library');
    const beforeFolders = new Set((before.books || []).filter((b) => b.is_folder).map((b) => b.path));
    const lib = await invoke('add_folder_dialog');
    renderShelf();
    // 只扫描本次新加入的文件夹：递归列出其下所有 PDF，后台预识别排版方向并缓存。
    for (const b of (lib.books || [])) {
      if (!b.is_folder || beforeFolders.has(b.path)) continue;
      const pdfs = await invoke('list_pdfs_recursive', { dir: b.path }).catch(() => []);
      enqueueOrientation(pdfs);
    }
  } catch (err) { shelfStatus('添加失败：' + err); }
}
async function removeBook(path) {
  try {
    const lib = await invoke('remove_book', { path });
    await refreshFromLibrary(lib);
    updateShelfTitle();
  } catch (err) { shelfStatus('移除失败：' + err); }
}
async function removeRecentEntry(path) {
  try {
    const lib = await invoke('remove_recent', { path });
    await refreshFromLibrary(lib);
    updateShelfTitle();
  } catch (err) { shelfStatus('移除失败：' + err); }
}
async function toggleFavorite(path) {
  try {
    const lib = await invoke('toggle_favorite', { path });
    favSet = new Set(lib.favorites || []);
    const isOn = favSet.has(path);
    // 原地更新星标，避免整页重建书架和重新加载全部封面。
    document.querySelectorAll('.shelf-card').forEach((card) => {
      if (card.dataset.path !== path) return;
      const star = card.querySelector('.fav-star');
      if (star) {
        star.classList.toggle('on', isOn);
        star.title = isOn ? '取消收藏' : '收藏';
      }
    });
    // 只刷新「收藏」区（新增/移除一张卡片）。
    const favs = (lib.favorites || []).map((p) => ({ path: p, name: nameFromPath(p), is_folder: false }));
    renderGrid('fav-grid', favs, { showStar: true });
    $('fav-section').classList.toggle('hidden', favs.length === 0);
    updateShelfTitle();
  } catch (err) { shelfStatus('收藏失败：' + err); }
}

// ===== 排版方向后台预识别 =====
// 导入书籍/文件夹后，在后台串行识别其中未缓存的 PDF 排版方向并写回缓存，
// 这样之后打开这些书就无需再现场检测（检测需读整本 + 采样渲染多页，较慢）。
const orientQueue = [];
let orientBusy = false;
let orientPaused = false;   // 打开书时暂停预热，让现场检测 + 页面渲染独占资源

function enqueueOrientation(paths) {
  for (const p of paths || []) orientQueue.push(p);
  pumpOrientationQueue();
}

async function pumpOrientationQueue() {
  if (orientBusy) return;
  orientBusy = true;
  try {
    while (orientQueue.length && !orientPaused) {
      const path = orientQueue.shift();
      try {
        await detectAndCacheOrientation(path);
      } catch { /* 单本失败不阻塞队列 */ }
      // 让出主线程，避免连续读大文件 + 渲染把 UI 卡死。
      await new Promise((r) => setTimeout(r, 40));
    }
  } finally {
    orientBusy = false;
  }
}

// 打开书时暂停预热队列（保留队列内容，之后恢复）；被点开的书另见 dequeueOrientation。
function pauseOrientationQueue() { orientPaused = true; }
function resumeOrientationQueue() { orientPaused = false; pumpOrientationQueue(); }

// 把指定书从预热队列里摘掉：它马上会现场检测并写缓存，无需后台再读一遍。
function dequeueOrientation(path) {
  const i = orientQueue.indexOf(path);
  if (i >= 0) orientQueue.splice(i, 1);
}

async function detectAndCacheOrientation(path) {
  const cached = await invoke('get_orientation', { path }).catch(() => null);
  if (cached != null) return; // 已缓存（含 0/-1），跳过

  // 手动指定排版方向时无需逐本检测，也**不写缓存**：手动方向是全局临时覆盖，
  // 切回「自动」后这些书仍要现场识别，不能把手动方向固化进缓存。
  const setting = await loadOrientationSetting();
  if (setting === 'vertical' || setting === 'horizontal') return;

  const bytes = await invoke('read_pdf', { path });
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
  try {
    let d = await detectVertical(doc);
    if (d === null) d = await detectVerticalScanned(doc);
    const code = d === true ? ORIENT_VERTICAL : d === false ? ORIENT_HORIZONTAL : ORIENT_UNKNOWN;
    await invoke('set_orientation', { path, code }).catch(() => {});
  } finally {
    try { await doc.destroy(); } catch { /* ignore */ }
  }
}

// 从书架点开一本书：校验 + 触发扫描件归一化 → 加载 → 进入阅读器并记录最近阅读。
async function openBook(path, name) {
  thumbQueue.length = 0; // 先停掉封面生成，避免与即将加载的大文件抢磁盘/内存
  // 点开的书会现场检测方向：先从预热队列摘掉（避免后台重复读），再暂停整个队列，
  // 让「读 PDF + 现场检测 + 页面渲染」独占资源；加载完成（成功或失败）后再恢复。
  dequeueOrientation(path);
  pauseOrientationQueue();
  try {
    await invoke('open_pdf_path', { path });
    await loadPdfDocument(path, name);
    invoke('record_recent', { path, name }).catch(() => {});
  } catch (err) {
    reportOpenError('打开失败：' + err);
  } finally {
    resumeOrientationQueue();
  }
}

// 封面缩略图：进入视口时先查磁盘缓存，未命中则渲染第一页并写回缓存。
// 大书读整本 + 解析很重：多本大书同时进视口若并发生成，会把磁盘/内存/线程池打满导致卡死，
// 因此统一入队串行生成（一次只处理一本）。
const thumbObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      thumbObserver.unobserve(e.target);
      enqueueThumb(e.target);
    }
  },
  { rootMargin: '200px' },
);

const thumbQueue = [];
let thumbBusy = false;

function enqueueThumb(cover) {
  thumbQueue.push(cover);
  pumpThumbQueue();
}

async function pumpThumbQueue() {
  if (thumbBusy) return;
  thumbBusy = true;
  try {
    while (thumbQueue.length) {
      const cover = thumbQueue.shift();
      if (cover && cover.isConnected) await renderThumb(cover);
      // 流畅模式在每张封面之间让出一帧，避免连续解码把界面卡住。
      if (perfMode && thumbQueue.length) await new Promise((r) => requestAnimationFrame(r));
    }
  } finally {
    thumbBusy = false;
  }
}

// 封面内存缓存：再渲染书架（收藏、移除、切换文件夹）时直接复用，避免重复 IPC + 解码。
const thumbMemCache = new Map();
function rememberThumb(key, dataUrl) {
  if (!dataUrl) return;
  thumbMemCache.set(key, dataUrl);
  if (thumbMemCache.size > 240) {
    const oldest = thumbMemCache.keys().next().value;
    thumbMemCache.delete(oldest);
  }
}

async function renderThumb(cover) {
  const path = cover.dataset.path;
  const isFolder = cover.dataset.folder === '1';
  const key = fnv1a((isFolder ? 'dir:' : '') + path);
  try {
    let dataUrl = thumbMemCache.get(key) || null;
    if (!dataUrl) {
      dataUrl = await invoke('load_thumb', { key });
      if (!dataUrl) {
        dataUrl = isFolder ? await buildFolderThumb(path) : await buildThumb(path);
        if (dataUrl) {
          try { await invoke('save_thumb', { key, pngDataUrl: dataUrl }); } catch { /* 缓存失败不阻塞显示 */ }
        }
      }
      rememberThumb(key, dataUrl);
    }
    if (dataUrl) {
      if (!cover.isConnected) return;
      const img = document.createElement('img');
      img.className = 'cover-img';
      img.alt = '';
      img.decoding = 'async';
      img.src = dataUrl;
      cover.appendChild(img);
    } else if (!isFolder) {
      // 文件夹无封面时保留默认文件夹图标，不标「无预览」。
      cover.classList.add('cover-error');
    }
  } catch {
    if (!isFolder) cover.classList.add('cover-error');
  }
}

// PDF.js 按需拉字节的传输层：只为封面拉取第 1 页所需的一小段字节，
// 避免像整本 `read_pdf` 那样把 90MB+ 的大文件读进内存、传过 IPC、再整体解析。
class TauriRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  constructor(path, length) {
    super(length, null);
    this.path = path;
  }
  requestDataRange(begin, end) {
    invoke('read_pdf_range', { path: this.path, begin, end })
      .then((buf) => this.onDataRange(begin, new Uint8Array(buf)))
      .catch((err) => console.error('封面字节区间读取失败：', err));
  }
}

// 渲染 PDF 第一页为封面缩略图（PNG data URL），失败返回 null。
async function buildThumb(path) {
  const size = await invoke('pdf_file_size', { path });
  const transport = new TauriRangeTransport(path, size);
  const task = pdfjsLib.getDocument({ range: transport, disableAutoFetch: true, disableStream: true });
  let doc = null;
  let timer = null;
  try {
    // 加超时兜底：万一区间读取挂起（如文件被删），不能让串行队列整体卡住。
    doc = await Promise.race([
      task.promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          task.destroy().catch(() => {});
          reject(new Error('封面生成超时'));
        }, 30000);
      }),
    ]);
    const page = await doc.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = Math.min(220 / vp1.width, 293 / vp1.height);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(vp.width));
    canvas.height = Math.max(1, Math.ceil(vp.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    if (doc) { try { await doc.destroy(); } catch { /* ignore */ } }
  }
}

// 文件夹封面：取该文件夹下第一个 PDF 的第一页作为预览（缓存键按文件夹路径）。
async function buildFolderThumb(folderPath) {
  const pdfs = await invoke('list_pdfs_recursive', { dir: folderPath }).catch(() => []);
  if (!pdfs || !pdfs.length) return null;
  return buildThumb(pdfs[0]);
}

function bindEvents() {
  // 外部链接：target="_blank" 的 http(s) 链接交给系统默认浏览器打开，避免 WebView 内部导航。
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a[target="_blank"]') : null;
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) {
      e.preventDefault();
      invoke('open_external', { url: href }).catch(() => {});
    }
  });
  $('btn-shelf').addEventListener('click', showShelf);
  $('shelf-title').addEventListener('click', () => {
    const body = document.querySelector('.shelf-body');
    if (body) body.scrollTop = 0;
    if (currentFolder) {
      currentFolder = null;
      renderShelf();
    }
  });
  $('shelf-title').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      $('shelf-title').click();
    }
  });
  document.querySelector('.shelf-body').addEventListener('scroll', scheduleUpdateShelfTitle);
  $('btn-add-books').addEventListener('click', addBooks);
  $('btn-add-folder').addEventListener('click', addFolder);
  $('btn-open-pdf').addEventListener('click', openPdf);
  $('btn-open').addEventListener('click', openPdf);
  bindPageStepper('btn-prev', -1);
  bindPageStepper('btn-next', 1);
  const pageInput = $('page-input');
  const commitPageInput = () => {
    if (!state.pdfDoc) return;
    const n = state.pdfDoc.numPages;
    const v = parseInt(pageInput.value, 10);
    const target = Number.isFinite(v) ? Math.min(Math.max(1, v), n) : (state.pageNum || 1);
    pageInput.value = String(target);
    goTo(target);
  };
  pageInput.addEventListener('change', commitPageInput);
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); pageInput.blur(); }
  });

  // 点菜单栏「放大/缩小」按钮时以视口中心为缩放锚点（zoom 的 clientX/Y 传 null 即取中心），
  // 而 Ctrl+滚轮仍跟随鼠标位置缩放——按钮缩放不依赖鼠标当前指向，两类操作手感区分开。
  $('btn-zoom-out').addEventListener('click', () => zoom(1 / 1.25));
  $('btn-zoom-in').addEventListener('click', () => zoom(1.25));
  $('btn-fit').addEventListener('click', fitWidth);
  $('btn-extract').addEventListener('click', extractText);
  $('btn-extract-pages').addEventListener('click', openExtractPages);
  $('btn-export').addEventListener('click', exportText);
  // 「导出 Word」按钮走原生导出（pdfomml）。
  $('btn-export-word').addEventListener('click', () => openExportRange('native'));
  $('btn-export-word-tr').addEventListener('click', () => openExportRange('translated'));
  $('export-native-range-form').addEventListener('submit', (e) => { e.preventDefault(); submitExportNativeRange(); });
  $('btn-cancel-export-native').addEventListener('click', closeExportNativeRange);
  $('btn-translate').addEventListener('click', translate);
  $('btn-copy').addEventListener('click', copyTranslation);
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-shelf-settings').addEventListener('click', openSettings);
  $('btn-status-close').addEventListener('click', hideStatus);
  // 提示气泡悬停时暂停自动消失，移开后稍作停留再收起，方便阅读长路径/报错信息。
  const toastEl = $('status');
  if (toastEl) {
    toastEl.addEventListener('mouseenter', () => {
      statusState.hover = true;
      clearTimeout(statusState.timer);
      statusState.timer = null;
    });
    toastEl.addEventListener('mouseleave', () => {
      statusState.hover = false;
      if (statusState.text && statusState.defaultTimeout > 0) {
        clearTimeout(statusState.timer);
        statusState.timer = setTimeout(hideStatus, 1800);
      }
    });
  }
  $('btn-reading').addEventListener('click', toggleReadingMode);
  $('btn-highlight').addEventListener('click', toggleHighlight);
  const hlBtn = $('btn-highlight');
  hlBtn.classList.toggle('active', state.highlightOn);
  hlBtn.title = state.highlightOn ? '关闭高亮' : '打开高亮';
  hlBtn.setAttribute('aria-label', hlBtn.title);
  $('btn-toc').addEventListener('click', toggleToc);
  $('toc-generate').addEventListener('click', generateToc);
  $('btn-toc-collapse').addEventListener('click', closeToc);
  $('btn-sidebar-pin').addEventListener('click', toggleSidebarPin);
  $('btn-sidebar-close').addEventListener('click', collapseSidebar);
  // 「识别文字栏」竖排列悬停：在 PDF 画布上高亮对应列（事件委托，列块动态生成）。
  $('text-content').addEventListener('mouseover', (e) => {
    const col = e.target && e.target.closest ? e.target.closest('.extract-col') : null;
    if (!col) { clearColHighlight(); return; }
    const key = `${col.dataset.page}|${col.dataset.x0}|${col.dataset.x1}|${col.dataset.y0}|${col.dataset.y1}`;
    if (colHighlightKey === key) return; // 同列内移动不重建，避免闪烁
    colHighlightKey = key;
    showColHighlight(
      Number(col.dataset.page),
      Number(col.dataset.x0),
      Number(col.dataset.x1),
      Number(col.dataset.y0),
      Number(col.dataset.y1),
    );
  });
  $('text-content').addEventListener('mouseleave', clearColHighlight);
  // 点击「提取文本」里的某一列：定位并滚动到 PDF 对应列（悬停已高亮）。
  $('text-content').addEventListener('click', (e) => {
    const col = e.target && e.target.closest ? e.target.closest('.extract-col') : null;
    if (!col || !state.pdfDoc) return;
    const page = Number(col.dataset.page);
    const geom = {
      x0: Number(col.dataset.x0), x1: Number(col.dataset.x1),
      y0: Number(col.dataset.y0), y1: Number(col.dataset.y1),
    };
    if (!(page >= 1) || ![geom.x0, geom.x1, geom.y0, geom.y1].every(Number.isFinite)) return;
    if (viewportCenterPage() === page) {
      colScrollTo(page, geom);
    } else {
      jumpToPage(page, true).then(() => colScrollTo(page, geom));
    }
  });

  // 键盘翻页：所有方向开口的翻页键统一由这里队列化，避免快速连按导致异步跳页乱序。
  let keyNavBusy = false, keyNavQueued = false, keyNavTarget = 1;
  async function flushKeyNav() {
    if (keyNavBusy || !keyNavQueued || !state.pdfDoc) return;
    keyNavBusy = true;
    try {
      while (keyNavQueued && state.pdfDoc) {
        keyNavQueued = false;
        const target = Math.max(1, Math.min(state.pdfDoc.numPages, keyNavTarget));
        keyNavTarget = target;
        if (target !== state.pageNum) await jumpToPage(target, true);
      }
    } finally {
      keyNavBusy = false;
    }
  }
  function keyFlipPage(delta) {
    if (!state.pdfDoc) return;
    const n = state.pdfDoc.numPages;
    const base = (keyNavBusy || keyNavQueued) ? keyNavTarget : (state.pageNum || 1);
    keyNavTarget = Math.max(1, Math.min(n, base + delta));
    keyNavQueued = true;
    flushKeyNav();
  }
  function keySetPage(target) {
    if (!state.pdfDoc) return;
    keyNavTarget = Math.max(1, Math.min(state.pdfDoc.numPages, target));
    keyNavQueued = true;
    flushKeyNav();
  }
  window.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (!state.pdfDoc || document.body.classList.contains('shelf-mode')) return;
    if (document.querySelector('dialog[open]')) return;
    // Ctrl/Cmd + = / - / 0：缩放与适应（与工具栏按钮同一套锚点逻辑）。
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key;
      if (k === '=' || k === '+') { e.preventDefault(); zoom(1.25); }
      else if (k === '-' || k === '_') { e.preventDefault(); zoom(1 / 1.25); }
      else if (k === '0') { e.preventDefault(); fitWidth(); }
      return;
    }
    if (e.altKey) return;
    // 竖排开启高亮时：←/→ 移动当前列高亮（阅读顺序：左=下一列，右=上一列），↑/↓ 翻页。
    if (state.rtl && state.highlightOn && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      colNavigate(e.key === 'ArrowLeft' ? 1 : -1);
      return;
    }
    if (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      if (state.rtl) colNavigate(d); else lineNavigate(d);
      return;
    }
    let delta = 0;
    if (e.key === 'ArrowDown' || e.key === 'PageDown') delta = 1;
    else if (e.key === 'ArrowUp' || e.key === 'PageUp') delta = -1;
    else if (e.key === 'ArrowLeft') delta = state.rtl ? 1 : -1;
    else if (e.key === 'ArrowRight') delta = state.rtl ? -1 : 1;
    else if (e.key === 'Home') { e.preventDefault(); keySetPage(1); return; }
    else if (e.key === 'End') { e.preventDefault(); keySetPage(state.pdfDoc.numPages); return; }
    if (!delta) return;
    e.preventDefault();
    keyFlipPage(delta);
  });
  // 点击 PDF 画布：命中某列/行则设为当前列/行（不滚动，保持视野）。
  // 列/行尚未识别时先异步识别再命中，保证首次点击也能跳转高亮。
  $('viewer').addEventListener('click', async (e) => {
    if (!state.pdfDoc) return;
    const wrap = e.target && e.target.closest ? e.target.closest('.pdf-page') : null;
    if (!wrap) return;
    const pageNo = Number(wrap.dataset.index) + 1;
    const vp1 = state.vp1Cache && state.vp1Cache[pageNo - 1];
    if (!vp1) return;
    const scale = currentScale();
    const prect = wrap.getBoundingClientRect();
    if (state.rtl) {
      const cols = await getPageColumns(pageNo);
      if (!cols || !cols.length) return;
      const px = (e.clientX - prect.left) / scale;
      let hit = -1;
      for (let i = 0; i < cols.length; i++) if (px >= cols[i].x0 && px <= cols[i].x1) { hit = i; break; }
      if (hit >= 0) {
        state.colCursor = { page: pageNo, index: hit };
        saveCursor('col', pageNo, hit);
        showColCurrent(pageNo, cols[hit]);
      }
    } else {
      const lines = await getPageLines(pageNo);
      if (!lines || !lines.length) return;
      const py = vp1.height - (e.clientY - prect.top) / scale;
      let hit = -1;
      for (let i = 0; i < lines.length; i++) if (py >= lines[i].y0 && py <= lines[i].y1) { hit = i; break; }
      if (hit >= 0) {
        state.lineCursor = { page: pageNo, index: hit };
        saveCursor('line', pageNo, hit);
        showLineCurrent(pageNo, lines[hit]);
      }
    }
  });
  $('settings-form').addEventListener('submit', (e) => { e.preventDefault(); saveConfig(); });
  $('btn-cancel-cfg').addEventListener('click', () => $('settings').close());
  makeDialogDraggable($('settings'), $('settings').querySelector('h2.drag-handle'));
  document.querySelectorAll('.settings-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchSettingsTab(btn.dataset.tab));
  });
  $('cfg-engine').addEventListener('change', updateEngineVisibility);
  $('cfg-glm-key').addEventListener('input', updateEngineVisibility);
  $('cfg-perf-mode').addEventListener('change', (e) => {
    applyPerfMode(e.target.checked, true);
    setStatus(e.target.checked ? '已开启流畅模式' : '已关闭流畅模式');
  });
  $('extract-pages-form').addEventListener('submit', (e) => { e.preventDefault(); exportPagesToPdf(); });
  $('btn-cancel-extract').addEventListener('click', closeExtractPages);
  $('activate-form').addEventListener('submit', (e) => { e.preventDefault(); submitActivate(); });
  $('btn-cancel-activate').addEventListener('click', () => $('activate').close());
  $('btn-no-key-close').addEventListener('click', closeNoKeyDialog);
  $('btn-no-key-settings').addEventListener('click', noKeyOpenSettings);
  $('btn-local-ocr-close').addEventListener('click', closeLocalOcrHint);
  $('btn-local-ocr-settings').addEventListener('click', localOcrOpenSettings);
  $('btn-activate').addEventListener('click', async () => {
    const code = $('license-code').value.trim();
    if (!code) { setStatus('请输入激活码'); return; }
    await activateLicense(code);
  });
  $('btn-manual').addEventListener('click', openManual);

  // Ctrl + 滚轮缩放（passive: false 才能 preventDefault 阻止页面滚动）。
  // 用 rAF 把快速连续滚动合并成一次缩放，并记录鼠标位置以便缩放时跟随鼠标。
  let zoomScheduled = false;
  let zoomAccum = 1;
  let zoomCursorX = 0;
  let zoomCursorY = 0;
  $('viewer').addEventListener('wheel', (e) => {
    if (!state.pdfDoc || !e.ctrlKey) return;
    e.preventDefault();
    zoomAccum *= (e.deltaY < 0 ? 1.1 : 1 / 1.1);
    zoomCursorX = e.clientX;
    zoomCursorY = e.clientY;
    if (zoomScheduled) return;
    zoomScheduled = true;
    requestAnimationFrame(() => {
      zoomScheduled = false;
      const f = zoomAccum;
      const x = zoomCursorX;
      const y = zoomCursorY;
      zoomAccum = 1;
      zoom(f, x, y);
    });
  }, { passive: false });

  // 竖排古籍（RTL）模式：纵向滚轮 → 页面左右移动（横向连续阅读）。
  // 触控板横向手势仍交给原生横向滚动；滚轮向下 = 向前读（往左移）。
  // 按住 Shift 时滚轮改为上下移动页面（放大后页面纵向溢出时用）。
  $('viewer').addEventListener('wheel', (e) => {
    if (!state.rtl || e.ctrlKey || e.metaKey) return;
    if (e.shiftKey) {
      e.preventDefault();
      const dy = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      // 仅当页面纵向溢出（放大后比窗口高）时才允许上下移动；适应/更小时锁定。
      if ($('viewer').scrollHeight > $('viewer').clientHeight + 1) $('viewer').scrollTop -= dy;
      return;
    }
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return; // 原生横向滚动处理
    e.preventDefault();
    nudgeRtlScroll(e.deltaY);
  }, { passive: false });

  // 目录悬浮层滚轮：顶部竖排时横向移动条目；双栏时切换页面；左侧普通列表走原生纵向滚动。
  let tocWheelAccum = 0;
  let tocWheelTimer = null;
  $('toc-panel').addEventListener('wheel', (e) => {
    if (!state.rtl || e.ctrlKey || e.metaKey) return;
    if (document.body.classList.contains('toc-double')) {
      e.preventDefault();
      tocWheelAccum += e.deltaY;
      if (Math.abs(tocWheelAccum) > 80) {
        const dir = tocWheelAccum > 0 ? 1 : -1;
        tocWheelAccum = 0;
        goTocPage(state.tocPage + dir);
      }
      clearTimeout(tocWheelTimer);
      tocWheelTimer = setTimeout(() => { tocWheelAccum = 0; }, 200);
    } else if (document.body.classList.contains('toc-top')) {
      e.preventDefault();
      $('toc-list').scrollLeft -= e.deltaY;
    }
  }, { passive: false });

  // 双栏翻页按钮。
  $('toc-page-prev').addEventListener('click', () => goTocPage(state.tocPage - 1));
  $('toc-page-next').addEventListener('click', () => goTocPage(state.tocPage + 1));

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (!state.pdfDoc || !state.fitScale) return;
    clearTimeout(resizeTimer);
    // 合并连续 resize 事件，等布局稳定后再重排，避免瞬时 clientWidth≈0 导致页面缩成一条。
    resizeTimer = setTimeout(() => {
      fitWidth();
      // 双栏目录：窗口尺寸变化后重新分页（回到第一页）。
      if (state.rtl && document.body.classList.contains('toc-double') && state.tocItems) {
        renderToc(state.tocItems);
      }
    }, 160);
  });

  // 竖排容器高度随 viewer 尺寸变化（窗口缩放、目录位置切换等）同步，避免适应高度后纵向溢出。
  if (window.ResizeObserver) {
    new ResizeObserver(() => syncRtlMinHeight()).observe($('viewer'));
  }

  // 滚动时更新「当前页」指示（rAF 节流），并标记滚动中（低清渲染）。
  let scrollScheduled = false;
  $('viewer').addEventListener('scroll', () => {
    if (!state.pdfDoc) return;
    markScrollActivity();
    if (scrollScheduled) return;
    scrollScheduled = true;
    requestAnimationFrame(() => {
      scrollScheduled = false;
      updatePageIndicator();
      scheduleCursorSync();
    });
  });

  // 目录高度拖拽调节（顶部位置）：底部把手拖动改高度，并本地记忆。
  const tocResize = document.createElement('div');
  tocResize.className = 'toc-resize';
  $('toc-panel').appendChild(tocResize);
  let resizingToc = false;
  tocResize.addEventListener('pointerdown', (e) => {
    if (!document.body.classList.contains('toc-top')) return;
    resizingToc = true;
    try { tocResize.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    e.preventDefault();
  });
  tocResize.addEventListener('pointermove', (e) => {
    if (!resizingToc) return;
    const panel = $('toc-panel');
    const top = panel.getBoundingClientRect().top;
    const h = Math.min(Math.max(e.clientY - top, 120), 640);
    panel.style.setProperty('--toc-height', h + 'px');
  });
  function endTocResize() {
    if (!resizingToc) return;
    resizingToc = false;
    const panel = $('toc-panel');
    const v = panel.style.getPropertyValue('--toc-height');
    const h = parseFloat(v) || 0;
    if (h > 0) saveTocHeight(h);
  }
  tocResize.addEventListener('pointerup', endTocResize);
  tocResize.addEventListener('pointercancel', endTocResize);

  // 点击 PDF 页面收起目录（悬浮层）；刚拖拽平移过则不触发，避免平移结束误收起。
  let suppressTocClick = false;
  $('viewer').addEventListener('click', () => {
    if (suppressTocClick) { suppressTocClick = false; return; }
    if (!state.rtl) return;
    const panel = $('toc-panel');
    if (!panel.classList.contains('collapsed')) panel.classList.add('collapsed');
    // 悬浮翻译栏：点击 PDF 画布收起（固定时除外）。
    if (isFloatingSidebar() && !state.sidebarPinned) collapseSidebar();
  });
  // 点击目录面板空白处（含右侧「目录」栏空白，但非条目/标签/收起按钮/翻页器/拖拽把手）收起目录。
  $('toc-panel').addEventListener('click', (e) => {
    if (!state.rtl) return;
    if (e.target.closest('.toc-item') || e.target.closest('.h3-label')
      || e.target.closest('#btn-toc-collapse') || e.target.closest('.toc-pager')
      || e.target.closest('.toc-resize')) return;
    const panel = $('toc-panel');
    if (!panel.classList.contains('collapsed')) panel.classList.add('collapsed');
  });

  // 拖拽平移页面：按下后一旦拖动立即平移，无需长按等待。
  // 单击 / 双击不进入平移，保留原生文本选择（仍可复制正文）；只有真正拖动时才切换为平移，
  // 此时清除选区并捕获指针，避免原生选择 / 边缘自动滚动与平移打架。
  let pan = null; // { id, sx, sy, moved }
  const viewerEl = $('viewer');
  viewerEl.addEventListener('pointerdown', (e) => {
    if (!state.pdfDoc || e.button !== 0) return;
    if (!(e.target && e.target.closest && e.target.closest('.pdf-page'))) return;
    cancelRtlScroll(); // 拖拽平移接管滚动，停掉滚轮缓动
    cancelPageJump();
    pan = { id: e.pointerId, sx: e.clientX, sy: e.clientY, moved: false };
  });
  viewerEl.addEventListener('pointermove', (e) => {
    if (!pan || e.pointerId !== pan.id) return;
    if (!pan.moved) {
      // 第一次拖动即进入平移：取消可能已开始的选区并捕获指针。
      pan.moved = true;
      suppressTocClick = true; // 拖拽平移后不收起目录
      document.body.classList.add('is-panning');
      const sel = window.getSelection();
      if (sel && sel.removeAllRanges) sel.removeAllRanges();
      try { viewerEl.setPointerCapture(pan.id); } catch { /* 捕获失败不阻塞平移 */ }
    }
    e.preventDefault(); // 阻止原生选择/自动滚动，平移由本处理器接管
    const dx = e.clientX - pan.sx;
    const dy = e.clientY - pan.sy;
    viewerEl.scrollLeft -= dx;
    // 仅当页面纵向溢出（放大后比窗口高）时才允许上下平移；适应/更小时锁定。
    if (viewerEl.scrollHeight > viewerEl.clientHeight + 1) viewerEl.scrollTop -= dy;
    pan.sx = e.clientX;
    pan.sy = e.clientY;
  });
  function endPan(e) {
    if (!pan) return;
    if (e && e.pointerId != null && e.pointerId !== pan.id) return;
    document.body.classList.remove('is-panning');
    if (pan.moved) { try { viewerEl.releasePointerCapture(pan.id); } catch { /* ignore */ } }
    pan = null;
  }
  viewerEl.addEventListener('pointerup', endPan);
  viewerEl.addEventListener('pointercancel', endPan);
  window.addEventListener('blur', () => endPan(null));
}

// Material 风格：按钮点击水波纹（点击点向外扩散的圆形涟漪）。
// 用事件委托统一处理，动态生成的按钮（如目录项）也能获得涟漪。
function initMaterialRipple() {
  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || perfMode || reducedMotion) return;
    const btn = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!btn || btn.disabled) return;
    const rect = btn.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height);
    const span = document.createElement('span');
    span.className = 'ripple';
    span.style.width = span.style.height = size + 'px';
    span.style.left = (e.clientX - rect.left - size / 2) + 'px';
    span.style.top = (e.clientY - rect.top - size / 2) + 'px';
    btn.appendChild(span);
    span.addEventListener('animationend', () => span.remove());
    setTimeout(() => span.remove(), 600); // 兜底：动画被中断时清理残留
  });
}

// ===== 工具栏溢出收纳：窄屏时把不常用按钮依次收进「更多」下拉，避免菜单栏换行 =====
// 流程：
//   1) 空间不足时先进入 compact：文字按钮（打开 PDF / 导出 Word / 导出译文）收起文字只留图标；
//   2) 仍放不下时按 collapseOrder 逐个收纳低频按钮（每收一个就隐藏空分组/分隔线再测量）；
//   3) 仍放不下时把两个导出按钮成对收进下拉；
//   4) 最后做一次「复原尝试」：把已收纳的按钮按优先级逐个尝试放回，放得下就保留，
//      放不下再收回去——尽量保留更多可见功能，避免过早折叠。
function initToolbarOverflow() {
  const toolbar = document.querySelector('.toolbar');
  const menu = $('overflow-menu');
  const moreWrap = $('more-wrap');
  const btnMore = $('btn-more');
  const collapseOrder = [
    'btn-extract-pages', // 低频：提取页面为 PDF → 最先收
    'btn-export',        // 低频：导出文本
    'btn-translate',     // 翻译选中文字
    'btn-extract',       // 提取文字
    'btn-fit',           // 缩放（Ctrl+滚轮可兜底）
    'btn-zoom-out',
    'btn-zoom-in',
  ];
  const exportIds = ['btn-export-word', 'btn-export-word-tr'];
  const collapseBtns = collapseOrder.map((id) => $(id)).filter(Boolean);
  const exportBtns = exportIds.map((id) => $(id)).filter(Boolean);
  // 文字标签隐藏顺序：先隐藏次要「导出译文」，再隐藏「打开 PDF」，最后隐藏「导出 Word」。
  const labelBtns = [$('btn-export-word-tr'), $('btn-open'), $('btn-export-word')].filter(Boolean);
  const items = [...collapseBtns, ...exportBtns];
  const home = new Map();      // 按钮 → 原 .tool-group
  const origIndex = new WeakMap(); // 原分组内所有子元素的初始位置（含非候选元素如缩放百分比）

  // 记录原分组/顺序，并给每个候选按钮补一个文字标签（工具栏中隐藏，收进下拉才显示）。
  for (const btn of items) {
    const parent = btn.parentElement;
    home.set(btn, parent);
    if (!origIndex.has(parent)) {
      [...parent.children].forEach((ch, i) => { if (!origIndex.has(ch)) origIndex.set(ch, i); });
    }
    const label = document.createElement('span');
    label.className = 'overflow-label';
    label.textContent = btn.getAttribute('title') || btn.textContent.trim();
    btn.appendChild(label);
  }

  function restoreButton(btn) {
    const parent = home.get(btn);
    if (!parent) return;
    const want = origIndex.get(btn);
    if (want == null) return;
    if (btn.parentElement === parent) return; // 已在原分组
    let anchor = null;
    for (const child of parent.children) {
      if (child === btn) continue;
      const pos = origIndex.get(child);
      if (pos != null && pos > want) { anchor = child; break; }
    }
    if (anchor) parent.insertBefore(btn, anchor);
    else parent.appendChild(btn);
  }

  function moveToMenu(btn) {
    if (btn.parentElement !== menu) menu.appendChild(btn);
  }

  // 隐藏空分组与相邻分隔线；无收纳项时隐藏「更多」按钮。
  function updateChrome() {
    toolbar.querySelectorAll('.tool-group').forEach((g) => {
      g.classList.toggle('hidden', !g.querySelector('button'));
    });
    toolbar.querySelectorAll('.divider').forEach((d) => {
      const n = d.nextElementSibling;
      const p = d.previousElementSibling;
      d.classList.toggle('hidden',
        (n && n.classList.contains('hidden')) || (p && p.classList.contains('hidden')));
    });
    moreWrap.classList.toggle('hidden', menu.children.length === 0);
    // 有收紧操作（图标模式/紧凑/收纳）时启用均匀分布，设置按钮始终贴右缘，不留右侧大片空白。
    const tight = toolbar.classList.contains('compact')
      || menu.children.length > 0
      || labelBtns.some((b) => b.classList.contains('icon-only'));
    toolbar.classList.toggle('condensed', tight);
  }

  // 工具栏内容是否超出：同时检查滚动溢出与最右可见子元素右缘。
  function overflowing() {
    if (toolbar.scrollWidth > toolbar.clientWidth + 1) return true;
    let right = 0;
    for (const c of toolbar.children) {
      if (c.classList.contains('hidden')) continue;
      const r = c.getBoundingClientRect();
      if (r.width > 0 && r.right > right) right = r.right;
    }
    const tb = toolbar.getBoundingClientRect();
    const padR = parseFloat(getComputedStyle(toolbar).paddingRight) || 0;
    return right > tb.right - padR + 1;
  }

  function resetAll() {
    toolbar.querySelectorAll('.tool-group, .divider').forEach((el) => el.classList.remove('hidden'));
    toolbar.classList.remove('compact');
    for (const b of labelBtns) b.classList.remove('icon-only');
    moreWrap.classList.remove('hidden');
    for (const btn of items) if (btn.parentElement === menu) restoreButton(btn);
    updateChrome();
  }

  let lastWidth = -1;
  function relayout(force) {
    const width = toolbar.clientWidth;
    // 宽度未变化时不重复重排（返回空 toolbar 宽度除外，避免隐藏态误判）。
    if (!force && width === lastWidth) return;
    lastWidth = width;
    if (width <= 0) return;

    resetAll();
    // 阶段 1：逐级隐藏文字标签（每次只隐藏一个，尽量少留空白）。
    for (const btn of labelBtns) {
      if (!overflowing()) break;
      btn.classList.add('icon-only');
      updateChrome();
    }

    // 阶段 2：仍放不下 → 收紧控件尺寸（不改隐藏状态）。
    if (overflowing()) {
      toolbar.classList.add('compact');
      updateChrome();
    }

    // 阶段 3：仍放不下 → 按频率从低到高逐个收进「更多」。
    const moved = [];
    while (overflowing() && moved.length < collapseBtns.length) {
      const next = collapseBtns.find((b) => b.parentElement !== menu);
      if (!next) break;
      moveToMenu(next);
      moved.push(next);
      updateChrome();
    }

    // 阶段 4：仍放不下 → 两个导出按钮成对收进下拉。
    if (overflowing() && exportBtns.some((b) => b.parentElement !== menu)) {
      for (const b of exportBtns) moveToMenu(b);
      updateChrome();
    }

    // 阶段 5：复原尝试——优先恢复被收纳的功能按钮，再恢复被隐藏的文字标签，最后尝试撤销收紧尺寸；
    // 放得下就保留，放不下再收回，保证折叠/隐藏数量最小、不浪费空间。
    const restoreCandidates = [...exportBtns.slice().reverse(), ...moved.slice().reverse()];
    for (const btn of restoreCandidates) {
      if (btn.parentElement !== menu) continue;
      restoreButton(btn);
      updateChrome();
      if (overflowing()) {
        moveToMenu(btn);
        updateChrome();
      }
    }
    for (let k = labelBtns.length - 1; k >= 0; k--) {
      const btn = labelBtns[k];
      if (!btn.classList.contains('icon-only') || btn.parentElement === menu) continue;
      btn.classList.remove('icon-only');
      updateChrome();
      if (overflowing()) {
        btn.classList.add('icon-only');
        updateChrome();
      }
    }
    if (toolbar.classList.contains('compact')) {
      toolbar.classList.remove('compact');
      updateChrome();
      if (overflowing()) {
        toolbar.classList.add('compact');
        updateChrome();
      }
    }
    updateChrome();
  }

  let relayoutQueued = false;
  function scheduleRelayout(force) {
    if (relayoutQueued) return;
    relayoutQueued = true;
    requestAnimationFrame(() => {
      relayoutQueued = false;
      relayout(force);
    });
  }

  // 下拉开关：点击按钮切换，点击外部或选中某项后关闭。
  btnMore.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = menu.classList.toggle('open');
    btnMore.classList.toggle('active', open);
  });
  menu.addEventListener('click', () => {
    menu.classList.remove('open');
    btnMore.classList.remove('active');
  });
  document.addEventListener('click', (e) => {
    if (!moreWrap.contains(e.target)) {
      menu.classList.remove('open');
      btnMore.classList.remove('active');
    }
  });

  if (window.ResizeObserver) {
    new ResizeObserver(() => scheduleRelayout()).observe(toolbar);
  }
  window.addEventListener('resize', () => scheduleRelayout());
  requestToolbarRelayout = () => scheduleRelayout(true);
  scheduleRelayout(true);
}

bindEvents();
initMaterialRipple();
initToolbarOverflow();
refreshLicenseStatus(); // 启动时拉取授权状态，填充 Pro 状态

// ===== 文件关联（设置为 PDF 默认打开方式）冷启动 =====
// 冷启动时后端把命令行传入的 .pdf 暂存在 AppState，这里取走后打开；
// 没有待打开文件才进书架，避免先闪一下书架再切阅读器。
(async () => {
  let pending = null;
  try { pending = await invoke('take_pending_open_file'); } catch { /* 非 Tauri 环境或命令缺失 */ }
  if (pending && typeof pending === 'string') {
    openBook(pending, nameFromPath(pending));
  } else {
    showShelf();
  }
})();

// ===== 拖拽 PDF 进入窗口打开 =====
// Tauri v2 核心 API（无需额外插件）：drop 事件里取 .pdf 路径直接打开。
{
  const winApi = window.__TAURI__ && window.__TAURI__.window;
  const getWin = winApi && winApi.getCurrentWindow;
  if (getWin) {
    try {
      const appWindow = getWin();
      if (appWindow && typeof appWindow.onDragDropEvent === 'function') {
        appWindow.onDragDropEvent((event) => {
          const p = event && event.payload;
          if (!p || p.type !== 'drop' || !Array.isArray(p.paths)) return;
          const pdf = p.paths.find((s) => typeof s === 'string' && s.toLowerCase().endsWith('.pdf'));
          if (pdf) openBook(pdf, nameFromPath(pdf));
        }).catch(() => { /* 注册失败忽略 */ });
      }
    } catch { /* 忽略 */ }
  }
}
