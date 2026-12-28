(function () {
  var state = { booted: false };
  function messageOf(e) {
    if (!e) return 'Unknown error';
    if (typeof e === 'string') return e;
    if (e.message) return String(e.message);
    try { return String(e); } catch (x) { return 'Unknown error'; }
  }
  function isAndroidWebView() {
    var ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    var isAndroidCapacitor = false;
    try {
      isAndroidCapacitor = Boolean(window.Capacitor && typeof window.Capacitor.getPlatform === 'function' && window.Capacitor.getPlatform() === 'android');
    } catch (x) {
      isAndroidCapacitor = false;
    }
    return isAndroidCapacitor || (/Android/i.test(ua) && (/\bwv\b/i.test(ua) || /; wv\)/i.test(ua)));
  }
  function show(error, force) {
    if (state.booted) return;
    var root = document.getElementById('root');
    if (!root || (!force && root.childNodes.length > 0)) return;
    while (root.firstChild) root.removeChild(root.firstChild);
    var card = document.createElement('div');
    card.setAttribute('role', 'alert');
    card.style.cssText = 'box-sizing:border-box;max-width:420px;margin:15vh 16px 0;padding:24px;border-radius:16px;background:#fff;color:#16171A;border:1px solid #d9dadf;font:15px/1.6 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.12)';
    card.style.marginLeft = 'auto';
    card.style.marginRight = 'auto';
    var webView = isAndroidWebView();
    var lines = [
      ['font-weight:600;font-size:17px;margin:0 0 4px', '素幅无法启动'],
      ['margin:0 0 12px', webView ? '请升级 Android System WebView（或 Chrome）后重试。你的本地笔记和文档安全保存在设备中。' : '请刷新页面或更新浏览器后重试。你的本地笔记和文档安全保存在设备中。'],
      ['font-weight:600;font-size:17px;margin:0 0 4px', 'Folven Canvas could not start'],
      ['margin:0 0 12px', webView ? 'Please update Android System WebView (or Chrome) and try again. Your local notes and documents remain safely stored on this device.' : 'Please reload the page or update your browser and try again. Your local notes and documents remain safely stored on this device.'],
      ['margin:0;padding:8px 10px;border-radius:8px;background:#f1f1f4;font:12px/1.5 monospace;word-break:break-word', messageOf(error)]
    ];
    for (var i = 0; i < lines.length; i++) {
      var p = document.createElement('p');
      p.style.cssText = lines[i][0];
      p.appendChild(document.createTextNode(lines[i][1]));
      card.appendChild(p);
    }
    root.appendChild(card);
  }
  window.addEventListener('error', function (e) {
    var t = e && e.target;
    if (t && t !== window) {
      if (t.tagName === 'SCRIPT') show('Failed to load ' + (t.src || 'script'));
      return;
    }
    if (e) show(e.error || e.message);
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    show(e && e.reason);
  });
  window.__INKOS_SHOW_BOOT_ERROR__ = function (error) { show(error, true); };
  window.__INKOS_BOOT_SUCCEEDED__ = function () { state.booted = true; };
})();
