const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const CONFIG_PATH = '/var/lib/btn2wb-rules/telegram-backups.json';
const PRIVATE_DIR = path.dirname(CONFIG_PATH);
const ARCHIVE_DIR = '/mnt/data/wb-backups';
const MAX_TELEGRAM_FILE_SIZE = 50 * 1024 * 1024;
const BACKUP_IDS = ['node_red', 'wirenboard', 'spruthub'];
const BACKUP_LABELS = {
  node_red: 'Node-RED',
  wirenboard: 'Настройки Wiren Board',
  spruthub: 'Sprut.hub'
};
const SYSTEM_INFO_FIELDS = [
  { control: 'Short SN', label: '🔢 Серийный номер' },
  { control: 'Batch No', label: '🏷 Партия' },
  { control: 'Manufacturing Date', label: '📅 Дата производства' },
  { control: 'HW Revision', label: '🧩 Версия оборудования' },
  { control: 'Temperature Grade', label: '🌡 Температурный диапазон' },
  { control: 'DTS Version', label: '⚙️ Версия контроллера' },
  { control: 'Release name', label: '📦 Релиз' },
  { control: 'Release suite', label: '🔄 Канал' },
  { control: 'Current uptime', label: '⏱ Время работы' }
];

const DEFAULT_CONFIG = {
  token: '',
  chat_id: '',
  thread_id: '0',
  backups: {
    node_red: { enabled: false, days: [1], time: '04:00' },
    wirenboard: { enabled: false, days: [1], time: '04:30' },
    spruthub: { enabled: false, days: [1], time: '05:00' }
  }
};

let config = loadConfig();
let runningId = '';
let lastScheduledMinute = {};
const scheduledQueue = [];
const statuses = Object.fromEntries(BACKUP_IDS.map(id => [id, { state: 'idle', message: 'Ещё не запускалось.' }]));
const controllerInfo = new Map();

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return clone(DEFAULT_CONFIG);
    const saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const result = clone(DEFAULT_CONFIG);
    result.token = typeof saved.token === 'string' ? saved.token : '';
    result.chat_id = typeof saved.chat_id === 'string' ? saved.chat_id : '';
    result.thread_id = typeof saved.thread_id === 'string' ? saved.thread_id : '0';
    for (const id of BACKUP_IDS) {
      if (!saved.backups || !saved.backups[id]) continue;
      const item = saved.backups[id];
      const enabled = item.enabled === true;
      let days;
      if (Array.isArray(item.days)) {
        days = Array.from(new Set(item.days.map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6))).sort((a, b) => a - b);
      } else if (Number.isInteger(item.day) && item.day >= 0 && item.day <= 6) {
        days = [item.day];
      } else {
        days = DEFAULT_CONFIG.backups[id].days.slice();
      }
      if (enabled && !days.length) days = DEFAULT_CONFIG.backups[id].days.slice();
      result.backups[id] = {
        enabled,
        days,
        time: /^([01]\d|2[0-3]):[0-5]\d$/.test(item.time || '') ? item.time : DEFAULT_CONFIG.backups[id].time
      };
    }
    return result;
  } catch (error) {
    console.error('[BACKUP] Не удалось прочитать приватные настройки резервного копирования:', error.message);
    return clone(DEFAULT_CONFIG);
  }
}

function ensurePrivateDirectory() {
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(PRIVATE_DIR, 0o700);
}

