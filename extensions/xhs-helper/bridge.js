if (typeof module === 'undefined' || !module.exports) throw new Error('已停用，请用手机取件');
// Content Publisher · 小红书多图伴侣 · 本地工作台安全桥接脚本（仅注入 127.0.0.1 / localhost）
(function initXhsHelperBridge() {
  const CHANNEL = 'content-pub-xhs-helper';
  const VERSION = '0.2.3';
  const ACTIONS = {
    PING: 'CONTENT_PUB_XHS_HELPER_PING',
    FILL: 'CONTENT_PUB_XHS_HELPER_FILL',
  };

  function isLocalPageOrigin() {
    try {
      const host = window.location && window.location.hostname;
      return host === '127.0.0.1' || host === 'localhost';
    } catch {
      return false;
    }
  }

  function postBridgeResponse(targetOrigin, traceId, action, payload) {
    window.postMessage(
      {
        channel: CHANNEL,
        type: 'response',
        traceId,
        action,
        version: VERSION,
        draftOnly: true,
        ...payload,
      },
      targetOrigin || window.location.origin,
    );
  }

  function handleWindowMessage(event) {
    // 严格只接受当前窗口同源页面发出的消息，拒绝 iframe 与跨站消息
    if (event.source !== window) return;
    if (!isLocalPageOrigin()) return;
    if (event.origin && window.location && event.origin !== window.location.origin) return;

    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type !== 'request') return;
    if (msg.channel && msg.channel !== CHANNEL) return;

    const action = msg.action;
    if (action !== ACTIONS.PING && action !== ACTIONS.FILL) return;

    const traceId = typeof msg.traceId === 'string' ? msg.traceId : '';
    const replyOrigin = window.location.origin;

    if (action === ACTIONS.FILL) {
      const data = msg.data;
      if (!data || typeof data !== 'object' || data.isAutoPublish !== false || data.draftOnly !== true) {
        postBridgeResponse(replyOrigin, traceId, action, {
          ok: false,
          code: 'DRAFT_ONLY_VIOLATION',
          message: '安全红线拦截：小红书伴侣仅允许填表暂存，必须锁定 draftOnly: true 且 isAutoPublish: false',
        });
        return;
      }
    }

    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
      postBridgeResponse(replyOrigin, traceId, action, {
        ok: false,
        code: 'RUNTIME_UNAVAILABLE',
        message: '伴侣扩展运行环境不可用，请刷新本页或重新加载扩展后重试',
      });
      return;
    }

    try {
      chrome.runtime.sendMessage(
        {
          channel: CHANNEL,
          action,
          payload: action === ACTIONS.FILL ? msg.data : undefined,
        },
        (response) => {
          const runtimeErr = chrome.runtime && chrome.runtime.lastError;
          if (runtimeErr) {
            postBridgeResponse(replyOrigin, traceId, action, {
              ok: false,
              code: 'EXTENSION_RUNTIME_ERROR',
              message: `伴侣扩展通信失败（${runtimeErr.message || '请刷新当前工作台页面后重试'}）`,
            });
            return;
          }
          if (!response || typeof response !== 'object') {
            postBridgeResponse(replyOrigin, traceId, action, {
              ok: false,
              code: 'EMPTY_RESPONSE',
              message: '伴侣扩展未返回有效结果，请刷新页面后重试',
            });
            return;
          }
          postBridgeResponse(replyOrigin, traceId, action, response);
        },
      );
    } catch (err) {
      postBridgeResponse(replyOrigin, traceId, action, {
        ok: false,
        code: 'EXTENSION_CONTEXT_INVALIDATED',
        message: `伴侣扩展已重载，请先刷新本页后重试（${err && err.message ? err.message : 'context invalidated'}）`,
      });
    }
  }

  // 停用浏览器入口，不注册任何监听。以下仅供离线回归。
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      CHANNEL,
      VERSION,
      ACTIONS,
      handleWindowMessage,
    };
  }
})();
