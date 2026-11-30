(function () {
  'use strict';

  /* ========== 常量 ========== */
  var STORAGE_MIN = 9460;        // Storage 最低客户端 9.46.0
  var ALBUM_MIN = 9420;          // saveImageToPhotosAlbum 最低 9.42
  var WININFO_MIN = 9490;        // getWindowInfo 最低 9.49
  var KEY_ITEMS = 'gz_items_v1';
  var KEY_LAYOUT = 'gz_layout_v1';
  var PHOTO_PREFIX = 'gz_photo_';
  var PAGE_SIZE = 24;
  var BASE_ITEM_PCT = 24;        // 单件谷子基准宽度（窗口宽度百分比）
  var MAX_PLACEMENTS = 40;
  var PHOTO_MAX_SIDE = 512;
  var PHOTO_QUALITY = 0.75;
  var SAVE_DEBOUNCE_MS = 300;

  var BAG_STYLES = {
    pink:  { bg: '#FFE3EC', border: '#FF9FB8', stitch: 'rgba(255,255,255,0.85)', phA: '#FFD9E3', phB: '#FFE9D6', phC: '#E8879F' },
    black: { bg: '#33333B', border: '#55555F', stitch: 'rgba(255,255,255,0.5)',  phA: '#4A4A55', phB: '#5A5A66', phC: '#C9C9D6' },
    cream: { bg: '#FFF1DC', border: '#E8C89A', stitch: 'rgba(255,255,255,0.9)',  phA: '#FFE9C9', phB: '#FFF6E8', phC: '#C9A45B' }
  };

  var CATS = ['吧唧', '亚克力', '立牌', '毛绒', '透卡', '色纸', '其他'];

  /* ========== 状态 ========== */
  var state = {
    items: [],                 // {id,name,cat,series,price,qty,note,hasPhoto,updatedAt}
    placements: [],            // {pid,id,x,y,scale,rot}
    style: 'pink',
    selectedPid: null,
    visibleCount: PAGE_SIZE,
    search: '',
    storageMode: 'unknown',    // 'container' | 'session' | 'blocked'
    photoCache: {},            // itemId -> dataURL
    editingId: null,
    pendingPhoto: null,        // dataURL | null（编辑时新选）
    photoDirty: false,
    photoCleared: false
  };

  var saveTimer = null;
  var toastTimer = null;
  var searchTimer = null;

  /* ========== 工具 ========== */
  function $(id) { return document.getElementById(id); }

  function uid(prefix) {
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 2200);
  }

  function firstChar(name) {
    var s = (name || '').trim();
    return s ? s.charAt(0) : '谷';
  }

  /* ========== 客户端版本（按在线文档 §3.6） ========== */
  function readBuildVersion(launchOptions) {
    var env = launchOptions && launchOptions.miniToolEnv;
    var value = env && env.buildVersion;
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (!/^[1-9]\d{6,}$/.test(String(value))) return null;
    var v = Number(value);
    return Number.isSafeInteger(v) ? v : null;
  }

  function getBuildVersion() {
    var xhs = window.xhs;
    var sync = readBuildVersion(xhs && xhs.launchOptions);
    if (sync !== null) return Promise.resolve(sync);
    var mt = xhs && xhs.miniTool;
    if (!mt || typeof mt.getLaunchOptions !== 'function') return Promise.resolve(null);
    try {
      return Promise.resolve(mt.getLaunchOptions()).then(function (lo) {
        return readBuildVersion(lo);
      }, function () { return null; });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function clientAtLeast(buildVersion, min) {
    if (buildVersion === null) return false;
    var client = Math.floor(buildVersion / 1000);
    return client >= min;
  }

  /* ========== 容器存储（无浏览器存储回退） ========== */
  function storageReady() {
    return state.storageMode === 'container';
  }

  function initStorageMode(buildVersion) {
    var mt = window.xhs && window.xhs.miniTool;
    if (!mt || typeof mt.setStorage !== 'function' || typeof mt.getStorage !== 'function') {
      state.storageMode = 'session';
      return;
    }
    if (buildVersion === null || !clientAtLeast(buildVersion, STORAGE_MIN)) {
      state.storageMode = 'session';
      return;
    }
    state.storageMode = 'container';
  }

  function getStore(key) {
    var mt = window.xhs.miniTool;
    try {
      return Promise.resolve(mt.getStorage({ key: key })).then(function (res) {
        if (!res || res.errMsg !== 'getStorage:ok') return { ok: false, value: null };
        var raw = res.data;
        if (raw === null || raw === undefined || raw === '') return { ok: true, value: null };
        try {
          return { ok: true, value: JSON.parse(raw) };
        } catch (e) {
          return { ok: false, value: null, corrupt: true };
        }
      }, function () { return { ok: false, value: null }; });
    } catch (e) {
      return Promise.resolve({ ok: false, value: null });
    }
  }

  function setStore(key, value) {
    var mt = window.xhs.miniTool;
    var raw;
    try {
      raw = JSON.stringify(value);
    } catch (e) {
      return Promise.resolve(false);
    }
    try {
      return Promise.resolve(mt.setStorage({ key: key, data: raw })).then(function (res) {
        return !!(res && res.errMsg === 'setStorage:ok');
      }, function () { return false; });
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function removeStore(key) {
    var mt = window.xhs.miniTool;
    if (typeof mt.removeStorage !== 'function') return Promise.resolve(true);
    try {
      return Promise.resolve(mt.removeStorage({ key: key })).then(function () {
        return true;
      }, function () { return false; });
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  var loadCorrupted = false;

  /* ========== 持久化调度 ========== */
  function scheduleSave() {
    if (!storageReady()) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
  }

  function flushSave() {
    saveTimer = null;
    if (!storageReady()) return;
    setStore(KEY_ITEMS, state.items).then(function (ok) {
      if (!ok) toast('藏品保存失败，数据仍在本会话保留');
    });
    setStore(KEY_LAYOUT, { style: state.style, placements: state.placements }).then(function (ok) {
      if (!ok) toast('排版保存失败，数据仍在本会话保留');
    });
  }

  function savePhoto(itemId, dataUrl) {
    if (!storageReady()) return Promise.resolve(false);
    return setStore(PHOTO_PREFIX + itemId, dataUrl);
  }

  function dropPhoto(itemId) {
    if (!storageReady()) return Promise.resolve(false);
    return removeStore(PHOTO_PREFIX + itemId);
  }

  /* ========== 照片处理 ========== */
  function downscale(file) {
    return new Promise(function (resolve, reject) {
      if (!file || !/^image\//.test(file.type)) {
        reject(new Error('请选择图片文件'));
        return;
      }
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('读取图片失败')); };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error('图片解析失败')); };
        img.onload = function () {
          var w = img.naturalWidth, h = img.naturalHeight;
          if (!w || !h) { reject(new Error('图片尺寸无效')); return; }
          var scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(w, h));
          var cw = Math.max(1, Math.round(w * scale));
          var ch = Math.max(1, Math.round(h * scale));
          var canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          var out;
          try {
            out = canvas.toDataURL('image/jpeg', PHOTO_QUALITY);
          } catch (e) {
            reject(new Error('图片压缩失败'));
            return;
          }
          resolve(out);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function photoOf(item) {
    if (!item || !item.hasPhoto) return Promise.resolve(null);
    if (state.photoCache[item.id]) return Promise.resolve(state.photoCache[item.id]);
    if (!storageReady()) return Promise.resolve(null);
    return getStore(PHOTO_PREFIX + item.id).then(function (r) {
      if (r.ok && typeof r.value === 'string' && r.value) {
        state.photoCache[item.id] = r.value;
        return r.value;
      }
      return null;
    });
  }

  /* ========== 渲染：统计 ========== */
  function renderStats() {
    var styles = state.items.length;
    var pieces = 0;
    var value = 0;
    for (var i = 0; i < state.items.length; i++) {
      var it = state.items[i];
      var q = Number(it.qty) || 0;
      pieces += q;
      value += (Number(it.price) || 0) * q;
    }
    $('stat-styles').textContent = String(styles);
    $('stat-pieces').textContent = String(pieces);
    $('stat-value').textContent = '¥' + (Math.round(value * 100) / 100);
  }

  function filteredItems() {
    var q = state.search.trim().toLowerCase();
    if (!q) return state.items;
    var out = [];
    for (var i = 0; i < state.items.length; i++) {
      var it = state.items[i];
      var hay = ((it.name || '') + ' ' + (it.series || '') + ' ' + (it.cat || '')).toLowerCase();
      if (hay.indexOf(q) !== -1) out.push(it);
    }
    return out;
  }

  /* ========== 渲染：藏品网格 ========== */
  function buildThumb(item, cls) {
    var thumb = document.createElement('div');
    thumb.className = cls;
    var ph = document.createElement('div');
    ph.className = 'ph';
    var span = document.createElement('span');
    span.textContent = firstChar(item.name || item.cat);
    ph.appendChild(span);
    thumb.appendChild(ph);
    if (item.hasPhoto) {
      photoOf(item).then(function (url) {
        if (!url || !thumb.parentNode) return;
        if (thumb.querySelector('img')) return;
        var img = document.createElement('img');
        img.alt = '';
        img.src = url;
        thumb.appendChild(img);
      });
    }
    return thumb;
  }

  function renderGrid() {
    var grid = $('item-grid');
    grid.textContent = '';
    var list = filteredItems();
    var status = $('collect-status');

    if (state.storageMode === 'blocked') {
      status.textContent = '本地数据读取失败，为保护原数据已暂停保存；可继续浏览，重新打开后重试。';
    } else if (state.storageMode === 'session') {
      status.textContent = '当前环境不支持容器存储（需客户端 9.46+），数据仅保留在本次会话。';
    } else {
      status.textContent = state.items.length
        ? '已收录 ' + state.items.length + ' 款谷子'
        : '';
    }

    if (!list.length) {
      var empty = document.createElement('p');
      empty.className = 'tray-empty';
      empty.textContent = state.items.length ? '没有匹配的谷子' : '还没有谷子，点右上「添加谷子」开始收藏吧';
      grid.appendChild(empty);
      grid.setAttribute('aria-busy', 'false');
      return;
    }

    var end = Math.min(list.length, state.visibleCount);
    var frag = document.createDocumentFragment();
    for (var i = 0; i < end; i++) {
      (function (item) {
        var card = document.createElement('button');
        card.type = 'button';
        card.className = 'item-card';

        card.appendChild(buildThumb(item, 'thumb'));

        var meta = document.createElement('div');
        meta.className = 'meta';

        var nm = document.createElement('div');
        nm.className = 'nm';
        nm.textContent = item.name;
        meta.appendChild(nm);

        var sub = document.createElement('div');
        sub.className = 'sub';
        sub.textContent = [item.cat, item.series].filter(Boolean).join(' · ') || '未分类';
        meta.appendChild(sub);

        var pr = document.createElement('div');
        pr.className = 'pr';
        pr.textContent = '¥' + (Number(item.price) || 0);
        var em = document.createElement('em');
        em.textContent = '×' + (Number(item.qty) || 1);
        pr.appendChild(em);
        meta.appendChild(pr);

        card.appendChild(meta);
        card.addEventListener('click', function () { openModal(item.id); });
        frag.appendChild(card);
      })(list[i]);
    }
    grid.appendChild(frag);
    grid.setAttribute('aria-busy', 'false');

    if (list.length > end) {
      var more = document.createElement('div');
      more.className = 'more-row';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-ghost';
      btn.textContent = '加载更多（剩余 ' + (list.length - end) + '）';
      btn.addEventListener('click', function () {
        state.visibleCount += PAGE_SIZE;
        renderGrid();
      });
      more.appendChild(btn);
      grid.appendChild(more);
    }
  }

  /* ========== 渲染：托盘 ========== */
  function renderTray() {
    var tray = $('tray');
    tray.textContent = '';
    if (!state.items.length) {
      var hint = document.createElement('p');
      hint.className = 'tray-empty';
      hint.textContent = '先去藏品库添加谷子吧';
      tray.appendChild(hint);
      return;
    }
    var frag = document.createDocumentFragment();
    for (var i = 0; i < state.items.length; i++) {
      (function (item) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tray-item';
        btn.title = item.name;
        btn.appendChild(buildThumb(item, 'tb'));
        btn.addEventListener('click', function () { addToBag(item.id); });
        frag.appendChild(btn);
      })(state.items[i]);
    }
    tray.appendChild(frag);
  }

  /* ========== 渲染：痛包 ========== */
  function findItem(id) {
    for (var i = 0; i < state.items.length; i++) {
      if (state.items[i].id === id) return state.items[i];
    }
    return null;
  }

  function findPlacement(pid) {
    for (var i = 0; i < state.placements.length; i++) {
      if (state.placements[i].pid === pid) return state.placements[i];
    }
    return null;
  }

  function applyPlacementStyle(el, p) {
    el.style.left = p.x + '%';
    el.style.top = p.y + '%';
    el.style.width = (BASE_ITEM_PCT * p.scale) + '%';
    el.style.transform = 'translate(-50%, -50%) rotate(' + p.rot + 'deg)';
  }

  function renderBag() {
    var box = $('bag-items');
    box.textContent = '';
    $('bag-box').className = 'bag-box style-' + state.style;

    if (!state.placements.length) {
      var empty = document.createElement('p');
      empty.className = 'bag-empty';
      empty.textContent = '点击下方谷子放入痛包，拖动摆到喜欢的位置';
      box.appendChild(empty);
    }

    var frag = document.createDocumentFragment();
    for (var i = 0; i < state.placements.length; i++) {
      var p = state.placements[i];
      var item = findItem(p.id);
      if (!item) continue;
      var el = document.createElement('div');
      el.className = 'bag-item' + (state.selectedPid === p.pid ? ' selected' : '');
      el.setAttribute('data-pid', p.pid);
      applyPlacementStyle(el, p);

      if (item.hasPhoto) {
        var phWrap = document.createElement('div');
        phWrap.className = 'ph-b';
        var sp = document.createElement('span');
        sp.textContent = firstChar(item.name);
        phWrap.appendChild(sp);
        el.appendChild(phWrap);
        (function (node, it) {
          photoOf(it).then(function (url) {
            if (!url || !node.parentNode) return;
            if (node.querySelector('img')) return;
            var img = document.createElement('img');
            img.alt = '';
            img.src = url;
            node.insertBefore(img, node.firstChild);
          });
        })(phWrap, item);
      } else {
        var ph2 = document.createElement('div');
        ph2.className = 'ph-b';
        var sp2 = document.createElement('span');
        sp2.textContent = firstChar(item.name);
        ph2.appendChild(sp2);
        el.appendChild(ph2);
      }

      el.addEventListener('pointerdown', onItemPointerDown);
      frag.appendChild(el);
    }
    box.appendChild(frag);
    updateControls();
  }

  function updateControls() {
    var has = !!state.selectedPid && !!findPlacement(state.selectedPid);
    $('btn-shrink').disabled = !has;
    $('btn-grow').disabled = !has;
    $('btn-rotate').disabled = !has;
    $('btn-remove').disabled = !has;
    $('btn-export').disabled = state.placements.length === 0;
  }

  function renderAll() {
    renderStats();
    renderGrid();
    renderTray();
    renderBag();
  }

  /* ========== 痛包交互 ========== */
  function selectPlacement(pid) {
    state.selectedPid = pid;
    var nodes = $('bag-items').querySelectorAll('.bag-item');
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].classList.toggle('selected', nodes[i].getAttribute('data-pid') === pid);
    }
    updateControls();
  }

  function onItemPointerDown(e) {
    var el = e.currentTarget;
    var pid = el.getAttribute('data-pid');
    selectPlacement(pid);
    var p = findPlacement(pid);
    if (!p) return;

    var rect = $('bag-items').getBoundingClientRect();
    var startX = e.clientX;
    var startY = e.clientY;
    var origX = p.x;
    var origY = p.y;
    var moved = false;

    if (el.setPointerCapture) {
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    }

    function onMove(ev) {
      var dx = ev.clientX - startX;
      var dy = ev.clientY - startY;
      if (!moved && Math.abs(dx) + Math.abs(dy) > 5) moved = true;
      if (!moved) return;
      p.x = clamp(origX + (dx / rect.width) * 100, 0, 100);
      p.y = clamp(origY + (dy / rect.height) * 100, 0, 100);
      el.style.left = p.x + '%';
      el.style.top = p.y + '%';
    }

    function onUp() {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      if (moved) scheduleSave();
    }

    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    e.preventDefault();
  }

  function addToBag(itemId) {
    if (state.placements.length >= MAX_PLACEMENTS) {
      toast('痛包最多放入 ' + MAX_PLACEMENTS + ' 件');
      return;
    }
    for (var i = 0; i < state.placements.length; i++) {
      if (state.placements[i].id === itemId) {
        selectPlacement(state.placements[i].pid);
        toast('这件已经在痛包里了');
        return;
      }
    }
    var p = {
      pid: uid('p_'),
      id: itemId,
      x: 50 + (Math.random() * 16 - 8),
      y: 50 + (Math.random() * 16 - 8),
      scale: 1,
      rot: 0
    };
    state.placements.push(p);
    state.selectedPid = p.pid;
    renderBag();
    scheduleSave();
    var status = $('bag-status');
    status.textContent = '已放入 ' + state.placements.length + ' 件，拖动调整位置';
  }

  function transformSelected(fn) {
    var p = state.selectedPid ? findPlacement(state.selectedPid) : null;
    if (!p) return;
    fn(p);
    var el = $('bag-items').querySelector('[data-pid="' + p.pid + '"]');
    if (el) applyPlacementStyle(el, p);
    scheduleSave();
  }

  /* ========== 导出：痛包图 ========== */
  function roundRectPath(ctx, x, y, w, h, r) {
    var rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function drawPlaceholderItem(ctx, x, y, size, style, label) {
    var grad = ctx.createLinearGradient(x - size / 2, y - size / 2, x + size / 2, y + size / 2);
    grad.addColorStop(0, style.phA);
    grad.addColorStop(1, style.phB);
    roundRectPath(ctx, x - size / 2, y - size / 2, size, size, size * 0.12);
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.fillStyle = style.phC;
    ctx.font = 'bold ' + Math.round(size * 0.4) + 'px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x, y);
  }

  function loadExportImage(url) {
    return new Promise(function (resolve) {
      var im = new Image();
      im.onload = function () { resolve(im); };
      im.onerror = function () { resolve(null); };
      im.src = url;
    });
  }

  function buildExportCanvas() {
    var W = 1080;
    var H = 1350;
    var style = BAG_STYLES[state.style] || BAG_STYLES.pink;

    var canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext('2d');

    ctx.fillStyle = '#FFF6F0';
    ctx.fillRect(0, 0, W, H);

    var bx = 40;
    var by = 150;
    var bw = W - bx * 2;
    var bh = H - by - 40;

    // 提手
    ctx.strokeStyle = style.border;
    ctx.lineWidth = 20;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.ellipse(bx + bw / 2, by + 6, bw * 0.21, 96, 0, Math.PI, 0, false);
    ctx.stroke();

    // 包身
    roundRectPath(ctx, bx, by, bw, bh, 72);
    ctx.fillStyle = style.bg;
    ctx.fill();
    ctx.lineWidth = 12;
    ctx.strokeStyle = style.border;
    ctx.stroke();

    // 透明窗口（与 CSS .bag-items 同比例）
    var wx = bx + bw * 0.07;
    var wy = by + bh * 0.11;
    var ww = bw * 0.86;
    var wh = bh * 0.80;

    // 谷子（裁剪进窗口）
    ctx.save();
    roundRectPath(ctx, wx, wy, ww, wh, 36);
    ctx.clip();

    var tasks = [];
    for (var i = 0; i < state.placements.length; i++) {
      (function (p) {
        var item = findItem(p.id);
        if (!item) return;
        tasks.push(photoOf(item).then(function (url) {
          return { p: p, item: item, url: url };
        }));
      })(state.placements[i]);
    }

    return Promise.all(tasks).then(function (entries) {
      // 预加载全部图片，避免 dataURL 异步解码未完成
      var imgTasks = [];
      for (var i = 0; i < entries.length; i++) {
        (function (entry) {
          if (entry.url) {
            imgTasks.push(loadExportImage(entry.url).then(function (im) {
              entry.img = im;
            }));
          } else {
            entry.img = null;
          }
        })(entries[i]);
      }
      return Promise.all(imgTasks).then(function () { return entries; });
    }).then(function (entries) {
      for (var i = 0; i < entries.length; i++) {
        var p = entries[i].p;
        var item = entries[i].item;
        var im = entries[i].img;
        var cx = wx + (p.x / 100) * ww;
        var cy = wy + (p.y / 100) * wh;
        var w = ww * (BASE_ITEM_PCT / 100) * p.scale;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate((p.rot * Math.PI) / 180);
        if (im && im.naturalWidth) {
          var h = w * (im.naturalHeight / im.naturalWidth);
          try {
            ctx.drawImage(im, -w / 2, -h / 2, w, h);
          } catch (e) {
            drawPlaceholderItem(ctx, 0, 0, w, style, firstChar(item.name));
          }
        } else {
          drawPlaceholderItem(ctx, 0, 0, w, style, firstChar(item.name));
        }
        ctx.restore();
      }

      // 窗口缝线
      ctx.restore();
      roundRectPath(ctx, wx, wy, ww, wh, 36);
      ctx.setLineDash([26, 18]);
      ctx.lineWidth = 6;
      ctx.strokeStyle = style.stitch;
      ctx.stroke();
      ctx.setLineDash([]);

      var dataUrl;
      try {
        dataUrl = canvas.toDataURL('image/jpeg', 0.9);
      } catch (e) {
        return Promise.reject(new Error('生成图片失败'));
      }
      return dataUrl;
    });
  }

  function saveToAlbum(dataUrl) {
    return getBuildVersion().then(function (bv) {
      var mt = window.xhs && window.xhs.miniTool;
      if (!mt || typeof mt.saveImageToPhotosAlbum !== 'function') {
        throw new Error('当前环境不支持保存相册');
      }
      if (bv !== null && !clientAtLeast(bv, ALBUM_MIN)) {
        throw new Error('需要客户端 9.42 以上');
      }
      if (typeof mt.writeTempFile === 'function') {
        return Promise.resolve(mt.writeTempFile({ data: dataUrl })).then(function (r) {
          return Promise.resolve(mt.saveImageToPhotosAlbum({ filePath: r.filePath }));
        }).catch(function () {
          return Promise.resolve(mt.saveImageToPhotosAlbum({ filePath: dataUrl }));
        });
      }
      return Promise.resolve(mt.saveImageToPhotosAlbum({ filePath: dataUrl }));
    });
  }

  function exportBag() {
    if (!state.placements.length) return;
    var btn = $('btn-export');
    btn.disabled = true;
    btn.textContent = '生成中…';
    buildExportCanvas().then(function (dataUrl) {
      return saveToAlbum(dataUrl);
    }).then(function () {
      toast('痛包图已保存到相册');
    }).catch(function (err) {
      toast('保存失败：' + (err && err.message ? err.message : '未知错误'));
    }).then(function () {
      btn.textContent = '保存痛包图到相册';
      updateControls();
    });
  }

  /* ========== 弹窗 ========== */
  function fillSelect(sel, value) {
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === value || sel.options[i].textContent === value) {
        sel.selectedIndex = i;
        return;
      }
    }
    sel.selectedIndex = 0;
  }

  function renderPreview(url) {
    var box = $('f-preview');
    box.textContent = '';
    if (url) {
      var img = document.createElement('img');
      img.alt = '预览';
      img.src = url;
      box.appendChild(img);
      box.classList.remove('empty');
      $('btn-clear-photo').hidden = false;
    } else {
      box.innerHTML = '无<br>照片';
      box.classList.add('empty');
      $('btn-clear-photo').hidden = true;
    }
  }

  function openModal(itemId) {
    state.editingId = itemId || null;
    state.pendingPhoto = null;
    state.photoDirty = false;
    state.photoCleared = false;
    $('modal-error').hidden = true;

    var item = itemId ? findItem(itemId) : null;
    $('modal-title').textContent = item ? '编辑谷子' : '添加谷子';
    $('f-name').value = item ? item.name : '';
    fillSelect($('f-cat'), item ? item.cat : CATS[0]);
    $('f-series').value = item && item.series ? item.series : '';
    $('f-price').value = item && item.price !== undefined ? String(item.price) : '';
    $('f-qty').value = item ? String(item.qty || 1) : '1';
    $('f-note').value = item && item.note ? item.note : '';
    $('btn-delete').hidden = !item;

    if (item && item.hasPhoto) {
      photoOf(item).then(function (url) { renderPreview(url); });
    } else {
      renderPreview(null);
    }

    $('item-modal').hidden = false;
    setTimeout(function () { $('f-name').focus(); }, 50);
  }

  function closeModal() {
    $('item-modal').hidden = true;
    state.editingId = null;
    state.pendingPhoto = null;
    state.photoDirty = false;
    state.photoCleared = false;
    $('f-file').value = '';
  }

  function saveModal() {
    var name = $('f-name').value.trim();
    if (!name) {
      var err = $('modal-error');
      err.textContent = '请填写谷子名称';
      err.hidden = false;
      $('f-name').focus();
      return;
    }
    var price = parseFloat($('f-price').value);
    if (!isFinite(price) || price < 0) price = 0;
    var qty = parseInt($('f-qty').value, 10);
    if (!isFinite(qty) || qty < 1) qty = 1;
    if (qty > 999) qty = 999;

    var now = Date.now();
    var id = state.editingId;
    var item = id ? findItem(id) : null;

    if (!item) {
      item = { id: uid('i_'), hasPhoto: false, createdAt: now, updatedAt: now };
      state.items.unshift(item);
    }
    item.name = name;
    item.cat = $('f-cat').value;
    item.series = $('f-series').value.trim();
    item.price = price;
    item.qty = qty;
    item.note = $('f-note').value.trim();
    item.updatedAt = now;

    var finish = function () {
      if (storageReady()) {
        setStore(KEY_ITEMS, state.items).then(function (ok) {
          if (!ok) toast('保存失败，数据仍在本会话保留');
        });
      }
      closeModal();
      renderAll();
      toast('已保存');
    };

    if (state.photoDirty && state.pendingPhoto) {
      item.hasPhoto = true;
      state.photoCache[item.id] = state.pendingPhoto;
      savePhoto(item.id, state.pendingPhoto).then(function (ok) {
        if (!ok && storageReady()) toast('照片保存失败，其余数据已保存');
        finish();
      });
      return;
    }
    if (state.photoCleared && item.hasPhoto) {
      item.hasPhoto = false;
      delete state.photoCache[item.id];
      dropPhoto(item.id).then(function () { finish(); });
      return;
    }
    finish();
  }

  function deleteItem() {
    var id = state.editingId;
    var item = id ? findItem(id) : null;
    if (!item) return;
    if (!window.confirm('删除「' + item.name + '」？相关排版也会移除。')) return;

    state.items = state.items.filter(function (it) { return it.id !== id; });
    state.placements = state.placements.filter(function (p) { return p.id !== id; });
    if (state.selectedPid && !findPlacement(state.selectedPid)) state.selectedPid = null;
    delete state.photoCache[id];

    if (storageReady()) {
      setStore(KEY_ITEMS, state.items).then(function (ok) {
        if (!ok) toast('删除生效，但持久化失败');
      });
      setStore(KEY_LAYOUT, { style: state.style, placements: state.placements }).then(function () {});
      dropPhoto(id).then(function () {});
    }
    closeModal();
    renderAll();
    toast('已删除');
  }

  /* ========== 顶部避让 ========== */
  function applyWindowInfo() {
    var mt = window.xhs && window.xhs.miniTool;
    if (!mt || typeof mt.getWindowInfo !== 'function') return;
    getBuildVersion().then(function (bv) {
      if (bv === null || !clientAtLeast(bv, WININFO_MIN)) return;
      Promise.resolve(mt.getWindowInfo()).then(function (info) {
        var menu = info.menuButtons || {};
        var capsule = menu.capsule;
        var visible = function (r) { return r && r.width > 0 && r.height > 0; };
        var rects = visible(capsule)
          ? [capsule]
          : [menu.back, menu.me, menu.share].filter(visible);
        var top = info.safeArea ? info.safeArea.top : 0;
        for (var i = 0; i < rects.length; i++) {
          top = Math.max(top, rects[i].bottom);
        }
        document.documentElement.style.setProperty('--content-top', (top + 8) + 'px');
      }, function () { /* 忽略 */ });
    });
  }

  /* ========== 初始化 ========== */
  function boot() {
    bindEvents();
    applyWindowInfo();

    getBuildVersion().then(function (bv) {
      initStorageMode(bv);
      if (state.storageMode !== 'container') {
        renderAll();
        return null; // 会话模式：不读不写
      }
      return getStore(KEY_ITEMS).then(function (rItems) {
        if (!rItems.ok) {
          state.storageMode = 'blocked';
          loadCorrupted = true;
          renderAll();
          return null;
        }
        if (Array.isArray(rItems.value)) state.items = rItems.value;
        return getStore(KEY_LAYOUT).then(function (rLayout) {
          if (rLayout.ok && rLayout.value && typeof rLayout.value === 'object') {
            if (rLayout.value.style && BAG_STYLES[rLayout.value.style]) {
              state.style = rLayout.value.style;
            }
            if (Array.isArray(rLayout.value.placements)) {
              state.placements = rLayout.value.placements.filter(function (p) {
                return p && typeof p.pid === 'string' && typeof p.id === 'string';
              });
            }
          }
          // 清理不属于任何藏品的排版
          state.placements = state.placements.filter(function (p) {
            return !!findItem(p.id);
          });
          // 预载全部照片
          var tasks = [];
          for (var i = 0; i < state.items.length; i++) {
            if (state.items[i].hasPhoto) tasks.push(photoOf(state.items[i]));
          }
          return Promise.all(tasks).then(function () {
            renderAll();
          });
        });
      });
    });
  }

  /* ========== 事件绑定 ========== */
  function bindEvents() {
    $('tab-collect').addEventListener('click', function () {
      $('tab-collect').classList.add('active');
      $('tab-collect').setAttribute('aria-selected', 'true');
      $('tab-bag').classList.remove('active');
      $('tab-bag').setAttribute('aria-selected', 'false');
      $('view-collect').hidden = false;
      $('view-bag').hidden = true;
    });

    $('tab-bag').addEventListener('click', function () {
      $('tab-bag').classList.add('active');
      $('tab-bag').setAttribute('aria-selected', 'true');
      $('tab-collect').classList.remove('active');
      $('tab-collect').setAttribute('aria-selected', 'false');
      $('view-bag').hidden = false;
      $('view-collect').hidden = true;
      renderTray();
      renderBag();
    });

    $('search-input').addEventListener('input', function (e) {
      var val = e.target.value;
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        state.search = val;
        state.visibleCount = PAGE_SIZE;
        renderGrid();
      }, 200);
    });

    $('btn-add').addEventListener('click', function () { openModal(null); });

    // 痛包样式
    $('style-row').addEventListener('click', function (e) {
      var chip = e.target;
      if (!chip.classList || !chip.classList.contains('style-chip')) return;
      state.style = chip.getAttribute('data-style');
      var chips = $('style-row').querySelectorAll('.style-chip');
      for (var i = 0; i < chips.length; i++) {
        chips[i].classList.toggle('active', chips[i] === chip);
      }
      renderBag();
      scheduleSave();
    });

    $('btn-shrink').addEventListener('click', function () {
      transformSelected(function (p) { p.scale = clamp(p.scale * 0.85, 0.4, 3); });
    });
    $('btn-grow').addEventListener('click', function () {
      transformSelected(function (p) { p.scale = clamp(p.scale * 1.15, 0.4, 3); });
    });
    $('btn-rotate').addEventListener('click', function () {
      transformSelected(function (p) { p.rot = (p.rot + 15) % 360; });
    });
    $('btn-remove').addEventListener('click', function () {
      if (!state.selectedPid) return;
      state.placements = state.placements.filter(function (p) {
        return p.pid !== state.selectedPid;
      });
      state.selectedPid = null;
      renderBag();
      scheduleSave();
    });
    $('btn-clear').addEventListener('click', function () {
      if (!state.placements.length) return;
      if (!window.confirm('清空痛包里的全部谷子？')) return;
      state.placements = [];
      state.selectedPid = null;
      renderBag();
      scheduleSave();
      $('bag-status').textContent = '已清空';
    });

    $('btn-export').addEventListener('click', exportBag);

    // 点击窗口空白处取消选中
    $('bag-items').addEventListener('pointerdown', function (e) {
      if (e.target === $('bag-items') || e.target.classList.contains('bag-empty')) {
        state.selectedPid = null;
        var nodes = $('bag-items').querySelectorAll('.bag-item');
        for (var i = 0; i < nodes.length; i++) nodes[i].classList.remove('selected');
        updateControls();
      }
    });

    // 弹窗
    $('btn-cancel').addEventListener('click', closeModal);
    $('btn-save').addEventListener('click', saveModal);
    $('btn-delete').addEventListener('click', deleteItem);
    $('item-modal').addEventListener('click', function (e) {
      if (e.target === $('item-modal')) closeModal();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('item-modal').hidden) closeModal();
    });

    $('btn-pick').addEventListener('click', function () { $('f-file').click(); });
    $('f-file').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      downscale(file).then(function (url) {
        state.pendingPhoto = url;
        state.photoDirty = true;
        state.photoCleared = false;
        renderPreview(url);
      }).catch(function (err) {
        toast(err.message || '选图失败');
      });
      e.target.value = '';
    });
    $('btn-clear-photo').addEventListener('click', function () {
      state.pendingPhoto = null;
      state.photoDirty = false;
      state.photoCleared = true;
      renderPreview(null);
    });
  }

  boot();
}());