function writeConfig(next) {
  ensurePrivateDirectory();
  const temporaryPath = `${CONFIG_PATH}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.chmodSync(temporaryPath, 0o600);
    fs.renameSync(temporaryPath, CONFIG_PATH);
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch (error) {
    try { fs.unlinkSync(temporaryPath); } catch (_) {}
    throw error;
  }
}

function getPublicConfig() {
  return {
    token_set: Boolean(config.token),
    token_preview: config.token ? `${config.token.slice(0, 5)}${'*'.repeat(8)}` : '',
    chat_id: config.chat_id,
    thread_id: config.thread_id,
    backups: clone(config.backups)
  };
}

function updateSystemValue(control, value) {
  if (!SYSTEM_INFO_FIELDS.some(field => field.control === control)) return;
  const cleaned = String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  if (cleaned) controllerInfo.set(control, cleaned);
  else controllerInfo.delete(control);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildCaption(id, archiveName) {
  const lines = [
    `📦 <b>Резервная копия: ${escapeHtml(BACKUP_LABELS[id] || id)}</b>`,
    `📄 <code>${escapeHtml(String(archiveName).slice(0, 120))}</code>`
  ];
  for (const field of SYSTEM_INFO_FIELDS) {
    const value = controllerInfo.get(field.control);
    if (value) lines.push(`${field.label}: ${escapeHtml(value)}`);
  }
  return lines.join('\n');
}

function getStatuses() {
  return { running_id: runningId, jobs: clone(statuses) };
}

function saveConfigFromUi(body) {
  if (typeof body.chat_id !== 'string' || body.chat_id.length > 32 || (body.chat_id && !/^-?\d+$/.test(body.chat_id.trim()))) {
    return { error: 'Укажите числовой Chat ID Telegram.' };
  }
  const threadId = body.thread_id == null || body.thread_id === '' ? '0' : String(body.thread_id).trim();
  if (!/^(0|[1-9]\d{0,11})$/.test(threadId)) return { error: 'ID темы должен быть числом; 0 означает отправку без темы.' };
  if (!body.backups || typeof body.backups !== 'object' || Array.isArray(body.backups)) {
    return { error: 'Проверьте выбранные резервные копии и расписания.' };
  }

  const next = clone(config);
  next.chat_id = body.chat_id.trim();
  next.thread_id = threadId;
  if (body.clear_token === true) next.token = '';
  else if (typeof body.token === 'string' && body.token.trim()) {
    const token = body.token.trim();
    if (token.length > 128 || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
      return { error: 'Проверьте формат токена Telegram.' };
    }
    next.token = token;
  }

  for (const id of BACKUP_IDS) {
    const item = body.backups[id];
    if (!item || typeof item.enabled !== 'boolean') return { error: 'Проверьте параметры всех трёх видов резервного копирования.' };
    const rawDays = Array.isArray(item.days) ? item.days : item.day == null ? [] : [item.day];
    const days = Array.from(new Set(rawDays.map(Number)));
    const time = String(item.time || '').trim();
    if (days.length > 7 || days.some(day => !Number.isInteger(day) || day < 0 || day > 6) || (item.enabled && !days.length) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      return { error: 'Для каждого архива с расписанием выберите хотя бы один день и укажите корректное время.' };
    }
    next.backups[id] = { enabled: item.enabled, days: days.sort((a, b) => a - b), time };
  }

  const hasScheduledBackup = BACKUP_IDS.some(id => next.backups[id].enabled);
  if (hasScheduledBackup && (!next.token || !next.chat_id)) {
    return { error: 'Для расписания заполните токен бота и Chat ID.' };
  }

  try {
    writeConfig(next);
    config = next;
    for (let index = scheduledQueue.length - 1; index >= 0; index--) {
      const queuedId = scheduledQueue[index];
      if (!next.backups[queuedId].enabled) {
        scheduledQueue.splice(index, 1);
        setStatus(queuedId, 'idle', 'Ожидающий запуск отменён: расписание выключено.');
      }
    }
    return {
      ok: true,
      config: getPublicConfig(),
      status: hasScheduledBackup
        ? 'Настройки сохранены. Выбранные расписания включены.'
        : 'Настройки сохранены. Автоматические расписания выключены.'
    };
  } catch (error) {
    console.error('[BACKUP] Не удалось сохранить настройки:', error.message);
    return { error: 'Не удалось сохранить настройки резервного копирования.' };
  }
}

function curlConfigValue(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`;
}

