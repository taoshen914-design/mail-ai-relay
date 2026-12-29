/**
 * mail-ai-relay — Gmail auto-reply + file-request relay (Google Apps Script)
 *
 * What it does
 *   - Scans unread inbox mail on a time-driven trigger you create.
 *   - Replies to allowlisted personal senders with a Gemini-generated answer,
 *     signed with the real model name.
 *   - Forwards requests that need a produced file (video, document, image…)
 *     to a relay address instead of answering them with a text model.
 *   - Skips the mailbox owner, system / no-reply / notification senders,
 *     bulk mail, and its own relay forwards (loop prevention).
 *   - Caps how many threads one run touches and stops the whole run on the
 *     first auth, model, or quota error.
 *
 * Configuration lives in Script Properties (Project Settings → Script
 * Properties). Nothing personal belongs in this file.
 *
 *   GEMINI_API_KEY       (required) Gemini API key from Google AI Studio.
 *   ALLOWLIST_ADDRESSES  Comma-separated exact sender addresses.
 *   ALLOWLIST_DOMAINS    Comma-separated sender domains (wider scope: any
 *                        stranger on that domain matches — prefer addresses).
 *   RELAY_ADDRESS        Address that receives forwarded file requests.
 *                        Leave unset to disable relaying (file requests then
 *                        get a plain text reply explaining the limit).
 *   MODEL                Gemini model id. Default: gemini-3.5-flash-lite.
 *   MODEL_DISPLAY_NAME   Signature name. Default: Gemini 3.5 Flash-Lite.
 *                        Keep this in sync with MODEL.
 *   MAX_THREADS_PER_RUN  Default: 5.
 *   START_AFTER          ISO date/time. Only mail newer than this is
 *                        eligible, so enabling the script never answers an
 *                        old unread backlog. Strongly recommended.
 *   DRY_RUN              "true" to log decisions without sending anything.
 *
 * If neither ALLOWLIST_ADDRESSES nor ALLOWLIST_DOMAINS is set, the script
 * does nothing. That is deliberate: an empty allowlist must fail closed.
 */

var DEFAULT_MODEL = 'gemini-3.5-flash-lite';
var DEFAULT_MODEL_DISPLAY_NAME = 'Gemini 3.5 Flash-Lite';
var DEFAULT_MAX_THREADS = 5;
var PROCESSED_LABEL = 'mail-ai-relay/processed';
var RELAY_SUBJECT_PREFIX = '[mail-ai-relay] file request:';
var MAX_BODY_CHARS = 6000;
var MAX_PROCESSED_IDS = 200;

/* ------------------------------------------------------------------ */
/* Pure routing / filter logic (unit-tested in test/routing.test.js)   */
/* ------------------------------------------------------------------ */

var SYSTEM_LOCAL_PARTS = [
  'no-reply', 'noreply', 'no_reply', 'do-not-reply', 'donotreply',
  'notification', 'notifications', 'notify', 'alert', 'alerts',
  'mailer-daemon', 'postmaster', 'bounce', 'bounces', 'automated',
  'auto-reply', 'autoreply', 'system', 'support-noreply'
];

/** Keywords that mark a request as needing a produced file, not text. */
var FILE_KEYWORDS = [
  // English
  'video', 'document', 'file', 'image', 'photo', 'picture', 'poster',
  'attachment', 'spreadsheet', 'presentation', 'slides', 'pdf', 'word',
  'excel', 'powerpoint', 'mp4', 'gif', 'generate a', 'create a file',
  'make a video', 'draw', 'render',
  // Chinese
  '视频', '文档', '文件', '图片', '照片', '海报', '附件', '表格',
  '生成', '制作', '做一个', '画一', '画张', '导出'
];

/** Extract the bare address from a From header like `Name <a@b.c>`. */
function parseAddress(fromHeader) {
  if (!fromHeader) return '';
  var match = String(fromHeader).match(/<([^>]+)>/);
  var addr = match ? match[1] : String(fromHeader);
  return addr.trim().toLowerCase();
}

function domainOf(address) {
  var at = String(address || '').lastIndexOf('@');
  return at === -1 ? '' : String(address).slice(at + 1).toLowerCase();
}

function localPartOf(address) {
  var at = String(address || '').lastIndexOf('@');
  return at === -1 ? String(address || '').toLowerCase()
                   : String(address).slice(0, at).toLowerCase();
}

/** True for no-reply / notification / daemon style senders. */
function isSystemSender(address) {
  var local = localPartOf(address);
  if (SYSTEM_LOCAL_PARTS.indexOf(local) !== -1) return true;
  // e.g. no-reply+abc@, notifications-xyz@, bounce-123@
  return /^(no[-_]?reply|do[-_]?not[-_]?reply|notifications?|mailer[-_]?daemon|postmaster|bounces?)([-_+.].*)?$/.test(local);
}

/**
 * True for bulk / automated mail. `headers` is a plain object with
 * lower-cased header names, e.g. { 'list-unsubscribe': '<...>' }.
 */
