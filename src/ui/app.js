const API = '/api';
const state = { config: {}, inputs: [], discreteInputs: [], outputs: [], nativeLogic: null, nativePlanReady: false, nativeBusy: false, spruthub: null, spruthubBusy: false, spruthubDirty: false, backups: null, backupLegacyRuleFiles: [], backupDirty: false, backupBusy: false, backupPollTimer: null, tab: 'relay', previewRequest: 0, previewTimer: null, monitorTimer: null, toastTimer: null };

const defaults = {
  relay: { custom_filename: '', input_topic: '', event_type: 'single_counter', action: 'toggle', pulse_ms: 500, delay_ms: 0, targets: [] },
  dimmer: { custom_filename: '', input_base_topic: '', toggle_event: 'single', dim_event: 'long', dimmer_type: 'wb_led', step_percent: 2, tick_ms: 50, targets: [] },
  master: { mode: 'global', global_master: { trigger_topic: '', delay_sec: 0, outputs: [] }, local_masters: [{ name: '', trigger_topic: '', outputs: [] }] },
  wd14: { custom_filename: '', double_press_ms: 300, long_press_ms: 800, inputs: [] },
  dali3: { custom_filename: '', step: 3, tick_ms: 100, mappings: [] },
  motion: { custom_filename: '', presence_topic: '', switch_topic: '', illuminance_topic: '', illuminance_threshold: 100, brightness: 100, timeout_ms: 5000 },
  custom: { custom_filename: '', code: '' }
};

const tabInfo = {
  relay: { title: 'Вход → выход', description: 'Свяжите вход или кнопку с одним или несколькими выходами.' },
  dimmer: { title: 'Диммер', description: 'Настройте включение и плавное изменение яркости по нажатию.' },
  master: { title: 'Мастеры', description: 'Настройте один мастер за раз. Для следующей зоны очистите форму и соберите новое правило.' },
  wd14: { title: 'Счётчики дискретных входов', description: 'Создайте счётчики одиночных, двойных и долгих нажатий для WD-14.' },
  dali3: { title: 'Диммирование WB-DALI3', description: 'Свяжите входы с группами DALI и настройте общее диммирование.' },
  motion: { title: 'Датчик движения', description: 'Включайте свет при движении и выключайте после заданной паузы.' },
  custom: { title: 'Пустой сценарий', description: 'Вставьте готовый код wb-rules, проверьте имя файла и сохраните его на контроллер.' }
};

const form = document.getElementById('builderForm');
const builderPanel = document.getElementById('builderPanel');
const monitorPanel = document.getElementById('monitorPanel');
const nativeLogicPanel = document.getElementById('nativeLogicPanel');
const sprutPanel = document.getElementById('sprutPanel');
const backupPanel = document.getElementById('backupPanel');
const previewPanel = document.getElementById('previewPanel');
const actionBar = document.getElementById('actionBar');
const generatedCode = document.getElementById('generatedCode');
const previewFiles = document.getElementById('previewFiles');
const copyCodeButton = document.getElementById('copyCodeButton');
const saveButton = document.getElementById('saveButton');
const clearButton = document.getElementById('clearButton');
const actionStatus = document.getElementById('actionStatus');
const connectionStatus = document.getElementById('connectionStatus');
const themeToggle = document.getElementById('themeToggle');
const themeIcon = document.getElementById('themeIcon');
const themeLabel = document.getElementById('themeLabel');
const sidebarToggle = document.getElementById('sidebarToggle');
const appLayout = document.querySelector('.app-layout');

function setTheme(theme, persist = true) {
  const activeTheme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = activeTheme;
  document.querySelector('meta[name="color-scheme"]').content = activeTheme;
  const nextThemeLabel = activeTheme === 'dark' ? 'Светлая тема' : 'Тёмная тема';
  const nextThemeAction = activeTheme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему';
  themeIcon.textContent = activeTheme === 'dark' ? '☀' : '☾';
  themeLabel.textContent = nextThemeLabel;
  themeToggle.setAttribute('aria-label', nextThemeAction);
  themeToggle.title = nextThemeAction;
  if (persist) {
    try { localStorage.setItem('btn2wb-rules-theme', activeTheme); } catch (_) {}
  }
}

function setSidebarCollapsed(collapsed, persist = true) {
  appLayout.classList.toggle('sidebar-collapsed', collapsed);
  const action = collapsed ? 'Развернуть меню' : 'Свернуть меню';
  sidebarToggle.setAttribute('aria-expanded', String(!collapsed));
  sidebarToggle.setAttribute('aria-label', action);
  sidebarToggle.title = action;
  if (persist) {
    try { localStorage.setItem('btn2wb-rules-sidebar-collapsed', String(collapsed)); } catch (_) {}
  }
}

setTheme(document.documentElement.dataset.theme, false);
try { setSidebarCollapsed(localStorage.getItem('btn2wb-rules-sidebar-collapsed') === 'true', false); }
catch (_) { setSidebarCollapsed(false, false); }

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function getPath(object, path) {
  return path.split('.').reduce((value, key) => value == null ? undefined : value[key], object);
}

function setPath(object, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  let parent = object;
  keys.forEach((key, index) => {
    const nextKey = keys[index + 1] || last;
    if (parent[key] == null) parent[key] = /^\d+$/.test(nextKey) ? [] : {};
    parent = parent[key];
  });
  parent[last] = value;
}

function mergeDefaults(tab, value) {
  const base = JSON.parse(JSON.stringify(defaults[tab]));
  if (!value || typeof value !== 'object') return base;
  if (tab === 'master') {
    const storedLocalMasters = Array.isArray(value.local_masters) ? value.local_masters : [];
    const localMasters = storedLocalMasters.length ? storedLocalMasters : [base.local_masters[0]];
    return {
      ...base,
      ...value,
      mode: value.mode === 'local' || value.mode === 'global'
        ? value.mode
        : storedLocalMasters.length ? 'local' : 'global',
      global_master: {
        ...base.global_master,
        ...(value.global_master || {}),
        outputs: Array.isArray(value.global_master && value.global_master.outputs) ? value.global_master.outputs : []
      },
      local_masters: localMasters.map(master => ({
        ...master,
        outputs: Array.isArray(master.outputs) ? master.outputs : []
      }))
    };
  }
  const merged = { ...base, ...value };
  const arrayKey = tab === 'wd14' ? 'inputs' : tab === 'dali3' ? 'mappings' : ['relay', 'dimmer'].includes(tab) ? 'targets' : '';
  if (arrayKey && !Array.isArray(merged[arrayKey])) merged[arrayKey] = [];
  return merged;
}

function ensureConfig() {
  for (const tab of Object.keys(defaults)) state.config[tab] = mergeDefaults(tab, state.config[tab]);
  if (!state.config.preview) state.config.preview = { code: '', status: '' };
  if (!state.config.monitor) state.config.monitor = {};
}

async function api(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    cache: 'no-store',
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  let body = {};
  try { body = await response.json(); } catch (_) {}
  if (!response.ok) throw new Error(body.error || `Ошибка ${response.status}`);
  return { response, body };
}

function deviceOptions(list) {
  return list.map(item => `<option value="${escapeHtml(item.topic)}" label="${escapeHtml(item.title || item.topic)}"></option>`).join('');
}

function inputTopicLabel(item) {
  const controlTopic = String(item.topic || '').split('/').slice(1).join('/');
  const title = String(item.title || '');
  const controlTitle = title.includes(' — ') ? title.split(' — ').slice(1).join(' — ') : title;
  return `${controlTopic} ${controlTitle}`;
}

