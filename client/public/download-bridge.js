(function () {
  'use strict';

  // opener 轮询此标志判断桥接页已就绪（初始 about:blank 的 readyState 也是 'complete'，
  // 不能用 readyState 区分）；消息监听在下方同步挂载，标志置位即代表可安全 postMessage
  window.__BH_BRIDGE_READY__ = true;

  var root = document.getElementById('bridge-root');

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function setView(name, html) {
    document.body.setAttribute('data-view', name);
    root.innerHTML = html;
  }

  function tryClose() {
    try {
      window.close();
    } catch (e) {
      /* ignored */
    }
  }

  function renderProgress(data) {
    setView(
      'progress',
      '<button class="exit" id="bhExit" type="button">' + esc(data.exitLabel || '退出') + '</button>' +
        '<div class="box"><div class="spinner"></div><p id="bhProgress">' + esc(data.message || '') + '</p></div>',
    );
    document.getElementById('bhExit').addEventListener('click', tryClose);
  }

  function renderViewer(data) {
    var title = esc(data.title || '');
    var fallbackUrl = String(data.fallbackUrl || '/');
    setView(
      'viewer',
      '<div class="bar">' +
        '<button class="exit" id="bhExit" type="button">' + esc(data.exitLabel || '退出') + '</button>' +
        '<div class="title">' + title + '</div>' +
        '<a class="open" id="bhOpen" href="' + esc(data.href) + '" target="_self" referrerpolicy="no-referrer">' + esc(data.openLabel || '打开') + '</a>' +
        '</div>' +
        '<iframe class="viewer" id="bhFrame" src="' + esc(data.href) + '" title="' + title + '" referrerpolicy="no-referrer"></iframe>' +
        '<div class="fallback">' + esc(data.fallbackText || '') + '</div>',
    );
    document.getElementById('bhExit').addEventListener('click', function () {
      tryClose();
      setTimeout(function () {
        if (!window.closed) window.location.href = fallbackUrl;
      }, 80);
    });
  }

  function renderShare(data) {
    var labels = data.labels || {};
    setView(
      'share',
      '<button class="exit" id="bhExit" type="button">' + esc(labels.exitLabel || '退出') + '</button>' +
        '<div class="card">' +
        '<div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 21h14"/></svg></div>' +
        '<div class="name">' + esc(data.fileName || 'download') + '</div>' +
        (data.sizeText ? '<div class="size">' + esc(data.sizeText) + '</div>' : '') +
        '<p class="hint">' + esc(labels.hint || '') + '</p>' +
        '<button class="btn primary" id="bhShareBtn" type="button">' + esc(labels.saveLabel || '') + '</button>' +
        '<button class="btn ghost" id="bhDirectBtn" type="button">' + esc(labels.directLabel || '') + '</button>' +
        '<p class="fail" id="bhFailHint" hidden>' + esc(labels.failText || '') + '</p>' +
        '</div>',
    );
    var failHint = document.getElementById('bhFailHint');
    document.getElementById('bhExit').addEventListener('click', tryClose);

    // Blob 可结构化克隆，opener 直接随消息传实例（旧版客户端只传 blobUrl，走 fetch 兜底）
    var blobPromise = data.blob
      ? Promise.resolve(data.blob)
      : fetch(data.blobUrl).then(function (resp) {
          if (!resp.ok) throw new Error('blob fetch HTTP ' + resp.status);
          return resp.blob();
        });

    function isAbortLike(error) {
      return Boolean(error) && (error && error.name) === 'AbortError';
    }

    function shareFromWindow() {
      return blobPromise.then(function (blob) {
        var file = new File([blob], data.fileName || 'download', {
          type: blob.type || 'application/octet-stream',
        });
        var payload = { files: [file], title: file.name };
        if (typeof navigator.canShare === 'function' && !navigator.canShare(payload)) return false;
        return navigator.share(payload).then(function () {
          return true;
        });
      });
    }

    document.getElementById('bhShareBtn').addEventListener('click', function () {
      failHint.setAttribute('hidden', '');
      shareFromWindow()
        .then(function (shared) {
          if (shared) tryClose();
          else failHint.removeAttribute('hidden');
        })
        .catch(function (error) {
          if (!isAbortLike(error)) failHint.removeAttribute('hidden');
        });
    });

    document.getElementById('bhDirectBtn').addEventListener('click', function () {
      var delivered = false;
      try {
        var anchor = document.createElement('a');
        anchor.href = data.blobUrl;
        anchor.download = data.fileName || 'download';
        anchor.rel = 'noopener';
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        delivered = true;
      } catch (e) {
        delivered = false;
      }
      if (!delivered) window.location.replace(data.blobUrl);
    });
    shareFromWindow()
      .then(function (shared) {
        if (shared) tryClose();
      })
      .catch(function () {
        /* ignored */
      });
  }

  window.addEventListener('message', function (event) {
    if (event.origin !== window.location.origin) return;
    var data = event.data;
    if (!data || typeof data.type !== 'string') return;
    if (data.type === 'bh:progress') renderProgress(data);
    else if (data.type === 'bh:viewer') renderViewer(data);
    else if (data.type === 'bh:share') renderShare(data);
  });
})();
