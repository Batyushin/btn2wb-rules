const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec, execFileSync } = require('child_process');
const mqtt = require('mqtt');

const CONFIG_PATH = '/etc/btn2wb-rules.conf';
const SCHEMA_PATH = '/usr/share/wb-mqtt-confed/schemas/btn2wb-rules.schema.json';
const NATIVE_CONFIG_PATH = '/etc/btn2wb-native-logic.conf';
const SERIAL_CONFIG_PATH = '/etc/wb-mqtt-serial.conf';
const NATIVE_PENDING_PATH = '/var/lib/btn2wb-rules/native-logic-pending.json';
const NATIVE_BACKUP_DIR = '/var/backups/btn2wb-rules';
const NATIVE_CONFIRMATION_PHRASE = 'ЗАПИСАТЬ ШТАТНУЮ ЛОГИКУ';
const RULES_DIR = '/etc/wb-rules';
const MQTT_URL = 'mqtt://localhost:1883';

let isWritingConfig = false;
let isWritingNativeConfig = false;
let configDebounce = null;
let nativeConfigDebounce = null;
let monitorDebounce = null;
let schemaSyncTimer = null;
let lastSchemaHash = '';

const activeInputs = new Set();
const pressHistory = [];
const discoveredInputs = new Map();  // topic -> { topic, label }
const discoveredOutputs = new Map(); // topic -> { topic, kind, comment, label }
const discoveredDimmers = new Map(); // topic -> { topic, label }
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
  } catch (e) {
    console.error('[CONFIG] Ошибка записи конфига:', e.message);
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
    confirmation_phrase: '',
    apply_plan: false,
    cancel_plan: false,
    last_backup: ''
  };
}

function loadNativeLogicConfig() {
  try {
    if (fs.existsSync(NATIVE_CONFIG_PATH)) {
      return Object.assign(nativeLogicDefaults(), JSON.parse(fs.readFileSync(NATIVE_CONFIG_PATH, 'utf8')));
    }
  } catch (e) {
    console.error('[NATIVE] Ошибка чтения настроек страницы:', e.message);
  }
  return nativeLogicDefaults();
}

function saveNativeLogicConfig(cfg) {
  try {
    isWritingNativeConfig = true;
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
  if (String(cfg.confirmation_phrase || '').trim() !== NATIVE_CONFIRMATION_PHRASE) {
    throw new Error(`Введите точную фразу: ${NATIVE_CONFIRMATION_PHRASE}`);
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
  cfg.confirmation_phrase = '';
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
    cfg.confirmation_phrase = '';
    cfg.plan_preview = 'План отменён. Чтобы продолжить, подготовьте новый план.';
    cfg.status = 'Подготовленный план отменён; физические модули не менялись.';
    clearNativePending();
    changed = true;
  } else if (cfg.inventory_refresh) {
    cfg.inventory_refresh = false;
    cfg.confirm_existing_logic = false;
    cfg.confirm_mapping = false;
    cfg.confirm_button_inputs = false;
    cfg.confirmation_phrase = '';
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
    cfg.confirmation_phrase = '';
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
      cfg.confirmation_phrase = '';
      cfg.status = `Запись отменена: ${e.message}`;
    }
    changed = true;
  }

  if (changed) saveNativeLogicConfig(cfg);
}

function buildItemLabel(device, control) {
  const fullTopic = `${device}/${control}`;
  const devTitle = deviceTitles.get(device) || device;
  const ctrlTitle = controlTitles.get(fullTopic) || control;
  return `${devTitle} — ${ctrlTitle} [${fullTopic}]`;
}

function refreshAllLabels() {
  for (const [topic, item] of discoveredInputs.entries()) {
    const [dev, ctrl] = topic.split('/');
    item.label = buildItemLabel(dev, ctrl);
  }
  for (const [topic, item] of discoveredOutputs.entries()) {
    const [dev, ctrl] = topic.split('/');
    const devTitle = deviceTitles.get(dev) || dev;
    const ctrlTitle = controlTitles.get(topic) || ctrl;
    item.comment = `${devTitle} — ${ctrlTitle}`;
    item.label = buildItemLabel(dev, ctrl);
  }
  for (const [topic, item] of discoveredDimmers.entries()) {
    const [dev, ctrl] = topic.split('/');
    item.label = buildItemLabel(dev, ctrl);
  }
}

