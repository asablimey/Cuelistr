/* Help links: Getting Started (opens in the page), FAQs and Support & Issues (open in the browser).
   Use <div data-help-links></div>; add data-title to show a "Help" column heading. */
(function () {
    var m = location.pathname.match(/^\/e\/([A-Za-z0-9_-]+)\/(admin|manager)/);
    var q = m ? '&from=' + m[2] + '&e=' + m[1] : '';
    var STEPS = [
        ['Create your event', 'Name it, set a password and pick your venue.'],
        ['Connect Spotify', 'In Settings. Needs Premium.'],
        ['Press play', 'Start any song on the device playing your music.'],
        ['Share your QR code', 'Print it or send the event link.'],
        ['Run the night', 'Manage the queue from Admin or Manager.']
    ];
    var css = document.createElement('style');
    css.textContent =
        '.hl{display:flex;flex-direction:column;align-items:flex-start;gap:2px;margin-top:20px;padding-top:14px;border-top:1px solid rgba(127,127,127,.35)}' +
        '.hl b{margin-bottom:4px}.hl a,.hl button{background:none;border:0;padding:7px 0;color:inherit;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}' +
        '.hl a:hover,.hl button:hover{text-decoration:underline}' +
        '.hl-over{position:fixed;inset:0;z-index:100000;overflow-y:auto;background:#121212;color:#fff;text-align:left;padding:calc(20px + env(safe-area-inset-top,0px)) 20px calc(30px + env(safe-area-inset-bottom,0px))}' +
        '.hl-wrap{max-width:560px;margin:0 auto}.hl-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:18px}.hl-head h2{margin:0;font-size:1.5rem}' +
        '.hl-x{width:44px;height:44px;border:0;border-radius:50%;background:#242424;color:#fff;font-size:1.4rem;cursor:pointer}' +
        '.hl-step{display:flex;gap:16px;align-items:center;background:#1c1c1c;border-radius:14px;padding:18px;margin-bottom:10px}' +
        '.hl-step i{flex:none;width:36px;height:36px;border-radius:50%;background:#1DB954;color:#04210e;display:flex;align-items:center;justify-content:center;font-style:normal;font-weight:800}' +
        '.hl-step strong{display:block;font-size:1.05rem}.hl-step span{color:#b3b3b3;font-size:.92rem}';
    document.head.appendChild(css);

    function isApp() {
        return navigator.standalone === true ||
            matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: minimal-ui)').matches ||
            (matchMedia('(display-mode: fullscreen)').matches && !document.fullscreenElement);
    }
    // Inside an installed web app, hand the page to the real browser so the app never gets stuck on it.
    function outside(e) {
        if (!isApp()) return;                       // normal browser: the link opens a new tab by itself
        var url = e.currentTarget.href;
        var ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        if (ios) { e.preventDefault(); location.href = 'x-safari-' + url; }
        else if (/Android/i.test(navigator.userAgent)) {
            e.preventDefault();
            location.href = 'intent://' + url.replace(/^https?:\/\//, '') + '#Intent;scheme=' + location.protocol.slice(0, -1) +
                ';package=com.android.chrome;S.browser_fallback_url=' + encodeURIComponent(url) + ';end';
        }
    }
    function guide() {
        var o = document.createElement('div');
        o.className = 'hl-over'; o.setAttribute('role', 'dialog'); o.setAttribute('aria-label', 'Getting Started');
        o.innerHTML = '<div class="hl-wrap"><div class="hl-head"><h2>Getting Started</h2><button type="button" class="hl-x" aria-label="Close">&times;</button></div>' +
            STEPS.map(function (s, i) { return '<div class="hl-step"><i>' + (i + 1) + '</i><div><strong>' + s[0] + '</strong><span>' + s[1] + '</span></div></div>'; }).join('') + '</div>';
        function close() { o.remove(); document.removeEventListener('keydown', esc); }
        function esc(e) { if (e.key === 'Escape') close(); }
        o.querySelector('.hl-x').onclick = close;
        document.addEventListener('keydown', esc);
        document.body.appendChild(o);
    }
    document.querySelectorAll('[data-help-links]').forEach(function (box) {
        box.className = 'hl';
        box.innerHTML = (box.hasAttribute('data-title') ? '<b>Help</b>' : '') +
            '<button type="button">Getting Started</button>' +
            '<a href="/help?p=faqs' + q + '" target="_blank" rel="noopener">FAQs</a>' +
            '<a href="/help?p=support' + q + '" target="_blank" rel="noopener">Support &amp; Issues</a>';
        box.querySelector('button').onclick = guide;
        box.querySelectorAll('a').forEach(function (a) { a.addEventListener('click', outside); });
    });
})();
