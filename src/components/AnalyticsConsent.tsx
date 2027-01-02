import { useState, useSyncExternalStore } from 'react';
import {
  hasVisitConsent, setVisitConsent, subscribeVisitConsent,
  analyticsConsentScope,
  downloadDiagnosticReport,
  privacySignal,
  setAnalyticsConsent,
  subscribeAnalyticsConsent,
} from '../analytics';
import { ANALYTICS_NOTICE, BASIC_NOTICE } from './analytics-notice';
import { Fold, SwitchField } from './panel/controls';

export function AnalyticsConsent() {
  // Display the saved choice even under DNT/GPC so withdrawal stays available.
  const scope = useSyncExternalStore(subscribeAnalyticsConsent, analyticsConsentScope, () => 'none' as const);
  const granted = scope !== 'none';
  const visits = useSyncExternalStore(subscribeVisitConsent, hasVisitConsent, () => false);
  const [visitError, setVisitError] = useState(false);
  const [error, setError] = useState('');
  const save = (enabled: boolean) => {
    const saved = setAnalyticsConsent(enabled);
    setError(saved ? '' : enabled
      ? 'Could not save your choice. Optional analytics remain as they were.'
      : 'Analytics stopped in this page. Clear site storage to remove an older saved choice before reloading.');
  };
  const signal = privacySignal();
  return (
    <section className="analytics-section" aria-labelledby="analytics-heading">
      <h2 id="analytics-heading" className="visually-hidden">Privacy &amp; data</h2>
      <p className="hint">Models stay on this device.</p>
      <SwitchField id="analytics-consent" label="Allow optional usage analytics" checked={granted} onChange={save} describedBy="analytics-short analytics-status" />
      <p id="analytics-short" className="hint">Coarse daily counts of use and failures. Never models, file names or exact sizes.</p>
      <Fold label="What is shared">
        <p className="hint">
          {ANALYTICS_NOTICE} Off by default; using the app does not require consent. Switch it off to stop future sends
          immediately. Pending sends are cancelled; counts already received cannot be recalled.
        </p>
      </Fold>
      <p className="hint">{BASIC_NOTICE}</p>
      {scope === 'v1' && (
        // Asked here only, where the choice lives: no pop-up, badge or reminder.
        <div className="analytics-extra">
          <p className="hint">
            You allowed an earlier, narrower version. It still covers only workspace opens, generation and
            export outcomes, and operation times. Nothing else under “What is shared” is sent unless you
            allow the updated analytics.
          </p>
          <button type="button" className="button" onClick={() => save(true)}>
            Allow updated analytics
          </button>
        </div>
      )}
      {scope === 'v2' && !signal && (
        <div className="analytics-extra">
          <button type="button" className="button" onClick={downloadDiagnosticReport}>
            Download diagnostic report
          </button>
          <p className="hint">
            This page&apos;s counts as a JSON file for you. Nothing is uploaded.
          </p>
        </div>
      )}
      <SwitchField id="visit-consent" label="Count visits" checked={visits} onChange={(value) => setVisitError(!setVisitConsent(value))} describedBy="visit-note" />
      <p id="visit-note" className="hint">Count one pageview each time you open the app. Glimpse uses your IP address and browser information to distinguish visitors for one day and counts country, browser, operating system and device type. Totals are kept for 25 months. No project path, referrer or cookies. Off by default. Do Not Track and Global Privacy Control pause it.</p>
      {visitError && <p role="status" className="hint">Could not save this choice. Visit counting is off on this page. Clear site storage to remove any previous choice.</p>}
      {/* Seen only when it says more than the switch does. */}
      <p id="analytics-status" className={error || signal || scope === 'v1' ? 'hint' : 'visually-hidden'} role="status">
        {error || (signal ? 'Your browser privacy signal suppresses optional sends, including when this choice is saved.'
          : scope === 'v2' ? 'Consent saved for this browser. Collection also requires the service to be enabled.'
            : scope === 'v1' ? 'Your earlier choice is saved for this browser and covers only the original counts.'
              : 'Optional usage analytics are off.')}
      </p>
    </section>
  );
}
