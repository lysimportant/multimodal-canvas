(() => {
  'use strict';

  const ids = [
    'keyForm',
    'adminKey',
    'connectButton',
    'connectionStatus',
    'statusDot',
    'notice',
    'refreshButton',
    'generateButton',
    'totalCount',
    'activeCount',
    'unusedCount',
    'frozenCount',
    'searchInput',
    'statusFilter',
    'tableWrap',
    'licenseTable',
    'licenseRows',
    'emptyState',
    'emptyTitle',
    'emptyText',
    'generateModal',
    'generateForm',
    'durationSelect',
    'customDaysRow',
    'customDays',
    'generateError',
    'submitGenerate',
    'codesModal',
    'codesHeading',
    'codesText',
    'copyAllButton',
    'copyFeedback',
    'actionModal',
    'actionHeading',
    'actionDescription',
    'actionForm',
    'extendDaysRow',
    'extendDays',
    'actionError',
    'submitAction',
  ];
  const ui = Object.fromEntries(ids.map((id) => [id, document.getElementById(id)]));
  const state = {
    key: '',
    licenses: null,
    busy: '',
    stale: false,
    action: null,
    controller: null,
  };
  const statuses = { unused: '未使用', active: '已激活', frozen: '已冻结', expired: '已过期' };
  const actions = {
    freeze: { label: '冻结', description: '冻结后，此激活码无法用于激活或使用桌面端。' },
    unfreeze: { label: '解冻', description: '解冻后，服务将按原有有效期重新判定授权状态。' },
    unbind: {
      label: '解绑',
      description: '解绑会移除当前设备关联，激活码可按剩余有效期重新绑定。',
    },
    extend: { label: '延期', description: '输入需要增加的授权天数。' },
  };
  const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

  class RequestError extends Error {
    constructor(message, { denied = false, unknown = false } = {}) {
      super(message);
      this.denied = denied;
      this.unknown = unknown;
    }
  }

  function notify(message = '', success = false) {
    ui.notice.textContent = message;
    ui.notice.classList.toggle('success', success);
    ui.notice.hidden = !message;
  }

  function modalError(element, message = '') {
    element.textContent = message;
    element.hidden = !message;
  }

  async function request(path, body) {
    const controller = new AbortController();
    state.controller = controller;
    const headers = { Accept: 'application/json', Authorization: 'Bearer ' + state.key };
    const options = {
      headers,
      cache: 'no-store',
      credentials: 'omit',
      mode: 'same-origin',
      redirect: 'error',
      signal: controller.signal,
    };
    const write = body !== undefined;
    if (write) {
      headers['Content-Type'] = 'application/json';
      options.method = 'POST';
      options.body = JSON.stringify(body);
    }

    const timeout = window.setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(path, options);
      if (response.status === 401 || response.status === 403) {
        throw new RequestError('管理密钥无效或已失效，请重新连接。', { denied: true });
      }
      if (!response.ok) {
        throw new RequestError('请求失败（HTTP ' + response.status + '）。', {
          unknown: write && response.status >= 500,
        });
      }
      try {
        return await response.json();
      } catch {
        throw new RequestError('管理服务返回了无法识别的响应。', { unknown: write });
      }
    } catch (error) {
      if (error instanceof RequestError) throw error;
      const message = controller.signal.aborted ? '请求已取消或超时。' : '无法连接管理服务。';
      throw new RequestError(message, { unknown: write });
    } finally {
      window.clearTimeout(timeout);
      state.controller = null;
    }
  }

  function isLicense(record) {
    return (
      record &&
      ['string', 'number'].includes(typeof record.id) &&
      String(record.id).length > 0 &&
      typeof record.suffix === 'string' &&
      Object.hasOwn(statuses, record.status) &&
      (record.device === null || typeof record.device === 'string') &&
      [record.boundAt, record.expiresAt].every(
        (time) => time === null || (Number.isFinite(time) && Math.abs(time) <= 8640000000000000),
      ) &&
      Number.isSafeInteger(record.days) &&
      record.days >= 0
    );
  }

  async function updateList() {
    const result = await request('/admin/licenses');
    if (!Array.isArray(result?.licenses) || !result.licenses.every(isLicense)) {
      throw new RequestError('管理服务返回了无法识别的授权列表。');
    }
    state.licenses = result.licenses;
    state.stale = false;
    render();
  }

  function datesFor(license) {
    const boundAt = license.boundAt === null ? '—' : dateFormat.format(license.boundAt);
    if (license.days === 0) return [boundAt, '永久'];
    const expiresAt =
      license.expiresAt === null
        ? license.days + ' 天 · 待起算'
        : dateFormat.format(license.expiresAt);
    return [boundAt, expiresAt];
  }

  function appendCell(row, label, content, className = '') {
    const cell = row.insertCell();
    cell.setAttribute('role', 'cell');
    cell.className = className;
    const caption = document.createElement('span');
    caption.className = 'cell-label';
    caption.textContent = label;
    caption.setAttribute('aria-hidden', 'true');
    const inner = document.createElement('div');
    inner.className = 'cell-content';
    if (typeof content === 'string') inner.textContent = content;
    else inner.append(content);
    cell.append(caption, inner);
  }

  function renderRow(license) {
    const row = document.createElement('tr');
    row.setAttribute('role', 'row');
    const [boundAt, expiresAt] = datesFor(license);
    const badge = document.createElement('span');
    badge.className = 'badge badge-' + license.status;
    badge.textContent = statuses[license.status];

    appendCell(row, '激活码尾号', '•••• ' + license.suffix, 'code-cell');
    appendCell(row, '状态', badge, 'status-cell');
    appendCell(row, '设备', license.device || '未绑定', 'device-cell');
    appendCell(row, '绑定时间', boundAt);
    appendCell(row, '到期时间', expiresAt);

    const rowActions = document.createElement('div');
    rowActions.className = 'row-actions';
    const available = [license.status === 'frozen' ? 'unfreeze' : 'freeze'];
    if (license.device) available.push('unbind');
    if (license.days > 0) available.push('extend');
    for (const name of available) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'row-action';
      button.textContent = actions[name].label;
      button.setAttribute('aria-label', actions[name].label + '尾号 ' + license.suffix);
      button.dataset.action = name;
      button.dataset.id = license.id;
      rowActions.append(button);
    }
    appendCell(row, '操作', rowActions, 'action-cell');
    return row;
  }

  function render() {
    const records = state.licenses ?? [];
    ui.totalCount.textContent = state.licenses ? records.length : '—';
    for (const status of ['active', 'unused', 'frozen']) {
      ui[status + 'Count'].textContent = state.licenses
        ? records.filter((record) => record.status === status).length
        : '—';
    }

    const query = ui.searchInput.value.trim().toLowerCase();
    const status = ui.statusFilter.value;
    const filtered = records.filter(
      (record) =>
        (status === 'all' || record.status === status) &&
        (record.suffix.toLowerCase().includes(query) ||
          (record.device ?? '').toLowerCase().includes(query)),
    );
    const rows = document.createDocumentFragment();
    for (const record of filtered) rows.append(renderRow(record));
    ui.licenseRows.replaceChildren(rows);
    ui.licenseTable.hidden = filtered.length === 0;
    ui.emptyState.hidden = filtered.length > 0;
    if (state.busy === 'connect') {
      ui.emptyTitle.textContent = '正在加载授权';
      ui.emptyText.textContent = '请稍候。';
    } else if (!state.licenses) {
      ui.emptyTitle.textContent = '连接后查看授权';
      ui.emptyText.textContent = '输入管理密钥以加载激活码列表。';
    } else if (records.length === 0) {
      ui.emptyTitle.textContent = '暂无激活码';
      ui.emptyText.textContent = '选择「生成激活码」创建第一条授权。';
    } else {
      ui.emptyTitle.textContent = '没有匹配的授权';
      ui.emptyText.textContent = '请调整搜索词或状态筛选。';
    }
    syncControls();
  }

  function syncControls() {
    const busy = Boolean(state.busy);
    const connected = Boolean(state.key && state.licenses);
    ui.connectButton.disabled = busy;
    ui.adminKey.disabled = busy;
    ui.connectButton.textContent = state.busy === 'connect' ? '连接中…' : '连接';
    ui.adminKey.placeholder = connected ? '输入新密钥以切换连接' : '输入管理密钥';
    ui.refreshButton.disabled = busy || !state.key;
    ui.generateButton.disabled = busy || !connected || state.stale;
    ui.tableWrap.setAttribute('aria-busy', String(busy));
    ui.connectionStatus.textContent =
      state.busy === 'connect' ? '连接中' : connected ? '已连接' : '未连接';
    ui.statusDot.classList.toggle('connected', connected);
    ui.submitGenerate.disabled = busy;
    ui.submitGenerate.textContent = state.busy === 'generate' ? '正在生成…' : '生成激活码';
    ui.submitAction.disabled = busy;
    ui.submitAction.textContent = state.busy === 'action' ? '正在提交…' : '确认';
    for (const button of ui.licenseRows.querySelectorAll('button')) {
      button.disabled = busy || state.stale;
    }
  }

  function dropConnection() {
    state.key = '';
    state.licenses = null;
    state.stale = false;
    state.action = null;
    ui.adminKey.value = '';
  }

  async function run(kind, work, onError) {
    if (state.busy) return;
    state.busy = kind;
    if (kind === 'connect') render();
    else syncControls();
    notify();
    try {
      await work();
    } catch (error) {
      if (error.denied) dropConnection();
      if (error.unknown) state.stale = true;
      onError(error);
    } finally {
      state.busy = '';
      render();
    }
  }

  function reloadAfterWrite() {
    return updateList().catch((error) => {
      if (error.denied) dropConnection();
      state.stale = true;
      notify('操作已提交，列表刷新失败。' + error.message);
    });
  }

  function writeError(error, dialog, inline) {
    if (error.denied || error.unknown) {
      dialog.close();
      const nextStep = error.unknown ? '操作结果未确认，请刷新列表后再继续。' : '';
      notify(error.message + nextStep);
    } else {
      modalError(inline, error.message);
    }
  }

  function updateCustomDays() {
    const custom = ui.durationSelect.value === 'custom';
    ui.customDaysRow.hidden = !custom;
    ui.customDays.disabled = !custom;
  }

  function clearCodes() {
    ui.codesText.value = '';
    ui.copyFeedback.textContent = '';
  }

  ui.keyForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (state.busy) return;
    const key = ui.adminKey.value.trim();
    if (!key) {
      notify('请输入管理密钥。');
      ui.adminKey.focus();
      return;
    }
    dropConnection();
    state.key = key;
    run('connect', updateList, (error) => {
      dropConnection();
      notify(error.message);
    });
  });

  ui.refreshButton.addEventListener('click', () => {
    if (state.key) run('refresh', updateList, (error) => notify(error.message));
  });

  ui.searchInput.addEventListener('input', render);
  ui.statusFilter.addEventListener('change', render);
  ui.durationSelect.addEventListener('change', updateCustomDays);

  ui.generateButton.addEventListener('click', () => {
    if (state.busy || !state.key || state.stale) return;
    ui.generateForm.reset();
    updateCustomDays();
    modalError(ui.generateError);
    ui.generateModal.showModal();
  });

  ui.generateForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!state.key || state.stale) return;
    const count = ui.generateForm.elements.count.valueAsNumber;
    const days =
      ui.durationSelect.value === 'custom'
        ? ui.customDays.valueAsNumber
        : Number(ui.durationSelect.value);
    modalError(ui.generateError);
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      modalError(ui.generateError, '生成数量需为 1–100 的整数。');
      return;
    }
    if (
      !Number.isInteger(days) ||
      days < 0 ||
      days > 3650 ||
      (ui.durationSelect.value === 'custom' && days < 1)
    ) {
      modalError(ui.generateError, '授权时长需为 0–3650 天的整数。');
      return;
    }
    run(
      'generate',
      async () => {
        const result = await request('/admin/licenses', { count, days });
        const codes = result?.codes;
        if (
          !Array.isArray(codes) ||
          !codes.length ||
          !codes.every((code) => typeof code === 'string' && code.length > 0)
        ) {
          throw new RequestError('服务没有返回可用的激活码。', { unknown: true });
        }
        ui.codesHeading.textContent = '已生成 ' + codes.length + ' 个激活码';
        ui.codesText.value = codes.join('\n');
        ui.generateModal.close();
        ui.codesModal.showModal();
        await reloadAfterWrite();
      },
      (error) => writeError(error, ui.generateModal, ui.generateError),
    );
  });

  ui.copyAllButton.addEventListener('click', async () => {
    ui.copyAllButton.disabled = true;
    try {
      await navigator.clipboard.writeText(ui.codesText.value);
      if (ui.codesModal.open) ui.copyFeedback.textContent = '已复制全部激活码。';
    } catch {
      if (ui.codesModal.open) {
        ui.codesText.focus();
        ui.codesText.select();
        ui.copyFeedback.textContent = '已选中激活码，请使用 Ctrl+C 或 ⌘C 复制。';
      }
    } finally {
      ui.copyAllButton.disabled = false;
    }
  });

  ui.licenseRows.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button || state.busy || state.stale) return;
    const name = button.dataset.action;
    const license = state.licenses.find((record) => String(record.id) === button.dataset.id);
    if (!license || !Object.hasOwn(actions, name)) return;

    state.action = { name, license };
    const action = actions[name];
    ui.actionHeading.textContent = action.label + '授权';
    ui.actionDescription.textContent = '激活码尾号 ' + license.suffix + '。' + action.description;
    ui.actionForm.reset();
    ui.extendDaysRow.hidden = name !== 'extend';
    ui.extendDays.disabled = name !== 'extend';
    modalError(ui.actionError);
    ui.actionModal.showModal();
  });

  ui.actionForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!state.key || state.stale || !state.action) return;
    const { name, license } = state.action;
    const body = name === 'extend' ? { days: ui.extendDays.valueAsNumber } : {};
    modalError(ui.actionError);
    if (name === 'extend' && (!Number.isInteger(body.days) || body.days < 1 || body.days > 3650)) {
      modalError(ui.actionError, '延长天数需为 1–3650 的整数。');
      return;
    }
    run(
      'action',
      async () => {
        await request('/admin/licenses/' + encodeURIComponent(license.id) + '/' + name, body);
        ui.actionModal.close();
        notify('尾号 ' + license.suffix + ' 的授权已' + actions[name].label + '。', true);
        await reloadAfterWrite();
      },
      (error) => writeError(error, ui.actionModal, ui.actionError),
    );
  });

  const dialogs = [ui.generateModal, ui.actionModal, ui.codesModal];
  for (const dialog of dialogs) {
    const pending = () =>
      (dialog === ui.generateModal && state.busy === 'generate') ||
      (dialog === ui.actionModal && state.busy === 'action');
    for (const button of dialog.querySelectorAll('[data-close-modal]')) {
      button.addEventListener('click', () => {
        if (!pending()) dialog.close();
      });
    }
    dialog.addEventListener('cancel', (event) => {
      if (pending()) event.preventDefault();
    });
  }

  ui.codesModal.addEventListener('close', () => {
    clearCodes();
    if (!ui.generateButton.disabled) ui.generateButton.focus();
  });
  ui.actionModal.addEventListener('close', () => {
    state.action = null;
  });
  window.addEventListener('pagehide', () => {
    state.controller?.abort();
    dropConnection();
    clearCodes();
    for (const dialog of dialogs) {
      if (dialog.open) dialog.close();
    }
    notify();
    render();
  });

  render();
})();