function isBulkMail(headers) {
  if (!headers) return false;
  if (headers['list-unsubscribe'] || headers['list-id']) return true;
  var auto = String(headers['auto-submitted'] || '').toLowerCase();
  if (auto && auto !== 'no') return true;
  var precedence = String(headers['precedence'] || '').toLowerCase();
  return precedence === 'bulk' || precedence === 'list' || precedence === 'junk';
}

function isAllowlisted(address, allowAddresses, allowDomains) {
  var addr = String(address || '').toLowerCase();
  if (!addr) return false;
  if ((allowAddresses || []).indexOf(addr) !== -1) return true;
  return (allowDomains || []).indexOf(domainOf(addr)) !== -1;
}

function containsFileKeyword(subject, body) {
  var text = (String(subject || '') + '\n' + String(body || '')).toLowerCase();
  for (var i = 0; i < FILE_KEYWORDS.length; i++) {
    if (text.indexOf(FILE_KEYWORDS[i].toLowerCase()) !== -1) return FILE_KEYWORDS[i];
  }
  return null;
}

/** Trim quoted history and cap size before anything reaches the API. */
function trimBody(body, maxChars) {
  var text = String(body || '');
  var lines = text.split('\n');
  var kept = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (/^On .+ wrote:$/.test(line.trim())) break;
    if (/^在.+写道：$/.test(line.trim())) break;
    if (line.trim() === '--' || line.trim() === '-- ') break; // signature
    if (line.charAt(0) === '>') continue;                      // quoted line
    kept.push(line);
  }
  var out = kept.join('\n').trim();
  var cap = maxChars || MAX_BODY_CHARS;
  return out.length > cap ? out.slice(0, cap) : out;
}

/**
 * Decide what to do with one message.
 * msg:    { from, subject, body, headers }
 * config: { ownerAddress, relayAddress, allowAddresses, allowDomains }
 * Returns { action: 'skip'|'reply'|'relay', reason: string }
 */
function classifyMessage(msg, config) {
  var from = parseAddress(msg.from);
  var subject = String(msg.subject || '');

  if (!from) return { action: 'skip', reason: 'unparseable sender' };
  if (config.ownerAddress && from === config.ownerAddress.toLowerCase()) {
    return { action: 'skip', reason: 'mailbox owner' };
  }
  if (subject.indexOf(RELAY_SUBJECT_PREFIX) === 0) {
    return { action: 'skip', reason: 'own relay forward (loop guard)' };
  }
  if (config.relayAddress && from === config.relayAddress.toLowerCase()) {
    return { action: 'skip', reason: 'relay address (loop guard)' };
  }
  if (isSystemSender(from)) return { action: 'skip', reason: 'system sender' };
  if (isBulkMail(msg.headers)) return { action: 'skip', reason: 'bulk mail' };
  if (!isAllowlisted(from, config.allowAddresses, config.allowDomains)) {
    return { action: 'skip', reason: 'not allowlisted' };
  }
  var keyword = containsFileKeyword(subject, msg.body);
  if (keyword) {
    return config.relayAddress
      ? { action: 'relay', reason: 'file keyword: ' + keyword }
      : { action: 'reply', reason: 'file keyword but no relay configured: ' + keyword };
  }
  return { action: 'reply', reason: 'allowlisted text question' };
}

/* ------------------------------------------------------------------ */
/* Apps Script entry point                                             */
/* ------------------------------------------------------------------ */

function getConfig_() {
  var props = PropertiesService.getScriptProperties();
  function list(name) {
    return String(props.getProperty(name) || '')
      .split(',').map(function (s) { return s.trim().toLowerCase(); })
      .filter(function (s) { return s.length > 0; });
  }
  var maxThreads = parseInt(props.getProperty('MAX_THREADS_PER_RUN'), 10);
  return {
    apiKey: props.getProperty('GEMINI_API_KEY') || '',
    allowAddresses: list('ALLOWLIST_ADDRESSES'),
    allowDomains: list('ALLOWLIST_DOMAINS'),
    relayAddress: (props.getProperty('RELAY_ADDRESS') || '').trim().toLowerCase(),
    model: (props.getProperty('MODEL') || DEFAULT_MODEL).trim(),
    modelDisplayName: (props.getProperty('MODEL_DISPLAY_NAME') || DEFAULT_MODEL_DISPLAY_NAME).trim(),
    maxThreads: isNaN(maxThreads) || maxThreads < 1 ? DEFAULT_MAX_THREADS : maxThreads,
    startAfter: props.getProperty('START_AFTER') || '',
    dryRun: String(props.getProperty('DRY_RUN') || '').toLowerCase() === 'true',
    ownerAddress: Session.getActiveUser().getEmail().toLowerCase()
  };
}

function loadProcessedIds_() {
  try {
    return JSON.parse(
      PropertiesService.getScriptProperties().getProperty('PROCESSED_IDS') || '[]');
  } catch (e) {
    return [];
  }
}

function recordProcessedId_(id) {
  var ids = loadProcessedIds_();
  if (ids.indexOf(id) === -1) ids.push(id);
  if (ids.length > MAX_PROCESSED_IDS) ids = ids.slice(ids.length - MAX_PROCESSED_IDS);
  PropertiesService.getScriptProperties().setProperty('PROCESSED_IDS', JSON.stringify(ids));
}

