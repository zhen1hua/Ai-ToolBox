/**
 * 手机浏览器打开的那个页面。
 *
 * 只有两个动作，对应两个标签：
 *   「来」（电脑 → 手机）：列出电脑上最近复制的 10 条，每条一个「复制」按钮，
 *     点了就把那条内容塞进手机剪贴板。
 *   「往」（手机 → 电脑）：手机发过的最近 10 条，每条一个「发送」按钮；
 *     顶上的输入框用来发新内容。
 *
 * 为什么每个动作都要点一下：手机浏览器在 http（非安全上下文）下不允许页面
 * 主动读写剪贴板，只有用户手势里的 paste 事件和 execCommand('copy') 能用。
 * 这不是实现偷懒，是浏览器的硬限制，所以文案里要写清楚「长按粘贴」。
 *
 * 页面不引用任何外部资源（没有 CDN、没有字体文件），断网环境下只有局域网也照样打开。
 */

export function renderWebPage(deviceName: string): string {
  const safeName = deviceName
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#111418">
<title>小马过河Ai-ToolBox 剪贴板</title>
<style>
  :root {
    --bg: #f6f7f9;
    --card: #ffffff;
    --text: #1a1d21;
    --muted: #6b7280;
    --border: #e3e6ea;
    --primary: #2f6fed;
    --primary-text: #ffffff;
    --ok: #12855b;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111418;
      --card: #191d23;
      --text: #e7eaee;
      --muted: #9aa4b2;
      --border: #2a2f37;
      --primary: #4c8bff;
      --primary-text: #0b1220;
      --ok: #3fbf8a;
    }
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 15px;
    line-height: 1.5;
    padding: 0 0 env(safe-area-inset-bottom);
  }
  .bar {
    position: sticky; top: 0; z-index: 5;
    padding: 12px 16px 10px;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
  }
  .bar__title { font-size: 16px; font-weight: 600; }
  .bar__sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .tabs { display: flex; gap: 8px; padding: 12px 16px 4px; }
  .tab {
    flex: 1; padding: 10px 8px;
    border: 1px solid var(--border); border-radius: 10px;
    background: var(--card); color: var(--muted);
    font-size: 14px; font-weight: 600;
  }
  .tab.is-active { color: var(--primary-text); background: var(--primary); border-color: var(--primary); }
  .pane { padding: 8px 16px 24px; }
  .hint { color: var(--muted); font-size: 12px; margin: 8px 0; }
  .list { list-style: none; margin: 8px 0 0; padding: 0; }
  .row {
    display: flex; align-items: center; gap: 10px;
    padding: 12px; margin-bottom: 8px;
    background: var(--card); border: 1px solid var(--border); border-radius: 12px;
  }
  .row__main { min-width: 0; flex: 1; }
  .row__text {
    font-size: 14px; word-break: break-word;
    display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
  }
  .row__meta { font-size: 11px; color: var(--muted); margin-top: 4px; }
  button {
    font: inherit;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--card);
    color: var(--text);
    padding: 9px 14px;
    min-height: 40px;
  }
  button:disabled { opacity: .45; }
  .primary { background: var(--primary); border-color: var(--primary); color: var(--primary-text); font-weight: 600; }
  .compose { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
  textarea {
    width: 100%; min-height: 76px; resize: vertical;
    padding: 12px; font: inherit; color: var(--text);
    background: var(--card); border: 1px solid var(--border); border-radius: 12px;
  }
  .pair { padding: 24px 16px; display: flex; flex-direction: column; gap: 12px; }
  .pair input {
    width: 100%; padding: 14px 16px; font-size: 24px; letter-spacing: 8px; text-align: center;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    background: var(--card); color: var(--text);
    border: 1px solid var(--border); border-radius: 12px;
  }
  .img-wrap { margin-top: 10px; text-align: center; }
  .img-wrap img { max-width: 100%; border-radius: 12px; border: 1px solid var(--border); }
  .toast {
    position: fixed; left: 50%; bottom: 32px; transform: translateX(-50%) translateY(20px);
    background: #000c; color: #fff; padding: 10px 16px; border-radius: 999px;
    font-size: 13px; opacity: 0; pointer-events: none; transition: all .18s ease;
    max-width: 80vw; text-align: center;
  }
  .toast.is-on { opacity: 1; transform: translateX(-50%) translateY(0); }
  .empty { color: var(--muted); font-size: 13px; padding: 16px 0; }
</style>
</head>
<body>
<div class="bar">
  <div class="bar__title">小马过河Ai-ToolBox 剪贴板</div>
  <div class="bar__sub" id="status">正在连接电脑…</div>
</div>

<main id="main" hidden>
  <nav class="tabs">
    <button class="tab is-active" id="tab-in" type="button">来 · 电脑→手机</button>
    <button class="tab" id="tab-out" type="button">往 · 手机→电脑</button>
  </nav>

  <section class="pane" id="pane-in">
    <div class="hint">电脑上最近复制的 10 条，点「复制」就进手机剪贴板。</div>
    <ul class="list" id="in-list"></ul>
    <div class="img-wrap" id="img-wrap" hidden>
      <img id="img" alt="电脑上的图片">
      <div class="hint">长按图片可以保存到相册</div>
    </div>
  </section>

  <section class="pane" id="pane-out" hidden>
    <div class="hint">长按输入框粘贴手机剪贴板的内容，粘完就会自动发出去。</div>
    <div class="compose">
      <textarea id="compose" placeholder="长按这里粘贴，或直接输入要发到电脑内容"></textarea>
      <button class="primary" id="send-btn" type="button">发送到电脑</button>
      <button class="primary" id="img-btn" type="button">发图片</button>
      <input id="img-input" type="file" accept="image/*" hidden>
    </div>
    <div class="hint">手机最近发过的 10 条，点「发送」可以再发一次。</div>
    <ul class="list" id="out-list"></ul>
  </section>
</main>

<section class="pair" id="pair" hidden>
  <p class="hint" id="pair-error"></p>
  <p class="hint">请在电脑上打开「设置 → 局域网剪贴板」，用手机浏览器重新扫描二维码打开本页。</p>
</section>

<div class="toast" id="toast"></div>

<script>
(function () {
  var TOKEN_KEY = 'xiaoma.lan.token';
  var OUT_KEY = 'xiaoma.lan.out';
  var OUT_LIMIT = 10;
  var DEVICE = ${JSON.stringify(safeName)};

  var token = '';
  var outList = [];

  function el(id) { return document.getElementById(id); }

  var toastTimer = 0;
  function toast(text) {
    var box = el('toast');
    box.textContent = text;
    box.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { box.classList.remove('is-on'); }, 1800);
  }

  function setStatus(text) { el('status').textContent = text; }

  function timeText(at) {
    var d = new Date(at || Date.now());
    var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function request(path, options) {
    var opt = options || {};
    var sep = path.indexOf('?') === -1 ? '?' : '&';
    var url = path + sep + 'token=' + encodeURIComponent(token);
    return fetch(url, opt).then(function (res) {
      if (res.status === 401) {
        token = '';
        localStorage.removeItem(TOKEN_KEY);
        showPair('连接已失效，请重新扫描电脑上的二维码');
        return Promise.reject(new Error('unauthorized'));
      }
      return res.json();
    });
  }

  /* ── 配对 ───────────────────────────────────────── */

  function showPair(message) {
    el('main').hidden = true;
    el('pair').hidden = false;
    el('pair-error').textContent = message || '';
    setStatus('未连接');
  }

  function showMain() {
    el('pair').hidden = true;
    el('main').hidden = false;
    setStatus('已连接 ' + DEVICE);
  }

  function pair(ticket) {
    el('pair-error').textContent = '';
    return fetch('/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: ticket, label: '手机浏览器' })
    }).then(function (res) { return res.json(); }).then(function (data) {
      if (!data.ok) {
        el('pair-error').textContent = data.error || '连接失败';
        return Promise.reject(new Error(data.error || 'pair failed'));
      }
      token = data.token;
      localStorage.setItem(TOKEN_KEY, token);
      showMain();
      loadInbox();
      toast('已连接');
      return null;
    });
  }

  /* ── 剪贴板 ─────────────────────────────────────── */

  function legacyCopy(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(area);
    return ok;
  }

  function copyToPhone(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () {
        return legacyCopy(text);
      });
    }
    return Promise.resolve(legacyCopy(text));
  }

  function sendText(text) {
    if (!text || !text.trim()) { toast('没有内容可发送'); return Promise.reject(new Error('empty')); }
    return request('/api/send', {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=utf-8' },
      body: text
    }).then(function (data) {
      if (!data.ok) { toast(data.error || '发送失败'); return; }
      rememberOut('text', text);
      toast('已发送到电脑');
    });
  }

  function sendImage(file) {
    return request('/api/send', {
      method: 'POST',
      headers: { 'content-type': file.type || 'image/png' },
      body: file
    }).then(function (data) {
      if (!data.ok) { toast(data.error || '图片发送失败'); return; }
      rememberOut('image', '');
      toast('图片已发送到电脑');
    });
  }

  /* ── 往：本地保存最近 10 条 ─────────────────────── */

  function loadOut() {
    try {
      var raw = JSON.parse(localStorage.getItem(OUT_KEY) || '[]');
      outList = Array.isArray(raw) ? raw.slice(0, OUT_LIMIT) : [];
    } catch (e) {
      outList = [];
    }
    renderOut();
  }

  function rememberOut(kind, text) {
    var preview = kind === 'image' ? '图片' : text.replace(/\\s+/g, ' ').trim().slice(0, 80);
    outList.unshift({ id: Date.now(), kind: kind, text: text, preview: preview || '（空）', at: Date.now() });
    outList = outList.slice(0, OUT_LIMIT);
    localStorage.setItem(OUT_KEY, JSON.stringify(outList));
    renderOut();
  }

  function renderOut() {
    var list = el('out-list');
    list.innerHTML = '';
    if (!outList.length) {
      list.appendChild(emptyRow('还没有发送过内容'));
      return;
    }
    outList.forEach(function (item) {
      var row = document.createElement('li');
      row.className = 'row';

      var main = document.createElement('div');
      main.className = 'row__main';
      var text = document.createElement('div');
      text.className = 'row__text';
      text.textContent = item.preview;
      var meta = document.createElement('div');
      meta.className = 'row__meta';
      meta.textContent = timeText(item.at) + ' · 手机发出';
      main.appendChild(text);
      main.appendChild(meta);

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = item.kind === 'image' ? '图片' : '发送';
      btn.disabled = item.kind === 'image' || !item.text;
      btn.addEventListener('click', function () {
        sendText(item.text).then(renderOut).catch(function () {});
      });

      row.appendChild(main);
      row.appendChild(btn);
      list.appendChild(row);
    });
  }

  /* ── 来：电脑最近 10 条 ─────────────────────────── */

  function emptyRow(text) {
    var row = document.createElement('li');
    row.className = 'empty';
    row.textContent = text;
    return row;
  }

  function loadInbox() {
    return request('/api/inbox').then(function (data) {
      if (!data.ok) return;
      renderInbox(data.items || []);
    }).catch(function () {});
  }

  function renderInbox(items) {
    var list = el('in-list');
    list.innerHTML = '';
    if (!items.length) {
      list.appendChild(emptyRow('电脑那边还没有复制内容'));
      return;
    }
    items.forEach(function (item) {
      var row = document.createElement('li');
      row.className = 'row';

      var main = document.createElement('div');
      main.className = 'row__main';
      var text = document.createElement('div');
      text.className = 'row__text';
      text.textContent = item.preview;
      var meta = document.createElement('div');
      meta.className = 'row__meta';
      meta.textContent = timeText(item.at) + (item.kind === 'image' ? ' · 图片' : '');
      main.appendChild(text);
      main.appendChild(meta);

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'primary';
      btn.textContent = '复制';
      btn.addEventListener('click', function () {
        copyItem(item.id, btn);
      });

      row.appendChild(main);
      row.appendChild(btn);
      list.appendChild(row);
    });
  }

  function copyItem(id, btn) {
    btn.disabled = true;
    request('/api/item/' + id).then(function (data) {
      if (!data.ok) { toast(data.error || '这条记录已失效'); return null; }
      if (data.kind === 'image') {
        var wrap = el('img-wrap');
        var img = el('img');
        img.src = '/api/item/' + id + '/image?token=' + encodeURIComponent(token);
        wrap.hidden = false;
        toast('长按图片保存到相册');
        return null;
      }
      return copyToPhone(data.text).then(function (ok) {
        toast(ok ? '已复制到手机剪贴板' : '复制失败，请长按文字手动复制');
      });
    }).catch(function () {}).then(function () {
      btn.disabled = false;
    });
  }

  /* ── 事件绑定 ───────────────────────────────────── */

  el('tab-in').addEventListener('click', function () {
    el('tab-in').classList.add('is-active');
    el('tab-out').classList.remove('is-active');
    el('pane-in').hidden = false;
    el('pane-out').hidden = true;
    loadInbox();
  });
  el('tab-out').addEventListener('click', function () {
    el('tab-out').classList.add('is-active');
    el('tab-in').classList.remove('is-active');
    el('pane-out').hidden = false;
    el('pane-in').hidden = true;
  });

  el('send-btn').addEventListener('click', function () {
    sendText(el('compose').value).then(function () {
      el('compose').value = '';
    }).catch(function () {});
  });

  /* ── 发图片：从相册选或直接拍 ──────────────────── */

  var imgInput = el('img-input');
  el('img-btn').addEventListener('click', function () {
    imgInput.value = '';
    imgInput.click();
  });
  imgInput.addEventListener('change', function () {
    var file = imgInput.files && imgInput.files[0];
    if (!file) return;
    if (!/^image[/]/.test(file.type)) { toast('请选择图片文件'); return; }
    sendImage(file).catch(function () {});
  });

  var compose = el('compose');
  compose.addEventListener('paste', function (event) {
    var files = event.clipboardData && event.clipboardData.files;
    if (files && files.length && /^image\\//.test(files[0].type)) {
      event.preventDefault();
      sendImage(files[0]).catch(function () {});
      return;
    }
    var text = event.clipboardData ? event.clipboardData.getData('text') : '';
    if (text) {
      // 粘贴即发送：这是浏览器下能做到的最少步数
      event.preventDefault();
      compose.value = text;
      sendText(text).then(function () { compose.value = ''; }).catch(function () {});
    }
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && token) loadInbox();
  });

  /* ── 启动 ───────────────────────────────────────── */

  function boot() {
    loadOut();
    var hash = location.hash || '';
    var ticket = '';
    if (hash.indexOf('#t=') === 0) {
      ticket = hash.slice(3);
      // 票据只用来换令牌，换完就从地址栏抹掉，避免截图或转发时泄漏
      history.replaceState(null, '', location.pathname);
    }
    if (ticket) {
      pair(ticket).catch(function () { showPair('二维码已过期，请在电脑上刷新二维码'); });
      return;
    }
    var saved = localStorage.getItem(TOKEN_KEY) || '';
    if (!saved) { showPair(''); return; }
    token = saved;
    showMain();
    loadInbox().catch(function () {});
  }

  boot();
})();
</script>
</body>
</html>`;
}
