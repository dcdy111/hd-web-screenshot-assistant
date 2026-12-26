'use strict';
// 通用高清网页截图助手：Playwright + Chrome / Edge + CDP
// 仅截图当前用户打开的网页；不自动登录，不读取、上传账号或截图数据。
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');

const DEFAULT_URL = 'http://43.139.69.134:18080/'; // 回车默认打开瞳序，不限制其他网站。
const MAX_PIXELS = 45_000_000; // 防止超长高倍率截图耗尽内存。

function normalizeUrl(input, fallback = DEFAULT_URL) {
  let raw = String(input ?? '').trim();
  if (!raw) raw = fallback;
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error('网址包含无效控制字符');
  if (!/^https?:\/\//i.test(raw)) {
    if (/^[a-z][\w+.-]*:\/\//i.test(raw) || /^(?:javascript|data|file):/i.test(raw)) {
      throw new Error('仅支持 http:// 或 https:// 网页地址');
    }
    // 内网、本地服务及纯 IPv4:端口默认 HTTP；普通域名默认 HTTPS。
    // 这样输入 43.139.69.134:18080 不会被误补成 https:// 导致访问失败。
    const localOrIp = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(raw)
      || /^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[\/?#]|$)/.test(raw);
    raw = (localOrIp ? 'http://' : 'https://') + raw;
  }
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('地址无效，请输入完整网址'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error('仅支持 http:// 或 https:// 网页地址');
  }
  if (parsed.username || parsed.password) throw new Error('网址中不要直接包含登录账号或密码');
  return parsed.href;
}

function parseArgs(argv) {
  const args = {
    url: null, width: 1600, height: 900, dpr: 4, fixedViewport: false,
    outDir: path.join(__dirname, 'output', 'hd-screenshots'),
    // 登录态存储到本机用户目录，避免意外把 Cookies 随截图工具压缩包分享出去。
    profileDir: path.join(process.env.LOCALAPPDATA || path.join(__dirname, '.local'), 'HDWebScreenshotAssistant', 'browser-profile'),
    once: '', headless: false, browser: 'auto', selfTest: false, help: false,
  };
  for (const item of argv.slice(2)) {
    if (item.startsWith('--url=')) args.url = item.slice(6);
    else if (item.startsWith('--width=')) { args.width = Number(item.slice(8)); args.fixedViewport = true; }
    else if (item.startsWith('--height=')) { args.height = Number(item.slice(9)); args.fixedViewport = true; }
    else if (item.startsWith('--dpr=')) args.dpr = Number(item.slice(6));
    else if (item.startsWith('--out=')) {
      const value = item.slice(6).trim();
      if (!value) throw new Error('--out 目录不能为空');
      args.outDir = path.resolve(value);
    }
    else if (item.startsWith('--profile=')) {
      const value = item.slice(10).trim();
      if (!value) throw new Error('--profile 目录不能为空');
      args.profileDir = path.resolve(value);
    }
    else if (item.startsWith('--once=')) args.once = item.slice(7).toLowerCase();
    else if (item.startsWith('--browser=')) args.browser = item.slice(10).toLowerCase();
    else if (item === '--headless') args.headless = true;
    else if (item === '--self-test') args.selfTest = true;
    else if (item === '--help' || item === '-h') args.help = true;
    else if (!item.startsWith('-')) args.url = item;
    else throw new Error(`未知参数: ${item}`);
  }
  if (!Number.isInteger(args.width) || args.width < 400 || args.width > 4000) throw new Error('浏览器宽度需在 400–4000 之间');
  if (!Number.isInteger(args.height) || args.height < 300 || args.height > 3000) throw new Error('浏览器高度需在 300–3000 之间');
  if (!Number.isInteger(args.dpr) || args.dpr < 1 || args.dpr > 5) throw new Error('高清倍率 dpr 需为 1–5');
  if (!['', 'pdf', 'pdf-snapshot', 'pdf-vector', 'pdf-full', 'viewport', 'full', 'both'].includes(args.once)) throw new Error('无效 --once 参数');
  if (!['auto', 'chrome', 'msedge', 'chromium'].includes(args.browser)) throw new Error('无效 --browser 参数');
  return args;
}

const HELP_TEXT = `用法：node hd-screenshot-assistant.js [网址] [选项]

  --url=网址            启动后打开的网页（省略则在控制台询问）
  --dpr=1..5            整页 PNG 的期望高清倍率，默认 4
  --width= --height=    固定浏览器视口；省略则最大化并自适应显示器
  --out=目录            截图保存目录
  --profile=目录        浏览器登录状态保存目录
  --browser=            auto | chrome | msedge | chromium
  --once=               viewport | full | pdf | pdf-vector | pdf-full | both，导出一次后退出
  --headless            不显示浏览器窗口（配合 --once 使用）
  --help                显示本说明`;

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, answer => { rl.close(); resolve(answer); }));
}

async function obtainUrl(args) {
  if (args.url != null) return normalizeUrl(args.url);
  if (!process.stdin.isTTY) return normalizeUrl('');
  console.log('');
  console.log('╔════════════════════════════════════════════════╗');
  console.log('║         通用高清网页截图助手 · v2.3          ║');
  console.log('╚════════════════════════════════════════════════╝');
  console.log('每次启动都可以输入不同的网站；直接回车打开瞳序。');
  console.log(`默认网址：${DEFAULT_URL}`);
  for (;;) {
    const raw = await ask('\n请输入网址（回车使用默认网址）：');
    try { return normalizeUrl(raw); }
    catch (e) { console.log('地址错误：' + e.message); }
  }
}

