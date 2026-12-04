// assets/js/ds-analytics.js
// Google Analytics 4, gated behind explicit consent.
//
// While GA_ID is empty this file does nothing at all: no script, no banner, no
// cookies. Paste a GA4 measurement ID (G-XXXXXXXXXX) below and the consent
// banner starts appearing; Google Analytics is only loaded after a visitor
// clicks Accept. Decline and nothing from Google is ever fetched.
//
// This is separate from assets/js/analytics.js, which is our own first-party,
// cookie-free event log and is unaffected by this file.
(function () {
  'use strict';

  var GA_ID = ''; // <-- paste the GA4 measurement ID here, e.g. 'G-ABC123XYZ'
  var STORE = 'ds_analytics_consent';
  var loaded = false;

  function readChoice() {
    try { return localStorage.getItem(STORE) || ''; } catch (e) { return ''; }
  }
  function writeChoice(v) {
    try { localStorage.setItem(STORE, v); } catch (e) {}
  }

  function loadGA() {
    if (loaded || !GA_ID) return;
    loaded = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(GA_ID);
    document.head.appendChild(s);
    window.gtag('js', new Date());
    // Analytics only. No advertising or remarketing signals, ever.
    window.gtag('consent', 'default', {
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      analytics_storage: 'granted'
    });
    window.gtag('config', GA_ID, { anonymize_ip: true });
  }

  var el = null;

  function build() {
    if (el) return el;
    el = document.createElement('div');
    el.className = 'ds-consent';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Analytics cookies');
    el.innerHTML = GA_ID
      ? '<div class="ds-consent-inner">' +
          '<p>We use Google Analytics to see which pages help people find bottles. Nothing from Google is loaded until you accept. <a href="privacy.html">Privacy policy</a></p>' +
          '<div class="ds-consent-actions">' +
            '<button type="button" class="btn btn-primary btn-small" data-consent="granted">Accept</button>' +
            '<button type="button" class="btn btn-ghost btn-small" data-consent="denied">Decline</button>' +
          '</div>' +
        '</div>'
      : '<div class="ds-consent-inner">' +
          '<p>Analytics is currently switched off, so there is nothing to choose. When it is enabled you will be asked here. <a href="privacy.html">Privacy policy</a></p>' +
          '<div class="ds-consent-actions">' +
            '<button type="button" class="btn btn-ghost btn-small" data-consent="dismiss">Close</button>' +
          '</div>' +
        '</div>';
    document.body.appendChild(el);

    el.addEventListener('click', function (e) {
      var b = e.target.closest('[data-consent]');
      if (!b) return;
      var v = b.getAttribute('data-consent');
      if (v === 'dismiss') { hide(); return; }
      writeChoice(v);
      hide();
      if (v === 'granted') loadGA();
    });
    return el;
  }

  function show() {
    var node = build();
    node.hidden = false;
    node.style.display = 'flex';
  }
  function hide() {
    if (!el) return;
    el.hidden = true;
    el.style.display = 'none';
  }

  // Footer "Cookie preferences": forget the choice and ask again.
  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-consent-reset]');
    if (!t) return;
    e.preventDefault();
    try { localStorage.removeItem(STORE); } catch (err) {}
    show();
  });

  try {
    var choice = readChoice();
    if (choice === 'granted') loadGA();
    // No measurement ID means analytics does not exist yet: stay silent rather
    // than nag every visitor about a choice that has no effect.
    else if (!choice && GA_ID) show();
  } catch (e) {
    // Never let a consent failure break the page.
  }

  window.dsConsent = {
    state: readChoice,
    reset: function () { try { localStorage.removeItem(STORE); } catch (e) {} show(); }
  };
})();
