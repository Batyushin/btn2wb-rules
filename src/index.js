const fs = require('fs');
const path = require('path');
const http = require('http');
const mqtt = require('mqtt');

const CONFIG_PATH = '/etc/btn2wb-rules.conf';
const RULES_DIR = '/etc/wb-rules';
const MQTT_URL = 'mqtt://localhost:1883';
const UI_DIR = path.join(__dirname, 'ui');
const UI_HOST = '127.0.0.1';
const UI_PORT = 19283;
const APP_VERSION = require('./package.json').version;

let isWritingConfig = false;
let configDebounce = null;
let monitorDebounce = null;

const activeInputs = new Set();
const pressHistory = [];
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
    { id: 'active_inputs', title: 'Сейчас зажаты', order: 1 },
    { id: 'history', title: 'Последние нажатия', order: 2 }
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
  pub(`/devices/${dev}/controls/active_inputs`, 'Нет зажатых входов');
  pub(`/devices/${dev}/controls/history`, '');
}

function updateMonitorState() {
  const activeStr = activeInputs.size > 0
    ? Array.from(activeInputs).join('\n')
    : 'Нет зажатых входов';
  const histStr = pressHistory.join('\n');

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
  if (/^Input \d+$/.test(control)) return true;
  return false;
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
    kind: isMonitoredInputTopic(device, control) ? 'input' : ''
  };
  discoveredTopics.set(fullTopic, discoveredTopic);

  let kind = '';
  if (/^wb-mr|^wb-mrm|^wb-mdm/.test(device) && /^K\d+$/.test(control)) {
    kind = 'switch';
  } else if (/^wb-led/.test(device) && /^Channel \d+$/.test(control)) {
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
  targets.forEach(t => {
    const topic = jsString(t.topic);
    if (r.action === 'toggle') {
      execBody.push(`    dev[${topic}] = !dev[${topic}];`);
    } else if (r.action === 'on') {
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
    .map(t => ({ topic: resolveTopic(t.topic, t.topic_select) }))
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
  lines.push(`// Сгенерировано автоматически в btn2wb-rules (Диммер: ${safeComment(d.dimmer_type)})`);
  lines.push(`// Базовый вход: ${safeComment(baseInput)}`);

  if (d.toggle_event !== 'none') {
    const toggleSuffix = d.toggle_event === 'double' ? ' Double Press Counter' : ' Single Press Counter';
    lines.push(`defineRule(${jsString(`${baseName}_toggle`)}, {`);
    lines.push(`  whenChanged: ${jsString(`${baseInput}${toggleSuffix}`)},`);
    lines.push(`  then: function () {`);
    if (isDali) {
      const firstTopic = targets[0].topic;
      lines.push(`    var targetBrightness = (dev[${jsString(firstTopic)}] > 0) ? 0 : 254;`);
      targets.forEach(t => {
        lines.push(`    dev[${jsString(t.topic)}] = targetBrightness;`);
      });
    } else {
      const firstTopic = targets[0].topic;
      lines.push(`    var targetState = !dev[${jsString(firstTopic)}];`);
      targets.forEach(t => {
        lines.push(`    dev[${jsString(t.topic)}] = targetState;`);
        lines.push(`    if (targetState && dev[${jsString(`${t.topic} Brightness`)}] < 5) { dev[${jsString(`${t.topic} Brightness`)}] = 100; }`);
      });
    }
    lines.push(`  }`);
    lines.push(`});\n`);
  }

  if (d.dim_event !== 'none') {
    const dimSuffix = d.dim_event === 'shortlong' ? ' Shortlong Press Counter' : ' Long Press Counter';
    const dimTopic = d.dim_input_topic && d.dim_input_topic.trim()
      ? d.dim_input_topic.trim()
      : `${baseInput}${dimSuffix}`;
    lines.push(`var ${uid}_dimTimer = null;`);
    lines.push(`var ${uid}_dimUp = true;\n`);

    lines.push(`function ${uid}_stopDim() {`);
    lines.push(`  if (${uid}_dimTimer !== null) {`);
    lines.push(`    clearInterval(${uid}_dimTimer);`);
    lines.push(`    ${uid}_dimTimer = null;`);
    lines.push(`  }`);
    lines.push(`}\n`);

    lines.push(`defineRule(${jsString(`${baseName}_dim_start`)}, {`);
    lines.push(`  whenChanged: ${jsString(dimTopic)},`);
    lines.push(`  then: function () {`);
    lines.push(`    if (!dev[${jsString(baseInput)}]) return;`);
    lines.push(`    ${uid}_stopDim();`);

    if (!isDali) {
      targets.forEach(t => {
        lines.push(`    if (!dev[${jsString(t.topic)}]) { dev[${jsString(t.topic)}] = true; dev[${jsString(`${t.topic} Brightness`)}] = 1; ${uid}_dimUp = true; }`);
      });
    }

    lines.push(`    ${uid}_dimTimer = setInterval(function () {`);
    lines.push(`      if (!dev[${jsString(baseInput)}]) { ${uid}_stopDim(); return; }`);

    targets.forEach((t, idx) => {
      const brTopic = isDali ? t.topic : `${t.topic} Brightness`;
      lines.push(`      var cur_${idx} = Number(dev[${jsString(brTopic)}]) || 0;`);
      lines.push(`      var next_${idx} = ${uid}_dimUp ? (cur_${idx} + ${stepVal}) : (cur_${idx} - ${stepVal});`);
      lines.push(`      if (next_${idx} >= ${maxVal}) { next_${idx} = ${maxVal}; ${uid}_dimUp = false; ${uid}_stopDim(); }`);
      lines.push(`      if (next_${idx} <= ${minVal}) { next_${idx} = ${minVal}; ${uid}_dimUp = true; ${uid}_stopDim(); }`);
      lines.push(`      dev[${jsString(brTopic)}] = next_${idx};`);
    });

    lines.push(`    }, ${tickMs});`);
    lines.push(`  }`);
    lines.push(`});\n`);

    lines.push(`defineRule(${jsString(`${baseName}_dim_stop`)}, {`);
    lines.push(`  whenChanged: ${jsString(baseInput)},`);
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
    const title = inp.comment || inp.topic;

    lines.push(`defineVirtualDevice(${jsString(`wd14_${uid}`)}, {`);
    lines.push(`  title: { ru: ${jsString(`WD-14: ${title}`)}, en: ${jsString(`WD-14: ${uid}`)} },`);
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

    lines.push(`  defineRule(${jsString(`wd14_rule_${uid}`)}, {`);
    lines.push(`    whenChanged: ${jsString(inp.topic)},`);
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
        cfg.dimmer.dim_input_topic = '';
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

const BUILDER_TABS = new Set(['relay', 'dimmer', 'master', 'wd14']);

function getRuleFiles(tab, data) {
  if (tab === 'relay') {
    const rule = generateRelayRule(data);
    return rule ? [rule] : [];
  }
  if (tab === 'dimmer') {
    const rule = generateDimmerRule(data);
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
    if (data.dim_event !== 'none') addTopic(data.dim_input_topic);
    (data.targets || []).forEach(target => addTopic(target.topic));
  } else if (tab === 'wd14') {
    (data.inputs || []).forEach(input => addTopic(input.topic));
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
      dim_input_topic: '',
      toggle_event: 'single',
      dim_event: 'long',
      dimmer_type: 'wb_led',
      step_percent: 2,
      tick_ms: 50,
      targets: []
    },
    master: {
      mode: 'global',
      global_master: {
        save_rule: false,
        clear_only: false,
        select_all: false,
        deselect_all: false,
        trigger_topic: '',
        delay_sec: 0,
        outputs: []
      },
      local_masters: [{
        name: '',
        save_rule: false,
        select_all: false,
        deselect_all: false,
        trigger_topic: '',
        outputs: []
      }]
    },
    wd14: {
      save_rule: false,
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
  } else if (tab === 'wd14') {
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
    active_inputs: activeInputs.size > 0
      ? Array.from(activeInputs)
      : ['Нет зажатых входов'],
    history: pressHistory.slice(0, 10)
  };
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
  if (!['index.html', 'app.js', 'styles.css'].includes(asset)) {
    res.writeHead(404);
    return res.end('Not found');
  }
  const assetPath = path.join(UI_DIR, asset);
  try {
    const content = fs.readFileSync(assetPath);
    const types = { 'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'styles.css': 'text/css; charset=utf-8' };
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

  collectDevicesFromTopic(device, control);

  if (isMonitoredInputTopic(device, control)) {
    const isPressed = payload === '1' || payload === 'true';
    const wasPressed = activeInputs.has(shortTopic);

    if (isPressed && !wasPressed) {
      activeInputs.add(shortTopic);
      pressHistory.unshift(shortTopic);
      if (pressHistory.length > 10) pressHistory.pop();
      updateMonitorState();
    } else if (!isPressed && wasPressed) {
      activeInputs.delete(shortTopic);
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

console.log(`[SERVICE] Сервис btn2wb-rules v${require('./package.json').version} запущен`);
