'use strict';
const element = (id) => document.getElementById(id);
const form = element('activation');
const input = element('code');
const retry = element('retry');
const statusText = element('status');
let busy = false;

function view(heading, description, { pending = false, editable = false, error = '' } = {}) {
  element('heading').textContent = heading;
  element('description').textContent = description;
  element('progress').hidden = !pending;
  form.hidden = !editable;
  retry.hidden = pending;
  statusText.textContent = error;
  if (editable) input.focus();
  else if (!pending) retry.focus();
}

function promptCode(error = '') {
  view('激活这台电脑', '只需输入一次激活码，以后打开软件会自动验证。', { editable: true, error });
}

const reasons = {
  offline: '请检查网络连接，稍后重新验证。已打开的画布会保留在后台。',
  limited: '操作过于频繁，请等待一分钟再试。',
  configuration: '当前安装包缺少有效的服务配置，请联系软件提供方。',
  device: '无法使用 Windows 设备密钥，请检查当前系统账户或联系管理员。',
  window: '无法打开画布窗口，请重新验证或重启客户端。',
  expired: '本次验证已过期。重新验证后即可返回画布。',
  busy: '正在处理上一次验证，请稍后再试。',
};

async function unlock(code = null) {
  if (busy) return;
  busy = true;
  view(code ? '正在激活' : '正在验证设备', '请稍候，正在连接授权服务。', { pending: true });
  try {
    await window.__TAURI__.core.invoke('unlock', { code });
    input.value = '';
    view('验证成功', '正在打开创作画布。', { pending: true });
  } catch (error) {
    input.value = '';
    if (error === 'unavailable') {
      promptCode(code ? '激活码不可用或已绑定。请核对激活码和授权状态。' : '');
    } else if (error === 'format') {
      promptCode('激活码格式不正确，请重新粘贴完整激活码。');
    } else {
      view('暂时无法验证', reasons[error] || reasons.offline);
    }
  } finally {
    busy = false;
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const code = input.value.replace(/[-\s]/g, '').toUpperCase();
  if (!/^[0-9A-F]{40}$/.test(code)) {
    statusText.textContent = '激活码格式不正确，请重新粘贴完整激活码。';
    input.focus();
    return;
  }
  void unlock(code);
});
retry.addEventListener('click', () => void unlock());
if (window.activationReason === 'unavailable')
  promptCode('设备授权已失效，请联系管理员或重新验证。');
else if (window.activationReason === 'expired') view('需要重新验证', reasons.expired);
else void unlock();