function scheduleSchemaSync() {
  clearTimeout(schemaSyncTimer);
  schemaSyncTimer = setTimeout(syncSchemaDropdowns, 2500);
}

function syncSchemaDropdowns() {
  try {
    if (!fs.existsSync(SCHEMA_PATH)) return;

    refreshAllLabels();

    const inputsArr = Array.from(discoveredInputs.values()).sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    const wd14InputsArr = inputsArr.filter(i => i.topic.startsWith('wb-gpio/EXT'));
    const outputsArr = Array.from(discoveredOutputs.values()).sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    const dimmersArr = Array.from(discoveredDimmers.values()).sort((a, b) => a.label.localeCompare(b.label, 'ru'));

    const hash = JSON.stringify({
      i: inputsArr.map(x => x.topic + x.label),
      o: outputsArr.map(x => x.topic + x.label),
      d: dimmersArr.map(x => x.topic + x.label)
    });

    if (hash === lastSchemaHash) return;
    lastSchemaHash = hash;

    const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));

    const inEnums = [''].concat(inputsArr.map(x => x.topic));
    const inTitles = ['— Выберите вход из списка —'].concat(inputsArr.map(x => x.label));

    const wdEnums = [''].concat(wd14InputsArr.map(x => x.topic));
    const wdTitles = ['— Выберите вход WD-14 —'].concat(wd14InputsArr.map(x => x.label));

    const outEnums = [''].concat(outputsArr.map(x => x.topic));
    const outTitles = ['— Выберите выход —'].concat(outputsArr.map(x => x.label));

    const dimEnums = [''].concat(dimmersArr.map(x => x.topic));
    const dimTitles = ['— Выберите канал диммера —'].concat(dimmersArr.map(x => x.label));

    if (schema.properties?.relay?.properties) {
      schema.properties.relay.properties.input_select.enum = inEnums;
      schema.properties.relay.properties.input_select.options.enum_titles = inTitles;
      const tProps = schema.properties.relay.properties.targets?.items?.properties?.topic_select;
      if (tProps) {
        tProps.enum = outEnums;
        tProps.options.enum_titles = outTitles;
      }
    }

    if (schema.properties?.dimmer?.properties) {
      schema.properties.dimmer.properties.input_select.enum = inEnums;
      schema.properties.dimmer.properties.input_select.options.enum_titles = inTitles;
      const dProps = schema.properties.dimmer.properties.targets?.items?.properties?.topic_select;
      if (dProps) {
        dProps.enum = dimEnums;
        dProps.options.enum_titles = dimTitles;
      }
    }

    if (schema.properties?.master?.properties) {
      const gmTrig = schema.properties.master.properties.global_master?.properties?.trigger_select;
      if (gmTrig) {
        gmTrig.enum = inEnums;
        gmTrig.options.enum_titles = inTitles;
      }
      const lmTrig = schema.properties.master.properties.local_masters?.items?.properties?.trigger_select;
      if (lmTrig) {
        lmTrig.enum = inEnums;
        lmTrig.options.enum_titles = inTitles;
      }
    }

    if (schema.properties?.wd14?.properties?.inputs?.items?.properties?.topic_select) {
      const wProps = schema.properties.wd14.properties.inputs.items.properties.topic_select;
      wProps.enum = wdEnums;
      wProps.options.enum_titles = wdTitles;
    }

    fs.writeFileSync(SCHEMA_PATH, JSON.stringify(schema, null, 2), 'utf8');
    console.log(`[SCHEMA] Обновлены списки: входов=${inputsArr.length}, выходов=${outputsArr.length}`);
    exec('systemctl reload-or-restart wb-mqtt-confed.service', () => {});
  } catch (e) {
    console.error('[SCHEMA] Ошибка обновления схемы:', e.message);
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
    { id: 'active_inputs', title: 'Зажатые сейчас входы', order: 1 },
    { id: 'last_input', title: 'Последний сработанный вход', order: 2 },
    { id: 'history', title: 'История нажатий', order: 3 }
  ];

  controls.forEach(c => {
    pub(`/devices/${dev}/controls/${c.id}/meta`, JSON.stringify({
      type: 'text',
      readonly: true,
      order: c.order,
      title: { ru: c.title, en: c.id }
    }));
  });

  pub(`/devices/${dev}/controls/active_inputs`, 'Нет зажатых входов');
  pub(`/devices/${dev}/controls/last_input`, '');
  pub(`/devices/${dev}/controls/history`, '');
}

