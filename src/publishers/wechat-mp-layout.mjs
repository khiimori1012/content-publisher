export const DEFAULT_WECHAT_MP_NAME = '示例账号';
export const DEFAULT_WECHAT_MP_ACCENT_COLOR = '#a87018';
export const WECHAT_MP_ACCENT_PRESETS = Object.freeze({
  ochre: '#a87018', pine: '#2f6b57', slate: '#3b6388', terracotta: '#a14335',
});
export const isHexColor = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

export function normalizeWechatLayout(input = {}) {
  const layout = {};
  if (!input || typeof input !== 'object') return layout;
  if (input.accentColor !== undefined) layout.accentColor = isHexColor(input.accentColor) ? input.accentColor : DEFAULT_WECHAT_MP_ACCENT_COLOR;
  if (input.leadMode !== undefined) layout.leadMode = input.leadMode === 'editorial-card' ? input.leadMode : 'clean';
  for (const key of ['showAuthorCard', 'pairConsecutiveImages']) {
    if ([true, false, 'true', 'false'].includes(input[key])) layout[key] = String(input[key]) === 'true';
  }
  for (const key of ['columnName', 'leadSummary', 'authorBio']) {
    if (typeof input[key] === 'string') layout[key] = input[key].trim().slice(0, 500);
  }
  return layout;
}

export function resolveWechatMpLayout(draft = {}, env = {}, overrides = {}) {
  const name = String(env.WECHAT_MP_NAME || DEFAULT_WECHAT_MP_NAME).trim();
  return {
    accountName: name,
    title: draft.meta?.title || '',
    date: String(draft.meta?.createdAt || draft.slug || '').slice(0, 10),
    blogUrl: /^https?:\/\/[^\s]+$/i.test(env.PUBLIC_BLOG_BASE_URL || '') ? env.PUBLIC_BLOG_BASE_URL : '',
    accentColor: DEFAULT_WECHAT_MP_ACCENT_COLOR, leadMode: 'clean', showAuthorCard: true, pairConsecutiveImages: false,
    columnName: `${name} · 实战笔记`, leadSummary: '', authorBio: '记录真实折腾过程、工程排障与效率工具实测。',
    ...normalizeWechatLayout({
      accentColor: env.WECHAT_MP_ACCENT_COLOR, leadMode: env.WECHAT_MP_LEAD_MODE,
      showAuthorCard: env.WECHAT_MP_SHOW_AUTHOR_CARD, columnName: env.WECHAT_MP_COLUMN_NAME || undefined,
      authorBio: env.WECHAT_MP_BIO || undefined,
    }),
    ...normalizeWechatLayout(draft.meta?.wechatLayout), ...normalizeWechatLayout(overrides),
  };
}
