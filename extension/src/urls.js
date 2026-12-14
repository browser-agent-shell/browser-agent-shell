// URLs the agent never opens: browser UI, other extensions, local files, the Web Store.
//
// The daemon refuses these before queueing (daemon/policy.mjs privilegedUrlReason);
// the extension refuses them too, for tabs_create and page_navigate, because the
// extension is the last place that sees the URL. The extension cannot import the
// daemon's module, so the rule is repeated here and tests/unit/guards.test.mjs
// checks the two agree.

const PRIVILEGED_SCHEMES = ['chrome:', 'chrome-extension:', 'edge:', 'about:', 'devtools:', 'file:'];
const WEBSTORE_HOSTS = ['chrome.google.com/webstore', 'chromewebstore.google.com'];

export function privilegedUrlReason(url) {
  if (typeof url !== 'string') return null;
  const raw = url.trim().toLowerCase().replace(/^(view-source|blob):/, '');
  if (raw === '') return null;
  const scheme = PRIVILEGED_SCHEMES.find((candidate) => raw.startsWith(candidate));
  if (scheme) {
    return `Refusing to navigate to a ${scheme}// page: the agent never drives browser UI or local files.`;
  }
  const bare = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  if (WEBSTORE_HOSTS.some((host) => bare === host || bare.startsWith(`${host}/`))) {
    return 'Refusing to navigate to the Chrome Web Store: extensions are installed by the user, not by the agent.';
  }
  return null;
}
