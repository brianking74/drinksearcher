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

  var GID = 'G-E9K7W4Z1XG';
  var choice = '';
  try { choice = localStorage.getItem('ds_analytics_consent') || ''; } catch (e) {}

  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { window.dataLayer.push(arguments); };

  window.gtag('consent', 'default', {
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
    analytics_storage: choice === 'granted' ? 'granted' : 'denied'
  });
  window.gtag('js', new Date());
  window.gtag('config', GID, { anonymize_ip: true });

  window.DS_GTAG_ID = GID;
})();
