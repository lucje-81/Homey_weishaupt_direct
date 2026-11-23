'use strict';

/**
 * Fill {{token}} placeholders in a translated string.
 * Homey's own __() does not replace them in this app, so we do it ourselves.
 */
function format(text, tokens = {}) {
  return String(text).replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(tokens, name) ? String(tokens[name]) : match
  ));
}

/** Translate through Homey (without tokens) and fill the tokens afterwards. */
function translate(homey, key, tokens) {
  return format(homey.__(key), tokens);
}

module.exports = { format, translate };
