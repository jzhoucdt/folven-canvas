(function () {
  var state = { booted: false };

  function messageOf(error) {
    if (!error) return 'Unknown error';
    if (typeof error === 'string') return error;
    if (error.message) return String(error.message);
    try { return String(error); } catch (ignored) { return 'Unknown error'; }
  }

  function isAndroidWebView() {
    var userAgent = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    return /Android/i.test(userAgent) && (/\bwv\b/i.test(userAgent) || /; wv\)/i.test(userAgent));
  }

  function show(error, force) {
    if (state.booted) return;
    var root = document.getElementById('root');
    if (!root || (!force && root.childNodes.length > 0)) return;
    while (root.firstChild) root.removeChild(root.firstChild);

    var card = document.createElement('div');
    card.setAttribute('role', 'alert');
    card.style.cssText = 'box-sizing:border-box;max-width:420px;margin:15vh auto 0;padding:24px;border-radius:16px;background:#fff;color:#16171A;border:1px solid #d9dadf;font:15px/1.6 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.12)';
    var webView = isAndroidWebView();
    var advice = webView
      ? ['请升级 Android System WebView（或 Chrome）后重试。你的本地笔记和文档安全保存在设备中。', 'Please update Android System WebView (or Chrome) and try again. Your local notes and documents remain safely stored on this device.']
      : ['请刷新页面或更新浏览器后重试。你的本地笔记和文档安全保存在设备中。', 'Please reload the page or update your browser and try again. Your local notes and documents remain safely stored on this device.'];
    var lines = [
      ['font-weight:600;font-size:17px;margin:0 0 4px', '素幅无法启动'],
      ['margin:0 0 12px', advice[0]],
      ['font-weight:600;font-size:17px;margin:0 0 4px', 'Folven Canvas could not start'],
      ['margin:0 0 12px', advice[1]],
      ['margin:0;padding:8px 10px;border-radius:8px;background:#f1f1f4;font:12px/1.5 monospace;word-break:break-word', messageOf(error)]
    ];
    for (var index = 0; index < lines.length; index++) {
      var paragraph = document.createElement('p');
      paragraph.style.cssText = lines[index][0];
      paragraph.appendChild(document.createTextNode(lines[index][1]));
      card.appendChild(paragraph);
    }
    root.appendChild(card);
  }

  window.addEventListener('error', function (event) {
    var target = event && event.target;
    if (target && target !== window) {
      if (target.tagName === 'SCRIPT') show('Failed to load ' + (target.src || 'script'));
      return;
    }
    if (event) show(event.error || event.message);
  }, true);
  window.addEventListener('unhandledrejection', function (event) { show(event && event.reason); });
  window.__INKOS_SHOW_BOOT_ERROR__ = function (error) { show(error, true); };
  window.__INKOS_BOOT_SUCCEEDED__ = function () { state.booted = true; };
})();
