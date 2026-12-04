// assets/js/ds-analytics.js
// Google Tag Manager, gated behind explicit consent.
//
// GTM-WZLKC66B is a *container*, not a measurement ID. The container itself
// records nothing: it only runs the tags configured inside the GTM UI. To get
// visit data there must be a Google tag / GA4 tag inside that container
// pointing at a Google Analytics 4 property (G-XXXXXXXXXX).
//
// Consent behaviour:
//   - Nothing from Google is fetched until a visitor clicks Accept. Decline and
//     no request is ever made to googletagmanager.com.
//   - ?gtm_debug=1 in the URL loads the container immediately, so GTM Preview
//     Mode can be tested without accepting first.
//
// This is separate from assets/js/analytics.js, which is our own first-party,
// cookie-free event log and is unaffected by this file.
(function () {
  'use strict';

  var GTM_ID = 'GTM-WZLKC66B';
  var STORE = 'ds_analytics_consent';
  var loaded = false;

  function readChoice() {
    try { return localStorage.getItem(STORE) || ''; } catch (e) { return ''; }
  }
  function writeChoice(v) {
    try { localStorage.setItem(STORE, v); } catch (e) {}
  }

  // Withdrawing consent must actually remove what was already stored, otherwise
  // "_ga" keeps identifying the visitor for two years despite the decline.
  function clearGACookies() {
    try {
      var names = document.cookie.split(';')
        .map(function (c) { return c.split('=')[0].trim(); })
        .filter(function (n) { return /^_ga(_|$)/.test(n) || /^_gid$/.test(n) || /^_gat/.test(n) || /^_gcl/.test(n); });
      var host = location.hostname.replace(/^www\./, '');
      var scopes = ['', '; domain=' + location.hostname, '; domain=.' + host];
      names.forEach(function (n) {
        scopes.forEach(function (scope) {
          document.cookie = n + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/' + scope;
          document.cookie = n + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; SameSite=Lax' + scope;
        });
      });
    } catch (e) {}
  }

  function loadGTM() {
    if (loaded || !GTM_ID) return;
    loaded = true;

    window.dataLayer = window.dataLayer || [];
    if (!window.gtag) {
      window.gtag = function () { window.dataLayer.push(arguments); };
    }

    // Analytics on, advertising off. Pushed before the container loads, so any
    // GA4 tag inside GTM sees the choice from its very first hit.
    window.gtag('consent', 'default', {
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      analytics_storage: 'granted'
    });
    window.gtag('js', new Date());

    window.dataLayer.push({ 'gtm.start': new Date().getTime(), event: 'gtm.js' });

    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtm.js?id=' + encodeURIComponent(GTM_ID);
    document.head.appendChild(s);
  }

  var el = null;

  function build() {
    if (el) return el;
    el = document.createElement('div');
    el.className = 'ds-consent';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Analytics cookies');
    el.innerHTML =
      '<div class="ds-consent-inner">' +
        '<p>We use Google Analytics to see which pages help people find bottles. Nothing from Google is loaded until you accept. <a href="privacy.html">Privacy policy</a></p>' +
        '<div class="ds-consent-actions">' +
          '<button type="button" class="btn btn-primary btn-small" data-consent="granted">Accept</button>' +
          '<button type="button" class="btn btn-ghost btn-small" data-consent="denied">Decline</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(el);

    el.addEventListener('click', function (e) {
      var b = e.target.closest('[data-consent]');
      if (!b) return;
      var v = b.getAttribute('data-consent');
      writeChoice(v);
      hide();
      if (v === 'granted') loadGTM();
      else clearGACookies();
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
    var previewing = /(^|[?&])gtm_debug=/.test(location.search);
    var choice = readChoice();
    if (previewing || choice === 'granted') loadGTM();
    // No container configured means there is no choice to offer: stay silent
    // rather than nag every visitor about something that has no effect.
    else if (!choice && GTM_ID) show();
  } catch (e) {
    // Never let a consent failure break the page.
  }

  window.dsConsent = {
    state: readChoice,
    reset: function () { try { localStorage.removeItem(STORE); } catch (e) {} show(); }
  };
})();

// TO FINISH THE SETUP (one-time, in the Google UI - no further code needed):
//   1. analytics.google.com -> Admin -> Create property (Hong Kong, HKD) ->
//      Web stream for drinksearcher.net -> copy the G-XXXXXXXXXX ID.
//   2. tagmanager.google.com -> container GTM-WZLKC66B -> Tags -> New ->
//      "Google tag" -> paste that G- ID -> Trigger: All Pages -> Save.
//   3. Submit and Publish the container version.
// Until a Google tag inside the container is published, it loads but records
// nothing.
