/**
 * Serialize a JSON-LD object for safe embedding inside a `<script>` element.
 *
 * `JSON.stringify` escapes neither `<`, `>` nor `&`, so an editorial string
 * containing `</script>` would close the tag and let the browser parse the rest
 * of the payload as HTML — a stored XSS on the public site, writable by anyone
 * with edit rights on a document.
 *
 * `\u003c` / `\u003e` / `\u0026` are JSON escape sequences: a JSON parser reads
 * them back as the exact same characters, so Google's rich-results parsing is
 * unaffected. U+2028 / U+2029 are escaped too, since they are raw line
 * terminators for a JS parser.
 */
export function serializeJsonLd(jsonLd: unknown, space?: number): string {
  return JSON.stringify(jsonLd, null, space)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}
