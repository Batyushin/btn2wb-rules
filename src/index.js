const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');

const CONFIG_PATH = '/etc/btn2wb-rules.conf';
const RULES_DIR = '/etc/wb-rules';
const MQTT_URL = 'mqtt://localhost:1883';

let isWritingConfig = false;
let configDebounce = null;
let monitorDebounce = null;

const activeInputs = new Set();
const pressHistory = [];
const discoveredOutputs = new Map(); // topic -> { topic, kind, comment }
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
  if (device === 'wb-gpio' && /^EXT\d+_IN\d+$/.test(control)) return true;
  if (/^Input \d+$/.test(control)) return true;
  return false;
}

function collectDevicesFromTopic(device, control) {
  if (device.startsWith('btn2wb_') || device.startsWith('sh_')) return;
  const fullTopic = `${device}/${control}`;
  let kind = '';
  if (/^wb-mr|^wb-mrm|^wb-mdm/.test(device) && /^K\d+$/.test(control)) {
    kind = 'switch';
  } else if (/^wb-led/.test(device) && /^Channel \d+$/.test(control)) {
    kind = 'switch';
  } else if (/^dali_/.test(device) && /Brightness$/.test(control)) {
    kind = 'dimmer_0';
  }

  if (!kind) return;

  const deviceTitle = deviceTitles.get(device) || device;
  const controlTitle = controlTitles.get(fullTopic) || control;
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
  if (!fileObj) return false;
  try {
    if (!fs.existsSync(RULES_DIR)) fs.mkdirSync(RULES_DIR, { recursive: true });
    const fullPath = path.join(RULES_DIR, fileObj.filename);
    fs.writeFileSync(fullPath, fileObj.code, 'utf8');
    console.log(`[RULES] Успешно записан файл: ${fullPath}`);
    return true;
  } catch (e) {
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
    if (cfg.master.global_master) {
      const rule = generateMasterRule(cfg.master.global_master, true, 0);
      if (rule) rules.push(rule);
    }
    if (Array.isArray(cfg.master.local_masters)) {
      cfg.master.local_masters.forEach((master, index) => {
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
