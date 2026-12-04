// assets/js/ds-analytics.js
// Analytics consent banner and the switch that flips Google Analytics on.
//
// The GA4 tag itself is declared in each page head (assets/js/gtag-init.js plus
// the gtag.js script tag), not injected from here, because Google's
// installation check reads the page source and reports "Google tag wasn't
// detected" for tags that only appear after JavaScript runs.
//
// Consent behaviour:
//   - gtag-init.js defaults analytics_storage to DENIED, so no _ga cookie is
//     written and Google receives only cookieless aggregated pings.
//   - Accept pushes a consent update to granted: cookies from here on.
//   - Decline updates to denied AND deletes any _ga cookies already present.
//
// This is separate from assets/js/analytics.js, which is our own first-party,
// cookie-free event log and is unaffected by this file.
(function () {
  'use strict';

  var STORE = 'ds_analytics_consent';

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

  // The GA4 tag is declared statically in the page head (gtag-init.js + the
  // gtag.js script tag) so Google's installation check can see it. Nothing here
  // loads Google: this file only records the visitor's answer and flips the
  // consent state that gtag-init.js already defaulted to denied.
  function grantAnalytics() {
    if (typeof window.gtag === 'function') {
      window.gtag('consent', 'update', {
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
        analytics_storage: 'granted'
      });
    }
  }

  function denyAnalytics() {
    if (typeof window.gtag === 'function') {
      window.gtag('consent', 'update', {
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
        analytics_storage: 'denied'
      });
    }
    clearGACookies();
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
        '<p>We use Google Analytics to see which pages help people find bottles. No analytics cookies are set unless you accept. <a href="privacy.html">Privacy policy</a></p>' +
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
      if (v === 'granted') grantAnalytics();
      else denyAnalytics();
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
    // gtag-init.js already set the corresponding consent default, so a returning
    // visitor needs no action here: only an undecided visitor sees the banner.
    if (choice === 'granted') grantAnalytics();
    else if (!choice) show();
  } catch (e) {
    // Never let a consent failure break the page.
  }

  window.dsConsent = {
    state: readChoice,
    reset: function () { try { localStorage.removeItem(STORE); } catch (e) {} show(); }
  };
})();