function timestamp() {
  const d = new Date();
  const pad = (n, nDigits = 2) => String(n).padStart(nDigits, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(),3)}`;
}

function safeName(url) {
  try {
    const u = new URL(url);
    let pathname = u.pathname;
    try { pathname = decodeURIComponent(pathname); } catch {}
    // 不把 query、fragment、URL 凭据写入截图文件名。
    return (u.hostname + (pathname === '/' ? '' : '-' + pathname))
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 66) || 'page';
  } catch { return 'page'; }
}

function pngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24 || buffer.subarray(0,8).toString('hex') !== '89504e470d0a1a0a')
    throw new Error('浏览器返回的截图不是有效 PNG');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function frameContentBounds(frame) {
  return frame.evaluate(() => {
    const body = document.body;
    const width = Math.max(1, window.innerWidth || 1);
    const height = Math.max(1, window.innerHeight || 1);
    let right = 0, bottom = 0, hasSurface = false, textNodes = 0, textChars = 0;
    const ignored = element => {
      for (let current = element; current && current !== body; current = current.parentElement) {
        if (current.id === 'hd-assistant-root' || current.id === 'hd-select-mask' || current.hidden) return true;
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return true;
      }
      return false;
    };
    const add = (rect, surface = false, keepFullViewport = false) => {
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const extendsRight = !keepFullViewport && rect.left <= width * 0.15 && rect.right >= width - 2 && rect.right <= width + 2;
      const extendsBottom = !keepFullViewport && rect.top <= height * 0.15 && rect.bottom >= height - 2 && rect.bottom <= height + 2;
      if (!extendsRight) right = Math.max(right, Math.min(width, rect.right));
      if (!extendsBottom) bottom = Math.max(bottom, Math.min(height, rect.bottom));
      if (surface && (!extendsRight || !extendsBottom)) hasSurface = true;
    };
    if (body) {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let node;
      while ((node = walker.nextNode())) {
        const text = node.nodeValue?.trim();
        if (!text || ignored(node.parentElement)) continue;
        textNodes++;
        textChars += text.length;
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) add(rect);
      }
      for (const element of body.querySelectorAll('*')) {
        if (ignored(element)) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const style = getComputedStyle(element);
        const border = ['Top', 'Right', 'Bottom', 'Left'].some(side =>
          parseFloat(style[`border${side}Width`]) > 0 && style[`border${side}Style`] !== 'none'
          && style[`border${side}Color`] !== 'rgba(0, 0, 0, 0)');
        const painted = (style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent')
          || style.backgroundImage !== 'none' || border || style.boxShadow !== 'none';
        const tag = element.tagName.toUpperCase();
        const visualMedia = /^(IMG|VIDEO|CANVAS|SVG)$/.test(tag);
        const media = visualMedia || /^(IFRAME|INPUT|BUTTON|SELECT|TEXTAREA)$/.test(tag);
        const component = Boolean(element.shadowRoot) || element.tagName.includes('-');
        if (painted || media || component) add(rect, true, visualMedia);
      }
    }
    return {
      viewportWidth: width, viewportHeight: height,
      contentWidth: right > 0 ? Math.min(width, Math.ceil(right + 16)) : width,
      contentHeight: bottom > 0 ? Math.min(height, Math.ceil(bottom + 16)) : height,
      hasContent: hasSurface || (textNodes >= 8 && textChars >= 80),
    };
  });
}

async function metrics(page, args) {
  const result = await page.evaluate((fallback) => {
    const root = document.documentElement;
    const body = document.body;
    const vv = window.visualViewport;
    const viewportWidth = Math.max(1, Math.ceil(window.innerWidth || vv?.width || fallback.width));
    const viewportHeight = Math.max(1, Math.ceil(window.innerHeight || vv?.height || fallback.height));
    const scrollX = Math.max(0, vv?.pageLeft ?? window.scrollX ?? 0);
    const scrollY = Math.max(0, vv?.pageTop ?? window.scrollY ?? 0);
    const scrollWidth = Math.max(viewportWidth, root?.scrollWidth || 0, body?.scrollWidth || 0);
    const scrollHeight = Math.max(viewportHeight, root?.scrollHeight || 0, body?.scrollHeight || 0);
    let contentRight = 0;
    let contentBottom = 0;
    let hasContentSurface = false;
    let visibleTextNodes = 0;
    let visibleTextChars = 0;
    const padding = 16;
    const styles = new WeakMap();
    const visibility = new WeakMap();
    const pinnedLayout = new WeakMap();
    const styleOf = element => {
      let style = styles.get(element);
      if (!style) { style = getComputedStyle(element); styles.set(element, style); }
      return style;
    };
    const ignored = (element) => {
      const chain = [];
      for (let current = element; current && current !== body; current = current.parentElement) {
        const known = visibility.get(current);
        if (known !== undefined) {
          for (const item of chain) visibility.set(item, known);
          return known;
        }
        chain.push(current);
        if (current.id === 'hd-assistant-root' || current.id === 'hd-select-mask' || current.hidden) {
          for (const item of chain) visibility.set(item, true);
          return true;
        }
        const style = styleOf(current);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
          for (const item of chain) visibility.set(item, true);
          return true;
        }
      }
      for (const item of chain) visibility.set(item, false);
      return false;
    };
    const isViewportPinned = (element) => {
      const chain = [];
      for (let current = element; current && current !== body; current = current.parentElement) {
        const known = pinnedLayout.get(current);
        if (known !== undefined) {
          for (const item of chain) pinnedLayout.set(item, known);
          return known;
        }
        chain.push(current);
        const position = styleOf(current).position;
        if (position === 'fixed' || position === 'sticky') {
          for (const item of chain) pinnedLayout.set(item, true);
          return true;
        }
      }
      for (const item of chain) pinnedLayout.set(item, false);
      return false;
    };
    const addBox = (rect, surface = false, viewportPinned = false, keepFullViewport = false) => {
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const right = rect.right + (viewportPinned ? 0 : scrollX);
      const bottom = rect.bottom + (viewportPinned ? 0 : scrollY);
      // 页面背景、铺满视口的根容器并不代表内容的实际边界；文本、图片、画布和子卡片仍会提供边界。
      const spansViewportRight = !keepFullViewport && rect.left <= viewportWidth * 0.15
        && rect.right >= viewportWidth - 2 && rect.right <= viewportWidth + 2;
      const spansViewportBottom = !keepFullViewport && rect.top <= viewportHeight * 0.15
        && rect.bottom >= viewportHeight - 2 && rect.bottom <= viewportHeight + 2;
      if (!spansViewportRight) contentRight = Math.max(contentRight, right);
      if (!spansViewportBottom) contentBottom = Math.max(contentBottom, bottom);
      if (surface && (!spansViewportRight || !spansViewportBottom)) hasContentSurface = true;
    };

    if (body) {
      // Text bounds retain actual content edges without counting a viewport-sized body background.
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let node;
      while ((node = walker.nextNode())) {
        if (!node.nodeValue?.trim() || ignored(node.parentElement)) continue;
        visibleTextNodes++;
        visibleTextChars += node.nodeValue.trim().length;
        range.selectNodeContents(node);
        const viewportPinned = isViewportPinned(node.parentElement);
        for (const rect of range.getClientRects()) addBox(rect, false, viewportPinned);
      }

      // Painted cards, table rows, controls and media preserve their intended padding and edges.
      for (const element of body.querySelectorAll('*')) {
        if (ignored(element)) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const style = styleOf(element);
        const border = ['Top', 'Right', 'Bottom', 'Left'].some(side =>
          parseFloat(style[`border${side}Width`]) > 0 && style[`border${side}Style`] !== 'none'
          && style[`border${side}Color`] !== 'rgba(0, 0, 0, 0)');
        const painted = (style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent')
          || style.backgroundImage !== 'none' || border || style.boxShadow !== 'none';
        const tag = element.tagName.toUpperCase();
        const visualMedia = /^(IMG|VIDEO|CANVAS|SVG)$/.test(tag);
        const media = visualMedia || /^(IFRAME|INPUT|BUTTON|SELECT|TEXTAREA)$/.test(tag);
        // 影子 DOM（Web Component）内部无法遍历，用宿主元素外框防止整页截图裁掉组件内容。
        const component = Boolean(element.shadowRoot) || element.tagName.includes('-');
        if (painted || media || component) addBox(rect, true, isViewportPinned(element), visualMedia);
      }
    }

    const contentWidth = contentRight > 0 ? Math.min(scrollWidth, Math.ceil(contentRight + padding)) : scrollWidth;
    const contentHeight = contentBottom > 0 ? Math.min(scrollHeight, Math.ceil(contentBottom + padding)) : scrollHeight;
    return {
      viewportWidth, viewportHeight, scrollWidth, scrollHeight,
      contentWidth, contentHeight,
      hasContentSurface: hasContentSurface || (visibleTextNodes >= 8 && visibleTextChars >= 80),
      scrollX, scrollY,
      zoom: Math.round((vv?.scale || 1) * 100),
    };
  }, { width: args.width, height: args.height });

  // A full-window iframe can hide the actual app DOM from the parent frame. Measure its visible
  // content too, then map that bound through the iframe box into the main page's coordinates.
  let hasLocalContent = result.hasContentSurface;
  for (const frame of page.frames().slice(1)) {
    try {
      const inner = await frameContentBounds(frame);
      if (!inner.hasContent) continue;
      const owner = await frame.frameElement();
      const box = await owner.boundingBox();
      if (!box || box.width <= 0 || box.height <= 0) continue;
      const visibleWidth = Math.min(inner.contentWidth, inner.viewportWidth);
      const visibleHeight = Math.min(inner.contentHeight, inner.viewportHeight);
      const right = result.scrollX + box.x + visibleWidth * (box.width / inner.viewportWidth);
      const bottom = result.scrollY + box.y + visibleHeight * (box.height / inner.viewportHeight);
      const candidateWidth = Math.min(result.scrollWidth, Math.ceil(right));
      const candidateHeight = Math.min(result.scrollHeight, Math.ceil(bottom));
      if (!hasLocalContent) {
        result.contentWidth = candidateWidth;
        result.contentHeight = candidateHeight;
      } else {
        result.contentWidth = Math.max(result.contentWidth, candidateWidth);
        result.contentHeight = Math.max(result.contentHeight, candidateHeight);
      }
      hasLocalContent = true;
    } catch { /* Cross-origin frame unavailable: keep the safe parent-frame bounds. */ }
  }
  result.hasContentSurface = hasLocalContent;
  return result;
}

function guardPixels(cssW, cssH, scale) {
  const w = Math.ceil(cssW * scale), h = Math.ceil(cssH * scale);
  if (w * h > MAX_PIXELS || w > 32000 || h > 32000) {
    throw new Error(`截图区域超过安全像素上限：${w}×${h}；建议使用框选或分段导出`);
  }
}

// 高清倍率是期望值而非强制值：显示器可视区尺寸越大，安全倍率可能越低。
// 例如 2560×1305 在 ×4 下超出 4500 万像素，自动降到 ×3，而不是导出失败。
function chooseCaptureDpr(cssW, cssH, preferred, maxPixels=MAX_PIXELS) {
  if (![cssW,cssH,preferred,maxPixels].every(x=>Number.isFinite(x)&&x>0)) return 0;
  const cap = Math.min(
    preferred,
    Math.floor(Math.sqrt(maxPixels / (cssW * cssH))),
    Math.floor(32000 / cssW),
    Math.floor(32000 / cssH),
  );
  return Math.max(0,cap);
}

function overlayScript(dpr, secret = '') {
  return `(() => {
    // 必须在网页自身脚本运行之前取得并锁定绑定，否则网页可替换 __hdCapture 等函数窃取令牌。
    const handlers = {capture: window.__hdCapture, snapshot: window.__hdSnapshot, vector: window.__hdVector, active: window.__hdActive};
    if (window.top === window) for (const name of ['__hdCapture','__hdSnapshot','__hdVector','__hdActive']) {
      if (typeof window[name] !== 'function') continue;
      try { Object.defineProperty(window, name, {value: window[name], writable: false, configurable: false}); } catch {}
    }
    const mount = () => {
    // 仅允许 PDF 临时空白页禁用工具条，防止普通网页设置全局变量隐藏截图助手。
    if (location.href === 'about:blank' && window.__HD_DISABLE_OVERLAY__ === true) return;
    if (window.top !== window || !document.documentElement || document.getElementById('hd-assistant-root')) return;
    const trustedToken = ${JSON.stringify(secret)};
    const invoke = (which, opts = {}) => handlers[which]({...opts, __hdToken: trustedToken});
    const root = document.createElement('div'); root.id='hd-assistant-root';
    root.style.cssText='position:fixed;top:66px;right:16px;z-index:2147483647;max-width:370px;background:rgba(255,255,255,.97);padding:8px;border:1px solid #94a3b8;border-radius:12px;box-shadow:0 10px 28px #0003;display:flex;gap:5px;flex-wrap:wrap;align-items:center;font:13px system-ui,sans-serif;color:#0f172a';
    const label=document.createElement('span');label.textContent='截图 · 自适应';label.style.cssText='font-weight:700;padding:5px';root.append(label);
    const status=document.createElement('span');status.style.cssText='width:100%;font:11px system-ui;color:#64748b;overflow-wrap:anywhere;word-break:break-word';status.textContent='截图自动隐藏工具条 · 文件保存到 output 目录';
    const showSaved=r=>{status.textContent=(r.filePaths?.length>1?'已保存 '+r.filePaths.length+' 张：':'已保存：')+
      (r.filePath||r.companionPngPath||'完成')+(r.effectiveDpr?' · 实际输出倍率 ×'+r.effectiveDpr:'');};
    const actionBtns=[];
    const setBusy=busy=>{for(const btn of actionBtns)btn.disabled=busy;};
    const makeBtn=(name, act, title)=>{
      const b=document.createElement('button');b.type='button';b.textContent=name;b.title=title||name;
      b.style.cssText='background:#1659c5;border:0;color:white;border-radius:7px;padding:7px 9px;font:12px system-ui;cursor:pointer';
      b.addEventListener('click',async(e)=>{e.preventDefault();e.stopPropagation();if(!e.isTrusted||b.disabled)return;setBusy(true);const old=b.textContent;b.textContent='保存中';
        try {showSaved(await act());b.textContent='完成';}
        catch(err){status.textContent='失败：'+err.message;b.textContent='失败';console.error(err);}
        setTimeout(()=>{b.textContent=old;setBusy(false)},1400);
      });actionBtns.push(b);root.append(b);return b;
    };
    const selectRect=()=>new Promise((resolve,reject)=>{
      const mask=document.createElement('div');mask.id='hd-select-mask';mask.style.cssText='position:fixed;inset:0;z-index:2147483646;cursor:crosshair;background:#0f172a18';
      const tip=document.createElement('span');tip.textContent='拖拽框选需要的区域 · Esc 取消';tip.style.cssText='position:absolute;top:20px;left:50%;transform:translateX(-50%);background:#111827;color:white;padding:9px;border-radius:8px;font:14px system-ui';mask.append(tip);
      const box=document.createElement('div');box.style.cssText='position:absolute;border:2px solid #2563eb;background:#2563eb23;pointer-events:none;display:none';mask.append(box);
      const prev=root.style.visibility;root.style.visibility='hidden';document.documentElement.append(mask);
      const clampX=v=>Math.max(0,Math.min(window.innerWidth,v));
      const clampY=v=>Math.max(0,Math.min(window.innerHeight,v));
      let sx=0,sy=0,pressed=false;
      const cleanup=()=>{window.removeEventListener('keydown',onKey,true);mask.remove();root.style.visibility=prev};
      const onKey=(e)=>{if(e.isTrusted&&e.key==='Escape'){e.preventDefault();cleanup();reject(new Error('框选取消'))}};
      window.addEventListener('keydown',onKey,true);
      mask.addEventListener('pointerdown',e=>{if(!e.isTrusted||e.button!==0)return;e.preventDefault();sx=clampX(e.clientX);sy=clampY(e.clientY);pressed=true;try{mask.setPointerCapture(e.pointerId)}catch{}});
      mask.addEventListener('pointermove',e=>{if(!pressed)return;const cx=clampX(e.clientX),cy=clampY(e.clientY),x=Math.min(sx,cx),y=Math.min(sy,cy),w=Math.abs(sx-cx),h=Math.abs(sy-cy);
        Object.assign(box.style,{display:'block',left:x+'px',top:y+'px',width:w+'px',height:h+'px'});
      });
      mask.addEventListener('pointercancel',()=>{cleanup();reject(new Error('框选取消'))});
      mask.addEventListener('pointerup',e=>{if(!pressed||!e.isTrusted)return;pressed=false;const ex=clampX(e.clientX),ey=clampY(e.clientY);const rect={x:Math.round(Math.min(sx,ex)),y:Math.round(Math.min(sy,ey)),width:Math.round(Math.abs(sx-ex)),height:Math.round(Math.abs(sy-ey))};cleanup();
        if(rect.width<20||rect.height<20)reject(new Error('选区太小'));else resolve(rect);
      });
    });
    makeBtn('当前屏PNG',()=>invoke('capture', {}),'截取当前浏览器实际可见画面，按实时倍率输出');
    makeBtn('框选PNG',async()=>invoke('capture', {rect:await selectRect()}),'按拖选范围，从浏览器真实可见画面裁剪，不使用固定倍率');
    makeBtn('整页PNG',()=>invoke('capture', {fullPage:true}),'整页按安全倍率输出，过长页面自动分段');
    makeBtn('当前屏PDF',()=>invoke('snapshot', {}),'嵌入PNG的视觉快照PDF');
    makeBtn('框选PDF',async()=>invoke('snapshot', {rect:await selectRect()}),'嵌入高清截图的局部PDF');
    makeBtn('打印PDF',()=>invoke('vector', {fullPage:true}),'尽量保留网页文字矢量属性；排版可能变化');
    const hide=document.createElement('button');hide.type='button';hide.textContent='—';hide.title='隐藏/展开工具栏';hide.style.cssText='border:1px solid #94a3b8;border-radius:5px;background:#f1f5f9;padding:5px;cursor:pointer';
    let collapsed=false;
    hide.addEventListener('click',e=>{if(!e.isTrusted)return;e.preventDefault();e.stopPropagation();collapsed=!collapsed;[...root.children].forEach(c=>{if(c!==label&&c!==hide)c.style.display=collapsed?'none':''});hide.textContent=collapsed?'+':'—'});
    root.append(hide);root.append(status);document.documentElement.append(root);
    if(!window.__HD_SHOT_HOTKEY_SET__){window.__HD_SHOT_HOTKEY_SET__=true;
      window.addEventListener('keydown',async(e)=>{
        if(!e.isTrusted||e.repeat||e.metaKey||document.getElementById('hd-select-mask'))return;
        const hot=(e.altKey&&e.shiftKey)||(e.ctrlKey&&e.altKey);if(!hot)return;
        let work=null;
        if(e.code==='KeyS')work=()=>invoke('capture', {});
        else if(e.code==='KeyF')work=()=>invoke('capture', {fullPage:true});
        else if(e.code==='KeyP')work=()=>invoke('snapshot', {});
        if(work){e.preventDefault();status.textContent='保存中…';try{showSaved(await work())}catch(err){status.textContent='失败：'+err.message;console.error('[截图失败]',err)}}
      },true);
      // 告知控制台用户正在操作哪个标签页，使控制台命令截到正确页面。
      let lastActive=0;
      const reportActive=e=>{if(!e.isTrusted||!handlers.active||Date.now()-lastActive<500)return;lastActive=Date.now();
        Promise.resolve(handlers.active({__hdToken:trustedToken})).catch(()=>{});};
      for(const type of ['pointermove','pointerdown','keydown','wheel'])window.addEventListener(type,reportActive,{capture:true,passive:true});
    }
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, {once: true});
    else mount();
  })();`;
}

async function hiddenToolbar(page, action) {
  // 元素使用明确的 ID，截图时隐藏工具条和框选遮罩，保证图片不是“软件里带了截图按钮”。
  const marks = await page.evaluate(() => {
    const saved = {};
    let found = false;
    for (const id of ['hd-assistant-root', 'hd-select-mask']) {
      const el = document.getElementById(id);
      if (!el) continue;
      saved[id] = el.style.visibility;
      el.style.visibility = 'hidden';
      found = true;
    }
    return found ? saved : null;
  }).catch(() => null);
  const hasOverlay = marks !== null;
  const waitForPaint = () => page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  })).catch(() => {});
  if (hasOverlay) await waitForPaint();
  try { return await action(); }
  finally {
    if (hasOverlay) {
      await page.evaluate((saved) => {
        for (const [id, previous] of Object.entries(saved)) {
          const el = document.getElementById(id);
          if (el) el.style.visibility = previous == null ? '' : previous;
        }
      }, marks).catch(() => {});
      await waitForPaint();
    }
  }
}

// 高倍 CDP 截图可能在 Chrome Ctrl+滚轮缩放后产生“尺寸正确、画面错位”。
// 以 Playwright 的可见画面为基准比较缩略图；若两者不一致则保留原生像素，
// 不将错误画面放大后写入 Word / PDF。
async function compareRenderedImages(page, baseline, candidate) {
  return page.evaluate(async ({baseline,candidate}) => {
    // createImageBitmap 不受网页 CSP 的 img-src 限制；data: 图片在严格 CSP 网站会解码失败。
    const decode = data => createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], {type:'image/png'}));
    const a = await decode(baseline);
    const b = await decode(candidate);
    const canvas=document.createElement('canvas');
    try {
      const sw=48,sh=32;
      canvas.width=sw;canvas.height=sh;
      const g=canvas.getContext('2d',{willReadFrequently:true});
      if (!g) return false;
      const pixels=img=>{
        g.clearRect(0,0,sw,sh);
        g.drawImage(img,0,0,sw,sh);
        return g.getImageData(0,0,sw,sh).data;
      };
      const pa=pixels(a),pb=pixels(b);
      let total=0,large=0,count=0;
      // 忽略缩放时滚动条位置变化及边缘抗锯齿。
      for(let y=2;y<sh-2;y++)for(let x=2;x<sw-2;x++){
        const k=(y*sw+x)*4;
        const v=(Math.abs(pa[k]-pb[k])+Math.abs(pa[k+1]-pb[k+1])+Math.abs(pa[k+2]-pb[k+2]))/3;
        total+=v;if(v>44)large++;count++;
      }
      return total/count <= 20 && large/count <= 0.18;
    } finally {
      a.close();
      b.close();
      canvas.width=0;
      canvas.height=0;
    }
  },{baseline:baseline.toString('base64'),candidate:candidate.toString('base64')});
}

// 原生浏览器画面必须先截取整个可视区，再用 clientX/clientY 坐标裁剪。
// page.screenshot({clip}) 在存在文档滚动或 Chrome 页面缩放时可能被解释成文档坐标，
// 直接用它会让原生回退截图裁到错误位置。
async function playwrightReference(page, {x=0,y=0,width,height,full=false,viewportWidth,viewportHeight}, scale='css') {
  if(full) return page.screenshot({type:'png',fullPage:true,scale,
    animations:'disabled',caret:'hide',timeout:60000});
  // 不使用 Playwright 自动处理的 clip/scale 参数，直接读取当前 Chrome
  // 原生合成表面：页面 80%/125%/150% 缩放由浏览器自行处理。
  // captureBeyondViewport:false 只输出眼睛当前看到的页面，避免文档越界。
  const client=await page.context().newCDPSession(page);
  let viewportPng;
  try {
    const shot=await client.send('Page.captureScreenshot',{
      format:'png',fromSurface:true,captureBeyondViewport:false
    });
    viewportPng=Buffer.from(shot.data,'base64');
  } finally {await client.detach().catch(()=>{});}
  const imageSize=pngSize(viewportPng);
  if(imageSize.width>32000||imageSize.height>32000||
      imageSize.width*imageSize.height>MAX_PIXELS)
    throw new Error('Chrome 可见画面超出内存安全上限，请缩小当前浏览器窗口');
  const viewW=viewportWidth||await page.evaluate(()=>window.innerWidth);
  const viewH=viewportHeight||await page.evaluate(()=>window.innerHeight);
  if(scale==='device'){
    // 高清候选必须在“整个可见画面”层面先与 Chrome 原始渲染对齐，
    // 不能先 CDP.clip 再检查；缩放改变时也不缓存旧倍率。
    const realDpr=await page.evaluate(()=>window.devicePixelRatio).catch(()=>1);
    const expectedW=Math.round(viewW*realDpr);
    const expectedH=Math.round(viewH*realDpr);
    // Chrome 页面缩放时，CDP 原生表面本身已经是实时设备像素（例如 150% 缩放）；
    // 若已达到期望设备分辨率，无需再拍第二张，也不触发误报的降级告警。
    const alreadyDeviceRes=imageSize.width>=expectedW-Math.max(3,expectedW*.025)
      &&imageSize.height>=expectedH-Math.max(3,expectedH*.025);
    if(!alreadyDeviceRes&&expectedW*expectedH<=MAX_PIXELS&&expectedW<=32000&&expectedH<=32000) {
      try {
        const candidate=await page.screenshot({
          type:'png',fullPage:false,scale:'device',
          animations:'disabled',caret:'hide',timeout:60000
        });
        const high=pngSize(candidate);
        const correctSize=Math.abs(high.width-expectedW)<=Math.max(3,expectedW*.025)
          &&Math.abs(high.height-expectedH)<=Math.max(3,expectedH*.025);
        const aligned=correctSize&&await compareRenderedImages(page,viewportPng,candidate);
        if(aligned) viewportPng=candidate;
        else console.warn('[缩放对齐保护] 高清候选与浏览器可见画面不一致，使用原始渲染图');
      } catch(error) {
        console.warn('[缩放对齐保护] 高清截图未通过校验，使用原始渲染图：'+error.message);
      }
    }
  }
  // 视口全图时无需重新编码，最大程度保留原始浏览器输出。
  if(x===0 && y===0 && Math.abs(width-viewW)<1 && Math.abs(height-viewH)<1)
    return viewportPng;
  const result=await page.evaluate(async ({data,x,y,width,height,viewW,viewH})=>{
    // 同上：避免 data: 图片被网页 CSP 拦截导致框选失败。
    const img=await createImageBitmap(new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],{type:'image/png'}));
    const canvas=document.createElement('canvas');
    try {
      const sx=img.width/viewW,sy=img.height/viewH;
      canvas.width=Math.max(1,Math.round(width*sx));
      canvas.height=Math.max(1,Math.round(height*sy));
      const ctx=canvas.getContext('2d');
      if(!ctx)throw new Error('截图回退裁剪画布不可用');
      ctx.drawImage(img,x*sx,y*sy,width*sx,height*sy,0,0,canvas.width,canvas.height);
      return canvas.toDataURL('image/png').split(',')[1];
    } finally {
      img.close();
      canvas.width=0;
      canvas.height=0;
    }
  },{data:viewportPng.toString('base64'),x,y,width,height,viewW,viewH});
  return Buffer.from(result,'base64');
}

async function captureBuffer(page, args, options={}) {
  const sizes = await metrics(page, args);
  // 浏览器页面缩放会改变 CSS 可视区，即便物理窗口宽高没有变化。
  // 不再用 Playwright 的固定 viewportSize（物理布局配置）限制用户框选。
  const viewport = {width:sizes.viewportWidth,height:sizes.viewportHeight};
  // 框选使用浏览器可视区坐标，与可见范围求交集；超出左/上边缘的部分同样要从宽高中扣除。
  let region = null;
  if (options.rect && Number.isFinite(Number(options.rect.width))) {
    const left = Number(options.rect.x)||0, top = Number(options.rect.y)||0;
    const x = Math.max(0, Math.floor(left)), y = Math.max(0, Math.floor(top));
    region = {
      x, y,
      width: Math.min(viewport.width, Math.ceil(left + Number(options.rect.width))) - x,
      height: Math.min(viewport.height, Math.ceil(top + Number(options.rect.height))) - y,
    };
  }
  const docRect=options.documentRect||null; // 内部使用：超长页面分段截图，文档坐标
  const full = Boolean(options.fullPage) && !region && !docRect;
  const startX = docRect ? docRect.x : full ? 0 : sizes.scrollX + (region ? region.x : 0);
  const startY = docRect ? docRect.y : full ? 0 : sizes.scrollY + (region ? region.y : 0);
  // 窗口内容与手动选区始终以浏览器原生视口截图为准，不能让 DOM
  // 自动裁边改变鼠标选区。只有整页模式使用文档内容边界。
  const canTrim = !region && !docRect && full;
  const requestedWidth = docRect ? docRect.width : region ? region.width : full ? sizes.scrollWidth : viewport.width;
  const requestedHeight = docRect ? docRect.height : region ? region.height : full ? sizes.scrollHeight : viewport.height;
  let cssWidth = canTrim && sizes.contentWidth > startX
    ? Math.min(requestedWidth, sizes.contentWidth - startX) : requestedWidth;
  let cssHeight = canTrim && sizes.contentHeight > startY
    ? Math.min(requestedHeight, sizes.contentHeight - startY) : requestedHeight;
  if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || cssWidth < 1 || cssHeight < 1)
    throw new Error('截图区域无效，框选范围必须在浏览器可视区域内');

  // 每一次都读取 Chrome 当前缩放产生的实时 DPR，不缓存初始缩放，
  // 不使用 CDP 的 clip.scale：框选 PNG/PDF 与当前屏优先保证原生画面位置。
  // Playwright 先截真实可见视口，再按鼠标 clientX/clientY 裁剪原始像素。
  if (!full && !docRect) {
    const browserDpr=await page.evaluate(()=>window.devicePixelRatio).catch(()=>1);
    const estimatedPixels=viewport.width*viewport.height*browserDpr*browserDpr;
    const scale=estimatedPixels<=MAX_PIXELS && viewport.width*browserDpr<=32000 &&
      viewport.height*browserDpr<=32000 ? 'device' : 'css';
    const buffer=await playwrightReference(page,{
      x:region?region.x:0,y:region?region.y:0,
      width:cssWidth,height:cssHeight,
      viewportWidth:viewport.width,viewportHeight:viewport.height
    },scale);
    const pixel=pngSize(buffer);
    const effectiveDpr=Math.round(pixel.width/cssWidth*100)/100;
    if (pixel.width*pixel.height>MAX_PIXELS||pixel.width>32000||pixel.height>32000)
      throw new Error('截图实际像素超出安全范围，请缩小框选范围');
    console.log(`[浏览器原生画面] 当前 Chrome DPR=${Number(browserDpr).toFixed(2)}；`+
      `截图像素=${pixel.width}×${pixel.height}；实时输出倍率≈×${effectiveDpr}`+
      (scale==='css'?'（视口过大，已安全降级）':''));
    return {buffer,cssWidth,cssHeight,pixel,full,region,zoom:sizes.zoom,
      effectiveDpr,captureMethod:'playwright-native-'+scale};
  }

  const effectiveDpr=chooseCaptureDpr(cssWidth,cssHeight,args.dpr);
  if(effectiveDpr<1) throw new Error('页面尺寸过大，无法单张保存；请使用整页PNG分段导出或框选PNG');
  guardPixels(cssWidth, cssHeight, effectiveDpr);
  // 只有整页 / 长网页分段继续使用 CDP 文档坐标；普通可见区域
  // 和框选已提前返回，避免浏览器缩放后的混合坐标。
  const clip = full ? {
    x: 0, y: 0, width: cssWidth, height: cssHeight
  } : {
    x: startX,
    y: startY,
    width: cssWidth, height: cssHeight
  };
  const dprBefore = page.viewportSize() ? await page.evaluate(() => window.devicePixelRatio).catch(() => 1) : null;
  const client = await page.context().newCDPSession(page);
  let buffer;
  try {
    // CDP 的 clip 以缩放后的 DIP 为单位，而 metrics() 得到的是 CSS 像素。
    // 不换算时，Chrome 页面缩放 150% 只会截到整页左上角的 2/3。
    const layout = await client.send('Page.getLayoutMetrics');
    const pageZoom = layout.cssVisualViewport?.zoom || layout.visualViewport?.zoom || 1;
    // Measure the screenshot surface itself. window.devicePixelRatio also
    // changes with browser zoom, while CDP's base output scale does not.
    const probeWidth = Math.min(64, viewport.width);
    const probeHeight = Math.min(64, viewport.height);
    const probe = await client.send('Page.captureScreenshot', {
      format:'png', fromSurface:true, captureBeyondViewport:true,
      clip:{x:sizes.scrollX*pageZoom,y:sizes.scrollY*pageZoom,width:probeWidth,height:probeHeight,scale:1}
    });
    const probePixel = pngSize(Buffer.from(probe.data, 'base64'));
    const surfaceScale = (probePixel.width/probeWidth + probePixel.height/probeHeight)/2;
    if (!Number.isFinite(surfaceScale) || surfaceScale <= 0) throw new Error('无法校准浏览器截图倍率');
    const captureScale = effectiveDpr / (surfaceScale * pageZoom);
    const shot = await client.send('Page.captureScreenshot', {
      format:'png', fromSurface:true, captureBeyondViewport:true,
      clip:{x:clip.x*pageZoom,y:clip.y*pageZoom,width:clip.width*pageZoom,height:clip.height*pageZoom,scale:captureScale}
    });
    buffer = Buffer.from(shot.data, 'base64');
  } finally {
    await client.detach().catch(()=>{});
    if (dprBefore !== null) {
      const dprAfter = await page.evaluate(() => window.devicePixelRatio).catch(() => dprBefore);
      if (Math.abs(dprAfter - dprBefore) > 0.01) {
        // Chromium 在固定视口模式下执行 captureBeyondViewport 后可能重置模拟 DPR，触发一次轻量重同步。
        await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: 1, height: 1 }, animations: 'disabled', timeout: 5000 }).catch(() => {});
      }
    }
  }
  const pixel=pngSize(buffer);
  const expectedW=Math.round(cssWidth*effectiveDpr),expectedH=Math.round(cssHeight*effectiveDpr);
  if(Math.abs(pixel.width-expectedW)>Math.max(4,expectedW*.025)
    || Math.abs(pixel.height-expectedH)>Math.max(4,expectedH*.025))
    throw new Error(`截图尺寸异常：实际 ${pixel.width}×${pixel.height}，预期约 ${expectedW}×${expectedH}`);
  return {buffer,cssWidth,cssHeight,pixel,full,region,zoom:sizes.zoom,effectiveDpr,captureMethod:'cdp-verified'};
}

function createName(page, tag, extension, stamp = timestamp()) {
  return `${stamp}-${safeName(page.url())}-${tag}.${extension}`;
}

async function capturePage(page,args,options={}) {
  fs.mkdirSync(args.outDir,{recursive:true});
  // 超长页面单张图片即使降低到 ×1 仍会占用过多内存。
  // 此时自动按文档坐标分段保存多个高清 PNG，不失败、不改变浏览器窗口。
  if(options.fullPage && !options.rect){
    const size=await metrics(page,args);
    const pageWidth=Math.max(1,Math.min(size.scrollWidth,size.contentWidth||size.scrollWidth));
    const pageHeight=Math.max(1,Math.min(size.scrollHeight,size.contentHeight||size.scrollHeight));
    const wholeScale=chooseCaptureDpr(pageWidth,pageHeight,args.dpr);
    if(wholeScale<Math.min(2,args.dpr)){
      const partScale=Math.min(args.dpr,2,Math.floor(32000/pageWidth));
      if(partScale<1) throw new Error('网页过宽，无法安全导出；请调整网页缩放或框选');
      const partHeight=Math.floor(MAX_PIXELS*0.75/(pageWidth*partScale*partScale));
      if(partHeight<100) throw new Error('网页过宽，无法分段导出；请调整网页缩放');
      const parts=Math.ceil(pageHeight/partHeight);
      if(parts>100) throw new Error('网页过长，需要超过100个分段，请分批截图');
      const filePaths=[];
      const batchStamp=timestamp();
      await hiddenToolbar(page, async () => {
        for(let i=0;i<parts;i++){
          const y=i*partHeight;
          const partArgs={...args,dpr:partScale};
          const shot=await captureBuffer(page,partArgs,{
            documentRect:{x:0,y,width:pageWidth,height:Math.min(partHeight,pageHeight-y)}
          });
          const filePath=path.join(args.outDir,createName(page,
            `full-part-${String(i+1).padStart(3,'0')}-of-${String(parts).padStart(3,'0')}-${shot.pixel.width}x${shot.pixel.height}`,'png',batchStamp));
          fs.writeFileSync(filePath,shot.buffer);
          filePaths.push(filePath);
          console.log(`[整页PNG ${i+1}/${parts}] ${filePath}`);
        }
      });
      return {filePath:filePaths[0],filePaths,effectiveDpr:partScale,segments:parts};
    }
  }
  const shot = await hiddenToolbar(page,()=>captureBuffer(page,args,options));
  const type = shot.region ? 'region' : shot.full ? 'full' : 'viewport';
  const filePath=path.join(args.outDir,createName(page,`${type}-${shot.pixel.width}x${shot.pixel.height}`, 'png'));
  fs.writeFileSync(filePath, shot.buffer);
  console.log(`\n[PNG 已保存] ${filePath}\n原始截图像素：${shot.pixel.width}×${shot.pixel.height}，实际高清倍率 ×${shot.effectiveDpr}`);
  return {filePath,actualWidth:shot.pixel.width,actualHeight:shot.pixel.height,effectiveDpr:shot.effectiveDpr};
}

// PDF 导出使用的临时标签页，不应被当作用户正在浏览的页面。使用引用计数避免多标签并发导出时提前清除。
const stagingCounts = new WeakMap();
const isStagingContext = ctx => (stagingCounts.get(ctx) || 0) > 0;

async function snapshotPdf(page,args,options={}) {
  fs.mkdirSync(args.outDir,{recursive:true});
  const shot=await hiddenToolbar(page,()=>captureBuffer(page,args,options));
  const mode=shot.region?'region':'viewport';
  const base=path.join(args.outDir,createName(page,`snapshot-${mode}-${shot.pixel.width}x${shot.pixel.height}`,'pdf'));
  const companionPngPath=base.replace(/\.pdf$/i,'.png');
  fs.writeFileSync(companionPngPath,shot.buffer);
  const context=page.context();
  let temp;
  stagingCounts.set(context,(stagingCounts.get(context)||0)+1);
  try {temp=await context.newPage();} finally {
    const left=(stagingCounts.get(context)||1)-1;
    if(left>0)stagingCounts.set(context,left); else stagingCounts.delete(context);
  }
  try {
    const {cssWidth:w,cssHeight:h}=shot;
    // Persistent browser contexts share their viewport; resizing this temporary page can shrink the source page after a regional PDF export.
    const html=`<!doctype html><html><head><script>window.__HD_DISABLE_OVERLAY__=true</script><style>@page{size:${w}px ${h}px;margin:0}html,body{margin:0;padding:0;width:${w}px;height:${h}px;overflow:hidden}img{width:100%;height:100%;display:block}</style></head><body><img src="data:image/png;base64,${shot.buffer.toString('base64')}"></body></html>`;
    await temp.setContent(html,{waitUntil:'load'});
    // The persistent context also injects the toolbar into newly-created pages.
    // Remove any already-scheduled overlay from the PDF staging page before printing.
    await temp.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const toolbarExcluded=await temp.evaluate(()=>{
      document.getElementById('hd-assistant-root')?.remove();
      return !document.getElementById('hd-assistant-root');
    });
    if(!toolbarExcluded)throw new Error('PDF 临时页面未能隐藏截图工具栏');
    await temp.pdf({path:base,printBackground:true,preferCSSPageSize:true,margin:{top:0,bottom:0,left:0,right:0}});
  } finally {
    await temp.close().catch(()=>{});
    await page.bringToFront().catch(()=>{}); // 关闭临时页后回到用户原来的标签页
  }
  console.log(`\n[快照 PDF 已保存] ${base}\n[同内容 PNG] ${companionPngPath}`);
  return {filePath:base,companionPngPath,toolbarExcluded:true,effectiveDpr:shot.effectiveDpr};
}

async function vectorPdf(page,args,options={}) {
  fs.mkdirSync(args.outDir,{recursive:true});
  const fullPage=Boolean(options.fullPage);
  const size=await metrics(page,args);
  const cssWidth=fullPage?size.scrollWidth:size.viewportWidth;
  const cssHeight=fullPage?size.scrollHeight:size.viewportHeight;
  const filePath=path.join(args.outDir,createName(page,`print-vector-${fullPage?'full':'viewport'}-${cssWidth}x${cssHeight}`,'pdf'));
  await hiddenToolbar(page,async()=>{
    await page.evaluate(({width,height})=>{
      const id='hd-assistant-print-page-size';
      document.getElementById(id)?.remove();
      const style=document.createElement('style');
      style.id=id;
      style.textContent='@page { size: '+width+'px '+height+'px; margin: 0; }';
      (document.head||document.documentElement)?.appendChild(style);
    },{width:cssWidth,height:cssHeight}).catch(()=>{});
    const client=await page.context().newCDPSession(page);
    try {
      // 保持屏幕样式，避免目标站点的 print CSS 把界面隐藏成空白 PDF。
      await client.send('Emulation.setEmulatedMedia',{media:'screen'}).catch(()=>{});
      const result=await client.send('Page.printToPDF',{
        printBackground:true,
        landscape:false,
        paperWidth:Math.max(cssWidth/96,1),
        paperHeight:Math.max(cssHeight/96,1),
        marginTop:0,
        marginBottom:0,
        marginLeft:0,
        marginRight:0,
        scale:1,
        preferCSSPageSize:true,
        displayHeaderFooter:false,
      });
      fs.writeFileSync(filePath,Buffer.from(result.data,'base64'));
    } finally {
      await client.send('Emulation.setEmulatedMedia',{media:''}).catch(()=>{});
      await page.evaluate(()=>document.getElementById('hd-assistant-print-page-size')?.remove()).catch(()=>{});
      await client.detach().catch(()=>{});
    }
  });
  console.log(`\n[打印 PDF 已保存] ${filePath}（保留屏幕样式，矢量内容取决于网页本身）`);
  return {filePath,cssWidth,cssHeight,format:'pdf',fullPage};
}

async function runCommand(page,args,mode) {
  const command=String(mode||'').trim().toLowerCase();
  if(['p','pdf','pdf-snapshot'].includes(command))return snapshotPdf(page,args);
  if(['pv','pdf-vector'].includes(command))return vectorPdf(page,args,{fullPage:false});
  if(['pf','pdf-full'].includes(command))return vectorPdf(page,args,{fullPage:true});
  if(['f','full'].includes(command))return capturePage(page,args,{fullPage:true});
  if(['b','both'].includes(command)){
    const pdf=await snapshotPdf(page,args);
    return {pdf,png:{filePath:pdf.companionPngPath,effectiveDpr:pdf.effectiveDpr}};
  }
  return capturePage(page,args);
}

// Chrome / Edge 运行期间独占用户目录中的 lockfile。
function profileInUse(profileDir) {
  try {fs.closeSync(fs.openSync(path.join(profileDir,'lockfile'),'r+'));return false;}
  catch(e){return e.code==='EBUSY'||e.code==='EPERM'||e.code==='EACCES';}
}

async function launchBrowser(args,profileDir) {
  if(profileInUse(profileDir)) throw new Error('截图助手已经在运行（浏览器登录目录正被占用）。请使用已打开的窗口，或关闭它之后重新启动。');
  const fitScreen=!args.headless&&!args.fixedViewport;
  const base={headless:args.headless,locale:'zh-CN',
    viewport:fitScreen?null:{width:args.width,height:args.height},
    ...(args.headless?{deviceScaleFactor:args.dpr,screen:{width:args.width,height:args.height}}:{}),
    args:fitScreen?['--start-maximized']:[`--window-size=${args.width+30},${args.height+110}`]};
  const options=args.browser==='auto'?['chrome','msedge','chromium']:[args.browser];
  const reasons=[];
  for(const channel of options){
    try {
      const ctx=await chromium.launchPersistentContext(profileDir,{
        ...base,...(channel==='chromium'?{}:{channel}),
        ...(process.env.HD_BROWSER_EXECUTABLE && channel==='chromium' ? {executablePath:process.env.HD_BROWSER_EXECUTABLE} : {})
      });
      console.log(`使用浏览器：${channel==='chrome'?'Google Chrome':channel==='msedge'?'Microsoft Edge':'Playwright Chromium'}`);
      return ctx;
    }catch(e){
      const brief=String(e.message||e).split('\n')[0];reasons.push(`${channel}: ${brief}`);
    }
  }
  throw new Error('找不到可启动的 Chrome / Edge / Chromium 浏览器。请先安装 Chrome 或 Edge；如果使用内置 Chromium，运行 npx playwright install chromium。\n'+reasons.join('\n'));
}

async function main() {
  const args=parseArgs(process.argv);
  if(args.help){console.log(HELP_TEXT);return;}
  if(args.selfTest){
    const assert=require('assert');
    assert.strictEqual(normalizeUrl('www.example.com'),'https://www.example.com/');
    assert.strictEqual(normalizeUrl('localhost:4173'),'http://localhost:4173/');
    assert.strictEqual(normalizeUrl('43.139.69.134:18080'),'http://43.139.69.134:18080/');
    assert.strictEqual(normalizeUrl('192.168.1.20:8080'),'http://192.168.1.20:8080/');
    assert.strictEqual(normalizeUrl(''),DEFAULT_URL);
    assert(!safeName('https://example.org/path?token=abc#hash').includes('token'));
    assert(safeName('https://example.org/%E4%B8%AD%E6%96%87').includes('中文'));
    assert.throws(()=>normalizeUrl('file:///C:/passwords.txt'));
    assert.throws(()=>normalizeUrl('http://example.com/\r\ninject'));
    guardPixels(800,600,4);
    assert.throws(()=>guardPixels(10000,10000,4));
    assert.strictEqual(chooseCaptureDpr(2560,1305,4),3);
    assert.strictEqual(chooseCaptureDpr(2560,1412,4),3);
    assert.strictEqual(chooseCaptureDpr(640,480,4),4);
    assert.strictEqual(chooseCaptureDpr(2560,30000,4),0);
    assert.strictEqual(parseArgs(['','','--help']).help,true);
    assert.throws(()=>parseArgs(['','','-x']));
    assert.throws(()=>parseArgs(['','','--out=']));
    assert.throws(()=>parseArgs(['','','--profile=']));
    assert.strictEqual(profileInUse(path.join(__dirname,'no-such-profile')),false);
    console.log('参数、网址处理与像素限额单元测试通过。');return;
  }
  args.url=await obtainUrl(args);
  fs.mkdirSync(args.outDir,{recursive:true});
  const temporary=Boolean(args.once);
  const profileDir=temporary?path.join(args.profileDir,`once-${process.pid}`):args.profileDir;
  fs.mkdirSync(path.dirname(profileDir),{recursive:true});
  const removeTemporary=()=>{
    if(!temporary)return;
    try{fs.rmSync(profileDir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}
    catch(e){console.warn('临时浏览器目录未能清理：'+profileDir);}
  };
  let ctx;
  try{ctx=await launchBrowser(args,profileDir);}catch(e){removeTemporary();throw e;}
  let closed=false;
  let active=null;
  let commandInput=null;
  let markClosed;
  const closedPromise = new Promise(resolve => {markClosed=resolve;});
  const onSignal=()=>{
    if(closed)return;
    closed=true;
    commandInput?.close();
    ctx.close().catch(()=>{}).finally(()=>{removeTemporary();markClosed();});
  };
  process.once('SIGINT',onSignal);
  process.once('SIGTERM',onSignal);
  ctx.once('close',()=>{
    closed=true;
    process.off('SIGINT',onSignal);
    process.off('SIGTERM',onSignal);
    commandInput?.close();
    markClosed();
    process.stdin.pause();
    console.log('浏览器已关闭，截图助手结束。');
  });
  const token = crypto.randomBytes(24).toString('hex');
  const busyPages = new WeakSet();
  const exclusive = async (page, fn) => {
    if (page.isClosed()) throw new Error('目标标签页已关闭');
    if (busyPages.has(page)) throw new Error('当前截图还在导出中，请稍后再试');
    busyPages.add(page);
    try {return await fn();} finally {busyPages.delete(page);}
  };
  const fromToolbar = (source, options, fn) => {
    if (source.frame !== source.page.mainFrame()) throw new Error('禁止子框架请求截图');
    if (options?.__hdToken !== token) throw new Error('禁止网页脚本直接请求截图，请使用截图工具栏');
    active = source.page;
    return exclusive(source.page, fn);
  };
  await ctx.exposeBinding('__hdActive',(source,opts)=>{
    if(source.frame===source.page.mainFrame()&&opts?.__hdToken===token)active=source.page;
  });
  await ctx.exposeBinding('__hdCapture',(source,opts)=>fromToolbar(source,opts,()=>capturePage(source.page,args,opts||{})));
  await ctx.exposeBinding('__hdSnapshot',(source,opts)=>fromToolbar(source,opts,()=>snapshotPdf(source.page,args,opts||{})));
  await ctx.exposeBinding('__hdVector',(source,opts)=>fromToolbar(source,opts,()=>vectorPdf(source.page,args,opts||{})));
  const barScript = overlayScript(args.dpr,token);
  await ctx.addInitScript({content:barScript});
  const attached = new WeakSet();
  const ensureOverlay = async (p) => {
    const mounted = await p.evaluate(() => Boolean(document.getElementById('hd-assistant-root'))).catch(() => true);
    if (!mounted) await p.evaluate(barScript).catch(() => {});
  };
  const attach = (p) => {
    if (attached.has(p) || isStagingContext(ctx)) return;
    attached.add(p);
    active=p;
    p.on('domcontentloaded',()=>{active=p;ensureOverlay(p);});
  };
  ctx.on('page',attach);
  for (const p of ctx.pages()) attach(p);
  const page=ctx.pages()[0]||await ctx.newPage();attach(page);
  try{
    await page.goto(args.url,{waitUntil:'domcontentloaded',timeout:45000});
    await page.waitForTimeout(500);
    await ensureOverlay(page);
    console.log(`成功打开：${page.url()}`);
  }catch(e){
    if(temporary){await ctx.close().catch(()=>{});removeTemporary(); throw new Error('目标网页未能成功加载，已取消自动截图：'+e.message);}
    console.warn('网页加载遇到问题，浏览器仍可手动输入地址重试：'+e.message);
  }
  if(temporary){
    try{await runCommand(page,args,args.once);}finally{await ctx.close().catch(()=>{});removeTemporary();}
    return;
  }
  console.log(`\n截图保存位置：${args.outDir}`);
  console.log('推荐：页面右上角使用“当前屏PNG”或“框选PNG”，适合放入 Word/PPT。');
  console.log('快捷键：Alt+Shift+S 当前屏PNG，Alt+Shift+F 整页PNG，Alt+Shift+P 快照PDF。');
  console.log('终端命令：回车 截当前屏；p 快照PDF；pv 打印PDF；pf 整页打印PDF；f 整页；b PNG+PDF。');
  console.log('支持浏览器内导航到任何其他网址，关闭浏览器即可结束。\n');
  if(process.stdin.isTTY){
    commandInput = readline.createInterface({input:process.stdin,terminal:false});
    let queue=Promise.resolve();
    commandInput.on('line',input=>{
      queue=queue.then(async()=>{
        if(closed)return;
        const target=(active&&!active.isClosed()?active:ctx.pages().find(p=>!p.isClosed()));
        if(!target){console.error('当前没有可截图的页面');return;}
        try{await exclusive(target,()=>runCommand(target,args,input));}catch(e){console.error('导出失败：'+e.message);}
      });
    });
  }
  await closedPromise;
}

if(require.main===module){main().catch(e=>{console.error('\n错误：'+(e.stack||e.message));process.exitCode=1;});}
module.exports={normalizeUrl,parseArgs,safeName,guardPixels,chooseCaptureDpr,overlayScript,captureBuffer,capturePage,snapshotPdf,vectorPdf,profileInUse};
