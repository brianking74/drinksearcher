// assets/js/gtag-init.js
//
// Runs synchronously BEFORE the Google tag script in the page head, so the very
// first hit already carries the visitor's choice. Two jobs:
//
//   1. Queue the consent state into dataLayer before gtag.js executes.
//   2. Configure the GA4 property.
//
// Consent defaults to DENIED. Until a visitor accepts, Google receives only
// cookieless aggregated pings and no _ga cookie is written. On accept,
// ds-analytics.js pushes a consent update to granted.
//
// The tag lives in the HTML (not injected by JS) because Google's installation
// check fetches the page source and reports "Google tag wasn't detected" for
// dynamically-injected tags.
(function () {
  'use strict';

  var GID = 'G-RCLN7EP0NZ';
  var choice = '';
  try { choice = localStorage.getItem('ds_analytics_consent') || ''; } catch (e) {}

  // ?ga_debug=1 turns this browser into a debug device: every hit is routed to
  // Google's debug endpoint and shows up in GA4 Admin -> DebugView. debug_mode
  // belongs on the config, not on individual events - as an event parameter it
  // does not reliably switch the endpoint.
  var debugMode = /(^|[?&])ga_debug=1(&|$)/.test(location.search);
  if (debugMode) {
    try { localStorage.setItem('ds_analytics_consent', 'granted'); } catch (e) {}
    choice = 'granted';
  }

  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { window.dataLayer.push(arguments); };

  window.gtag('consent', 'default', {
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
    analytics_storage: choice === 'granted' ? 'granted' : 'denied'
  });
  window.gtag('js', new Date());
  window.gtag('config', GID, { anonymize_ip: true, debug_mode: debugMode });

  window.DS_GTAG_ID = GID;
  window.DS_GA_DEBUG = debugMode;
})();
