const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const http = require('http');
const mqtt = require('mqtt');
const backupManager = require('./backup-manager');

const CONFIG_PATH = '/etc/btn2wb-rules.conf';
const SPRUTHUB_CONFIG_PATH = '/etc/spruthub2wb.conf';
const NATIVE_CONFIG_PATH = '/var/lib/btn2wb-rules/native-logic-ui.json';
const LEGACY_NATIVE_CONFIG_PATH = '/etc/btn2wb-native-logic.conf';
const SERIAL_CONFIG_PATH = '/etc/wb-mqtt-serial.conf';
const NATIVE_PENDING_PATH = '/var/lib/btn2wb-rules/native-logic-pending.json';
const NATIVE_BACKUP_DIR = '/var/backups/btn2wb-rules';
const RULES_DIR = '/etc/wb-rules';
const MQTT_URL = 'mqtt://localhost:1883';
const UI_DIR = path.join(__dirname, 'ui');
const UI_HOST = '127.0.0.1';
const UI_PORT = 19283;
const APP_VERSION = require('./package.json').version;

let isWritingConfig = false;
let isWritingNativeConfig = false;
let nativeConfigDebounce = null;
let configDebounce = null;
let monitorDebounce = null;

const inputStates = new Map();
const inputHistory = [];
const discoveredOutputs = new Map(); // topic -> { topic, kind, comment }
const discoveredTopics = new Map();  // topic -> { topic, title, kind }
const deviceTitles = new Map();      // deviceId -> title
const controlTitles = new Map();     // "device/control" -> title

const client = mqtt.connect(MQTT_URL, {
  clientId: 'btn2wb_rules_' + Math.random().toString(16).slice(2, 8),
  reconnectPeriod: 2000
});

function sanitizeName(str) {
  const map = {
    'а':'a','б':'b','в':'v','г':'g','д':'d','е':'e','ё':'yo','ж':'zh','з':'z','и':'i','й':'y',
    'к':'k','л':'l','м':'m','н':'n','о':'o','п':'p','р':'r','с':'s','т':'t','у':'u','ф':'f',
    'х':'kh','ц':'ts','ч':'ch','ш':'sh','щ':'shch','ъ':'','ы':'y','ь':'','э':'e','ю':'yu','я':'ya'
  };
  return String(str || '')
    .toLowerCase()
    .split('')
    .map(c => map[c] !== undefined ? map[c] : c)
    .join('')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'rule';
}

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch (e) {
    console.error('[CONFIG] Ошибка чтения конфига:', e.message);
  }
  return null;
}

function saveConfig(cfg) {
  try {
    isWritingConfig = true;
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('[CONFIG] Ошибка записи конфига:', e.message);
    return false;
  } finally {
    setTimeout(() => { isWritingConfig = false; }, 300);
  }
}

function nativeLogicDefaults() {
  return {
    status: 'Список модулей загружается из /etc/wb-mqtt-serial.conf.',
    inventory_refresh: false,
    devices: [],
    unsupported_summary: '',
    prepare_plan: false,
    plan_preview: 'Сначала выберите модули, затем подготовьте план.',
    confirm_existing_logic: false,
    confirm_mapping: false,
    confirm_button_inputs: false,
    apply_plan: false,
    cancel_plan: false,
    last_backup: ''
  };
}

function loadNativeLogicConfig() {
  try {
    if (fs.existsSync(NATIVE_CONFIG_PATH)) {
      const config = Object.assign(nativeLogicDefaults(), JSON.parse(fs.readFileSync(NATIVE_CONFIG_PATH, 'utf8')));
      delete config.confirmation_phrase;
      return config;
    }
  } catch (e) {
    console.error('[NATIVE] Ошибка чтения настроек страницы:', e.message);
  }
  return nativeLogicDefaults();
}

