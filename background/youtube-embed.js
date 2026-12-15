/**
 * FUTURE XY Media Player - YouTube embed identity fix.
 *
 * YouTube refuses an embedded player that arrives without an HTTP `Referer`
 * header (embed error 153: "embedder.identity.missing.referrer"). Chrome does not
 * send a Referer for an iframe that lives in an extension page, so every embed
 * loaded from the popup or the player page failed this check.
 *
 * The fix is a dynamic declarativeNetRequest rule that sets an honest Referer for
 * this extension's own YouTube embed frames only:
 *
 *   initiatorDomains: [<this extension id>]   → nothing else is touched
 *   resourceTypes:    ['sub_frame']           → only the embed frame
 *   requestDomains:   youtube.com, youtube-nocookie.com
 *
 * `set` is used instead of `append`, because Chrome only allows appending a fixed
 * list of headers and `referer` is not in it. The rule needs host access to those
 * domains; this extension already requests `<all_urls>` for ad blocking.
 *
 * This does not bypass any restriction: YouTube still decides whether the video may
 * be embedded, and private, paid or region-locked videos still refuse to play.
 */
const RULE_ID = 990001;
const EMBED_DOMAINS = ['youtube.com', 'youtube-nocookie.com'];

/** The Referer value. It names this extension, so the traffic source stays honest. */
function extensionReferer() {
  return `chrome-extension://${chrome.runtime.id}/`;
}

function embedRule() {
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

/** Read back the live rule, so the UI can tell the truth about the fix. */
export async function youtubeEmbedRuleStatus() {
  try {
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    const rule = rules.find((entry) => entry.id === RULE_ID);
    return {
      success: true,
      installed: Boolean(rule),
      referer: rule ? extensionReferer() : ''
    };
  } catch (error) {
    return { success: false, installed: false, referer: '' };
  }
}
