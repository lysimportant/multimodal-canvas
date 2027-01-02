// Generated attachments on a temporary loopback server only.
window.addEventListener('load', async () => {
  const { files, downloads } = window.downloadTest;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const sizes = async () => (await fetch('/download-status', { cache: 'no-store' })).json();
  const report = async (result) =>
    fetch('/download-report', { method: 'POST', body: JSON.stringify(result) });
  let done = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const a = document.createElement('a');
      a.href = file.path;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      if (i === 1 && downloads === 'deny') {
        await delay(1200);
        if ((await sizes())[i] !== 0) throw new Error();
        window.fixtureDenied = true;
        break;
      }
      let saved = false;
      for (let n = 0; n < 100; n++) {
        await delay(60);
        if ((await sizes())[i] === file.size) {
          saved = true;
          break;
        }
      }
      if (!saved) throw new Error();
      done++;
    }
    await report({ done });
  } catch {
    await report({ error: 'attachment', done });
  }
});