function saveNativeLogicConfig(cfg) {
  try {
    isWritingNativeConfig = true;
    fs.mkdirSync(path.dirname(NATIVE_CONFIG_PATH), { recursive: true, mode: 0o700 });
    delete cfg.confirmation_phrase;
    fs.writeFileSync(NATIVE_CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {
    console.error('[NATIVE] Ошибка записи настроек страницы:', e.message);
    return false;
  } finally {
    setTimeout(() => { isWritingNativeConfig = false; }, 300);
  }
  return true;
}

function loadSerialConfig() {
  const realPath = fs.realpathSync(SERIAL_CONFIG_PATH);
  const raw = fs.readFileSync(realPath, 'utf8');
  const config = JSON.parse(raw);
  if (!config || !Array.isArray(config.ports)) {
    throw new Error('В wb-mqtt-serial.conf не найден список портов.');
  }
  return { realPath, raw, config };
}

function isSupportedNativeRelay(deviceType) {
  const normalized = String(deviceType || '').trim().toLowerCase();
  return normalized === 'wb-mr6c' || normalized === 'wb-mr6c v.3';
}

function nativeDeviceKey(portIndex, deviceIndex, device) {
  return `${portIndex}:${deviceIndex}:${String(device.device_type || '').trim()}:${String(device.slave_id || '')}`;
}

function collectNativeInventory(serialConfig) {
  const devices = [];
  const unsupported = [];
  (serialConfig.ports || []).forEach((port, portIndex) => {
    (port.devices || []).forEach((device, deviceIndex) => {
      const deviceType = String(device.device_type || '').trim();
      const slaveId = String(device.slave_id || '—');
      const portLabel = String(port.name || port.path || port.port || port.port_type || `Порт ${portIndex + 1}`);
      if (isSupportedNativeRelay(deviceType)) {
        devices.push({
          selected: false,
          device_type: deviceType,
          slave_id: slaveId,
          port_label: portLabel,
          device_key: nativeDeviceKey(portIndex, deviceIndex, device)
        });
      } else if (/wb-m1w2/i.test(deviceType)) {
        unsupported.push(`${deviceType}, адрес ${slaveId}, порт ${portLabel}: входы M1W2 нельзя назначить на реле отдельного MR6C его локальной матрицей.`);
      }
    });
  });
  return { devices, unsupported };
}

function refreshNativeInventory(cfg) {
  const serial = loadSerialConfig();
  const inventory = collectNativeInventory(serial.config);
  const selectedByKey = new Map((cfg.devices || []).map(device => [device.device_key, Boolean(device.selected)]));
  cfg.devices = inventory.devices.map(device => Object.assign(device, {
    selected: selectedByKey.get(device.device_key) || false
  }));
  cfg.unsupported_summary = inventory.unsupported.length
    ? inventory.unsupported.join('\n')
    : 'В конфиге не найдено отдельных модулей WB-M1W2.';
  return cfg;
}

function ensureNativeLogicConfig() {
  let cfg = loadNativeLogicConfig();
  try {
    cfg = refreshNativeInventory(cfg);
    cfg.status = cfg.devices.length
      ? `Найдено в конфиге устройств WB-MR6C: ${cfg.devices.length}. Выберите нужные модули.`
      : 'В /etc/wb-mqtt-serial.conf нет поддерживаемых WB-MR6C. Поддерживаются WB-MR6C и WB-MR6C v.3.';
  } catch (e) {
    cfg.status = `Не удалось прочитать список модулей: ${e.message}`;
  }
  saveNativeLogicConfig(cfg);
}

function nativeConfigHash(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function writeNativePending(plan) {
  fs.mkdirSync(path.dirname(NATIVE_PENDING_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(NATIVE_PENDING_PATH, JSON.stringify(plan, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function loadNativePending() {
  try {
    if (fs.existsSync(NATIVE_PENDING_PATH)) {
      return JSON.parse(fs.readFileSync(NATIVE_PENDING_PATH, 'utf8'));
    }
  } catch (e) {
    console.error('[NATIVE] Не удалось прочитать подготовленный план:', e.message);
  }
  return null;
}

function clearNativePending() {
  try { fs.unlinkSync(NATIVE_PENDING_PATH); } catch (e) {
    if (e.code !== 'ENOENT') console.error('[NATIVE] Не удалось удалить план:', e.message);
  }
}

function findNativeDevice(serialConfig, deviceKey) {
  for (let portIndex = 0; portIndex < (serialConfig.ports || []).length; portIndex++) {
    const port = serialConfig.ports[portIndex];
    for (let deviceIndex = 0; deviceIndex < (port.devices || []).length; deviceIndex++) {
      const device = port.devices[deviceIndex];
      if (nativeDeviceKey(portIndex, deviceIndex, device) === deviceKey) {
        return { port, portIndex, device, deviceIndex };
      }
    }
  }
  return null;
}

function nativeMatrixParameters(device) {
  const parameters = {};
  const beforeByInput = {};
  for (let input = 1; input <= 6; input++) {
    const activeBefore = Object.keys(device)
      .filter(key => new RegExp(`^in${input}_out[1-6]_[a-z0-9]+$`, 'i').test(key))
      .filter(key => Number(device[key]) !== 0)
      .map(key => `${key}=${device[key]}`);
    beforeByInput[input] = activeBefore;

    parameters[`in${input}_mode`] = 6;
    Object.keys(device).forEach(key => {
      if (new RegExp(`^in${input}_out[1-6]_[a-z0-9]+$`, 'i').test(key)) {
        parameters[key] = 0;
      }
    });
    parameters[`in${input}_out${input}_sp`] = 3;
  }
  return { parameters, beforeByInput };
}

function prepareNativePlan(cfg) {
  const selected = (cfg.devices || []).filter(device => device.selected);
  if (selected.length === 0) throw new Error('Сначала отметьте хотя бы один модуль WB-MR6C.');

  const serial = loadSerialConfig();
  const modules = [];
  const preview = [
    'РЕЖИМ: mapping-матрица для кнопок (inN_mode = 6).',
    'Короткое нажатие переключает соответствующее реле; остальные действия матрицы выбранных входов очищаются.',
    'Для входов 1–6 ожидаются кнопки без фиксации. Служебный вход 0 не меняется.',
    'Матрица настраивается внутри одного WB-MR6C. Входы M1W2 и других устройств не меняются.',
    ''
  ];
  let hasChanges = false;

  selected.forEach(selectedDevice => {
    const target = findNativeDevice(serial.config, selectedDevice.device_key);
    if (!target || !isSupportedNativeRelay(target.device.device_type)) {
      throw new Error(`Модуль ${selectedDevice.device_type}, адрес ${selectedDevice.slave_id} больше не найден в текущем конфиге. Обновите список устройств.`);
    }

    const matrix = nativeMatrixParameters(target.device);
    const changedKeys = Object.keys(matrix.parameters).filter(key => target.device[key] !== matrix.parameters[key]);
    if (changedKeys.length > 0) hasChanges = true;
    modules.push({
      device_key: selectedDevice.device_key,
      device_type: target.device.device_type,
      slave_id: String(target.device.slave_id || ''),
      parameters: matrix.parameters
    });

    preview.push(`${target.device.device_type}, адрес ${target.device.slave_id || '—'} — ${target.port.name || target.port.path || target.port.port || target.port.port_type || 'порт'}:`);
    for (let input = 1; input <= 6; input++) {
      const oldMode = target.device[`in${input}_mode`];
      const previous = matrix.beforeByInput[input];
      preview.push(`  IN${input}: режим ${oldMode === undefined ? 'по умолчанию' : oldMode} → 6; короткое нажатие → K${input}: переключить.`);
      preview.push(`      прежние активные назначения: ${previous.length ? previous.join(', ') : 'в конфиге не указаны'}`);
    }
    preview.push('');
  });

  if (!hasChanges) {
    throw new Error('В выбранных модулях эта схема уже задана. Изменений для записи нет.');
  }

  const plan = {
    created_at: new Date().toISOString(),
    source_hash: nativeConfigHash(serial.raw),
    selected_keys: selected.map(device => device.device_key).sort(),
    modules
  };
  writeNativePending(plan);
  cfg.plan_preview = preview.join('\n');
  cfg.status = `План готов для ${modules.length} модул${modules.length === 1 ? 'я' : 'ей'}. Проверьте перечень заменяемых назначений и подтвердите все шаги.`;
}

function atomicWriteText(filePath, data) {
  const directory = path.dirname(filePath);
  const basename = path.basename(filePath);
  let mode = 0o644;
  try { mode = fs.statSync(filePath).mode & 0o777; } catch (e) {}
  const tempPath = path.join(directory, `.${basename}.btn2wb-${process.pid}-${Date.now()}`);
  const fd = fs.openSync(tempPath, 'w', mode);
  try {
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tempPath, filePath);
    fs.chmodSync(filePath, mode);
  } catch (e) {
    try { fs.unlinkSync(tempPath); } catch (cleanupError) {}
    throw e;
  }
}

function createNativeBackup(originalText) {
  fs.mkdirSync(NATIVE_BACKUP_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(NATIVE_BACKUP_DIR, 0o700);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(NATIVE_BACKUP_DIR, `wb-mqtt-serial.conf.${timestamp}.bak`);
  fs.writeFileSync(backupPath, originalText, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return backupPath;
}

function applyNativePlan(cfg) {
  if (!cfg.confirm_existing_logic || !cfg.confirm_mapping || !cfg.confirm_button_inputs) {
    throw new Error('Для записи подтвердите все предупреждения и проверьте план.');
  }
  const plan = loadNativePending();
  if (!plan || !Array.isArray(plan.modules) || plan.modules.length === 0) {
    throw new Error('Подготовленного плана нет. Сначала подготовьте его заново.');
  }
  const selectedKeys = (cfg.devices || []).filter(device => device.selected).map(device => device.device_key).sort();
  if (JSON.stringify(selectedKeys) !== JSON.stringify(plan.selected_keys)) {
    clearNativePending();
    throw new Error('Выбранные модули изменились после предпросмотра. Подготовьте новый план.');
  }

  const serial = loadSerialConfig();
  if (nativeConfigHash(serial.raw) !== plan.source_hash) {
    clearNativePending();
    throw new Error('wb-mqtt-serial.conf изменился после предпросмотра. Обновите список и подготовьте новый план.');
  }

  plan.modules.forEach(modulePlan => {
    const target = findNativeDevice(serial.config, modulePlan.device_key);
    if (!target || target.device.device_type !== modulePlan.device_type || String(target.device.slave_id || '') !== modulePlan.slave_id) {
      throw new Error(`Модуль ${modulePlan.device_type}, адрес ${modulePlan.slave_id} не совпадает с подготовленным планом.`);
    }
    Object.assign(target.device, modulePlan.parameters);
  });

  const updatedText = JSON.stringify(serial.config, null, 2) + '\n';
  if (fs.readFileSync(serial.realPath, 'utf8') !== serial.raw) {
    clearNativePending();
    throw new Error('wb-mqtt-serial.conf изменился во время подготовки записи. Подготовьте новый план.');
  }
  const backupPath = createNativeBackup(serial.raw);
  atomicWriteText(serial.realPath, updatedText);
  try {
    execFileSync('systemctl', ['restart', 'wb-mqtt-serial.service'], { stdio: 'pipe', timeout: 45000 });
  } catch (e) {
    try {
      atomicWriteText(serial.realPath, serial.raw);
      execFileSync('systemctl', ['restart', 'wb-mqtt-serial.service'], { stdio: 'pipe', timeout: 45000 });
      throw new Error(`Перезапуск wb-mqtt-serial не удался. Исходный конфиг восстановлен из резервной копии. ${e.message}`);
    } catch (rollbackError) {
      if (rollbackError.message.startsWith('Перезапуск wb-mqtt-serial не удался.')) throw rollbackError;
      throw new Error(`Перезапуск wb-mqtt-serial не удался; автоматически восстановить и перезапустить исходный конфиг тоже не удалось. Резервная копия: ${backupPath}. ${rollbackError.message}`);
    }
  }

  clearNativePending();
  cfg.last_backup = backupPath;
  cfg.status = `Параметры записаны в конфиг выбранных модулей; wb-mqtt-serial перезапущен. Резервная копия: ${backupPath}`;
  cfg.plan_preview = 'Настройка применена. При необходимости обновите список и подготовьте новый план.';
  cfg.confirm_existing_logic = false;
  cfg.confirm_mapping = false;
  cfg.confirm_button_inputs = false;
}

function processNativeLogicActions() {
  const cfg = loadNativeLogicConfig();
  let changed = false;

  if (cfg.cancel_plan) {
    cfg.cancel_plan = false;
    cfg.prepare_plan = false;
    cfg.apply_plan = false;
    cfg.confirm_existing_logic = false;
    cfg.confirm_mapping = false;
    cfg.confirm_button_inputs = false;
    cfg.plan_preview = 'План отменён. Чтобы продолжить, подготовьте новый план.';
    cfg.status = 'Подготовленный план отменён; физические модули не менялись.';
    clearNativePending();
    changed = true;
  } else if (cfg.inventory_refresh) {
    cfg.inventory_refresh = false;
    cfg.confirm_existing_logic = false;
    cfg.confirm_mapping = false;
    cfg.confirm_button_inputs = false;
    cfg.plan_preview = 'Список обновлён. Выберите модули и подготовьте новый план.';
    clearNativePending();
    try {
      refreshNativeInventory(cfg);
      cfg.status = cfg.devices.length
        ? `Список обновлён. Найдено в конфиге устройств WB-MR6C: ${cfg.devices.length}.`
        : 'В /etc/wb-mqtt-serial.conf нет поддерживаемых WB-MR6C.';
    } catch (e) {
      cfg.status = `Не удалось обновить список: ${e.message}`;
    }
    changed = true;
  } else if (cfg.prepare_plan) {
    cfg.prepare_plan = false;
    cfg.confirm_existing_logic = false;
    cfg.confirm_mapping = false;
    cfg.confirm_button_inputs = false;
    clearNativePending();
    try {
      prepareNativePlan(cfg);
    } catch (e) {
      cfg.plan_preview = 'План не создан. Исправьте причину в состоянии страницы и попробуйте снова.';
      cfg.status = `План не подготовлен: ${e.message}`;
    }
    changed = true;
  } else if (cfg.apply_plan) {
    cfg.apply_plan = false;
    try {
      applyNativePlan(cfg);
    } catch (e) {
      cfg.confirm_existing_logic = false;
      cfg.confirm_mapping = false;
      cfg.confirm_button_inputs = false;
      cfg.status = `Запись отменена: ${e.message}`;
    }
    changed = true;
  }

  if (changed) saveNativeLogicConfig(cfg);
}


function migrateLegacyTopicField(object, topicKey, selectKey) {
  if (!object || typeof object !== 'object') return false;

  let changed = false;
  const currentTopic = typeof object[topicKey] === 'string' ? object[topicKey].trim() : '';
  const selectedTopic = typeof object[selectKey] === 'string' ? object[selectKey].trim() : '';

  if (!currentTopic && selectedTopic) {
    object[topicKey] = selectedTopic;
    changed = true;
  }

  if (Object.prototype.hasOwnProperty.call(object, selectKey)) {
    delete object[selectKey];
    changed = true;
  }

  return changed;
}

function migrateLegacyTopicFields() {
  const cfg = loadConfig();
  if (!cfg) return;

  let changed = false;
  const migrateTargets = (items) => {
    if (!Array.isArray(items)) return;
    items.forEach(item => {
      changed = migrateLegacyTopicField(item, 'topic', 'topic_select') || changed;
    });
  };

  if (cfg.relay) {
    changed = migrateLegacyTopicField(cfg.relay, 'input_topic', 'input_select') || changed;
    migrateTargets(cfg.relay.targets);
  }

  if (cfg.dimmer) {
    changed = migrateLegacyTopicField(cfg.dimmer, 'input_base_topic', 'input_select') || changed;
    migrateTargets(cfg.dimmer.targets);
    if (Object.prototype.hasOwnProperty.call(cfg.dimmer, 'dim_input_topic')) {
      delete cfg.dimmer.dim_input_topic;
      changed = true;
    }
  }

  if (cfg.motion && Object.prototype.hasOwnProperty.call(cfg.motion, 'brightness_topic')) {
    delete cfg.motion.brightness_topic;
    changed = true;
  }

  if (cfg.master) {
    changed = migrateLegacyTopicField(cfg.master.global_master, 'trigger_topic', 'trigger_select') || changed;
    if (Array.isArray(cfg.master.local_masters)) {
      cfg.master.local_masters.forEach(master => {
        changed = migrateLegacyTopicField(master, 'trigger_topic', 'trigger_select') || changed;
      });
    }
  }

  if (cfg.wd14) migrateTargets(cfg.wd14.inputs);

  if (cfg.monitor && Object.prototype.hasOwnProperty.call(cfg.monitor, 'last_input')) {
    delete cfg.monitor.last_input;
    changed = true;
  }

  ['relay', 'dimmer'].forEach(section => {
    if (cfg[section] && Object.prototype.hasOwnProperty.call(cfg[section], 'clear_only')) {
      delete cfg[section].clear_only;
      changed = true;
    }
  });

  if (changed) {
    saveConfig(cfg);
    console.log('[CONFIG] Старые поля MQTT-топиков объединены');
  }
}

function refreshDiscoveredOutputComments() {
  for (const [topic, item] of discoveredTopics.entries()) {
    const [device, control] = topic.split('/');
    const deviceTitle = deviceTitles.get(device) || device;
    const controlTitle = controlTitles.get(topic) || control;
    item.title = `${deviceTitle} — ${controlTitle}`;
    item.kind = isInputFilterTopic(device, control, controlTitle) ? 'input' : '';
  }

  for (const [topic, item] of discoveredOutputs.entries()) {
    const [device, control] = topic.split('/');
    const deviceTitle = deviceTitles.get(device) || device;
    const controlTitle = controlTitles.get(topic) || control;
    item.comment = `${deviceTitle} — ${controlTitle}`;
  }
}

function initMonitorVirtualDevice() {
  const dev = 'btn2wb_monitor';
  const pub = (t, v) => client.publish(t, String(v), { retain: true, qos: 1 });

  pub(`/devices/${dev}/meta`, JSON.stringify({
    driver: 'btn2wb-rules',
    title: { ru: 'Монитор входов (btn2wb-rules)', en: 'Input Monitor (btn2wb-rules)' }
  }));

  const controls = [
    { id: 'active_inputs', title: 'Состояние входов', order: 1 },
    { id: 'history', title: 'Последние события', order: 2 }
  ];

  controls.forEach(c => {
    pub(`/devices/${dev}/controls/${c.id}/meta`, JSON.stringify({
      type: 'text',
      readonly: true,
      order: c.order,
      title: { ru: c.title, en: c.id }
    }));
  });

  client.publish(`/devices/${dev}/controls/last_input/meta`, '', { retain: true, qos: 1 });
  client.publish(`/devices/${dev}/controls/last_input`, '', { retain: true, qos: 1 });
  pub(`/devices/${dev}/controls/active_inputs`, 'Нет активных входов');
  pub(`/devices/${dev}/controls/history`, '');
}

function updateMonitorState() {
  const activeTopics = Array.from(inputStates).filter(([, value]) => value);
  const activeStr = activeTopics.length > 0
    ? activeTopics.map(([topic]) => `${topic} — true`).join('\n')
    : 'Нет активных входов';
  const histStr = inputHistory.map(event => `${event.topic} — ${event.value}`).join('\n');

  client.publish('/devices/btn2wb_monitor/controls/active_inputs', activeStr, { retain: true });
  client.publish('/devices/btn2wb_monitor/controls/history', histStr, { retain: true });

  clearTimeout(monitorDebounce);
  monitorDebounce = setTimeout(() => {
    const cfg = loadConfig();
    if (!cfg) return;
    if (!cfg.monitor) cfg.monitor = {};
    if (
      cfg.monitor.active_inputs !== activeStr ||
      cfg.monitor.history !== histStr
    ) {
      cfg.monitor.active_inputs = activeStr;
      cfg.monitor.history = histStr;
      saveConfig(cfg);
    }
  }, 800);
}

function isMonitoredInputTopic(device, control) {
  if (device === 'btn2wb_monitor' || device.startsWith('btn2wb_')) return false;
  if (isDiscreteInputTopic(device, control)) return true;
  if (/^Input \d+$/.test(control) || /^input_\d+$/i.test(control) || /^(?:presence|motion)$/i.test(control)) return true;
  return false;
}

function isInputFilterTopic(device, control, title = '') {
  if (isMonitoredInputTopic(device, control)) return true;
  if (device === 'btn2wb_monitor' || device.startsWith('btn2wb_')) return false;
  return /(?:presence|motion|illuminance|illumination|lux|light.?level|освещ)/i.test(`${control} ${title}`);
}

function isDiscreteInputTopic(device, control) {
  return device === 'wb-gpio' && /^(?:A\d+_IN|EXT\d+_IN\d+)$/.test(control);
}

function collectDevicesFromTopic(device, control) {
  if (device.startsWith('btn2wb_') || device.startsWith('sh_')) return;
  const fullTopic = `${device}/${control}`;
  const deviceTitle = deviceTitles.get(device) || device;
  const controlTitle = controlTitles.get(fullTopic) || control;
  const discoveredTopic = {
    topic: fullTopic,
    title: `${deviceTitle} — ${controlTitle}`,
    kind: isInputFilterTopic(device, control, controlTitle) ? 'input' : ''
  };
  discoveredTopics.set(fullTopic, discoveredTopic);

  let kind = '';
  if (/^wb-mr|^wb-mrm|^wb-mdm/.test(device) && /^K\d+$/.test(control)) {
    kind = 'switch';
  } else if (/^wb-led/.test(device) && (/^Channel \d+$/.test(control) || /^CCT\d+$/.test(control))) {
    kind = 'switch';
  } else if (/^dali_/.test(device) && /Brightness$/.test(control)) {
    kind = 'dimmer_0';
  }

  if (!kind) return;
  discoveredTopic.kind = kind;

  discoveredOutputs.set(fullTopic, {
    topic: fullTopic,
    kind,
    comment: `${deviceTitle} — ${controlTitle}`
  });
}

function resolveTopic(manualTopic, selectTopic) {
  if (manualTopic && manualTopic.trim()) return manualTopic.trim();
  if (selectTopic && selectTopic.trim()) return selectTopic.trim();
  return '';
}

function jsString(value) {
  return JSON.stringify(String(value == null ? '' : value))
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function safeComment(value) {
  return String(value == null ? '' : value)
    .replace(/[\r\n\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\*\//g, '* /');
}

function generateRelayRule(r) {
  const baseInput = resolveTopic(r.input_topic, r.input_select);
  const targets = (r.targets || [])
    .map(t => ({ topic: resolveTopic(t.topic, t.topic_select) }))
    .filter(t => t.topic);

  if (!baseInput || targets.length === 0) return null;

  const suffixMap = {
    single_counter: ' Single Press Counter',
    double_counter: ' Double Press Counter',
    long_counter: ' Long Press Counter',
    shortlong_counter: ' Shortlong Press Counter',
    change_any: '',
    rising_edge: ''
  };

  const triggerTopic = baseInput.includes('Counter')
    ? baseInput
    : baseInput + (suffixMap[r.event_type] || '');

  const baseName = r.custom_filename && r.custom_filename.trim()
    ? sanitizeName(r.custom_filename)
    : `btn2wb_${sanitizeName(baseInput)}_${sanitizeName(r.event_type)}`;

  const lines = [];
  lines.push(`// Сгенерировано автоматически в btn2wb-rules`);
  lines.push(`// Вход: ${safeComment(triggerTopic)} | Действие: ${safeComment(r.action)}`);
  lines.push(`defineRule(${jsString(baseName)}, {`);
  lines.push(`  whenChanged: ${jsString(triggerTopic)},`);
  lines.push(`  then: function (newValue, devName, cellName) {`);

  if (r.event_type === 'rising_edge') {
    lines.push(`    if (!newValue) return;`);
  }

  const execBody = [];
  if (r.action === 'toggle') {
    const targetList = targets.map(t => jsString(t.topic)).join(', ');
    execBody.push(`    var targetTopics = [${targetList}];`);
    execBody.push(`    var allOn = targetTopics.every(function (topic) {`);
    execBody.push(`      var value = dev[topic];`);
    execBody.push(`      var normalized = String(value).toLowerCase();`);
    execBody.push(`      return value === true || value === 1 || normalized === "1" || normalized === "true" || normalized === "on";`);
    execBody.push(`    });`);
    execBody.push(`    var nextState = !allOn;`);
    execBody.push(`    targetTopics.forEach(function (topic) { dev[topic] = nextState; });`);
  } else targets.forEach(t => {
    const topic = jsString(t.topic);
    if (r.action === 'on') {
      execBody.push(`    dev[${topic}] = true;`);
    } else if (r.action === 'off') {
      execBody.push(`    dev[${topic}] = false;`);
    } else if (r.action === 'pulse') {
      const pMs = Number(r.pulse_ms) || 500;
      execBody.push(`    dev[${topic}] = true;`);
      execBody.push(`    setTimeout(function () { dev[${topic}] = false; }, ${pMs});`);
    }
  });

  const delayMs = Number(r.delay_ms) || 0;
  if (delayMs > 0) {
    lines.push(`    setTimeout(function () {`);
    execBody.forEach(l => lines.push('  ' + l));
    lines.push(`    }, ${delayMs});`);
  } else {
    execBody.forEach(l => lines.push(l));
  }

  lines.push(`  }`);
  lines.push(`});\n`);

  return { filename: `${baseName}.js`, code: lines.join('\n') };
}

function generateDimmerRule(d) {
  const baseInput = resolveTopic(d.input_base_topic, d.input_select);
  const targets = (d.targets || [])
    .map(target => ({ topic: resolveTopic(target.topic, target.topic_select) }))
    .filter(target => target.topic);
  if (!baseInput || !targets.length) return null;

  const isDali = d.dimmer_type === 'dali';
  const baseName = d.custom_filename && d.custom_filename.trim()
    ? sanitizeName(d.custom_filename)
    : 'btn2wb_dim_' + sanitizeName(baseInput);
  const hasToggle = d.toggle_event !== 'none';
  const hasDimming = d.dim_event !== 'none';
  if (!hasToggle && !hasDimming) return null;

  const toggleTopic = baseInput + (d.toggle_event === 'double' ? ' Double Press Counter' : ' Single Press Counter');
  const dimTopic = baseInput + (d.dim_event === 'shortlong' ? ' Shortlong Press Counter' : ' Long Press Counter');
  const step = Number(d.step_percent) || (isDali ? 5 : 2);
  const interval = Number(d.tick_ms) || (isDali ? 60 : 50);
  const brightnessTopics = targets.map(target => isDali ? target.topic : target.topic + ' Brightness');
  const switchTopics = targets.map(target => target.topic);
  const triggerTopics = [];
  if (hasToggle) triggerTopics.push(toggleTopic);
  if (hasDimming) triggerTopics.push(dimTopic, baseInput);

  const lines = [
    '// WB: Rules Диммирование ' + (isDali ? 'группы Arlight' : 'группы WB-LED'),
    '// Вход: ' + safeComment(baseInput),
    '// Короткое нажатие, запуск/остановка диммирования и все каналы обрабатываются одним правилом.',
    '(function () {',
    '  var TOGGLE_TOPIC = ' + jsString(toggleTopic) + ';',
    '  var DIM_TOPIC = ' + jsString(dimTopic) + ';',
    '  var INPUT_TOPIC = ' + jsString(baseInput) + ';',
    '  var BRIGHTNESS_TOPICS = ' + JSON.stringify(brightnessTopics) + ';',
    '  var SWITCH_TOPICS = ' + JSON.stringify(switchTopics) + ';',
    '  var DIM_STEP = ' + step + ';',
    '  var DIM_INTERVAL_MS = ' + interval + ';',
    '  var DIM_MAX = ' + (isDali ? 254 : 100) + ';',
    '  var directionUp = true;',
    '  var dimTimer = null;',
    '',
    '  function isOn(value) {',
    '    var normalized = String(value).toLowerCase();',
    '    return value === true || value === 1 || normalized === "1" || normalized === "true" || normalized === "on";',
    '  }',
    '',
    '  function brightness(topic) {',
    '    var value = Number(dev[topic]);',
    '    return isNaN(value) ? 0 : value;',
    '  }',
    '',
    '  function allAtMinimum() {',
    '    return BRIGHTNESS_TOPICS.every(function (topic) { return brightness(topic) <= 1; });',
    '  }',
    '',
    '  function allAtMaximum() {',
    '    return BRIGHTNESS_TOPICS.every(function (topic) { return brightness(topic) >= DIM_MAX; });',
    '  }',
    '',
    '  function stopDimming(reverseDirection) {',
    '    if (dimTimer === null) return;',
    '    clearTimeout(dimTimer);',
    '    dimTimer = null;',
    '    if (reverseDirection) directionUp = !directionUp;',
    '  }',
    '',
    '  function dimTick() {',
    '    if (!isOn(dev[INPUT_TOPIC])) {',
    '      dimTimer = null;',
    '      directionUp = !directionUp;',
    '      return;',
    '    }',
    '    var allReachedLimit = true;',
    '    BRIGHTNESS_TOPICS.forEach(function (topic) {',
    '      var current = brightness(topic);',
    '      if (directionUp) {',
    '        current = Math.min(DIM_MAX, current + DIM_STEP);',
    '        if (current < DIM_MAX) allReachedLimit = false;',
    '      } else {',
    '        current = Math.max(1, current - DIM_STEP);',
    '        if (current > 1) allReachedLimit = false;',
    '      }',
    '      dev[topic] = current;',
    '    });',
    '    if (allReachedLimit) {',
    '      dimTimer = null;',
    '      directionUp = !directionUp;',
    '      return;',
    '    }',
    '    dimTimer = setTimeout(dimTick, DIM_INTERVAL_MS);',
    '  }',
    '',
    '  function startDimming() {',
    '    if (dimTimer !== null) return;',
    ...(!isDali ? [
      '    SWITCH_TOPICS.forEach(function (topic) { dev[topic] = true; });',
      '    BRIGHTNESS_TOPICS.forEach(function (topic) {',
      '      if (brightness(topic) <= 0) dev[topic] = 1;',
      '    });'
    ] : [
      '    BRIGHTNESS_TOPICS.forEach(function (topic) {',
      '      if (brightness(topic) <= 0) dev[topic] = 1;',
      '    });'
    ]),
    '    if (allAtMaximum()) directionUp = false;',
    '    else if (allAtMinimum()) directionUp = true;',
    '    dimTimer = setTimeout(dimTick, DIM_INTERVAL_MS);',
    '  }',
    '',
    '  function toggleGroup() {'
  ];

  if (isDali) {
    lines.push('    var groupIsOn = BRIGHTNESS_TOPICS.every(function (topic) { return brightness(topic) > 0; });');
    lines.push('    if (groupIsOn) {');
    lines.push('      BRIGHTNESS_TOPICS.forEach(function (topic) { dev[topic] = 0; });');
    lines.push('      directionUp = true;');
    lines.push('    } else {');
    lines.push('      BRIGHTNESS_TOPICS.forEach(function (topic) { if (brightness(topic) <= 0) dev[topic] = DIM_MAX; });');
    lines.push('      directionUp = allAtMaximum() ? false : true;');
    lines.push('    }');
  } else {
    lines.push('    var groupIsOn = SWITCH_TOPICS.every(function (topic, index) {');
    lines.push('      return isOn(dev[topic]) && brightness(BRIGHTNESS_TOPICS[index]) > 0;');
    lines.push('    });');
    lines.push('    var nextState = !groupIsOn;');
    lines.push('    SWITCH_TOPICS.forEach(function (topic) { dev[topic] = nextState; });');
    lines.push('    if (nextState) {');
    lines.push('      BRIGHTNESS_TOPICS.forEach(function (topic) { if (brightness(topic) <= 0) dev[topic] = 1; });');
    lines.push('      directionUp = allAtMaximum() ? false : true;');
    lines.push('    } else {');
    lines.push('      directionUp = true;');
    lines.push('    }');
  }

  lines.push(
    '  }',
    '',
    '  defineRule(' + jsString(baseName) + ', {',
    '    whenChanged: ' + JSON.stringify(triggerTopics) + ',',
    '    then: function (newValue, devName, cellName) {',
    '      var changedTopic = devName + "/" + cellName;',
    '      if (changedTopic === INPUT_TOPIC) {',
    '        if (!isOn(newValue)) stopDimming(true);',
    '        return;',
    '      }'
  );

  if (hasToggle) {
    lines.push(
      '      if (changedTopic === TOGGLE_TOPIC && newValue !== 0 && newValue !== false && newValue !== "0") {',
      '        stopDimming(false);',
      '        toggleGroup();',
      '        return;',
      '      }'
    );
  }
  if (hasDimming) {
    lines.push(
      '      if (changedTopic === DIM_TOPIC && newValue !== 0 && newValue !== false && newValue !== "0") {',
      '        startDimming();',
      '      }'
    );
  }

  lines.push('    }', '  });', '})();');
  return { filename: baseName + '.js', code: lines.join('\n') };
}

function generateDali3Rule(data) {
  const mappings = (data.mappings || [])
    .map(row => ({
      input: resolveTopic(row.input_topic),
      group: typeof row.group_topic === 'string' ? row.group_topic.trim() : ''
    }))
    .filter(row => row.input && row.group);
  if (!mappings.length) return null;

  const filename = data.custom_filename && data.custom_filename.trim()
    ? sanitizeName(data.custom_filename)
    : 'btn2wb_dali3_dimming';
  const step = Number(data.step) || 3;
  const tickMs = Number(data.tick_ms) || 100;
  const lines = [
    '// WB: DALI3',
    '',
    '/* Управление группами WB-DALI: переключение и диммирование */',
    'var DIM_STEP = ' + step + ';',
    'var DIM_TICK_MS = ' + tickMs + ';',
    '',
    'function createDaliDimmer(inputTopic, groupTopic) {',
    '  var rulePrefix = (inputTopic + "_" + groupTopic).replace(/[^a-zA-Z0-9]/g, "_");',
    '  var direction = 1;',
    '  var brightness = 0;',
    '  var timerName = "timer_dim_" + rulePrefix;',
    '  var shortCounterInitialized = false;',
    '  var longCounterInitialized = false;',
    '',
    '  defineRule(rulePrefix + "_toggle", {',
    '    whenChanged: inputTopic + "_single_press_counter",',
    '    then: function () {',
    '      if (!shortCounterInitialized) { shortCounterInitialized = true; return; }',
    '      if (Number(dev[groupTopic]["actual_level"]) > 0.5) {',
    '        dev[groupTopic]["off"] = 1;',
    '      } else {',
    '        dev[groupTopic]["go_to_last_active_level"] = 1;',
    '      }',
    '    }',
    '  });',
    '',
    '  defineRule(rulePrefix + "_dim_start", {',
    '    whenChanged: inputTopic + "_long_press_counter",',
    '    then: function () {',
    '      if (!longCounterInitialized) { longCounterInitialized = true; return; }',
    '      brightness = Number(dev[groupTopic]["actual_level"]);',
    '      if (isNaN(brightness)) brightness = 0;',
    '      if (brightness <= 0) direction = 1;',
    '      else if (brightness >= 100) direction = -1;',
    '      startTicker(timerName, DIM_TICK_MS);',
    '    }',
    '  });',
    '',
    '  defineRule(rulePrefix + "_dim_tick", {',
    '    when: function () { return timers[timerName] && timers[timerName].firing; },',
    '    then: function () {',
    '      if (!dev[inputTopic]) {',
    '        timers[timerName].stop();',
    '        direction = -direction;',
    '        return;',
    '      }',
    '      brightness += direction * DIM_STEP;',
    '      brightness = Math.max(0, Math.min(100, brightness));',
    '      dev[groupTopic]["wanted_level"] = brightness;',
    '      if (brightness === 0 || brightness === 100) {',
    '        direction = brightness === 100 ? -1 : 1;',
    '        timers[timerName].stop();',
    '      }',
    '    }',
    '  });',
    '}',
    ''
  ];
  mappings.forEach(row => lines.push('createDaliDimmer(' + jsString(row.input) + ', ' + jsString(row.group) + ');'));
  return { filename: filename + '.js', code: lines.join('\n') };
}

function generateMotionRule(data) {
  const presenceTopic = resolveTopic(data.presence_topic);
  const switchTopic = resolveTopic(data.switch_topic);
  if (!presenceTopic || !switchTopic) return null;

  const filename = data.custom_filename && data.custom_filename.trim()
    ? sanitizeName(data.custom_filename)
    : 'btn2wb_motion_' + sanitizeName(presenceTopic);
  const brightnessTopic = switchTopic + ' Brightness';
  const illuminanceTopic = resolveTopic(data.illuminance_topic);
  const illuminanceThreshold = Math.max(0, Number(data.illuminance_threshold ?? 100) || 0);
  const timeoutMs = Number(data.timeout_ms) || 5000;
  const brightness = Math.min(100, Math.max(1, Number(data.brightness) || 100));
  const ruleName = 'PresenceLightControl';
  const lines = [
    '// WB: Rules Датчик движения',
    ...(illuminanceTopic ? ['// Включение только при освещённости не выше ' + illuminanceThreshold + ' лк'] : []),
    '',
    'var motionTimeout = null;',
    '',
    'defineRule(' + jsString(ruleName) + ', {',
    '  whenChanged: ' + jsString(presenceTopic) + ',',
    '  then: function (newValue, devName, cellName) {',
    '    if (newValue == true) {',
    '      if (motionTimeout) {',
    '        clearTimeout(motionTimeout);',
    '        motionTimeout = null;',
    '      }',
    ...(illuminanceTopic ? [
      '      if (Number(dev[' + jsString(illuminanceTopic) + ']) > ' + illuminanceThreshold + ') {',
      '        log("Движение обнаружено, но освещённость выше порога");',
      '        return;',
      '      }'
    ] : []),
    '      dev[' + jsString(switchTopic) + '] = true;',
    '      dev[' + jsString(brightnessTopic) + '] = ' + brightness + ';',
    '      log("Движение обнаружено: свет включен");',
    '    } else {',
    '      if (motionTimeout) clearTimeout(motionTimeout);',
    '      motionTimeout = setTimeout(function () {',
    '        dev[' + jsString(switchTopic) + '] = false;',
    '        motionTimeout = null;',
    '        log("Нет движения: свет выключен");',
    '      }, ' + timeoutMs + ');',
    '    }',
    '  }',
    '});'
  ];
  return { filename: filename + '.js', code: lines.join('\n') };
}

function inferCustomRuleFilename(code) {
  const inputMatch = code.match(/(?:var|let|const)\s+[\w$]*(?:input|presence|sensor|trigger)[\w$]*\s*=\s*(['"])([^'"\r\n]+)\1/i);
  const eventMatch = code.match(/whenChanged\s*:\s*(['"])([^'"\r\n]+)\1/i);
  const inputTopic = (inputMatch && inputMatch[2]) || (eventMatch && eventMatch[2]) || '';
  if (inputTopic.includes('/')) return 'btn2wb_custom_' + sanitizeName(inputTopic);

  const ruleMatch = code.match(/defineRule\s*\(\s*(['"])([^'"\r\n]+)\1/i);
  if (ruleMatch && ruleMatch[2]) return 'btn2wb_custom_' + sanitizeName(ruleMatch[2]);

  let hash = 2166136261;
  for (let i = 0; i < code.length; i++) hash = Math.imul(hash ^ code.charCodeAt(i), 16777619);
  return 'btn2wb_custom_code_' + (hash >>> 0).toString(36);
}

function generateCustomRule(data) {
  const code = typeof data.code === 'string' ? data.code.trim() : '';
  if (!code) return null;
  const baseName = data.custom_filename && data.custom_filename.trim()
    ? sanitizeName(data.custom_filename)
    : inferCustomRuleFilename(code);
  return { filename: baseName + '.js', code: code + '\n' };
}

function generateMasterRule(masterObj, isGlobal, index) {
  const outputs = (masterObj.outputs || []).filter(o => o.enabled && o.topic && o.topic.trim());
  if (outputs.length === 0) return null;

  const zoneName = masterObj.custom_filename && masterObj.custom_filename.trim()
    ? sanitizeName(masterObj.custom_filename)
    : isGlobal
      ? 'btn2wb_master_global'
      : `btn2wb_master_${sanitizeName(masterObj.name || ('zone_' + (index + 1)))}`;

  const trigger = resolveTopic(masterObj.trigger_topic, masterObj.trigger_select);
  const delayMs = isGlobal ? (Number(masterObj.delay_sec) || 0) * 1000 : 0;
  const titleRu = isGlobal ? 'Мастер-выключатель (Весь дом)' : `Мастер: ${masterObj.name || ('Зона ' + (index + 1))}`;

  const lines = [];
  lines.push(`// Сгенерировано автоматически в btn2wb-rules (${isGlobal ? 'Глобальный мастер' : 'Локальный мастер'})`);
  lines.push(`defineVirtualDevice(${jsString(`${zoneName}_ui`)}, {`);
  lines.push(`  title: { ru: ${jsString(titleRu)}, en: ${jsString(zoneName)} },`);
  lines.push(`  cells: {`);
  lines.push(`    off_btn: { type: "pushbutton", title: { ru: "Выключить всё", en: "Turn Off All" } }`);
  lines.push(`  }`);
  lines.push(`});\n`);

  lines.push(`function ${zoneName}_turnOffAll() {`);
  outputs.forEach(o => {
    const val = o.kind === 'dimmer_0' ? '0' : 'false';
    lines.push(`  dev[${jsString(o.topic.trim())}] = ${val};`);
  });
  lines.push(`}\n`);

  const triggers = [jsString(`${zoneName}_ui/off_btn`)];
  if (trigger) triggers.push(jsString(trigger));

  lines.push(`defineRule(${jsString(`${zoneName}_rule`)}, {`);
  lines.push(`  whenChanged: [${triggers.join(', ')}],`);
  lines.push(`  then: function () {`);
  if (delayMs > 0) {
    lines.push(`    setTimeout(${zoneName}_turnOffAll, ${delayMs});`);
  } else {
    lines.push(`    ${zoneName}_turnOffAll();`);
  }
  lines.push(`  }`);
  lines.push(`});\n`);

  return { filename: `${zoneName}.js`, code: lines.join('\n') };
}

function generateWd14CountersRule(wd14) {
  const inputs = (wd14.inputs || [])
    .map(i => ({ topic: resolveTopic(i.topic, i.topic_select), comment: i.comment }))
    .filter(i => i.topic);

  if (inputs.length === 0) return null;

  const doubleMs = Number(wd14.double_press_ms) || 300;
  const longMs = Number(wd14.long_press_ms) || 800;

  const lines = [];
  lines.push(`// Сгенерировано автоматически в btn2wb-rules (Виртуальные счётчики нажатий для WD-14)`);
  lines.push(`var wd14_doubleMs = ${doubleMs};`);
  lines.push(`var wd14_longMs = ${longMs};\n`);

  inputs.forEach(inp => {
    const uid = sanitizeName(inp.topic);
    const topicName = inp.topic.replace(/^wb-gpio\//i, '');
    const title = inp.comment && inp.comment.trim()
      ? inp.comment.trim()
      : `Дискретный вход ${topicName}`;

    lines.push(`defineVirtualDevice(${jsString(`wd14_${uid}`)}, {`);
    lines.push(`  title: { ru: ${jsString(`WD-14: ${title}`)}, en: ${jsString(`WD-14: ${uid}`)} },`);
    lines.push(`  cells: {`);
    lines.push(`    "Input": { title: { ru: "Вход", en: "Input" }, type: "switch", value: false, readonly: true, order: 1 },`);
    lines.push(`    "Input Single Press Counter": { title: { ru: "Счётчик одиночных нажатий", en: "Single Press Counter" }, type: "value", value: 0, readonly: true, order: 2 },`);
    lines.push(`    "Input Double Press Counter": { title: { ru: "Счётчик двойных нажатий", en: "Double Press Counter" }, type: "value", value: 0, readonly: true, order: 3 },`);
    lines.push(`    "Input Long Press Counter": { title: { ru: "Счётчик долгих нажатий", en: "Long Press Counter" }, type: "value", value: 0, readonly: true, order: 4 }`);
    lines.push(`  }`);
    lines.push(`});\n`);

    lines.push(`(function () {`);
    lines.push(`  var clickCount = 0;`);
    lines.push(`  var clickTimer = null;`);
    lines.push(`  var longTimer = null;`);
    lines.push(`  var isLong = false;`);
    lines.push(`  var isPressed = false;\n`);

    lines.push(`  defineRule(${jsString(`wd14_rule_${uid}`)}, {`);
    lines.push(`    whenChanged: ${jsString(inp.topic)},`);
    lines.push(`    then: function (newValue) {`);
    lines.push(`      var normalized = String(newValue).toLowerCase();`);
    lines.push(`      var pressed = newValue === true || newValue === 1 || normalized === "1" || normalized === "true" || normalized === "on";`);
    lines.push(`      dev["wd14_${uid}/Input"] = pressed;`);
    lines.push(`      if (pressed) {`);
    lines.push(`        if (isPressed) return;`);
    lines.push(`        isPressed = true;`);
    lines.push(`        isLong = false;`);
    lines.push(`        if (clickCount > 0 && clickTimer) { clearTimeout(clickTimer); clickTimer = null; }`);
    lines.push(`        if (longTimer) clearTimeout(longTimer);`);
    lines.push(`        longTimer = setTimeout(function () {`);
    lines.push(`          longTimer = null;`);
    lines.push(`          if (!isPressed) return;`);
    lines.push(`          isLong = true;`);
    lines.push(`          if (clickCount > 0) {`);
    lines.push(`            dev["wd14_${uid}/Input Single Press Counter"] = (dev["wd14_${uid}/Input Single Press Counter"] || 0) + 1;`);
    lines.push(`          }`);
    lines.push(`          clickCount = 0;`);
    lines.push(`          if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }`);
    lines.push(`          dev["wd14_${uid}/Input Long Press Counter"] = (dev["wd14_${uid}/Input Long Press Counter"] || 0) + 1;`);
    lines.push(`        }, wd14_longMs);`);
    lines.push(`      } else {`);
    lines.push(`        if (!isPressed) return;`);
    lines.push(`        isPressed = false;`);
    lines.push(`        if (longTimer) { clearTimeout(longTimer); longTimer = null; }`);
    lines.push(`        if (isLong) { isLong = false; return; }`);
    lines.push(`        clickCount++;`);
    lines.push(`        if (clickCount >= 2) {`);
    lines.push(`          if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }`);
    lines.push(`          dev["wd14_${uid}/Input Double Press Counter"] = (dev["wd14_${uid}/Input Double Press Counter"] || 0) + 1;`);
    lines.push(`          clickCount = 0;`);
    lines.push(`          return;`);
    lines.push(`        }`);
    lines.push(`        if (clickTimer) clearTimeout(clickTimer);`);
    lines.push(`        clickTimer = setTimeout(function () {`);
    lines.push(`          clickTimer = null;`);
    lines.push(`          if (clickCount === 1) {`);
    lines.push(`            dev["wd14_${uid}/Input Single Press Counter"] = (dev["wd14_${uid}/Input Single Press Counter"] || 0) + 1;`);
    lines.push(`          } else if (clickCount >= 2) {`);
    lines.push(`            dev["wd14_${uid}/Input Double Press Counter"] = (dev["wd14_${uid}/Input Double Press Counter"] || 0) + 1;`);
    lines.push(`          }`);
    lines.push(`          clickCount = 0;`);
    lines.push(`          clickTimer = null;`);
    lines.push(`        }, wd14_doubleMs);`);
    lines.push(`      }`);
    lines.push(`    }`);
    lines.push(`  });`);
    lines.push(`})();\n`);
  });

  const filename = wd14.custom_filename && wd14.custom_filename.trim()
    ? sanitizeName(wd14.custom_filename)
    : 'btn2wb_wd14_counters';
  return { filename: filename + '.js', code: lines.join('\n') };
}

function writeRuleFile(fileObj) {
  if (!fileObj || path.basename(fileObj.filename) !== fileObj.filename) return false;
  let temporaryPath = '';
  try {
    if (!fs.existsSync(RULES_DIR)) fs.mkdirSync(RULES_DIR, { recursive: true });
    const fullPath = path.join(RULES_DIR, fileObj.filename);
    temporaryPath = `${fullPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryPath, fileObj.code, 'utf8');
    fs.renameSync(temporaryPath, fullPath);
    console.log(`[RULES] Успешно записан файл: ${fullPath}`);
    return true;
  } catch (e) {
    if (temporaryPath && fs.existsSync(temporaryPath)) {
      try { fs.unlinkSync(temporaryPath); } catch (_) {}
    }
    console.error(`[RULES] Ошибка записи ${fileObj.filename}:`, e.message);
    return false;
  }
}

function writeRuleAction(fileObj) {
  if (!fileObj) {
    console.error('[RULES] Правило не создано: заполните вход и добавьте хотя бы один выход');
    return { status: 'Не записано: заполните вход и добавьте хотя бы один выход.', code: '' };
  }
  const written = writeRuleFile(fileObj);
  return {
    status: written
      ? `Записано в /etc/wb-rules/${fileObj.filename}`
      : `Ошибка записи /etc/wb-rules/${fileObj.filename}`,
    code: fileObj.code
  };
}

function collectGeneratedRules(cfg) {
  const rules = [];
  if (cfg.relay) {
    const rule = generateRelayRule(cfg.relay);
    if (rule) rules.push(rule);
  }
  if (cfg.dimmer) {
    const rule = generateDimmerRule(cfg.dimmer);
    if (rule) rules.push(rule);
  }
  if (cfg.dali3) {
    const rule = generateDali3Rule(cfg.dali3);
    if (rule) rules.push(rule);
  }
  if (cfg.motion) {
    const rule = generateMotionRule(cfg.motion);
    if (rule) rules.push(rule);
  }
  if (cfg.custom) {
    const rule = generateCustomRule(cfg.custom);
    if (rule) rules.push(rule);
  }
  if (cfg.master) {
    if (cfg.master.mode === 'global') {
      const rule = generateMasterRule(cfg.master.global_master, true, 0);
      if (rule) rules.push(rule);
    } else if (cfg.master.mode === 'local') {
      const rule = generateMasterRule((cfg.master.local_masters || [])[0], false, 0);
      if (rule) rules.push(rule);
    } else if (cfg.master.global_master || Array.isArray(cfg.master.local_masters)) {
      // Read older saved configurations until they are converted by the new interface.
      if (cfg.master.global_master) {
        const rule = generateMasterRule(cfg.master.global_master, true, 0);
        if (rule) rules.push(rule);
      }
      (cfg.master.local_masters || []).forEach((master, index) => {
        const rule = generateMasterRule(master, false, index);
        if (rule) rules.push(rule);
      });
    }
  }
  if (cfg.wd14) {
    const rule = generateWd14CountersRule(cfg.wd14);
    if (rule) rules.push(rule);
  }
  return rules;
}

function updateRulePreview(cfg) {
  if (!cfg.preview) cfg.preview = {};
  const rules = collectGeneratedRules(cfg);
  const code = rules.map(rule => `// Файл: ${rule.filename}\n${rule.code}`).join('\n\n');
  const nextCode = code || 'Заполните вход и добавьте хотя бы один выход — здесь появится код правила.';
  const changed = cfg.preview.code !== nextCode;
  cfg.preview.code = nextCode;
  return changed;
}

function processConfigActions() {
  const cfg = loadConfig();
  if (!cfg) return;
  let modified = false;
  const actionResults = [];

  if (cfg.relay) {
    if (cfg.relay.save_rule || cfg.relay.save_and_clear) {
      actionResults.push(writeRuleAction(generateRelayRule(cfg.relay)));
      cfg.relay.save_rule = false;
      if (cfg.relay.save_and_clear) {
        cfg.relay.save_and_clear = false;
        cfg.relay.custom_filename = '';
        cfg.relay.input_topic = '';
        cfg.relay.targets = [];
      }
      modified = true;
    }
  }

  if (cfg.dimmer) {
    if (cfg.dimmer.save_rule || cfg.dimmer.save_and_clear) {
      actionResults.push(writeRuleAction(generateDimmerRule(cfg.dimmer)));
      cfg.dimmer.save_rule = false;
      if (cfg.dimmer.save_and_clear) {
        cfg.dimmer.save_and_clear = false;
        cfg.dimmer.custom_filename = '';
        cfg.dimmer.input_base_topic = '';
        cfg.dimmer.targets = [];
      }
      modified = true;
    }
  }

  if (cfg.master) {
    if (cfg.master.discover_outputs) {
      cfg.master.discover_outputs = false;
      const list = Array.from(discoveredOutputs.values()).sort((a, b) => a.topic.localeCompare(b.topic));
      if (cfg.master.global_master) {
        const existingMap = new Map((cfg.master.global_master.outputs || []).map(o => [o.topic, o.enabled]));
        cfg.master.global_master.outputs = list.map(item => ({
          enabled: existingMap.has(item.topic) ? existingMap.get(item.topic) : true,
          topic: item.topic,
          kind: item.kind,
          comment: item.comment
        }));
      }
      if (Array.isArray(cfg.master.local_masters)) {
        cfg.master.local_masters.forEach(lm => {
          const existingMap = new Map((lm.outputs || []).map(o => [o.topic, o.enabled]));
          lm.outputs = list.map(item => ({
            enabled: existingMap.has(item.topic) ? existingMap.get(item.topic) : false,
            topic: item.topic,
            kind: item.kind,
            comment: item.comment
          }));
        });
      }
      modified = true;
    }

    const gm = cfg.master.global_master;
    if (gm) {
      if (gm.select_all) {
        gm.select_all = false;
        (gm.outputs || []).forEach(o => { o.enabled = true; });
        modified = true;
      }
      if (gm.deselect_all) {
        gm.deselect_all = false;
        (gm.outputs || []).forEach(o => { o.enabled = false; });
        modified = true;
      }
      if (gm.clear_only) {
        gm.clear_only = false;
        gm.outputs = [];
        modified = true;
      }
      if (gm.save_rule) {
        gm.save_rule = false;
        actionResults.push(writeRuleAction(generateMasterRule(gm, true, 0)));
        modified = true;
      }
    }

    if (Array.isArray(cfg.master.local_masters)) {
      cfg.master.local_masters.forEach((lm, idx) => {
        if (lm.select_all) {
          lm.select_all = false;
          (lm.outputs || []).forEach(o => { o.enabled = true; });
          modified = true;
        }
        if (lm.deselect_all) {
          lm.deselect_all = false;
          (lm.outputs || []).forEach(o => { o.enabled = false; });
          modified = true;
        }
        if (lm.save_rule) {
          lm.save_rule = false;
          actionResults.push(writeRuleAction(generateMasterRule(lm, false, idx)));
          modified = true;
        }
      });
    }
  }

  if (cfg.wd14 && cfg.wd14.save_rule) {
    cfg.wd14.save_rule = false;
    actionResults.push(writeRuleAction(generateWd14CountersRule(cfg.wd14)));
    modified = true;
  }
  if (cfg.dali3 && cfg.dali3.save_rule) {
    cfg.dali3.save_rule = false;
    actionResults.push(writeRuleAction(generateDali3Rule(cfg.dali3)));
    modified = true;
  }
  if (cfg.motion && cfg.motion.save_rule) {
    cfg.motion.save_rule = false;
    actionResults.push(writeRuleAction(generateMotionRule(cfg.motion)));
    modified = true;
  }
  if (cfg.custom && cfg.custom.save_rule) {
    cfg.custom.save_rule = false;
    actionResults.push(writeRuleAction(generateCustomRule(cfg.custom)));
    modified = true;
  }

  modified = updateRulePreview(cfg) || modified;
  if (actionResults.length) {
    cfg.preview.status = actionResults.map(result => result.status).join('\n');
    const savedCode = actionResults.map(result => result.code).filter(Boolean).join('\n\n');
    if (savedCode) cfg.preview.code = savedCode;
    modified = true;
  }

  if (modified) {
    saveConfig(cfg);
  }
}

const BUILDER_TABS = new Set(['relay', 'dimmer', 'master', 'wd14', 'dali3', 'motion', 'custom']);

function getRuleFiles(tab, data) {
  if (tab === 'relay') {
    const rule = generateRelayRule(data);
    return rule ? [rule] : [];
  }
  if (tab === 'dimmer') {
    const rule = generateDimmerRule(data);
    return rule ? [rule] : [];
  }
  if (tab === 'dali3') {
    const rule = generateDali3Rule(data);
    return rule ? [rule] : [];
  }
  if (tab === 'motion') {
    const rule = generateMotionRule(data);
    return rule ? [rule] : [];
  }
  if (tab === 'custom') {
    const rule = generateCustomRule(data);
    return rule ? [rule] : [];
  }
  if (tab === 'wd14') {
    const rule = generateWd14CountersRule(data);
    return rule ? [rule] : [];
  }
  if (tab === 'master') {
    const rules = [];
    if (data.mode === 'local') {
      const localRule = generateMasterRule((data.local_masters || [])[0], false, 0);
      if (localRule) rules.push(localRule);
    } else {
      const globalRule = generateMasterRule(data.global_master, true, 0);
      if (globalRule) rules.push(globalRule);
    }
    return rules;
  }
  return [];
}

function validateBuilderTopics(tab, data) {
  const topics = [];
  const addTopic = value => {
    if (typeof value === 'string' && value.trim()) topics.push(value.trim());
  };
  if (tab === 'relay') {
    addTopic(data.input_topic);
    (data.targets || []).forEach(target => addTopic(target.topic));
  } else if (tab === 'dimmer') {
    addTopic(data.input_base_topic);
    (data.targets || []).forEach(target => addTopic(target.topic));
  } else if (tab === 'wd14') {
    (data.inputs || []).forEach(input => addTopic(input.topic));
  } else if (tab === 'dali3') {
    (data.mappings || []).forEach(mapping => {
      addTopic(mapping.input_topic);
      if (mapping.group_topic) {
        const groupTopic = String(mapping.group_topic).trim();
        if (!/^[^/+#]+(?:\/[^/+#]+)?$/.test(groupTopic)) topics.push(groupTopic);
      }
    });
  } else if (tab === 'motion') {
    addTopic(data.presence_topic);
    addTopic(data.switch_topic);
    addTopic(data.illuminance_topic);
  } else if (tab === 'master') {
    const masters = data.mode === 'local'
      ? [(data.local_masters || [])[0]].filter(Boolean)
      : [data.global_master].filter(Boolean);
    masters.forEach(master => {
      addTopic(master.trigger_topic);
      (master.outputs || []).forEach(output => addTopic(output.topic));
    });
  }
  const invalid = topics.find(topic => !/^[^/+#]+\/[^/+#]+$/.test(topic));
  return invalid
    ? `Топик «${invalid}» должен быть в формате устройство/контрол; символы + и # нельзя использовать.`
    : '';
}

function getDefaultBuilder(tab) {
  const defaults = {
    relay: {
      save_rule: false,
      save_and_clear: false,
      custom_filename: '',
      input_topic: '',
      event_type: 'single_counter',
      action: 'toggle',
      pulse_ms: 500,
      delay_ms: 0,
      targets: []
    },
    dimmer: {
      save_rule: false,
      save_and_clear: false,
      custom_filename: '',
      input_base_topic: '',
      toggle_event: 'single',
      dim_event: 'long',
      dimmer_type: 'wb_led',
      step_percent: 2,
      tick_ms: 50,
      targets: []
    },
    dali3: {
      save_rule: false,
      custom_filename: '',
      step: 3,
      tick_ms: 100,
      mappings: []
    },
    motion: {
      save_rule: false,
      custom_filename: '',
      presence_topic: '',
      switch_topic: '',
      illuminance_topic: '',
      illuminance_threshold: 100,
      brightness: 100,
      timeout_ms: 5000
    },
    custom: {
      save_rule: false,
      custom_filename: '',
      code: ''
    },
    master: {
      mode: 'global',
      global_master: {
        save_rule: false,
        clear_only: false,
        select_all: false,
        deselect_all: false,
        custom_filename: '',
        trigger_topic: '',
        delay_sec: 0,
        outputs: []
      },
      local_masters: [{
        name: '',
        save_rule: false,
        select_all: false,
        deselect_all: false,
        custom_filename: '',
        trigger_topic: '',
        outputs: []
      }]
    },
    wd14: {
      save_rule: false,
      custom_filename: '',
      double_press_ms: 300,
      long_press_ms: 800,
      inputs: []
    }
  };
  if (!Object.prototype.hasOwnProperty.call(defaults, tab)) return null;
  return defaults[tab];
}

function clearActionFlags(tab, data) {
  const result = JSON.parse(JSON.stringify(data || {}));
  if (tab === 'relay' || tab === 'dimmer') {
    result.save_rule = false;
    result.save_and_clear = false;
  } else if (tab === 'wd14' || tab === 'dali3' || tab === 'motion' || tab === 'custom') {
    result.save_rule = false;
  } else if (tab === 'master') {
    result.discover_outputs = false;
    if (result.global_master) {
      result.global_master.save_rule = false;
      result.global_master.clear_only = false;
      result.global_master.select_all = false;
      result.global_master.deselect_all = false;
    }
    (result.local_masters || []).forEach(master => {
      master.save_rule = false;
      master.select_all = false;
      master.deselect_all = false;
    });
  }
  return result;
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      body += chunk;
      if (body.length > 1024 * 1024) {
        tooLarge = true;
        body = '';
      }
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error('Размер запроса превышает 1 МБ'));
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (e) {
        reject(new Error('Некорректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

function getMonitorState() {
  return {
    active_inputs: Array.from(inputStates)
      .filter(([, value]) => value)
      .map(([topic]) => ({ topic, value: true })),
    history: inputHistory.slice(0, 10)
  };
}

function readSpruthubConfigForUi() {
  if (!fs.existsSync(SPRUTHUB_CONFIG_PATH) || !fs.existsSync('/usr/lib/spruthub2wb/index.js')) {
    return {
      available: false,
      message: 'Служба spruthub2wb не установлена. Установите её, чтобы управлять устройствами Sprut.hub из этого раздела.'
    };
  }
  const config = JSON.parse(fs.readFileSync(SPRUTHUB_CONFIG_PATH, 'utf8'));
  const devices = Array.isArray(config.devices) ? config.devices : [];
  return {
    available: true,
    status: `В списке ${devices.length} устройств, включено: ${devices.filter(device => device.enabled).length}.`,
    config: {
      base_topic: typeof config.base_topic === 'string' ? config.base_topic : '',
      auto_discover: config.auto_discover !== false,
      devices: devices
        .map(device => ({
          id: String(device.id == null ? '' : device.id),
          sprut_name: String(device.sprut_name || ''),
          custom_name: String(device.custom_name || ''),
          enabled: Boolean(device.enabled)
        }))
        .sort((a, b) => Number(a.id) - Number(b.id))
    }
  };
}

function updateSpruthubConfigFromUi(body) {
  if (!fs.existsSync(SPRUTHUB_CONFIG_PATH) || !fs.existsSync('/usr/lib/spruthub2wb/index.js')) {
    return { error: 'Служба spruthub2wb не установлена.', status: 404 };
  }
  if (typeof body.base_topic !== 'string' || !/^[A-Za-z0-9._-]{0,128}$/.test(body.base_topic.trim())) {
    return { error: 'Базовый MQTT-топик должен содержать только буквы, цифры, точку, дефис или подчёркивание.', status: 400 };
  }
  if (typeof body.auto_discover !== 'boolean' || !Array.isArray(body.devices) || body.devices.length > 2000) {
    return { error: 'Проверьте параметры интеграции и список устройств.', status: 400 };
  }

  const current = JSON.parse(fs.readFileSync(SPRUTHUB_CONFIG_PATH, 'utf8'));
  const updates = new Map();
  for (const device of body.devices) {
    if (!device || !/^\d+$/.test(String(device.id || '')) || typeof device.enabled !== 'boolean') {
      return { error: 'В списке устройств обнаружена некорректная запись.', status: 400 };
    }
    const customName = String(device.custom_name || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (customName.length > 100) return { error: 'Имя устройства не должно быть длиннее 100 символов.', status: 400 };
    updates.set(String(device.id), { enabled: device.enabled, custom_name: customName });
  }

  current.base_topic = body.base_topic.trim();
  current.auto_discover = body.auto_discover;
  current.devices = (Array.isArray(current.devices) ? current.devices : []).map(device => {
    const update = updates.get(String(device.id));
    return update ? Object.assign({}, device, update) : device;
  });

  const temporaryPath = `${SPRUTHUB_CONFIG_PATH}.${process.pid}.tmp`;
  try {
    const mode = fs.statSync(SPRUTHUB_CONFIG_PATH).mode & 0o777;
    fs.writeFileSync(temporaryPath, JSON.stringify(current, null, 2), { encoding: 'utf8', mode });
    fs.renameSync(temporaryPath, SPRUTHUB_CONFIG_PATH);
  } catch (error) {
    try { fs.unlinkSync(temporaryPath); } catch (_) {}
    console.error('[SPRUThub] Ошибка записи настроек:', error.message);
    return { error: 'Не удалось сохранить настройки Sprut.hub.', status: 500 };
  }

  const result = readSpruthubConfigForUi();
  result.status = `Сохранено. Служба применит настройки автоматически. Включено устройств: ${current.devices.filter(device => device.enabled).length}.`;
  return result;
}

function findLegacyBackupRuleFiles() {
  if (!fs.existsSync(RULES_DIR)) return [];
  const legacyRuleNames = [
    'backup_telegram_node_red_manual', 'backup_telegram_node_red_schedule',
    'backup_telegram_wirenboard_manual', 'backup_telegram_wirenboard_schedule',
    'backup_telegram_spruthub_manual', 'backup_telegram_spruthub_schedule'
  ];
  return fs.readdirSync(RULES_DIR)
    .filter(filename => filename.endsWith('.js'))
    .filter(filename => {
      try {
        const fullPath = path.join(RULES_DIR, filename);
        if (fs.statSync(fullPath).size > 1024 * 1024) return false;
        const code = fs.readFileSync(fullPath, 'utf8');
        return legacyRuleNames.some(ruleName => code.includes(ruleName));
      } catch (_) {
        return false;
      }
    });
}

async function handleUiRequest(req, res) {
  const url = new URL(req.url, `http://${UI_HOST}:${UI_PORT}`);
  if (url.pathname.startsWith('/api/')) {
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const cfg = loadConfig();
      if (!cfg) return sendJson(res, 500, { error: 'Не удалось прочитать конфигурацию конструктора.' });
      return sendJson(res, 200, {
        version: APP_VERSION,
        config: cfg,
        inputs: Array.from(discoveredTopics.values()).filter(item => item.kind === 'input').sort((a, b) => a.topic.localeCompare(b.topic)),
        discrete_inputs: Array.from(discoveredTopics.values()).filter(item => item.topic.startsWith('wb-gpio/') && isDiscreteInputTopic('wb-gpio', item.topic.slice('wb-gpio/'.length))).sort((a, b) => a.topic.localeCompare(b.topic)),
        outputs: Array.from(discoveredOutputs.values()).sort((a, b) => a.topic.localeCompare(b.topic)),
        monitor: getMonitorState()
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/monitor') {
      return sendJson(res, 200, getMonitorState());
    }

    if (req.method === 'GET' && url.pathname === '/api/spruthub') {
      try {
        return sendJson(res, 200, readSpruthubConfigForUi());
      } catch (error) {
        console.error('[SPRUThub] Ошибка чтения настроек:', error.message);
        return sendJson(res, 500, { error: 'Не удалось прочитать настройки Sprut.hub.' });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/spruthub') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { error: 'Некорректные настройки Sprut.hub.' });
      }
      const result = updateSpruthubConfigFromUi(body);
      if (result.error) return sendJson(res, result.status || 500, { error: result.error });
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET' && url.pathname === '/api/backups') {
      return sendJson(res, 200, {
        config: backupManager.getPublicConfig(),
        legacy_rule_files: findLegacyBackupRuleFiles()
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/backups/status') {
      return sendJson(res, 200, backupManager.getStatuses());
    }

    if (req.method === 'GET' && url.pathname === '/api/backups/download') {
      const id = url.searchParams.get('id');
      if (!backupManager.backupIds.includes(id)) {
        return sendJson(res, 400, { error: 'Выберите один из доступных архивов.' });
      }

      let archive;
      let clientDisconnected = false;
      let cleaned = false;
      const cleanup = () => {
        if (!archive || !archive.cleanup || cleaned) return;
        cleaned = true;
        fs.promises.unlink(archive.path).catch(() => {});
      };
      res.once('close', () => {
        if (archive) cleanup();
        else clientDisconnected = true;
      });
      try {
        archive = await backupManager.createArchive(id, { forDownload: true });
      } catch (error) {
        console.error(`[BACKUP] Не удалось подготовить архив для скачивания (${id}): ${error.message}`);
        if (res.destroyed) return;
        return sendJson(res, 500, { error: error.message || 'Не удалось подготовить архив.' });
      }
      if (clientDisconnected || res.destroyed) {
        cleanup();
        return;
      }
      const stream = fs.createReadStream(archive.path);
      stream.on('error', error => {
        cleanup();
        console.error(`[BACKUP] Не удалось передать архив для скачивания (${id}): ${error.message}`);
        if (!res.headersSent) sendJson(res, 500, { error: 'Не удалось передать архив для скачивания.' });
        else res.destroy(error);
      });

      res.once('finish', cleanup);
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': archive.size,
        'Content-Disposition': `attachment; filename="${archive.name}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      stream.pipe(res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/backups/config') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { error: 'Некорректные настройки резервного копирования.' });
      }
      const result = backupManager.saveConfigFromUi(body);
      if (result.error) return sendJson(res, result.status || 400, { error: result.error });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/backups/run') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      const result = backupManager.startBackup(body && body.id);
      if (result.error) return sendJson(res, result.status || 400, { error: result.error });
      return sendJson(res, 202, result);
    }

    if (req.method === 'GET' && url.pathname === '/api/native-logic') {
      return sendJson(res, 200, {
        config: loadNativeLogicConfig(),
        plan_ready: Boolean(loadNativePending())
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/native-logic') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }

      const cfg = loadNativeLogicConfig();
      const action = body.action;
      if (!['selection', 'refresh', 'prepare', 'apply', 'cancel'].includes(action)) {
        return sendJson(res, 400, { error: 'Неизвестное действие штатной логики.' });
      }

      if (action === 'selection') {
        if (loadNativePending()) {
          return sendJson(res, 409, { error: 'Сначала отмените подготовленный план, затем меняйте список модулей.' });
        }
        const selectedKeys = new Set(Array.isArray(body.selected_keys) ? body.selected_keys.map(String) : []);
        const knownKeys = new Set((cfg.devices || []).map(device => device.device_key));
        const unknownKey = Array.from(selectedKeys).find(key => !knownKeys.has(key));
        if (unknownKey) return sendJson(res, 400, { error: 'Список модулей устарел. Обновите устройства и выберите их заново.' });
        cfg.devices = (cfg.devices || []).map(device => Object.assign({}, device, {
          selected: selectedKeys.has(device.device_key)
        }));
        cfg.status = selectedKeys.size
          ? `Выбрано модулей WB-MR6C: ${selectedKeys.size}. Подготовьте план перед записью.`
          : 'Модули не выбраны. Физические настройки не менялись.';
        if (!saveNativeLogicConfig(cfg)) return sendJson(res, 500, { error: 'Не удалось сохранить выбор модулей.' });
      } else {
        if (action === 'refresh') cfg.inventory_refresh = true;
        if (action === 'prepare') cfg.prepare_plan = true;
        if (action === 'cancel') cfg.cancel_plan = true;
        if (action === 'apply') {
          cfg.confirm_existing_logic = body.confirm_existing_logic === true;
          cfg.confirm_mapping = body.confirm_mapping === true;
          cfg.confirm_button_inputs = body.confirm_button_inputs === true;
          cfg.apply_plan = true;
        }
        if (!saveNativeLogicConfig(cfg)) return sendJson(res, 500, { error: 'Не удалось сохранить запрос настройки.' });
        processNativeLogicActions();
      }

      const updatedConfig = loadNativeLogicConfig();
      return sendJson(res, 200, {
        config: updatedConfig,
        plan_ready: Boolean(loadNativePending())
      });
    }

    if (req.method === 'POST' && (url.pathname === '/api/preview' || url.pathname === '/api/save' || url.pathname === '/api/clear')) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
      const tab = body.tab;
      if (!BUILDER_TABS.has(tab)) {
        return sendJson(res, 400, { error: 'Неизвестный конструктор.' });
      }

      const cfg = loadConfig();
      if (!cfg) return sendJson(res, 500, { error: 'Не удалось прочитать конфигурацию конструктора.' });
      if (!cfg.preview) cfg.preview = {};

      if (url.pathname === '/api/preview') {
        const data = clearActionFlags(tab, body.data || {});
        const validationError = validateBuilderTopics(tab, data);
        if (validationError) return sendJson(res, 200, { files: [], code: '', error: validationError });
        const files = getRuleFiles(tab, data);
        return sendJson(res, 200, {
          files,
          code: files.map(file => `// Файл: ${file.filename}\n${file.code}`).join('\n\n')
        });
      }

      if (url.pathname === '/api/clear') {
        cfg[tab] = getDefaultBuilder(tab);
        cfg.preview.status = 'Конструктор очищен. Сохранённые файлы правил не удалены.';
        cfg.preview.code = '';
        if (!saveConfig(cfg)) return sendJson(res, 500, { error: 'Не удалось сохранить конфигурацию.' });
        return sendJson(res, 200, { ok: true, config: cfg, status: cfg.preview.status });
      }

      const data = clearActionFlags(tab, body.data || {});
      const files = getRuleFiles(tab, data);
      cfg[tab] = data;
      cfg.preview.code = files.map(file => `// Файл: ${file.filename}\n${file.code}`).join('\n\n');
      const validationError = validateBuilderTopics(tab, data);
      if (validationError) {
        cfg.preview.code = '';
        cfg.preview.status = validationError;
        if (!saveConfig(cfg)) return sendJson(res, 500, { error: 'Не удалось сохранить конфигурацию.' });
        return sendJson(res, 422, { error: validationError, config: cfg, code: cfg.preview.code });
      }
      if (!files.length) {
        cfg.preview.status = 'Не записано: заполните обязательные поля конструктора.';
        if (!saveConfig(cfg)) return sendJson(res, 500, { error: 'Не удалось сохранить конфигурацию.' });
        return sendJson(res, 422, { error: cfg.preview.status, config: cfg, code: cfg.preview.code });
      }

      if (!saveConfig(cfg)) return sendJson(res, 500, { error: 'Не удалось сохранить конфигурацию.' });
      const results = files.map(file => ({
        filename: file.filename,
        ok: writeRuleFile(file)
      }));
      const failed = results.filter(result => !result.ok);
      cfg.preview.status = failed.length
        ? `Ошибка записи: ${failed.map(result => result.filename).join(', ')}`
        : `Записано в /etc/wb-rules: ${results.map(result => result.filename).join(', ')}`;
      saveConfig(cfg);
      if (failed.length) return sendJson(res, 500, { error: cfg.preview.status, results, config: cfg, code: cfg.preview.code });
      return sendJson(res, 200, { ok: true, results, config: cfg, status: cfg.preview.status, code: cfg.preview.code });
    }

    return sendJson(res, 404, { error: 'API-адрес не найден.' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }
  const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (!['index.html', 'app.js', 'styles.css', 'theme.js'].includes(asset)) {
    res.writeHead(404);
    return res.end('Not found');
  }
  const assetPath = path.join(UI_DIR, asset);
  try {
    const content = fs.readFileSync(assetPath);
    const types = { 'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'styles.css': 'text/css; charset=utf-8', 'theme.js': 'text/javascript; charset=utf-8' };
    res.writeHead(200, {
      'Content-Type': types[asset],
      'Content-Length': content.length,
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin'
    });
    if (req.method === 'HEAD') return res.end();
    return res.end(content);
  } catch (e) {
    console.error('[UI] Ошибка чтения файла интерфейса:', e.message);
    res.writeHead(500);
    return res.end('UI asset unavailable');
  }
}

const uiServer = http.createServer((req, res) => {
  handleUiRequest(req, res).catch(e => {
    console.error('[UI] Ошибка запроса:', e.message);
    if (!res.headersSent) sendJson(res, 500, { error: 'Внутренняя ошибка сервера.' });
    else res.destroy();
  });
});

uiServer.on('error', e => console.error('[UI] Не удалось запустить web-интерфейс:', e.message));
uiServer.listen(UI_PORT, UI_HOST, () => console.log(`[UI] Конструктор доступен HomeUI через защищённый gate на порту ${UI_PORT}`));

client.on('connect', () => {
  console.log('[MQTT] Подключено к локальному брокеру Wiren Board');
  initMonitorVirtualDevice();
  client.subscribe('/devices/+/meta');
  client.subscribe('/devices/+/controls/+/meta');
  client.subscribe('/devices/+/controls/+');
});

client.on('message', (topic, payloadBuffer) => {
  const payload = payloadBuffer.toString();

  const devMetaMatch = topic.match(/^\/devices\/([^/]+)\/meta$/);
  if (devMetaMatch) {
    try {
      const meta = JSON.parse(payload);
      const title = (meta.title && (meta.title.ru || meta.title.en)) || devMetaMatch[1];
      deviceTitles.set(devMetaMatch[1], title);
      refreshDiscoveredOutputComments();
    } catch (e) {}
    return;
  }

  const ctrlMetaMatch = topic.match(/^\/devices\/([^/]+)\/controls\/([^/]+)\/meta$/);
  if (ctrlMetaMatch) {
    try {
      const meta = JSON.parse(payload);
      const title = (meta.title && (meta.title.ru || meta.title.en)) || ctrlMetaMatch[2];
      controlTitles.set(`${ctrlMetaMatch[1]}/${ctrlMetaMatch[2]}`, title);
      refreshDiscoveredOutputComments();
    } catch (e) {}
    return;
  }

  const ctrlMatch = topic.match(/^\/devices\/([^/]+)\/controls\/([^/]+)$/);
  if (!ctrlMatch) return;

  const device = ctrlMatch[1];
  const control = ctrlMatch[2];
  const shortTopic = `${device}/${control}`;

  if (device === 'system') backupManager.updateSystemValue(control, payload);

  collectDevicesFromTopic(device, control);

  if (isMonitoredInputTopic(device, control)) {
    const isPressed = payload === '1' || payload === 'true';
    const hasPreviousState = inputStates.has(shortTopic);
    const previousState = inputStates.get(shortTopic);
    inputStates.set(shortTopic, isPressed);
    if (!hasPreviousState || previousState !== isPressed) {
      if (hasPreviousState) {
        inputHistory.unshift({ topic: shortTopic, value: isPressed });
        if (inputHistory.length > 10) inputHistory.pop();
      }
      updateMonitorState();
    }
  }
});

migrateLegacyTopicFields();

// wb-mqtt-confed restarts this service after saving the form. Process submitted
// actions immediately on startup so they aren't lost before the watcher exists.
processConfigActions();

const configDirectory = path.dirname(CONFIG_PATH);
const configFilename = path.basename(CONFIG_PATH);
if (fs.existsSync(configDirectory)) {
  fs.watch(configDirectory, (eventType, filename) => {
    const changedName = filename && filename.toString();
    if (changedName && changedName !== configFilename) return;
    if (isWritingConfig) return;
    clearTimeout(configDebounce);
    configDebounce = setTimeout(processConfigActions, 250);
  });
}

try {
  fs.mkdirSync(path.dirname(NATIVE_CONFIG_PATH), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(NATIVE_CONFIG_PATH) && fs.existsSync(LEGACY_NATIVE_CONFIG_PATH)) {
    fs.copyFileSync(LEGACY_NATIVE_CONFIG_PATH, NATIVE_CONFIG_PATH);
    fs.chmodSync(NATIVE_CONFIG_PATH, 0o600);
  }
  if (fs.existsSync(LEGACY_NATIVE_CONFIG_PATH)) fs.unlinkSync(LEGACY_NATIVE_CONFIG_PATH);
} catch (e) {
  console.error('[NATIVE] Не удалось перенести старые настройки:', e.message);
}
ensureNativeLogicConfig();
processNativeLogicActions();

const nativeConfigDirectory = path.dirname(NATIVE_CONFIG_PATH);
if (fs.existsSync(nativeConfigDirectory)) {
  fs.watch(nativeConfigDirectory, (eventType, filename) => {
    if (!filename || filename.toString() !== path.basename(NATIVE_CONFIG_PATH)) return;
    if (isWritingNativeConfig) return;
    clearTimeout(nativeConfigDebounce);
    nativeConfigDebounce = setTimeout(processNativeLogicActions, 250);
  });
}

console.log(`[SERVICE] Сервис btn2wb-rules v${require('./package.json').version} запущен`);
