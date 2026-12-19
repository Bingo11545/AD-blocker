/**
 * FUTURE XY Media Player - YouTube embed identity fix.
 *
 * YouTube refuses an embedded player that arrives without an HTTP `Referer`
 * header (embed error 153: "embedder.identity.missing.referrer"). Chrome does not
 * send a Referer for an iframe that lives in an extension page, so every embed
 * loaded from the popup or the player page failed this check.
 *
 * The fix is a dynamic declarativeNetRequest rule that sets a Referer for this
 * extension's own YouTube embed frames only:
 *
 *   initiatorDomains: [<this extension id>]   -> nothing else is touched
 *   resourceTypes:    ['sub_frame']           -> only the embed frame
 *   requestDomains:   youtube.com, youtube-nocookie.com
 *
 * `set` is used instead of `append`, because Chrome only allows appending a fixed
 * list of headers and `referer` is not in it. The rule needs host access to those
 * domains; this extension already requests `<all_urls>` for ad blocking.
 *
 * The value must be a valid HTTPS URL whose domain is the app identity. YouTube
 * rejects a `chrome-extension://` URL (verified in Chrome 158: error 153 stayed),
 * and its "Required Minimum Functionality" documentation asks for an HTTPS URL
 * built from the app name and ID. This is the extension's stable identity, not a
 * fake website: YouTube still decides whether the video may be embedded, and
 * private, paid, age-restricted or region-locked videos still refuse to play.
 *
 * This module only installs the rule. It never claims playback works: the player
 * reports the real onReady / onError / infoDelivery state from the embed.
 */
const RULE_ID = 990001;
const EMBED_DOMAINS = ['youtube.com', 'youtube-nocookie.com'];

/** The Referer value: an HTTPS app identity built from the name and extension id. */
export function extensionReferer() {
  return `https://future-xy-adblocker.${chrome.runtime.id}/`;
}

export function embedRule() {
  return {
    id: RULE_ID,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        {
          header: 'referer',
          operation: 'set',
          value: extensionReferer()
        }
      ]
    },
    condition: {
      initiatorDomains: [chrome.runtime.id],
      requestDomains: EMBED_DOMAINS,
      resourceTypes: ['sub_frame']
    }
  };
}

/**
 * Install (or refresh) the rule. Called on install, on startup and whenever the
 * player loads, so a changed extension id or a cleared rule set repairs itself.
 * @returns {Promise<{success:boolean, error?:string}>}
 */
export async function ensureYouTubeEmbedRule() {
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateDynamicRules) {
    return { success: false, error: 'This Chrome build cannot set the YouTube embed Referer.' };
  }
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [RULE_ID],
      addRules: [embedRule()]
    });
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: (error && error.message) || 'The YouTube embed Referer rule could not be installed.'
    };
  }
}

/** Read back the live rule, so the UI can tell the truth about the setup. */
export async function youtubeEmbedRuleStatus() {
  try {
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    const rule = rules.find((entry) => entry.id === RULE_ID);
    const value =
      rule && rule.action && Array.isArray(rule.action.requestHeaders)
        ? rule.action.requestHeaders.find((header) => header.header.toLowerCase() === 'referer')?.value || ''
        : '';
    return {
      success: true,
      installed: Boolean(rule),
      referer: value,
      expected: extensionReferer()
    };
  } catch (error) {
    return { success: false, installed: false, referer: '', expected: extensionReferer() };
  }
}

export { RULE_ID };