function updateMonitorState() {
  const activeStr = activeInputs.size > 0
    ? Array.from(activeInputs).join(' | ')
    : 'Нет зажатых входов';
  const lastStr = pressHistory.length > 0 ? pressHistory[0].topic : '';
  const histStr = pressHistory.map(h => `${h.time} — ${h.topic} (${h.state})`).join('\n');

  client.publish('/devices/btn2wb_monitor/controls/active_inputs', activeStr, { retain: true });
  client.publish('/devices/btn2wb_monitor/controls/last_input', lastStr, { retain: true });
  client.publish('/devices/btn2wb_monitor/controls/history', histStr, { retain: true });

  clearTimeout(monitorDebounce);
  monitorDebounce = setTimeout(() => {
    const cfg = loadConfig();
    if (!cfg) return;
    if (!cfg.monitor) cfg.monitor = {};
    if (
      cfg.monitor.active_inputs !== activeStr ||
      cfg.monitor.last_input !== lastStr ||
      cfg.monitor.history !== histStr
    ) {
      cfg.monitor.active_inputs = activeStr;
      cfg.monitor.last_input = lastStr;
      cfg.monitor.history = histStr;
      saveConfig(cfg);
    }
  }, 800);
}

function isMonitoredInputTopic(device, control) {
  if (device === 'btn2wb_monitor' || device.startsWith('btn2wb_')) return false;
  if (device === 'wb-gpio' && /^EXT\d+_IN\d+$/.test(control)) return true;
  if (/^Input \d+$/.test(control)) return true;
  return false;
}

function collectDevicesFromTopic(device, control) {
  if (device.startsWith('btn2wb_') || device.startsWith('sh_')) return;
  const fullTopic = `${device}/${control}`;
  const devTitle = deviceTitles.get(device) || device;
  const ctrlTitle = controlTitles.get(fullTopic) || control;
  const label = `${devTitle} — ${ctrlTitle} [${fullTopic}]`;
  let changed = false;

  if (
    (device === 'wb-gpio' && /^EXT\d+_IN\d+$/.test(control)) ||
    (/^Input \d+$/.test(control)) ||
    (device.startsWith('wd14_') && control === 'Input')
  ) {
    if (!discoveredInputs.has(fullTopic) || discoveredInputs.get(fullTopic).label !== label) {
      discoveredInputs.set(fullTopic, { topic: fullTopic, label });
      changed = true;
    }
  }

  if (/^wb-mr|^wb-mrm|^wb-mdm/.test(device) && /^K\d+$/.test(control)) {
    const comment = `${devTitle} — ${ctrlTitle}`;
    if (!discoveredOutputs.has(fullTopic) || discoveredOutputs.get(fullTopic).label !== label) {
      discoveredOutputs.set(fullTopic, { topic: fullTopic, kind: 'switch', comment, label });
      changed = true;
    }
  }

  if (/^wb-led/.test(device) && /^Channel \d+$/.test(control)) {
    const comment = `${devTitle} — ${ctrlTitle}`;
    if (!discoveredOutputs.has(fullTopic) || discoveredOutputs.get(fullTopic).label !== label) {
      discoveredOutputs.set(fullTopic, { topic: fullTopic, kind: 'switch', comment, label });
      changed = true;
    }
    if (!discoveredDimmers.has(fullTopic) || discoveredDimmers.get(fullTopic).label !== label) {
      discoveredDimmers.set(fullTopic, { topic: fullTopic, label });
      changed = true;
    }
  }

  if (/^dali_/.test(device) && /Brightness$/.test(control)) {
    const comment = `${devTitle} — ${ctrlTitle}`;
    if (!discoveredOutputs.has(fullTopic) || discoveredOutputs.get(fullTopic).label !== label) {
      discoveredOutputs.set(fullTopic, { topic: fullTopic, kind: 'dimmer_0', comment, label });
      changed = true;
    }
    if (!discoveredDimmers.has(fullTopic) || discoveredDimmers.get(fullTopic).label !== label) {
      discoveredDimmers.set(fullTopic, { topic: fullTopic, label });
      changed = true;
    }
  }

  if (changed) scheduleSchemaSync();
}