function isMotionInput(item) {
  return /(?:presence|motion)/i.test(inputTopicLabel(item));
}

function isIlluminanceInput(item) {
  return /(?:illuminance|illumination|lux|light.?level|освещ)/i.test(inputTopicLabel(item));
}

function isDaliOutput(item) {
  const device = String(item.topic || '').split('/')[0];
  return /dali/i.test(device);
}

function isDimmerOutput(item) {
  const device = String(item.topic || '').split('/')[0];
  return /^wb-mdm(?:3|_3)(?:_|$)/i.test(device) || /^wb-led(?:_|$)/i.test(device) || isDaliOutput(item);
}

function refreshDatalists() {
  document.getElementById('inputTopics').innerHTML = deviceOptions(state.inputs.filter(item => !isMotionInput(item) && !isIlluminanceInput(item)));
  document.getElementById('motionTopics').innerHTML = deviceOptions(state.inputs.filter(isMotionInput));
  document.getElementById('illuminanceTopics').innerHTML = deviceOptions(state.inputs.filter(isIlluminanceInput));
  document.getElementById('discreteInputTopics').innerHTML = deviceOptions(state.discreteInputs);
  document.getElementById('outputTopics').innerHTML = deviceOptions(state.outputs);
  document.getElementById('dimmerOutputTopics').innerHTML = deviceOptions(state.outputs.filter(isDimmerOutput));
}

function suggestedDimTopic(baseTopic, eventType) {
  if (!baseTopic || eventType === 'none') return '';
  const eventSuffix = eventType === 'shortlong' ? ' Shortlong Press Counter' : ' Long Press Counter';
  return `${baseTopic}${eventSuffix}`;
}

function suggestedToggleTopic(baseTopic, eventType) {
  if (!baseTopic || eventType === 'none') return '';
  const eventSuffix = eventType === 'double' ? ' Double Press Counter' : ' Single Press Counter';
  return `${baseTopic}${eventSuffix}`;
}

function fieldInput(path, title, value, options = {}) {
  const type = options.type || 'text';
  const list = options.list ? ` list="${options.list}"` : '';
  const placeholder = options.placeholder ? ` placeholder="${escapeHtml(options.placeholder)}"` : '';
  const min = options.min != null ? ` min="${options.min}"` : '';
  const max = options.max != null ? ` max="${options.max}"` : '';
  const step = options.step != null ? ` step="${options.step}"` : '';
  const span = options.span || 6;
  return `<label class="field span-${span}"><span>${escapeHtml(title)}</span><input type="${type}" data-path="${escapeHtml(path)}" value="${escapeHtml(value)}"${list}${placeholder}${min}${max}${step}></label>`;
}

