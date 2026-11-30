const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');

const CONFIG_PATH = '/etc/btn2wb-rules.conf';
const RULES_DIR = '/etc/wb-rules';
const MQTT_URL = 'mqtt://localhost:1883';

let isWritingConfig = false;
let configDebounce = null;
let discoverDebounce = null;

// Монитор активных входов и обнаруженных выходов
const activeInputs = new Set();
const pressHistory = [];
const discoveredOutputs = new Map(); // topic -> { topic, kind, comment }
let deviceTitles = new Map(); // deviceId -> Russian/English title

const client = mqtt.connect(MQTT_URL, {
  clientId: 'btn2wb_rules_' + Math.random().toString(16).slice(2, 8),
  reconnectPeriod: 2000
});

// Транслитерация и безопасное имя для файлов и JS-переменных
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

// Инициализация виртуального устройства монитора входов в WB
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

  // Периодически обновляем блок монитора в конфиге (чтобы при открытии страницы в wb-mqtt-confed данные были свежими)
  clearTimeout(discoverDebounce);
  discoverDebounce = setTimeout(() => {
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

// Проверка, является ли топик физическим дискретным входом для прозвонки
function isMonitoredInputTopic(device, control) {
  if (device === 'btn2wb_monitor' || device.startsWith('btn2wb_')) return false;
  if (device === 'wb-gpio' && /^EXT\d+_IN\d+$/.test(control)) return true;
  if (/^Input \d+$/.test(control)) return true;
  return false;
}

// Сбор выходов для мастер-выключателей
function collectOutputCandidate(device, control) {
  if (device.startsWith('btn2wb_') || device.startsWith('sh_')) return;
  const fullTopic = `${device}/${control}`;
  const devTitle = deviceTitles.get(device) || device;

  // Релейные выходы K1..K16
  if (/^wb-mr|^wb-mrm|^wb-mdm/.test(device) && /^K\d+$/.test(control)) {
    discoveredOutputs.set(fullTopic, {
      topic: fullTopic,
      kind: 'switch',
      comment: `${devTitle} — ${control}`
    });
  }
  // Каналы wb-led (Channel 1..4)
  if (/^wb-led/.test(device) && /^Channel \d+$/.test(control)) {
    discoveredOutputs.set(fullTopic, {
      topic: fullTopic,
      kind: 'switch',
      comment: `${devTitle} — ${control}`
    });
  }
  // DALI группы и балласты (Brightness)
  if (/^dali_/.test(device) && /Brightness$/.test(control)) {
    discoveredOutputs.set(fullTopic, {
      topic: fullTopic,
      kind: 'dimmer_0',
      comment: `${devTitle} — ${control}`
    });
  }
}

// Генерация JS для вкладки "Вход -> Реле"
function generateRelayRule(r) {
  const targets = (r.targets || []).filter(t => t.topic && t.topic.trim());
  if (!r.input_topic || targets.length === 0) return null;

  const baseInput = r.input_topic.trim();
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

  const ruleName = baseName;
  const lines = [];
  lines.push(`// Сгенерировано автоматически в btn2wb-rules`);
  lines.push(`// Вход: ${triggerTopic} | Действие: ${r.action}`);
  lines.push(`defineRule("${ruleName}", {`);
  lines.push(`  whenChanged: "${triggerTopic}",`);
  lines.push(`  then: function (newValue, devName, cellName) {`);

  if (r.event_type === 'rising_edge') {
    lines.push(`    if (!newValue) return;`);
  }

  const execBody = [];
  targets.forEach(t => {
    const topic = t.topic.trim();
    const cmt = t.comment ? ` // ${t.comment}` : '';
    if (r.action === 'toggle') {
      execBody.push(`    dev["${topic}"] = !dev["${topic}"];${cmt}`);
    } else if (r.action === 'on') {
      execBody.push(`    dev["${topic}"] = true;${cmt}`);
    } else if (r.action === 'off') {
      execBody.push(`    dev["${topic}"] = false;${cmt}`);
    } else if (r.action === 'pulse') {
      const pMs = Number(r.pulse_ms) || 500;
      execBody.push(`    dev["${topic}"] = true;${cmt}`);
      execBody.push(`    setTimeout(function () { dev["${topic}"] = false; }, ${pMs});`);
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

// Генерация JS для вкладки "Диммеры (wb-led / DALI)"
function generateDimmerRule(d) {
  const targets = (d.targets || []).filter(t => t.topic && t.topic.trim());
  if (!d.input_base_topic || targets.length === 0) return null;

  const baseInput = d.input_base_topic.trim();
  const baseName = d.custom_filename && d.custom_filename.trim()
    ? sanitizeName(d.custom_filename)
    : `btn2wb_dim_${sanitizeName(baseInput)}`;

  const uid = sanitizeName(baseInput);
  const step = Number(d.step_percent) || 2;
  const tickMs = Number(d.tick_ms) || 50;
  const isDali = d.dimmer_type === 'dali';
  const maxVal = isDali ? 254 : 100;
  const minVal = isDali ? 1 : 1;
  const stepVal = isDali ? Math.max(1, Math.round((254 * step) / 100)) : step;

  const lines = [];
  lines.push(`// Сгенерировано автоматически в btn2wb-rules (Диммер: ${d.dimmer_type})`);
  lines.push(`// Базовый вход: ${baseInput}`);

  // 1. Правило переключения (Вкл / Выкл)
  if (d.toggle_event !== 'none') {
    const toggleSuffix = d.toggle_event === 'double' ? ' Double Press Counter' : ' Single Press Counter';
    lines.push(`defineRule("${baseName}_toggle", {`);
    lines.push(`  whenChanged: "${baseInput}${toggleSuffix}",`);
    lines.push(`  then: function () {`);
    if (isDali) {
      const firstTopic = targets[0].topic.trim();
      lines.push(`    var targetBrightness = (dev["${firstTopic}"] > 0) ? 0 : 254;`);
      targets.forEach(t => {
        lines.push(`    dev["${t.topic.trim()}"] = targetBrightness;`);
      });
    } else {
      const firstTopic = targets[0].topic.trim();
      lines.push(`    var targetState = !dev["${firstTopic}"];`);
      targets.forEach(t => {
        const ch = t.topic.trim();
        lines.push(`    dev["${ch}"] = targetState;`);
        lines.push(`    if (targetState && dev["${ch} Brightness"] < 5) { dev["${ch} Brightness"] = 100; }`);
      });
    }
    lines.push(`  }`);
    lines.push(`});\n`);
  }

  // 2. Правило плавного диммирования при удержании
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
        const ch = t.topic.trim();
        lines.push(`    if (!dev["${ch}"]) { dev["${ch}"] = true; dev["${ch} Brightness"] = 1; ${uid}_dimUp = true; }`);
      });
    }

    lines.push(`    ${uid}_dimTimer = setInterval(function () {`);
    lines.push(`      if (!dev["${baseInput}"]) { ${uid}_stopDim(); return; }`);

    targets.forEach((t, idx) => {
      const brTopic = isDali ? t.topic.trim() : `${t.topic.trim()} Brightness`;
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

// Генерация JS для Мастер-выключателя
function generateMasterRule(masterObj, isGlobal, index) {
  const outputs = (masterObj.outputs || []).filter(o => o.enabled && o.topic && o.topic.trim());
  if (outputs.length === 0) return null;

  const zoneName = isGlobal
    ? 'btn2wb_master_global'
    : `btn2wb_master_${sanitizeName(masterObj.name || ('zone_' + (index + 1)))}`;

  const trigger = (masterObj.trigger_topic || '').trim();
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

// Генерация JS для виртуальных счётчиков WD-14
function generateWd14CountersRule(wd14) {
  const inputs = (wd14.inputs || []).filter(i => i.topic && i.topic.trim());
  if (inputs.length === 0) return null;

  const doubleMs = Number(wd14.double_press_ms) || 300;
  const longMs = Number(wd14.long_press_ms) || 800;

  const lines = [];
  lines.push(`// Сгенерировано автоматически в btn2wb-rules (Виртуальные счётчики нажатий для WD-14)`);
  lines.push(`var wd14_doubleMs = ${doubleMs};`);
  lines.push(`var wd14_longMs = ${longMs};\n`);

  inputs.forEach(inp => {
    const topic = inp.topic.trim();
    const uid = sanitizeName(topic);
    const title = inp.comment || topic;

    lines.push(`// Вход: ${topic} (${title})`);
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
    lines.push(`    whenChanged: "${topic}",`);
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

// Обработка действий пользователя при сохранении конфигурации
function processConfigActions() {
  const cfg = loadConfig();
  if (!cfg) return;
  let modified = false;

  // 1. Вкладка Реле
  if (cfg.relay) {
    if (cfg.relay.save_rule || cfg.relay.save_and_clear) {
      const res = generateRelayRule(cfg.relay);
      writeRuleFile(res);
      cfg.relay.save_rule = false;
      if (cfg.relay.save_and_clear) {
        cfg.relay.save_and_clear = false;
        cfg.relay.custom_filename = '';
        cfg.relay.input_topic = '';
        cfg.relay.targets = [];
      }
      modified = true;
    } else if (cfg.relay.clear_only) {
      cfg.relay.clear_only = false;
      cfg.relay.custom_filename = '';
      cfg.relay.input_topic = '';
      cfg.relay.targets = [];
      modified = true;
    }
  }

  // 2. Вкладка Диммеры
  if (cfg.dimmer) {
    if (cfg.dimmer.save_rule || cfg.dimmer.save_and_clear) {
      const res = generateDimmerRule(cfg.dimmer);
      writeRuleFile(res);
      cfg.dimmer.save_rule = false;
      if (cfg.dimmer.save_and_clear) {
        cfg.dimmer.save_and_clear = false;
        cfg.dimmer.custom_filename = '';
        cfg.dimmer.input_base_topic = '';
        cfg.dimmer.targets = [];
      }
      modified = true;
    } else if (cfg.dimmer.clear_only) {
      cfg.dimmer.clear_only = false;
      cfg.dimmer.custom_filename = '';
      cfg.dimmer.input_base_topic = '';
      cfg.dimmer.targets = [];
      modified = true;
    }
  }

  // 3. Вкладка Мастер-выключатели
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

  // 4. Вкладка WD-14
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
  client.subscribe('/devices/+/controls/+');
});

client.on('message', (topic, payloadBuffer) => {
  const payload = payloadBuffer.toString();

  // Метаданные устройств (для красивых подписей в мастер-выключателе)
  const metaMatch = topic.match(/^\/devices\/([^/]+)\/meta$/);
  if (metaMatch) {
    try {
      const meta = JSON.parse(payload);
      const title = (meta.title && (meta.title.ru || meta.title.en)) || metaMatch[1];
      deviceTitles.set(metaMatch[1], title);
    } catch (e) {}
    return;
  }

  // Значения контролов
  const ctrlMatch = topic.match(/^\/devices\/([^/]+)\/controls\/([^/]+)$/);
  if (!ctrlMatch) return;

  const device = ctrlMatch[1];
  const control = ctrlMatch[2];
  const shortTopic = `${device}/${control}`;

  // Собираем выходы для мастера
  collectOutputCandidate(device, control);

  // Живой монитор входов (прозвонка)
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

// Следим за изменением /etc/btn2wb-rules.conf из веб-интерфейса WB
if (fs.existsSync(CONFIG_PATH)) {
  fs.watch(CONFIG_PATH, () => {
    if (isWritingConfig) return;
    clearTimeout(configDebounce);
    configDebounce = setTimeout(processConfigActions, 250);
  });
}

console.log('[SERVICE] Сервис btn2wb-rules запущен');
