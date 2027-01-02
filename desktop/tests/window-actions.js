// Only included in the Rust test executable. Never delivered to a customer page.
(() => {
  const button = (label) => document.querySelector('button[aria-label="' + label + '"]');
  const login = document.querySelector('.auth-entry-content button.is-primary');
  if (login && !window.fixtureLogin) {
    window.fixtureLogin = true;
    login.click();
    return;
  }
  if (!document.querySelector('.app-shell .react-flow')) return;
  if (!window.fixtureCanvas && button('积分充值') && button('账户菜单')) {
    window.fixtureCanvas = true;
    void fetch('/ready');
  }
  if (!window.fixtureContinue) return;
  if (!window.fixtureMenu) {
    window.fixtureMenu = true;
    button('积分充值').click();
    button('账户菜单').click();
  }
  // One scripted download per fresh profile. The feature scenario saves a
  // video instead of JSON. Do not override WebView2's multi-download policy.
  if (window.projectTest?.features) return;
  if (window.fixtureCanvas && !window.fixtureExport) {
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(
      (entry) => entry.textContent.trim() === '导出工作流 JSON',
    );
    if (item && item.getAttribute('aria-disabled') !== 'true') {
      window.fixtureExport = true;
      item.click();
    }
  }
})();