function fieldSelect(path, title, value, options, span = 6) {
  const choices = options.map(([key, label]) => `<option value="${escapeHtml(key)}"${String(value) === String(key) ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('');
  return `<label class="field span-${span}"><span>${escapeHtml(title)}</span><select data-path="${escapeHtml(path)}">${choices}</select></label>`;
}

function targetRows(path, items, title, buttonText = 'Добавить выход', topicList = 'outputTopics', labelField = '') {
  const rows = items.map((item, index) => `
    <div class="topic-row${labelField ? '' : ' single'}">
      <input class="row-input" type="text" list="${topicList}" data-path="${path}.${index}.topic" value="${escapeHtml(item.topic || '')}" placeholder="Устройство/контрол" aria-label="Топик">
      ${labelField ? `<input class="row-input comment-field" type="text" data-path="${path}.${index}.comment" value="${escapeHtml(item.comment || '')}" placeholder="${escapeHtml(labelField)}" aria-label="${escapeHtml(labelField)}">` : ''}
      <button class="row-remove" type="button" data-remove-array="${path}" data-index="${index}" aria-label="Удалить строку">×</button>
    </div>`).join('');
  return `<section class="list-section">
    <div class="list-heading"><div><h3>${escapeHtml(title)}</h3><p>Выберите из списка или введите топик вручную.</p></div><button class="button-small" type="button" data-add-array="${path}">${escapeHtml(buttonText)}</button></div>
    <div class="rows">${rows || '<div class="empty-list">Пока нет каналов</div>'}</div>
  </section>`;
}

function renderRelay() {
  const r = state.config.relay;
  const pulseFields = r.action === 'pulse'
    ? `${fieldInput('relay.pulse_ms', 'Длительность импульса, мс', r.pulse_ms, { type: 'number', min: 1, span: 4 })}${fieldInput('relay.delay_ms', 'Задержка перед выполнением, мс', r.delay_ms, { type: 'number', min: 0, span: 4 })}`
    : fieldInput('relay.delay_ms', 'Задержка перед выполнением, мс', r.delay_ms, { type: 'number', min: 0, span: 6 });
  const actionSpan = r.action === 'pulse' ? 4 : 6;
  return `<section class="form-card"><h2>Событие и действие</h2>
    <div class="field-grid">
      ${fieldInput('relay.custom_filename', 'Имя файла правила (необязательно)', r.custom_filename, { placeholder: 'btn2wb_rule', span: 12 })}
      ${fieldInput('relay.input_topic', 'Топик входа', r.input_topic, { list: 'inputTopics', placeholder: 'Устройство/контрол', span: 6 })}
      ${fieldSelect('relay.event_type', 'Событие нажатия', r.event_type, [
        ['single_counter', 'Одиночное нажатие'], ['double_counter', 'Двойное нажатие'], ['long_counter', 'Долгое нажатие'],
        ['shortlong_counter', 'Короткое + длинное'], ['change_any', 'Любое изменение'], ['rising_edge', 'Замыкание (0 → 1)']
      ], 6)}
      ${fieldSelect('relay.action', 'Действие с выходами', r.action, [['toggle', 'Переключить'], ['on', 'Включить'], ['off', 'Выключить'], ['pulse', 'Импульс']], actionSpan)}
      ${pulseFields}
    </div>
    ${targetRows('relay.targets', r.targets || [], 'Выходы', 'Добавить выход', 'outputTopics')}
  </section>`;
}

function renderDimmer() {
  const d = state.config.dimmer;
  return `<section class="form-card"><h2>Включение и диммирование</h2>
    <div class="field-grid">
      ${fieldInput('dimmer.custom_filename', 'Имя файла правила (необязательно)', d.custom_filename, { placeholder: 'btn2wb_dimmer', span: 12 })}
      ${fieldInput('dimmer.input_base_topic', 'Вход переключения', d.input_base_topic, { list: 'inputTopics', placeholder: 'Выберите вход или введите топик', span: 6 })}
      ${fieldSelect('dimmer.dimmer_type', 'Тип диммера', d.dimmer_type, [['wb_led', 'WB-LED (0–100)'], ['dali', 'Arlight / DALI (0–254)']], 6)}
      ${fieldSelect('dimmer.toggle_event', 'Событие включения', d.toggle_event, [['single', 'Одиночное нажатие'], ['double', 'Двойное нажатие'], ['none', 'Не использовать']], 6)}
      ${fieldSelect('dimmer.dim_event', 'Событие диммирования', d.dim_event, [['long', 'Долгое удержание'], ['shortlong', 'Короткое + длинное'], ['none', 'Не использовать']], 6)}
      <label class="field span-6"><span>Топик переключения</span><input type="text" value="${escapeHtml(suggestedToggleTopic(d.input_base_topic, d.toggle_event))}" readonly></label>
      <label class="field span-6"><span>Топик диммирования</span><input type="text" value="${escapeHtml(suggestedDimTopic(d.input_base_topic, d.dim_event))}" readonly></label>
      ${fieldInput('dimmer.step_percent', 'Шаг изменения за тик', d.step_percent, { type: 'number', min: 1, max: 100, span: 6 })}
      ${fieldInput('dimmer.tick_ms', 'Интервал, мс', d.tick_ms, { type: 'number', min: 1, span: 6 })}
    </div>
    ${targetRows('dimmer.targets', d.targets || [], 'Каналы диммеров', 'Добавить выход', 'dimmerOutputTopics')}
  </section>`;
}

function masterOutputRows(path, outputs, enabledByDefault) {
  const rows = outputs.map((output, index) => `
    <div class="master-output-row">
      <input type="checkbox" data-path="${path}.${index}.enabled"${output.enabled == null ? (enabledByDefault ? ' checked' : '') : (output.enabled ? ' checked' : '')} aria-label="Включить выход">
      <input class="row-input" type="text" list="outputTopics" data-path="${path}.${index}.topic" value="${escapeHtml(output.topic || '')}" placeholder="Выход устройства/контрол" aria-label="Топик выхода">
      <button class="row-remove" type="button" data-remove-array="${path}" data-index="${index}" aria-label="Удалить выход">×</button>
      <input type="hidden" data-path="${path}.${index}.kind" value="${escapeHtml(output.kind || 'switch')}">
    </div>`).join('');
  return `<div class="rows">${rows || '<div class="empty-list">Добавьте выходы или нажмите «Обновить список»</div>'}</div>`;
}

function masterOutputSection(path, outputs, enabledByDefault) {
  return `<section class="list-section">
    <div class="list-heading"><div><h3>Выходы</h3><p>Отметьте каналы, которые выключает мастер.</p></div>
      <div class="row-actions"><button class="button-small" type="button" data-set-enabled="${path}" data-enabled="true">Все</button><button class="button-small" type="button" data-set-enabled="${path}" data-enabled="false">Ничего</button><button class="button-small" type="button" data-fill-master-outputs="${path}" data-enabled-default="${enabledByDefault}">Все найденные</button><button class="button-small" type="button" data-add-master-output="${path}" data-enabled-default="${enabledByDefault}">＋ Выход</button></div>
    </div>${masterOutputRows(path, outputs, enabledByDefault)}
  </section>`;
}

function renderMasterCard(master, path, title, global = false, index = 0) {
  return `<section class="master-card">
    <div class="master-card-heading"><h3>${escapeHtml(title)}</h3></div>
    <div class="field-grid">
      ${global ? '' : fieldInput(`${path}.name`, 'Название зоны', master.name || '', { placeholder: 'Например, спальня', span: 6 })}
      ${fieldInput(`${path}.trigger_topic`, global ? 'Кнопка запуска' : 'Топик запуска', master.trigger_topic || '', { list: 'inputTopics', placeholder: 'Устройство/контрол', span: 6 })}
      ${global ? fieldInput(`${path}.delay_sec`, 'Задержка, сек', master.delay_sec || 0, { type: 'number', min: 0, span: 6 }) : ''}
    </div>
    ${masterOutputSection(`${path}.outputs`, master.outputs || [], global)}
  </section>`;
}

function renderMaster() {
  const m = state.config.master;
  const isLocal = m.mode === 'local';
  const local = (m.local_masters || [])[0] || { name: '', trigger_topic: '', outputs: [] };
  const activeMaster = isLocal ? local : (m.global_master || defaults.master.global_master);
  const activePath = isLocal ? 'master.local_masters.0' : 'master.global_master';
  return `<section class="form-card"><div class="list-heading"><div><h2>Мастер-выключатель</h2><p>Списки входов и выходов фильтруются. Нестандартные топики можно вписать вручную.</p></div><button class="button-small" type="button" id="refreshOutputs">Обновить списки</button></div>
    <div class="field-grid">
      ${fieldInput(activePath + '.custom_filename', 'Имя файла правила (необязательно)', activeMaster.custom_filename || '', { placeholder: 'btn2wb_master', span: 12 })}
      ${fieldSelect('master.mode', 'Тип мастера', m.mode || 'global', [['global', 'Весь дом'], ['local', 'Локальная зона']], 6)}
    </div>
    ${renderMasterCard(activeMaster, activePath, isLocal ? 'Локальная зона' : 'Весь дом', !isLocal)}
  </section>`;
}

function renderWd14() {
  const d = state.config.wd14;
  return `<section class="form-card"><h2>Счётчики нажатий WD-14</h2>
    <div class="field-grid">
      ${fieldInput('wd14.custom_filename', 'Имя файла правила (необязательно)', d.custom_filename, { placeholder: 'btn2wb_wd14_counters', span: 12 })}
      ${fieldInput('wd14.double_press_ms', 'Окно двойного нажатия, мс', d.double_press_ms, { type: 'number', min: 1, span: 6 })}
      ${fieldInput('wd14.long_press_ms', 'Время долгого удержания, мс', d.long_press_ms, { type: 'number', min: 1, span: 6 })}
    </div>
    ${targetRows('wd14.inputs', d.inputs || [], 'Дискретные входы', 'Добавить вход', 'discreteInputTopics', 'Имя виртуального устройства (необязательно)')}
  </section>`;
}

function renderDali3Mappings(items) {
  const rows = items.map((item, index) => `
    <div class="topic-row mapping-row">
      <input class="row-input" type="text" list="inputTopics" data-path="dali3.mappings.${index}.input_topic" value="${escapeHtml(item.input_topic || '')}" placeholder="Топик входа" aria-label="Топик входа">
      <input class="row-input" type="text" list="outputTopics" data-path="dali3.mappings.${index}.group_topic" value="${escapeHtml(item.group_topic || '')}" placeholder="Группа, например wb-dali_17_bus_1_group_01" aria-label="Топик группы DALI">
      <button class="row-remove" type="button" data-remove-array="dali3.mappings" data-index="${index}" aria-label="Удалить строку">×</button>
    </div>`).join('');
  return `<section class="list-section">
    <div class="list-heading"><div><h3>Связи входов и групп</h3><p>Для каждой строки выберите вход и укажите группу DALI.</p></div><button class="button-small" type="button" data-add-array="dali3.mappings">Добавить связь</button></div>
    <div class="rows">${rows || '<div class="empty-list">Добавьте первую связь входа с группой</div>'}</div>
  </section>`;
}

function renderDali3() {
  const d = state.config.dali3;
  return `<section class="form-card"><h2>Параметры диммирования</h2>
    <div class="field-grid">
      ${fieldInput('dali3.custom_filename', 'Имя файла правила (необязательно)', d.custom_filename, { placeholder: 'btn2wb_dali3_dimming', span: 12 })}
      ${fieldInput('dali3.step', 'Шаг диммирования, %', d.step, { type: 'number', min: 1, max: 100, span: 6 })}
      ${fieldInput('dali3.tick_ms', 'Интервал, мс', d.tick_ms, { type: 'number', min: 1, span: 6 })}
    </div>
    ${renderDali3Mappings(d.mappings || [])}
  </section>`;
}

function renderMotion() {
  const d = state.config.motion;
  return `<section class="form-card"><h2>Управление светом по движению</h2>
    <div class="field-grid">
      ${fieldInput('motion.custom_filename', 'Имя файла правила (необязательно)', d.custom_filename, { placeholder: 'btn2wb_motion', span: 12 })}
      ${fieldInput('motion.presence_topic', 'Топик датчика движения', d.presence_topic, { list: 'motionTopics', placeholder: 'Устройство/контрол', span: 6 })}
      ${fieldInput('motion.switch_topic', 'Выход света', d.switch_topic, { list: 'outputTopics', placeholder: 'Устройство/контрол', span: 6 })}
      ${fieldInput('motion.illuminance_topic', 'Топик освещённости (необязательно)', d.illuminance_topic, { list: 'illuminanceTopics', placeholder: 'Например, wb-msw-v3_17/Illuminance', span: 6 })}
      ${fieldInput('motion.illuminance_threshold', 'Порог включения, люкс', d.illuminance_threshold, { type: 'number', min: 0, span: 3 })}
      ${fieldInput('motion.brightness', 'Яркость при движении, %', d.brightness, { type: 'number', min: 1, max: 100, span: 3 })}
      ${fieldInput('motion.timeout_ms', 'Задержка выключения, мс', d.timeout_ms, { type: 'number', min: 1, span: 3 })}
    </div>
  </section>`;
}

function renderCustom() {
  const d = state.config.custom;
  return `<section class="form-card"><h2>Код сценария</h2>
    <div class="field-grid">
      ${fieldInput('custom.custom_filename', 'Имя файла правила (необязательно)', d.custom_filename, { placeholder: 'Автоматически определяется по коду', span: 12 })}
      <label class="field span-12"><span>Вставьте код правила wb-rules</span><textarea class="code-editor" data-path="custom.code" spellcheck="false" placeholder="defineRule('my_rule', { ... });">${escapeHtml(d.code || '')}</textarea></label>
    </div>
    <p class="inline-note">Имя файла берётся из топика входа, затем из имени defineRule. Если их нет, оно строится по отпечатку кода.</p>
  </section>`;
}

function renderBuilder() {
  const info = tabInfo[state.tab];
  document.getElementById('pageTitle').textContent = info.title;
  document.getElementById('pageDescription').textContent = info.description;
  form.innerHTML = state.tab === 'relay' ? renderRelay()
    : state.tab === 'dimmer' ? renderDimmer()
      : state.tab === 'master' ? renderMaster()
        : state.tab === 'wd14' ? renderWd14()
          : state.tab === 'dali3' ? renderDali3()
            : state.tab === 'motion' ? renderMotion()
              : renderCustom();
  builderPanel.hidden = false;
  monitorPanel.hidden = true;
  previewPanel.hidden = false;
  actionBar.hidden = false;
  refreshDatalists();
  updatePreview();
}

function renderTopicList(elementId, topics, emptyText) {
  const element = document.getElementById(elementId);
  const realTopics = topics.filter(topic => topic && (typeof topic !== 'string' || !['Нет зажатых входов', 'Нет активных входов'].includes(topic)));
  element.innerHTML = realTopics.length
    ? realTopics.map(item => {
      const topic = typeof item === 'string' ? item : item.topic;
      const hasValue = typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, 'value');
      const value = hasValue ? item.value : null;
      return `<div class="topic-entry"><button type="button" class="topic-link" data-copy="${escapeHtml(topic)}" title="Скопировать топик">${escapeHtml(topic)}</button>${hasValue ? `<span class="state-badge ${value ? 'state-true' : 'state-false'}">${String(value)}</span>` : ''}</div>`;
    }).join('')
    : `<span class="topic-placeholder">${escapeHtml(emptyText)}</span>`;
}

function renderMonitor(monitor = {}) {
  renderTopicList('activeInputs', monitor.active_inputs || [], 'Нет активных входов');
  renderTopicList('inputHistory', monitor.history || [], 'Событий пока не было');
}

function renderSpruthub() {
  const result = state.spruthub || { available: false, message: 'Загрузка настроек Sprut.hub…' };
  const available = Boolean(result.available && result.config);
  const config = result.config || { base_topic: '', auto_discover: true, devices: [] };
  document.getElementById('sprutStatus').textContent = state.spruthubDirty
    ? 'Есть несохранённые изменения.'
    : result.status || (available ? 'Настройки интеграции загружены.' : 'Интеграция Sprut.hub недоступна.');
  document.getElementById('sprutUnavailable').hidden = available;
  document.getElementById('sprutUnavailable').textContent = available ? '' : (result.message || result.error || 'Установите пакет spruthub2wb, чтобы управлять интеграцией из этой страницы.');
  document.getElementById('sprutSettings').hidden = !available;
  document.getElementById('sprutBaseTopic').value = config.base_topic || '';
  document.getElementById('sprutAutoDiscover').checked = config.auto_discover !== false;
  const devices = Array.isArray(config.devices) ? config.devices : [];
  document.getElementById('sprutDeviceCount').textContent = devices.length
    ? `Найдено устройств: ${devices.length}. Отметьте те, которые нужно передавать в Wiren Board.`
    : 'Устройства появятся здесь после обнаружения аксессуаров Sprut.hub.';
  document.getElementById('sprutDeviceList').innerHTML = devices.length
    ? devices.map(device => {
      const id = String(device.id || '');
      const name = String(device.sprut_name || `Аксессуар ${id}`);
      const search = `${id} ${name} ${device.custom_name || ''}`.toLowerCase();
      return `<div class="sprut-device-row" data-sprut-row data-sprut-id="${escapeHtml(id)}" data-search="${escapeHtml(search)}">
        <label class="sprut-device-select"><input type="checkbox" data-sprut-enabled ${device.enabled ? 'checked' : ''}><span>Передавать</span></label>
        <div class="sprut-device-copy"><strong>${escapeHtml(name)}</strong><span>ID ${escapeHtml(id)}</span></div>
        <label class="sprut-name-field"><span>Имя в Wiren Board</span><input class="row-input" type="text" data-sprut-name value="${escapeHtml(device.custom_name || '')}" placeholder="Использовать имя Sprut.hub" maxlength="100"></label>
      </div>`;
    }).join('')
    : '<div class="empty-list">Пока нет обнаруженных аксессуаров. Проверьте MQTT-топик и подключение Sprut.hub.</div>';
  document.getElementById('sprutSaveButton').disabled = !available || state.spruthubBusy;
  document.getElementById('sprutRefreshButton').disabled = state.spruthubBusy;
}

const backupTitles = { node_red: 'Node-RED', wirenboard: 'Настройки Wiren Board', spruthub: 'Sprut.hub' };

function syncBackupDayPicker(card) {
  const dayCheckboxes = Array.from(card.querySelectorAll('[data-backup-day]'));
  const selectAll = card.querySelector('[data-backup-select-all]');
  const selectedCount = dayCheckboxes.filter(input => input.checked).length;
  dayCheckboxes.forEach(input => input.closest('.backup-day-option').classList.toggle('selected', input.checked));
  selectAll.checked = dayCheckboxes.length > 0 && selectedCount === dayCheckboxes.length;
  selectAll.indeterminate = selectedCount > 0 && selectedCount < dayCheckboxes.length;
  selectAll.closest('.backup-day-option').classList.toggle('selected', selectAll.checked || selectAll.indeterminate);
}

function renderBackupStatuses(status = {}) {
  const jobs = status.jobs || {};
  document.querySelectorAll('.backup-service-card').forEach(card => {
    const job = jobs[card.dataset.backupId] || { state: 'idle', message: 'Ещё не запускалось.' };
    const label = card.querySelector('[data-backup-status]');
    label.textContent = job.message || 'Ещё не запускалось.';
    label.dataset.state = job.state || 'idle';
  });
  const hasCredentials = Boolean(state.backups && state.backups.token_set && state.backups.chat_id);
  document.querySelectorAll('[data-backup-run]').forEach(button => {
    button.disabled = !hasCredentials || Boolean(status.running_id) || state.backupBusy;
  });
}

function renderBackupConfig(body) {
  const config = body.config || {};
  state.backups = config;
  document.getElementById('backupChatId').value = config.chat_id || '';
  document.getElementById('backupThreadId').value = config.thread_id || '0';
  const tokenInput = document.getElementById('backupBotToken');
  tokenInput.dataset.maskedValue = config.token_preview || '';
  tokenInput.value = config.token_preview || '';
  tokenInput.type = config.token_set ? 'text' : 'password';
  tokenInput.placeholder = config.token_set ? 'Нажмите, чтобы ввести новый токен' : 'Вставьте токен от BotFather';
  document.getElementById('backupClearToken').checked = false;
  tokenInput.disabled = false;
  document.getElementById('backupClearToken').disabled = !config.token_set;
  document.getElementById('backupTokenState').textContent = config.token_set
    ? 'Токен сохранён на контроллере. Нажмите на поле, чтобы заменить его; маска при сохранении оставит текущий токен.'
    : 'Токен ещё не сохранён.';
  document.querySelectorAll('.backup-service-card').forEach(card => {
    const item = (config.backups || {})[card.dataset.backupId] || {};
    card.querySelector('[data-backup-enabled]').checked = item.enabled === true;
    const days = Array.isArray(item.days) ? item.days.map(Number) : [Number(item.day == null ? 1 : item.day)];
    card.querySelectorAll('[data-backup-day]').forEach(input => { input.checked = days.includes(Number(input.value)); });
    syncBackupDayPicker(card);
    card.querySelector('[data-backup-time]').value = item.time || '04:00';
  });
  const warning = document.getElementById('backupLegacyWarning');
  const legacyFiles = Array.isArray(body.legacy_rule_files) ? body.legacy_rule_files : [];
  state.backupLegacyRuleFiles = legacyFiles;
  warning.hidden = !legacyFiles.length;
  warning.innerHTML = legacyFiles.length
    ? `<strong>Найдены прежние правила резервного копирования.</strong> Перед включением расписания отключите их, иначе архивы могут отправляться дважды.<ul>${legacyFiles.map(filename => `<li><code>${escapeHtml(filename)}</code></li>`).join('')}</ul>`
    : '';
  state.backupDirty = false;
  document.getElementById('backupConfigStatus').textContent = 'Настройки загружены. Расписания выполняются по локальному времени контроллера.';
  document.getElementById('backupSaveButton').disabled = false;
  renderBackupStatuses({ jobs: state.backups.jobs || {} });
}

async function refreshBackups() {
  try {
    const { body } = await api('/backups');
    renderBackupConfig(body);
    await refreshBackupStatuses();
  } catch (error) {
    document.getElementById('backupConfigStatus').textContent = `Не удалось загрузить настройки: ${error.message}`;
  }
}

async function refreshBackupStatuses() {
  try {
    const { body } = await api('/backups/status');
    renderBackupStatuses(body);
  } catch (_) {}
}

function markBackupDirty() {
  if (!state.backups) return;
  state.backupDirty = true;
  document.getElementById('backupConfigStatus').textContent = 'Есть несохранённые изменения.';
  document.getElementById('backupSaveButton').disabled = state.backupBusy;
  const tokenSet = Boolean(state.backups.token_set);
  document.getElementById('backupBotToken').disabled = document.getElementById('backupClearToken').checked && tokenSet;
}

function readBackupConfigForm() {
  const backups = {};
  document.querySelectorAll('.backup-service-card').forEach(card => {
    backups[card.dataset.backupId] = {
      enabled: card.querySelector('[data-backup-enabled]').checked,
      days: Array.from(card.querySelectorAll('[data-backup-day]:checked'), input => Number(input.value)),
      time: card.querySelector('[data-backup-time]').value
    };
  });
  const tokenInput = document.getElementById('backupBotToken');
  const enteredToken = tokenInput.value.trim();
  const tokenIsMask = Boolean(tokenInput.dataset.maskedValue) && enteredToken === tokenInput.dataset.maskedValue;
  return {
    token: tokenIsMask ? '' : enteredToken,
    clear_token: document.getElementById('backupClearToken').checked,
    chat_id: document.getElementById('backupChatId').value.trim(),
    thread_id: document.getElementById('backupThreadId').value.trim() || '0',
    backups
  };
}

async function saveBackupConfig() {
  const saveButton = document.getElementById('backupSaveButton');
  state.backupBusy = true;
  saveButton.disabled = true;
  document.getElementById('backupConfigStatus').textContent = 'Сохраняю настройки…';
  try {
    const { body } = await api('/backups/config', { method: 'POST', body: JSON.stringify(readBackupConfigForm()) });
    state.backups = body.config;
    state.backupDirty = false;
    document.getElementById('backupBotToken').value = '';
    document.getElementById('backupClearToken').checked = false;
    renderBackupConfig({ config: body.config, legacy_rule_files: state.backupLegacyRuleFiles });
    document.getElementById('backupConfigStatus').textContent = body.status || 'Настройки сохранены.';
    await refreshBackupStatuses();
    showToast(body.status || 'Настройки резервного копирования сохранены');
  } catch (error) {
    document.getElementById('backupConfigStatus').textContent = error.message;
    if (/токен|Chat ID|Telegram/i.test(error.message)) document.querySelector('.backup-telegram-settings').open = true;
    showToast(error.message, true);
  } finally {
    state.backupBusy = false;
    saveButton.disabled = false;
    renderBackupStatuses();
  }
}

async function runBackupNow(id) {
  if (state.backupBusy) return;
  try {
    const { body } = await api('/backups/run', { method: 'POST', body: JSON.stringify({ id }) });
    showToast(body.status || `Запущено: ${backupTitles[id] || id}`);
    await refreshBackupStatuses();
  } catch (error) {
    showToast(error.message, true);
  }
}

async function downloadBackup(id, button) {
  if (button.disabled) return;
  const originalLabel = button.textContent;
  button.disabled = true;
  button.textContent = 'Готовлю архив…';
  try {
    const response = await fetch(`/api/backups/download?id=${encodeURIComponent(id)}`, { credentials: 'same-origin' });
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok || !contentType.includes('application/gzip')) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || 'Не удалось скачать архив. Обновите страницу и повторите попытку.');
    }

    const blob = await response.blob();
    const disposition = response.headers.get('content-disposition') || '';
    const encodedName = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    const plainName = disposition.match(/filename="?([^";]+)"?/i);
    let filename = plainName ? plainName[1] : `${id}-backup.tar.gz`;
    if (encodedName) {
      try { filename = decodeURIComponent(encodedName[1]); } catch (_) {}
    }
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    showToast(`Архив скачан: ${filename}`);
  } catch (error) {
    showToast(error.message || 'Не удалось скачать архив.', true);
  } finally {
    button.disabled = false;
    button.textContent = originalLabel;
  }
}

form.addEventListener('submit', event => event.preventDefault());

function selectTab(tab) {
  clearTimeout(state.previewTimer);
  clearInterval(state.backupPollTimer);
  state.backupPollTimer = null;
  state.previewRequest += 1;
  state.tab = tab;
  document.querySelectorAll('.nav-item').forEach(button => button.classList.toggle('active', button.dataset.tab === tab));
  const activeItem = document.querySelector(`.nav-item[data-tab="${tab}"]`);
  if (activeItem) {
    const parentGroup = activeItem.closest('.nav-group');
    if (parentGroup) parentGroup.open = true;
  }
  builderPanel.hidden = true;
  monitorPanel.hidden = true;
  nativeLogicPanel.hidden = true;
  sprutPanel.hidden = true;
  backupPanel.hidden = true;
  previewPanel.hidden = true;
  actionBar.hidden = true;
  if (tab === 'nativeLogic') {
    nativeLogicPanel.hidden = false;
    refreshNativeLogic();
    return;
  }
  if (tab === 'spruthub') {
    sprutPanel.hidden = false;
    refreshSpruthub();
    return;
  }
  if (tab === 'backups') {
    backupPanel.hidden = false;
    refreshBackups();
    state.backupPollTimer = setInterval(refreshBackupStatuses, 3000);
    return;
  }
  if (tab === 'monitor') {
    monitorPanel.hidden = false;
    document.getElementById('pageTitle').textContent = 'Монитор входов';
    return;
  }
  builderPanel.hidden = false;
  previewPanel.hidden = false;
  actionBar.hidden = false;
  renderBuilder();
}

function setStatus(text, error = false) {
  actionStatus.textContent = text;
  actionStatus.classList.toggle('status-error', error);
}

function showToast(text, error = false) {
  const toast = document.getElementById('toast');
  toast.textContent = text;
  toast.classList.toggle('error', error);
  toast.classList.add('visible');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.remove('visible'), 2300);
}

function getCurrentBuilder() {
  return state.config[state.tab];
}

async function updatePreview() {
  if (state.tab === 'monitor' || state.tab === 'nativeLogic' || !defaults[state.tab]) return;
  const requestId = ++state.previewRequest;
  saveButton.disabled = true;
  try {
    const { body } = await api('/preview', {
      method: 'POST',
      body: JSON.stringify({ tab: state.tab, data: getCurrentBuilder() })
    });
    if (requestId !== state.previewRequest) return;
    if (body.error) {
      generatedCode.textContent = body.error;
      generatedCode.classList.add('preview-empty');
      previewFiles.textContent = 'Проверьте топики';
      saveButton.disabled = true;
      copyCodeButton.disabled = true;
      return;
    }
    generatedCode.textContent = body.code || 'Заполните параметры правила — код появится здесь.';
    generatedCode.classList.toggle('preview-empty', !body.code);
    previewFiles.textContent = body.files.length ? body.files.map(file => file.filename).join(' · ') : 'Нет готовых правил';
    saveButton.disabled = body.files.length === 0;
    copyCodeButton.disabled = !body.code;
  } catch (error) {
    if (requestId !== state.previewRequest) return;
    generatedCode.textContent = `Предпросмотр недоступен: ${error.message}`;
    previewFiles.textContent = '';
    copyCodeButton.disabled = true;
  }
}

function schedulePreview() {
  clearTimeout(state.previewTimer);
  state.previewTimer = setTimeout(updatePreview, 220);
}

function setMasterOutputMetadata(path) {
  if (!/^master\.(global_master\.outputs|local_masters\.\d+\.outputs)\.\d+\.topic$/.test(path)) return;
  const topic = getPath(state.config, path);
  const rowPath = path.slice(0, path.lastIndexOf('.'));
  const output = getPath(state.config, rowPath);
  const discovered = state.outputs.find(item => item.topic === topic);
  if (output) {
    output.kind = discovered ? discovered.kind : 'switch';
  }
}

function handleFieldChange(target) {
  const path = target.dataset.path;
  if (!path) return;
  let value;
  if (target.type === 'checkbox') value = target.checked;
  else if (target.type === 'number') value = target.value === '' ? 0 : Number(target.value);
  else value = target.value;
  setPath(state.config, path, value);
  if (path === 'dimmer.dimmer_type') {
    const dimmer = state.config.dimmer;
    if (value === 'dali') {
      if (Number(dimmer.step_percent) === 2) dimmer.step_percent = 5;
      if (Number(dimmer.tick_ms) === 50) dimmer.tick_ms = 60;
    } else {
      if (Number(dimmer.step_percent) === 5) dimmer.step_percent = 2;
      if (Number(dimmer.tick_ms) === 60) dimmer.tick_ms = 50;
    }
  }
  setMasterOutputMetadata(path);
  setStatus('Есть несохранённые изменения');
  schedulePreview();
}

function addArrayRow(path) {
  const items = getPath(state.config, path);
  if (!Array.isArray(items)) return;
  if (path === 'wd14.inputs') items.push({ topic: '', comment: '' });
  else if (path === 'dali3.mappings') items.push({ input_topic: '', group_topic: '' });
  else items.push({ topic: '' });
  renderBuilder();
  setStatus('Есть несохранённые изменения');
}

function removeArrayRow(path, index) {
  const items = getPath(state.config, path);
  if (!Array.isArray(items)) return;
  items.splice(index, 1);
  renderBuilder();
  setStatus('Есть несохранённые изменения');
}

async function refreshState() {
  const { body } = await api('/state');
  state.config = body.config || {};
  state.inputs = body.inputs || [];
  state.discreteInputs = body.discrete_inputs || [];
  state.outputs = body.outputs || [];
  document.getElementById('appVersion').textContent = body.version ? `Версия ${body.version}` : 'Версия неизвестна';
  ensureConfig();
  renderMonitor(body.monitor || {});
  connectionStatus.textContent = 'Подключено к контроллеру';
  connectionStatus.classList.add('connected');
  setStatus(state.config.preview.status || 'Конфигурация загружена');
  renderBuilder();
}

function nativeSelectedKeys() {
  return Array.from(document.querySelectorAll('#nativeDevices input[data-native-device]:checked'))
    .map(input => input.dataset.nativeDevice);
}

function renderNativeLogic() {
  const config = state.nativeLogic || {};
  const devices = Array.isArray(config.devices) ? config.devices : [];
  const selectedCount = devices.filter(device => device.selected).length;
  document.getElementById('nativeStatus').textContent = config.status || 'Список модулей пока не загружен.';
  document.getElementById('nativeSelectionCount').textContent = selectedCount
    ? `Выбрано модулей: ${selectedCount}`
    : 'Выберите один или несколько модулей.';
  document.getElementById('nativeDevices').innerHTML = devices.length
    ? devices.map(device => `<label class="native-device"><input type="checkbox" data-native-device="${escapeHtml(device.device_key)}" ${device.selected ? 'checked' : ''} ${state.nativePlanReady || state.nativeBusy ? 'disabled' : ''}><span class="native-device-copy"><strong>${escapeHtml(device.device_type)}</strong><span>Адрес ${escapeHtml(device.slave_id)} · ${escapeHtml(device.port_label)}</span></span></label>`).join('')
    : '<div class="empty-list">Поддерживаемые модули WB-MR6C не найдены. Проверьте конфигурацию wb-mqtt-serial.</div>';
  const unsupported = document.getElementById('nativeUnsupported');
  unsupported.hidden = !config.unsupported_summary;
  unsupported.textContent = config.unsupported_summary || '';
  document.getElementById('nativePrepareButton').disabled = !selectedCount || state.nativeBusy || state.nativePlanReady;
  document.getElementById('nativeRefreshButton').disabled = state.nativeBusy || state.nativePlanReady;

  const planPanel = document.getElementById('nativePlanPanel');
  planPanel.hidden = !state.nativePlanReady;
  document.getElementById('nativePlanPreview').textContent = config.plan_preview || '';
  const confirmLogic = document.getElementById('nativeConfirmLogic');
  const confirmMapping = document.getElementById('nativeConfirmMapping');
  const confirmButtons = document.getElementById('nativeConfirmButtons');
  if (!state.nativePlanReady) {
    confirmLogic.checked = false;
    confirmMapping.checked = false;
    confirmButtons.checked = false;
  }
  const confirmed = confirmLogic.checked && confirmMapping.checked && confirmButtons.checked;
  document.getElementById('nativeApplyButton').disabled = !state.nativePlanReady || !confirmed || state.nativeBusy;
  document.getElementById('nativeCancelButton').disabled = state.nativeBusy;
  [confirmLogic, confirmMapping, confirmButtons].forEach(input => { input.disabled = state.nativeBusy || !state.nativePlanReady; });
}

async function refreshNativeLogic() {
  try {
    const { body } = await api('/native-logic');
    state.nativeLogic = body.config || {};
    state.nativePlanReady = Boolean(body.plan_ready);
    renderNativeLogic();
  } catch (error) {
    document.getElementById('nativeStatus').textContent = `Не удалось загрузить штатную логику: ${error.message}`;
  }
}

function readSpruthubForm() {
  return {
    base_topic: document.getElementById('sprutBaseTopic').value.trim(),
    auto_discover: document.getElementById('sprutAutoDiscover').checked,
    devices: Array.from(document.querySelectorAll('#sprutDeviceList [data-sprut-row]')).map(row => ({
      id: row.dataset.sprutId,
      enabled: row.querySelector('[data-sprut-enabled]').checked,
      custom_name: row.querySelector('[data-sprut-name]').value.trim()
    }))
  };
}

async function refreshSpruthub() {
  const draft = state.spruthubDirty && state.spruthub ? readSpruthubForm() : null;
  state.spruthubBusy = true;
  document.getElementById('sprutRefreshButton').disabled = true;
  document.getElementById('sprutSaveButton').disabled = true;
  try {
    const { body } = await api('/spruthub');
    if (draft && body.config) {
      const updates = new Map(draft.devices.map(device => [String(device.id), device]));
      body.config = {
        ...body.config,
        base_topic: draft.base_topic,
        auto_discover: draft.auto_discover,
        devices: body.config.devices.map(device => Object.assign({}, device, updates.get(String(device.id)) || {}))
      };
    } else {
      state.spruthubDirty = false;
    }
    state.spruthub = body;
  } catch (error) {
    if (state.spruthub && state.spruthub.available) {
      state.spruthub = {
        ...state.spruthub,
        config: draft || state.spruthub.config,
        status: `Не удалось обновить список: ${error.message}`
      };
    } else {
      state.spruthub = { available: false, error: error.message };
      state.spruthubDirty = false;
    }
  } finally {
    state.spruthubBusy = false;
    renderSpruthub();
  }
}

function markSpruthubDirty() {
  if (!state.spruthub || !state.spruthub.available) return;
  state.spruthubDirty = true;
  document.getElementById('sprutStatus').textContent = 'Есть несохранённые изменения.';
  document.getElementById('sprutSaveButton').disabled = state.spruthubBusy;
}

async function saveSpruthub() {
  const saveButton = document.getElementById('sprutSaveButton');
  const refreshButton = document.getElementById('sprutRefreshButton');
  state.spruthubBusy = true;
  saveButton.disabled = true;
  refreshButton.disabled = true;
  document.getElementById('sprutStatus').textContent = 'Сохраняю настройки…';
  try {
    const { body } = await api('/spruthub', {
      method: 'POST',
      body: JSON.stringify(readSpruthubForm())
    });
    state.spruthub = body;
    state.spruthubDirty = false;
    renderSpruthub();
    showToast(body.status || 'Настройки Sprut.hub сохранены');
  } catch (error) {
    document.getElementById('sprutStatus').textContent = error.message;
    showToast(error.message, true);
  } finally {
    state.spruthubBusy = false;
    saveButton.disabled = !state.spruthub || !state.spruthub.available;
    refreshButton.disabled = false;
  }
}

function filterSpruthubDevices() {
  const query = document.getElementById('sprutDeviceSearch').value.trim().toLowerCase();
  document.querySelectorAll('#sprutDeviceList [data-sprut-row]').forEach(row => {
    row.hidden = query && !row.dataset.search.includes(query);
  });
}

async function runNativeAction(action, extra = {}) {
  state.nativeBusy = true;
  renderNativeLogic();
  try {
    const { body } = await api('/native-logic', {
      method: 'POST',
      body: JSON.stringify({ action, ...extra })
    });
    state.nativeLogic = body.config || state.nativeLogic;
    state.nativePlanReady = Boolean(body.plan_ready);
    showToast(state.nativeLogic.status || 'Настройки штатной логики обновлены');
  } catch (error) {
    if (state.nativeLogic) state.nativeLogic.status = error.message;
    else document.getElementById('nativeStatus').textContent = error.message;
    showToast(error.message, true);
  } finally {
    state.nativeBusy = false;
    renderNativeLogic();
  }
}

async function refreshMonitor() {
  try {
    const { body } = await api('/monitor');
    renderMonitor(body);
  } catch (_) {}
}

document.querySelectorAll('.nav-item').forEach(button => button.addEventListener('click', () => selectTab(button.dataset.tab)));
const mobileNavQuery = window.matchMedia('(max-width: 768px)');
function expandNavigationGroupsOnMobile() {
  if (mobileNavQuery.matches) document.querySelectorAll('.nav-group').forEach(group => { group.open = true; });
}
expandNavigationGroupsOnMobile();
mobileNavQuery.addEventListener('change', expandNavigationGroupsOnMobile);
themeToggle.addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
sidebarToggle.addEventListener('click', () => setSidebarCollapsed(!appLayout.classList.contains('sidebar-collapsed')));

document.getElementById('nativeDevices').addEventListener('change', () => {
  runNativeAction('selection', { selected_keys: nativeSelectedKeys() });
});
document.getElementById('nativeRefreshButton').addEventListener('click', () => runNativeAction('refresh'));
document.getElementById('nativePrepareButton').addEventListener('click', () => runNativeAction('prepare'));
document.getElementById('nativeCancelButton').addEventListener('click', () => runNativeAction('cancel'));
document.getElementById('nativeApplyButton').addEventListener('click', async () => {
  await runNativeAction('apply', {
    confirm_existing_logic: document.getElementById('nativeConfirmLogic').checked,
    confirm_mapping: document.getElementById('nativeConfirmMapping').checked,
    confirm_button_inputs: document.getElementById('nativeConfirmButtons').checked
  });
});
document.getElementById('nativePlanPanel').addEventListener('change', renderNativeLogic);
document.getElementById('sprutRefreshButton').addEventListener('click', () => refreshSpruthub());
document.getElementById('sprutSaveButton').addEventListener('click', () => saveSpruthub());
document.getElementById('sprutDeviceSearch').addEventListener('input', filterSpruthubDevices);
document.getElementById('sprutSettings').addEventListener('input', event => {
  if (event.target.id !== 'sprutDeviceSearch') markSpruthubDirty();
});
document.getElementById('sprutSettings').addEventListener('change', markSpruthubDirty);
document.getElementById('backupSaveButton').addEventListener('click', () => saveBackupConfig());
document.getElementById('backupPanel').addEventListener('input', markBackupDirty);
document.getElementById('backupBotToken').addEventListener('focus', event => {
  const input = event.currentTarget;
  if (input.dataset.maskedValue && input.value === input.dataset.maskedValue) {
    input.type = 'password';
    input.value = '';
    input.placeholder = 'Введите новый токен для замены';
  }
});
document.getElementById('backupBotToken').addEventListener('blur', event => {
  const input = event.currentTarget;
  if (!input.value.trim() && state.backups && state.backups.token_set && !document.getElementById('backupClearToken').checked) {
    input.value = input.dataset.maskedValue || '';
    input.type = 'text';
    input.placeholder = 'Нажмите, чтобы ввести новый токен';
  }
});
document.getElementById('backupPanel').addEventListener('change', event => {
  if (event.target.matches('[data-backup-select-all]')) {
    const card = event.target.closest('[data-backup-id]');
    if (card) card.querySelectorAll('[data-backup-day]').forEach(input => { input.checked = event.target.checked; });
    if (card) syncBackupDayPicker(card);
  } else if (event.target.matches('[data-backup-day]')) {
    const card = event.target.closest('[data-backup-id]');
    if (card) syncBackupDayPicker(card);
  }
  if (event.target.id === 'backupClearToken') {
    document.getElementById('backupBotToken').disabled = event.target.checked && Boolean(state.backups && state.backups.token_set);
  }
  markBackupDirty();
});
document.getElementById('backupPanel').addEventListener('click', event => {
  const runButton = event.target.closest('[data-backup-run]');
  if (runButton) {
    const card = runButton.closest('[data-backup-id]');
    if (card) runBackupNow(card.dataset.backupId);
    return;
  }
  const downloadButton = event.target.closest('[data-backup-download]');
  if (!downloadButton) return;
  const card = downloadButton.closest('[data-backup-id]');
  if (card) downloadBackup(card.dataset.backupId, downloadButton);
});

form.addEventListener('input', event => {
  if (event.target.tagName !== 'SELECT') handleFieldChange(event.target);
});
form.addEventListener('change', event => {
  handleFieldChange(event.target);
  if (['relay.action', 'master.mode', 'dimmer.input_base_topic', 'dimmer.toggle_event', 'dimmer.dim_event', 'dimmer.dimmer_type'].includes(event.target.dataset.path)) {
    renderBuilder();
    setStatus('Есть несохранённые изменения');
  }
});
form.addEventListener('click', async event => {
  const addArray = event.target.closest('[data-add-array]');
  const removeArray = event.target.closest('[data-remove-array]');
  const addOutput = event.target.closest('[data-add-master-output]');
  const fillOutputs = event.target.closest('[data-fill-master-outputs]');
  const setEnabled = event.target.closest('[data-set-enabled]');

  if (addArray) return addArrayRow(addArray.dataset.addArray);
  if (removeArray) return removeArrayRow(removeArray.dataset.removeArray, Number(removeArray.dataset.index));
  if (addOutput) {
    const rows = getPath(state.config, addOutput.dataset.addMasterOutput);
    if (Array.isArray(rows)) rows.push({ enabled: addOutput.dataset.enabledDefault === 'true', topic: '', kind: 'switch' });
    renderBuilder();
    setStatus('Есть несохранённые изменения');
    return;
  }
  if (fillOutputs) {
    const rows = getPath(state.config, fillOutputs.dataset.fillMasterOutputs);
    if (Array.isArray(rows)) {
      const knownTopics = new Set(rows.map(row => row.topic));
      state.outputs.forEach(output => {
        if (!knownTopics.has(output.topic)) {
          rows.push({
            enabled: fillOutputs.dataset.enabledDefault === 'true',
            topic: output.topic,
            kind: output.kind
          });
        }
      });
    }
    renderBuilder();
    setStatus('Есть несохранённые изменения');
    return;
  }
  if (setEnabled) {
    const rows = getPath(state.config, setEnabled.dataset.setEnabled) || [];
    rows.forEach(row => { row.enabled = setEnabled.dataset.enabled === 'true'; });
    renderBuilder();
    setStatus('Есть несохранённые изменения');
    return;
  }
});

form.addEventListener('click', async event => {
  if (event.target.id === 'refreshOutputs') {
    try {
      const { body } = await api('/state');
      state.inputs = body.inputs || [];
      state.discreteInputs = body.discrete_inputs || [];
      state.outputs = body.outputs || [];
      refreshDatalists();
      showToast(`Найдено входов: ${state.inputs.length}, дискретных входов: ${state.discreteInputs.length}, выходов: ${state.outputs.length}`);
    } catch (error) {
      showToast(error.message, true);
    }
  }
});

saveButton.addEventListener('click', async () => {
  saveButton.disabled = true;
  clearButton.disabled = true;
  setStatus('Сохраняю правило…');
  try {
    const { body } = await api('/save', {
      method: 'POST',
      body: JSON.stringify({ tab: state.tab, data: getCurrentBuilder() })
    });
    state.config = body.config || state.config;
    ensureConfig();
    setStatus(body.status || 'Правило сохранено');
    showToast(body.status || 'Правило сохранено');
  } catch (error) {
    setStatus(error.message, true);
    showToast(error.message, true);
  } finally {
    clearButton.disabled = false;
    saveButton.disabled = false;
    updatePreview();
  }
});

clearButton.addEventListener('click', async () => {
  if (!window.confirm('Очистить все поля текущего конструктора? Сохранённые правила не удалятся.')) return;
  clearButton.disabled = true;
  saveButton.disabled = true;
  try {
    const { body } = await api('/clear', {
      method: 'POST',
      body: JSON.stringify({ tab: state.tab })
    });
    state.config = body.config || state.config;
    ensureConfig();
    renderBuilder();
    setStatus(body.status || 'Конструктор очищен');
    showToast('Поля текущего конструктора очищены');
  } catch (error) {
    setStatus(error.message, true);
    showToast(error.message, true);
  } finally {
    clearButton.disabled = false;
  }
});

document.addEventListener('click', async event => {
  const copyButton = event.target.closest('[data-copy]');
  if (!copyButton) return;
  const topic = copyButton.dataset.copy;
  if (await copyText(topic)) showToast(`Скопировано: ${topic}`);
  else {
    selectText(copyButton);
    showToast('Топик выделен — нажмите Ctrl+C');
  }
});

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {}

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);
  let copied = false;
  try { copied = document.execCommand('copy'); } catch (_) {}
  textarea.remove();
  return copied;
}

function selectText(element) {
  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
}

copyCodeButton.addEventListener('click', async () => {
  const code = generatedCode.textContent;
  if (!code || copyCodeButton.disabled) return;
  if (await copyText(code)) showToast('Код скопирован. В wb-rules он не сохранён.');
  else {
    selectText(generatedCode);
    showToast('Код выделен — нажмите Ctrl+C');
  }
});

refreshState().then(() => {
  state.monitorTimer = setInterval(refreshMonitor, 1800);
}).catch(error => {
  connectionStatus.textContent = `Нет связи: ${error.message}`;
  connectionStatus.classList.add('error');
  generatedCode.textContent = 'Не удалось загрузить конфигурацию контроллера.';
  saveButton.disabled = true;
});