function resolveTopic(manualTopic, selectTopic) {
  if (manualTopic && manualTopic.trim()) return manualTopic.trim();
  if (selectTopic && selectTopic.trim()) return selectTopic.trim();
  return '';
}

function generateRelayRule(r) {
  const baseInput = resolveTopic(r.input_topic, r.input_select);
  const targets = (r.targets || [])
    .map(t => ({ topic: resolveTopic(t.topic, t.topic_select), comment: t.comment }))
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
    : `btn2wb_${sanitizeName(baseInput)}_${r.event_type}`;

  const lines = [];
  lines.push(`// Сгенерировано автоматически в btn2wb-rules`);
  lines.push(`// Вход: ${triggerTopic} | Действие: ${r.action}`);
  lines.push(`defineRule("${baseName}", {`);
  lines.push(`  whenChanged: "${triggerTopic}",`);
  lines.push(`  then: function (newValue, devName, cellName) {`);

  if (r.event_type === 'rising_edge') {
    lines.push(`    if (!newValue) return;`);
  }

  const execBody = [];
  targets.forEach(t => {
    const cmt = t.comment ? ` // ${t.comment}` : '';
    if (r.action === 'toggle') {
      execBody.push(`    dev["${t.topic}"] = !dev["${t.topic}"];${cmt}`);
    } else if (r.action === 'on') {
      execBody.push(`    dev["${t.topic}"] = true;${cmt}`);
    } else if (r.action === 'off') {
      execBody.push(`    dev["${t.topic}"] = false;${cmt}`);
    } else if (r.action === 'pulse') {
      const pMs = Number(r.pulse_ms) || 500;
      execBody.push(`    dev["${t.topic}"] = true;${cmt}`);
      execBody.push(`    setTimeout(function () { dev["${t.topic}"] = false; }, ${pMs});`);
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
    .map(t => ({ topic: resolveTopic(t.topic, t.topic_select), comment: t.comment }))
    .filter(t => t.topic);

  if (!baseInput || targets.length === 0) return null;

  const baseName = d.custom_filename && d.custom_filename.trim()
    ? sanitizeName(d.custom_filename)
    : `btn2wb_dim_${sanitizeName(baseInput)}`;

  const uid = sanitizeName(baseInput);
  const step = Number(d.step_percent) || 2;
  const tickMs = Number(d.tick_ms) || 50;
  const isDali = d.dimmer_type === 'dali';
  const maxVal = isDali ? 254 : 100;
  const minVal = 1;
  const stepVal = isDali ? Math.max(1, Math.round((254 * step) / 100)) : step;

  const lines = [];
  lines.push(`// Сгенерировано автоматически в btn2wb-rules (Диммер: ${d.dimmer_type})`);
  lines.push(`// Базовый вход: ${baseInput}`);

  if (d.toggle_event !== 'none') {
    const toggleSuffix = d.toggle_event === 'double' ? ' Double Press Counter' : ' Single Press Counter';
    lines.push(`defineRule("${baseName}_toggle", {`);
    lines.push(`  whenChanged: "${baseInput}${toggleSuffix}",`);
    lines.push(`  then: function () {`);
    if (isDali) {
      const firstTopic = targets[0].topic;
      lines.push(`    var targetBrightness = (dev["${firstTopic}"] > 0) ? 0 : 254;`);
      targets.forEach(t => {
        lines.push(`    dev["${t.topic}"] = targetBrightness;`);
      });
    } else {
      const firstTopic = targets[0].topic;
      lines.push(`    var targetState = !dev["${firstTopic}"];`);
      targets.forEach(t => {
        lines.push(`    dev["${t.topic}"] = targetState;`);
        lines.push(`    if (targetState && dev["${t.topic} Brightness"] < 5) { dev["${t.topic} Brightness"] = 100; }`);
      });
    }
    lines.push(`  }`);
    lines.push(`});\n`);
  }

  if (d.dim_event !== 'none') {
    const dimSuffix = d.dim_event === 'shortlong' ? ' Shortlong Press Counter' : ' Long Press Counter';
    lines.push(`var ${uid}_dimTimer = null;`);
    lines.push(`var ${uid}_dimUp = true;\n`);

    lines.push(`function ${uid}_stopDim() {`);
    lines.push(`  if (${uid}_dimTimer !== null) {`);
    lines.push(`    clearInterval(${uid}_dimTimer);`);
    lines.push(`    ${uid}_dimTimer = null;`);
    lines.push(`  }`);
    lines.push(`}\n`);

    lines.push(`defineRule("${baseName}_dim_start", {`);
    lines.push(`  whenChanged: "${baseInput}${dimSuffix}",`);
    lines.push(`  then: function () {`);
    lines.push(`    if (!dev["${baseInput}"]) return;`);
    lines.push(`    ${uid}_stopDim();`);

    if (!isDali) {
      targets.forEach(t => {
        lines.push(`    if (!dev["${t.topic}"]) { dev["${t.topic}"] = true; dev["${t.topic} Brightness"] = 1; ${uid}_dimUp = true; }`);
      });
    }

    lines.push(`    ${uid}_dimTimer = setInterval(function () {`);
    lines.push(`      if (!dev["${baseInput}"]) { ${uid}_stopDim(); return; }`);

    targets.forEach((t, idx) => {
      const brTopic = isDali ? t.topic : `${t.topic} Brightness`;
      lines.push(`      var cur_${idx} = Number(dev["${brTopic}"]) || 0;`);
      lines.push(`      var next_${idx} = ${uid}_dimUp ? (cur_${idx} + ${stepVal}) : (cur_${idx} - ${stepVal});`);
      lines.push(`      if (next_${idx} >= ${maxVal}) { next_${idx} = ${maxVal}; ${uid}_dimUp = false; ${uid}_stopDim(); }`);
      lines.push(`      if (next_${idx} <= ${minVal}) { next_${idx} = ${minVal}; ${uid}_dimUp = true; ${uid}_stopDim(); }`);
      lines.push(`      dev["${brTopic}"] = next_${idx};`);
    });

    lines.push(`    }, ${tickMs});`);
    lines.push(`  }`);
    lines.push(`});\n`);

    lines.push(`defineRule("${baseName}_dim_stop", {`);
    lines.push(`  whenChanged: "${baseInput}",`);
    lines.push(`  then: function (newValue) {`);
    lines.push(`    if (!newValue) {`);
    lines.push(`      ${uid}_stopDim();`);
    lines.push(`      ${uid}_dimUp = !${uid}_dimUp;`);
    lines.push(`    }`);
    lines.push(`  }`);
    lines.push(`});\n`);
  }

  return { filename: `${baseName}.js`, code: lines.join('\n') };
}

function generateMasterRule(masterObj, isGlobal, index) {
  const outputs = (masterObj.outputs || []).filter(o => o.enabled && o.topic && o.topic.trim());
  if (outputs.length === 0) return null;

  const zoneName = isGlobal
    ? 'btn2wb_master_global'
    : `btn2wb_master_${sanitizeName(masterObj.name || ('zone_' + (index + 1)))}`;

  const trigger = resolveTopic(masterObj.trigger_topic, masterObj.trigger_select);
  const delayMs = isGlobal ? (Number(masterObj.delay_sec) || 0) * 1000 : 0;

  const lines = [];
  lines.push(`// Сгенерировано автоматически в btn2wb-rules (${isGlobal ? 'Глобальный мастер' : 'Локальный мастер'})`);
  lines.push(`defineVirtualDevice("${zoneName}_ui", {`);
  lines.push(`  title: { ru: "${isGlobal ? 'Мастер-выключатель (Весь дом)' : 'Мастер: ' + (masterObj.name || ('Зона ' + (index + 1)))}", en: "${zoneName}" },`);
  lines.push(`  cells: {`);
  lines.push(`    off_btn: { type: "pushbutton", title: { ru: "Выключить всё", en: "Turn Off All" } }`);
  lines.push(`  }`);
  lines.push(`});\n`);

  lines.push(`function ${zoneName}_turnOffAll() {`);
  outputs.forEach(o => {
    const val = o.kind === 'dimmer_0' ? '0' : 'false';
    const cmt = o.comment ? ` // ${o.comment}` : '';
    lines.push(`  dev["${o.topic.trim()}"] = ${val};${cmt}`);
  });
  lines.push(`}\n`);

  const triggers = [`"${zoneName}_ui/off_btn"`];
  if (trigger) triggers.push(`"${trigger}"`);

  lines.push(`defineRule("${zoneName}_rule", {`);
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
    const title = inp.comment || inp.topic;

    lines.push(`defineVirtualDevice("wd14_${uid}", {`);
    lines.push(`  title: { ru: "WD-14: ${title}", en: "WD-14: ${uid}" },`);
    lines.push(`  cells: {`);
    lines.push(`    "Input": { type: "switch", value: false, readonly: true },`);
    lines.push(`    "Input Single Press Counter": { type: "value", value: 0, readonly: true },`);
    lines.push(`    "Input Double Press Counter": { type: "value", value: 0, readonly: true },`);
    lines.push(`    "Input Long Press Counter": { type: "value", value: 0, readonly: true }`);
    lines.push(`  }`);
    lines.push(`});\n`);

    lines.push(`(function () {`);
    lines.push(`  var clickCount = 0;`);
    lines.push(`  var clickTimer = null;`);
    lines.push(`  var longTimer = null;`);
    lines.push(`  var isLong = false;\n`);

    lines.push(`  defineRule("wd14_rule_${uid}", {`);
    lines.push(`    whenChanged: "${inp.topic}",`);
    lines.push(`    then: function (newValue) {`);
    lines.push(`      dev["wd14_${uid}/Input"] = !!newValue;`);
    lines.push(`      if (newValue) {`);
    lines.push(`        isLong = false;`);
    lines.push(`        longTimer = setTimeout(function () {`);
    lines.push(`          isLong = true;`);
    lines.push(`          clickCount = 0;`);
    lines.push(`          if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }`);
    lines.push(`          dev["wd14_${uid}/Input Long Press Counter"] = (dev["wd14_${uid}/Input Long Press Counter"] || 0) + 1;`);
    lines.push(`        }, wd14_longMs);`);
    lines.push(`      } else {`);
    lines.push(`        if (longTimer) { clearTimeout(longTimer); longTimer = null; }`);
    lines.push(`        if (isLong) return;`);
    lines.push(`        clickCount++;`);
    lines.push(`        if (clickTimer) clearTimeout(clickTimer);`);
    lines.push(`        clickTimer = setTimeout(function () {`);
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

  return { filename: 'btn2wb_wd14_counters.js', code: lines.join('\n') };
}

function writeRuleFile(fileObj) {
  if (!fileObj) return;
  try {
    if (!fs.existsSync(RULES_DIR)) fs.mkdirSync(RULES_DIR, { recursive: true });
    const fullPath = path.join(RULES_DIR, fileObj.filename);
    fs.writeFileSync(fullPath, fileObj.code, 'utf8');
    console.log(`[RULES] Успешно записан файл: ${fullPath}`);
  } catch (e) {
    console.error(`[RULES] Ошибка записи ${fileObj.filename}:`, e.message);
  }
}

function processConfigActions() {
  const cfg = loadConfig();
  if (!cfg) return;
  let modified = false;

  if (cfg.relay) {
    if (cfg.relay.save_rule || cfg.relay.save_and_clear) {
      writeRuleFile(generateRelayRule(cfg.relay));
      cfg.relay.save_rule = false;
      if (cfg.relay.save_and_clear) {
        cfg.relay.save_and_clear = false;
        cfg.relay.custom_filename = '';
        cfg.relay.input_select = '';
        cfg.relay.input_topic = '';
        cfg.relay.targets = [];
      }
      modified = true;
    } else if (cfg.relay.clear_only) {
      cfg.relay.clear_only = false;
      cfg.relay.custom_filename = '';
      cfg.relay.input_select = '';
      cfg.relay.input_topic = '';
      cfg.relay.targets = [];
      modified = true;
    }
  }

  if (cfg.dimmer) {
    if (cfg.dimmer.save_rule || cfg.dimmer.save_and_clear) {
      writeRuleFile(generateDimmerRule(cfg.dimmer));
      cfg.dimmer.save_rule = false;
      if (cfg.dimmer.save_and_clear) {
        cfg.dimmer.save_and_clear = false;
        cfg.dimmer.custom_filename = '';
        cfg.dimmer.input_select = '';
        cfg.dimmer.input_base_topic = '';
        cfg.dimmer.targets = [];
      }
      modified = true;
    } else if (cfg.dimmer.clear_only) {
      cfg.dimmer.clear_only = false;
      cfg.dimmer.custom_filename = '';
      cfg.dimmer.input_select = '';
      cfg.dimmer.input_base_topic = '';
      cfg.dimmer.targets = [];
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
        writeRuleFile(generateMasterRule(gm, true, 0));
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
          writeRuleFile(generateMasterRule(lm, false, idx));
          modified = true;
        }
      });
    }
  }

  if (cfg.wd14 && cfg.wd14.save_rule) {
    cfg.wd14.save_rule = false;
    writeRuleFile(generateWd14CountersRule(cfg.wd14));
    modified = true;
  }

  if (modified) {
    saveConfig(cfg);
  }
}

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
      scheduleSchemaSync();
    } catch (e) {}
    return;
  }

  const ctrlMetaMatch = topic.match(/^\/devices\/([^/]+)\/controls\/([^/]+)\/meta$/);
  if (ctrlMetaMatch) {
    try {
      const meta = JSON.parse(payload);
      const title = (meta.title && (meta.title.ru || meta.title.en)) || ctrlMetaMatch[2];
      controlTitles.set(`${ctrlMetaMatch[1]}/${ctrlMetaMatch[2]}`, title);
      scheduleSchemaSync();
    } catch (e) {}
    return;
  }

  const ctrlMatch = topic.match(/^\/devices\/([^/]+)\/controls\/([^/]+)$/);
  if (!ctrlMatch) return;

  const device = ctrlMatch[1];
  const control = ctrlMatch[2];
  const shortTopic = `${device}/${control}`;

  collectDevicesFromTopic(device, control);

  if (isMonitoredInputTopic(device, control)) {
    const isPressed = payload === '1' || payload === 'true';
    const wasPressed = activeInputs.has(shortTopic);

    if (isPressed && !wasPressed) {
      activeInputs.add(shortTopic);
      const timeStr = new Date().toLocaleTimeString('ru-RU', { hour12: false });
      pressHistory.unshift({ time: timeStr, topic: shortTopic, state: 'ЗАЖАТ' });
      if (pressHistory.length > 10) pressHistory.pop();
      updateMonitorState();
    } else if (!isPressed && wasPressed) {
      activeInputs.delete(shortTopic);
      updateMonitorState();
    }
  }
});

if (fs.existsSync(CONFIG_PATH)) {
  fs.watch(CONFIG_PATH, () => {
    if (isWritingConfig) return;
    clearTimeout(configDebounce);
    configDebounce = setTimeout(processConfigActions, 250);
  });
}

ensureNativeLogicConfig();
processNativeLogicActions();

if (fs.existsSync(path.dirname(NATIVE_CONFIG_PATH))) {
  fs.watch(path.dirname(NATIVE_CONFIG_PATH), (eventType, filename) => {
    if (!filename || filename.toString() !== path.basename(NATIVE_CONFIG_PATH)) return;
    if (isWritingNativeConfig) return;
    clearTimeout(nativeConfigDebounce);
    nativeConfigDebounce = setTimeout(processNativeLogicActions, 250);
  });
}

console.log('[SERVICE] Сервис btn2wb-rules v2.0.22 запущен');
