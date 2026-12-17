// The default build never exposes the experimental Holm sync option.
// Only scripts/build-holm-web.mjs supplies this build-time replacement.
declare const HOLM_WEB_BUILD: boolean;
export const IS_HOLM_WEB_BUILD = typeof HOLM_WEB_BUILD !== 'undefined' && HOLM_WEB_BUILD;
