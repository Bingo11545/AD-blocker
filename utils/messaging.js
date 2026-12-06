/**
 * Message helpers shared by the popup, dashboard, settings page, video page and
 * service worker.
 *
 * The sender checks here are the reason a website cannot call extension APIs: the
 * service worker accepts privileged messages only from its own extension pages
 * (sendMessage from a content script always carries a `tab`), and content messages
 * only for the small set of reporting types.
 *
 * One architecture for every caller:
 *   sendRequest(type, payload) -> { success: true, data } | { success: false, error }
 *   sendMessage(type, payload) -> Promise<data> that rejects with a readable Error
 *
 * Both use the callback form of chrome.runtime.sendMessage, resolve exactly once,
 * time out instead of waiting forever, and never show Chrome's internal wording
 * ("The message port closed before a response was received.") to the user.
 */

export function isExtensionPageSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  // Extension pages can be opened in a tab (dashboard/settings), so a tab is not a
  // disqualifier by itself. The URL is: a content script reports the website URL,
  // which never starts with this extension's own origin.
  const url = sender.url || (sender.tab && sender.tab.url) || '';
  return url.startsWith(chrome.runtime.getURL(''));
}

export function isContentSender(sender) {
  return Boolean(
    sender && sender.id === chrome.runtime.id && sender.tab && typeof sender.tab.id === 'number'
  );
}

/** Chrome wording for a broken message channel, matched in one place. */
const TRANSIENT_PORT = /message port closed|receiving end does not exist|could not establish|extension context invalidated|background worker is unavailable/i;

export function describeChannelError(message) {
  const text = String(message || '');
  if (/extension context invalidated/i.test(text)) {
    return 'The extension was reloaded. Close and reopen this popup, then try again.';
  }
  if (TRANSIENT_PORT.test(text) || !text) {
    return 'The extension background worker did not answer. Try again — if it keeps happening, reload FUTURE XY on chrome://extensions.';
  }
  return text;
}

/**
 * Send one message and always settle with a structured result.
 * @param {string} type
 * @param {object} payload
 * @param {{timeout?:number, attempt?:number}} options
 * @returns {Promise<{success:true, data:any}|{success:false, error:string}>}
 */
export function sendRequest(type, payload = {}, options = {}) {
  const timeout = Number(options.timeout) || 25_000;
  const attempt = Number(options.attempt) || 0;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      finish({
        success: false,
        error: 'The extension did not answer in time. Try again — if it keeps happening, reload FUTURE XY on chrome://extensions.'
      });
    }, timeout);

    try {
      chrome.runtime.sendMessage({ type, payload }, (response) => {
        if (settled) return;
        const error = chrome.runtime.lastError;
        if (error) {
          const message = error.message || '';
          if (TRANSIENT_PORT.test(message) && attempt < 1) {
            // A Manifest V3 worker can be asleep when a page opens. One short retry
            // removes the cold-start race without hiding a real failure.
            clearTimeout(timer);
            settled = true;
            setTimeout(() => {
              resolve(sendRequest(type, payload, { timeout, attempt: attempt + 1 }));
            }, 300);
            return;
          }
          finish({ success: false, error: describeChannelError(message) });
          return;
        }
        if (!response) {
          finish({ success: false, error: 'The extension returned an empty response. Try again.' });
          return;
        }
        if (response.ok === false) {
          finish({ success: false, error: describeChannelError(response.error) });
          return;
        }
        // Media routes answer with their own {success, …} envelope inside data.
        const data = response.data;
        if (data && typeof data === 'object' && typeof data.success === 'boolean') {
          finish(data);
          return;
        }
        finish({ success: true, data });
      });
    } catch (error) {
      finish({ success: false, error: describeChannelError(error?.message) });
    }
  });
}

/**
 * Data-or-throw wrapper kept for existing callers.
 * @returns {Promise<any>}
 */
export function sendMessage(type, payload, options = {}) {
  const opts = typeof options === 'number' ? { attempt: options } : options || {};
  return sendRequest(type, payload, opts).then((result) => {
    if (result.success) return result.data;
    throw new Error(result.error || 'The request failed.');
  });
}

export function broadcastStateChanged() {
  try {
    chrome.runtime.sendMessage({ type: 'fxy:state-changed' }, () => {
      void chrome.runtime.lastError;
    });
  } catch (error) {
    /* no listeners */
  }
}

export function formatNumber(value) {
  const number = Number(value) || 0;
  return number.toLocaleString();
}

export function timeAgo(timestamp) {
  const value = Number(timestamp);
  if (!value) return 'never';
  const diff = Date.now() - value;
  if (diff < 45_000) return 'just now';
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} d ago`;
  return new Date(value).toLocaleDateString();
}

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
  });
}