/** Read the few headers the bulk filter needs, defensively. */
function readHeaders_(message) {
  var headers = {};
  var names = ['List-Unsubscribe', 'List-Id', 'Auto-Submitted', 'Precedence'];
  for (var i = 0; i < names.length; i++) {
    try {
      var value = message.getHeader(names[i]);
      if (value) headers[names[i].toLowerCase()] = value;
    } catch (e) { /* header absent */ }
  }
  return headers;
}

/**
 * Call Gemini. Throws an Error with `fatal: true` on auth / model / quota
 * failures so the caller stops the whole run instead of retrying per thread.
 */
function callGemini_(config, subject, body) {
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
            encodeURIComponent(config.model) + ':generateContent';
  var payload = {
    systemInstruction: { parts: [{ text:
      'You answer email questions for the mailbox owner while they are away. ' +
      'Reply in the language of the incoming mail. Be concise and helpful. ' +
      'You are a text model: you cannot create files, images, or videos, ' +
      'and must say so plainly if asked. Never invent facts you are unsure of.'
    }] },
    contents: [{ parts: [{ text:
      'Subject: ' + subject + '\n\n' + body
    }] }]
  };
  var response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': config.apiKey },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code !== 200) {
    var err = new Error('Gemini API HTTP ' + code + ': ' + text.slice(0, 300));
    // 400 bad request/model, 401/403 auth, 404 unknown model, 429 quota.
    err.fatal = [400, 401, 403, 404, 429].indexOf(code) !== -1;
    throw err;
  }
  var data = JSON.parse(text);
  var parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
  var reply = parts.map(function (p) { return p.text || ''; }).join('').trim();
  if (!reply) throw new Error('Gemini returned an empty reply');
  return reply;
}

function autoReplyWithGemini() {
  var config = getConfig_();

  if (!config.apiKey) {
    Logger.log('GEMINI_API_KEY is not set in Script Properties. Stopping.');
    return;
  }
  if (config.allowAddresses.length === 0 && config.allowDomains.length === 0) {
    Logger.log('Allowlist is empty. Failing closed: nobody gets a reply.');
    return;
  }

  var startAfter = config.startAfter ? new Date(config.startAfter) : null;
  if (startAfter && isNaN(startAfter.getTime())) {
    Logger.log('START_AFTER is not a valid date: ' + config.startAfter);
    return;
  }

  var query = 'in:inbox is:unread';
  if (startAfter) {
    query += ' after:' + Utilities.formatDate(startAfter, 'GMT', 'yyyy/MM/dd');
  }
  var threads = GmailApp.search(query, 0, config.maxThreads);
  if (threads.length === 0) {
    Logger.log('No unread mail. No model tokens spent.');
    return;
  }

  var label = GmailApp.getUserLabelByName(PROCESSED_LABEL) ||
              GmailApp.createLabel(PROCESSED_LABEL);
  var processedIds = loadProcessedIds_();

  for (var t = 0; t < threads.length; t++) {
    var thread = threads[t];
    var messages = thread.getMessages();
    var message = messages[messages.length - 1]; // latest message only

    if (processedIds.indexOf(message.getId()) !== -1) continue;
    if (startAfter && message.getDate() <= startAfter) continue;

    var from = parseAddress(message.getFrom());
    var subject = message.getSubject() || '';
    var body = trimBody(message.getPlainBody());
    var decision = classifyMessage(
      { from: message.getFrom(), subject: subject, body: body,
        headers: readHeaders_(message) },
      config);
    Logger.log('%s -> %s (%s)', from, decision.action, decision.reason);
    if (decision.action === 'skip') continue;
    if (config.dryRun) continue;

    try {
      if (decision.action === 'relay') {
        GmailApp.sendEmail(
          config.relayAddress,
          RELAY_SUBJECT_PREFIX + ' ' + subject,
          'Relayed by mail-ai-relay. Please produce the requested file and ' +
          'send the result directly to the original sender.\n' +
          'Original sender: ' + from + '\n' +
          'Original subject: ' + subject + '\n\n' + body);
        message.reply(
          '收到。这类需要生成文件的请求已转交处理，做好后会邮件发给你。\n' +
          'Received. This file-producing request has been relayed; the ' +
          'result will be emailed to you when it is ready.\n\n— mail-ai-relay');
      } else {
        var reply = callGemini_(config, subject, body);
        // Sign with the real model name so recipients know an AI answered.
        message.reply(reply + '\n\n— ' + config.modelDisplayName);
      }
    } catch (e) {
      Logger.log('Stopping run: ' + e.message);
      if (e.fatal) return; // auth/model/quota: retrying burns quota
      continue;            // transient per-thread failure stays eligible
    }

    // Record only after the reply/forward actually succeeded, so a failed
    // message remains eligible on the next run and a later message in the
    // same thread is not blocked by the label.
    recordProcessedId_(message.getId());
    processedIds.push(message.getId());
    thread.addLabel(label);
    message.markRead();
  }
}