function getArchiveSize(archivePath) {
  const stat = fs.statSync(archivePath);
  if (!stat.isFile() || stat.size <= 0) throw new Error('Архив пустой или не найден.');
  return stat.size;
}

function assertTelegramArchiveSize(archivePath) {
  const size = getArchiveSize(archivePath);
  if (size > MAX_TELEGRAM_FILE_SIZE) throw new Error('Архив больше лимита отправки Telegram (50 MiB).');
  return size;
}

async function createArchive(id, options = {}) {
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(ARCHIVE_DIR, 0o700);
  const downloadOnly = options.forDownload === true;
  const outputName = id === 'node_red' ? 'node-red.tar.gz' : 'wirenboard-configs.tar.gz';
  const archiveId = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const finalPath = path.join(ARCHIVE_DIR, downloadOnly ? `download-${archiveId}-${outputName}` : outputName);
  const temporaryPath = path.join(ARCHIVE_DIR, `${outputName}.${archiveId}.tmp`);

  if (id === 'spruthub') {
    const sourceDir = '/mnt/data/makesimple/.Backup';
    if (!fs.existsSync(sourceDir)) throw new Error('Не найдена папка архивов Sprut.hub.');
    const candidates = fs.readdirSync(sourceDir)
      .filter(name => /^SprutHub-Auto-[A-Za-z0-9._-]+\.tar\.gz$/.test(name))
      .map(name => ({ file: path.join(sourceDir, name), mtime: fs.statSync(path.join(sourceDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (!candidates.length) throw new Error('Не найден архив SprutHub-Auto-*.tar.gz.');
    const archivePath = candidates[0].file;
    return { id, path: archivePath, name: path.basename(archivePath), size: getArchiveSize(archivePath), cleanup: false };
  }

  let args;
  if (id === 'node_red') {
    const sourceDir = '/mnt/data/wb-node-red';
    if (!fs.existsSync(sourceDir)) throw new Error('Не найдена папка /mnt/data/wb-node-red.');
    args = ['--exclude=./node_modules', '--exclude=./.npm', '-czf', temporaryPath, '-C', sourceDir, '.'];
  } else {
    const dataDir = '/mnt/data/etc';
    if (!fs.existsSync(dataDir)) throw new Error('Не найдена папка /mnt/data/etc с настройками контроллера.');
    args = ['-czf', temporaryPath, '-C', '/mnt/data', 'etc'];
  }

  try {
    await execFileAsync('/bin/tar', args, { timeout: 10 * 60 * 1000, maxBuffer: 1024 * 1024 });
    const size = getArchiveSize(temporaryPath);
    if (!downloadOnly && size > MAX_TELEGRAM_FILE_SIZE) {
      throw new Error('Архив больше лимита отправки Telegram (50 MiB).');
    }
    fs.renameSync(temporaryPath, finalPath);
    fs.chmodSync(finalPath, 0o600);
    return { id, path: finalPath, name: outputName, size, cleanup: downloadOnly };
  } catch (error) {
    try { fs.unlinkSync(temporaryPath); } catch (_) {}
    if (error.code === 'ETIMEDOUT') throw new Error('Создание архива заняло больше 10 минут.');
    if (error.message && error.message.includes('50 MiB')) throw error;
    throw new Error(`Не удалось создать архив: ${error.message}`);
  }
}

async function sendToTelegram(archive) {
  if (!config.token || !config.chat_id) throw new Error('Сначала сохраните токен бота и Chat ID Telegram.');
  assertTelegramArchiveSize(archive.path);
  const caption = buildCaption(archive.id, archive.name);
  const curlConfigPath = path.join(PRIVATE_DIR, `telegram-send-${process.pid}-${crypto.randomBytes(6).toString('hex')}.conf`);
  const lines = [
    `url = ${curlConfigValue(`https://api.telegram.org/bot${config.token}/sendDocument`)}`,
    'silent',
    'show-error',
    'max-time = 300',
    `form = ${curlConfigValue(`chat_id=${config.chat_id}`)}`,
    ...(config.thread_id !== '0' ? [`form = ${curlConfigValue(`message_thread_id=${config.thread_id}`)}`] : []),
    `form = ${curlConfigValue(`document=@${archive.path};filename=${archive.name}`)}`,
    `form = ${curlConfigValue(`caption=${caption}`)}`,
    'form = "disable_notification=true"',
    'form = "parse_mode=HTML"'
  ];

  ensurePrivateDirectory();
  try {
    fs.writeFileSync(curlConfigPath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.chmodSync(curlConfigPath, 0o600);
    let response;
    try {
      const result = await execFileAsync('/usr/bin/curl', ['--config', curlConfigPath], { timeout: 5 * 60 * 1000, maxBuffer: 256 * 1024 });
      response = result.stdout;
    } catch (error) {
      if (error.code === 'ETIMEDOUT') throw new Error('Отправка в Telegram заняла больше 5 минут.');
      response = error.stdout || '';
      if (!response) throw new Error('Не удалось связаться с Telegram. Проверьте подключение контроллера к интернету.');
    }
    let parsed;
    try { parsed = JSON.parse(response); } catch (_) { throw new Error('Telegram вернул некорректный ответ.'); }
    if (!parsed.ok) throw new Error(parsed.description || 'Telegram не принял архив.');
  } finally {
    try { fs.unlinkSync(curlConfigPath); } catch (_) {}
  }
}

function setStatus(id, state, message) {
  statuses[id] = { state, message, updated_at: new Date().toISOString() };
}

async function executeBackup(id) {
  try {
    setStatus(id, 'running', 'Создаю архив…');
    const archive = await createArchive(id);
    setStatus(id, 'running', `Архив готов (${(archive.size / (1024 * 1024)).toFixed(1)} MiB). Отправляю в Telegram…`);
    await sendToTelegram(archive);
    setStatus(id, 'success', `Архив ${archive.name} отправлен в Telegram.`);
  } catch (error) {
    setStatus(id, 'error', error.message || 'Резервное копирование завершилось с ошибкой.');
    console.error(`[BACKUP] ${id}: ${error.message}`);
  } finally {
    runningId = '';
    const queuedId = scheduledQueue.shift();
    if (queuedId) setTimeout(() => startBackup(queuedId, 'scheduled'), 0);
  }
}

function startBackup(id, source = 'manual') {
  if (!BACKUP_IDS.includes(id)) return { error: 'Неизвестный вид резервной копии.', status: 400 };
  if (!config.token || !config.chat_id) return { error: 'Заполните и сохраните токен бота и Chat ID Telegram.', status: 400 };
  if (runningId) {
    if (source === 'scheduled') {
      if (!scheduledQueue.includes(id)) scheduledQueue.push(id);
      setStatus(id, 'queued', 'Запуск ожидает завершения другой резервной копии.');
      return { ok: true, queued: true };
    }
    return { error: 'Дождитесь завершения текущего резервного копирования.', status: 409 };
  }
  runningId = id;
  setStatus(id, 'running', 'Подготовка…');
  executeBackup(id);
  return { ok: true, status: 'Резервное копирование запущено.' };
}

function checkSchedules() {
  const now = new Date();
  const minute = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}:${now.getMinutes()}`;
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const id = BACKUP_IDS.find(candidate => {
    const schedule = config.backups[candidate];
    return schedule.enabled && schedule.days.includes(now.getDay()) && schedule.time === time && lastScheduledMinute[candidate] !== minute;
  });
  if (!id) return;
  lastScheduledMinute[id] = minute;
  const result = startBackup(id, 'scheduled');
  if (result.error) {
    setStatus(id, 'error', result.error);
    console.error(`[BACKUP] Расписание ${id}: ${result.error}`);
  }
}

setInterval(checkSchedules, 15 * 1000);

module.exports = {
  getPublicConfig,
  getStatuses,
  updateSystemValue,
  saveConfigFromUi,
  startBackup,
  createArchive,
  backupIds: BACKUP_IDS.slice()
};
