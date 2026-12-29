'use strict';
/**
 * Unit tests for the pure routing/filter functions in src/Code.gs.
 * The Apps Script file is loaded in a vm sandbox; only top-level function
 * declarations run, Apps Script services are never touched.
 *
 * Run: node test/routing.test.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'Code.gs'), 'utf8');
const sandbox = { Logger: { log() {} } };
vm.createContext(sandbox);
vm.runInContext(source, sandbox);

const {
  parseAddress, isSystemSender, isBulkMail, isAllowlisted,
  containsFileKeyword, trimBody, classifyMessage,
} = sandbox;

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

const config = {
  ownerAddress: 'owner@example.com',
  relayAddress: 'relay@example.com',
  allowAddresses: ['friend@example.com'],
  allowDomains: ['gmail.com'],
};
const msg = (over) => Object.assign(
  { from: 'friend@example.com', subject: 'hi', body: 'how are you?', headers: {} },
  over);

check('parseAddress extracts bare address', () => {
  assert.strictEqual(parseAddress('Some One <Friend@Example.COM>'), 'friend@example.com');
  assert.strictEqual(parseAddress('plain@example.com'), 'plain@example.com');
  assert.strictEqual(parseAddress(''), '');
});

check('system senders are detected', () => {
  assert.ok(isSystemSender('no-reply@github.com'));
  assert.ok(isSystemSender('notifications@service.example'));
  assert.ok(isSystemSender('mailer-daemon@mx.example'));
  assert.ok(isSystemSender('bounce-123@mail.example'));
  assert.ok(!isSystemSender('friend@example.com'));
});

check('bulk headers are detected', () => {
  assert.ok(isBulkMail({ 'list-unsubscribe': '<https://x.example/u>' }));
  assert.ok(isBulkMail({ 'auto-submitted': 'auto-generated' }));
  assert.ok(isBulkMail({ precedence: 'bulk' }));
  assert.ok(!isBulkMail({ 'auto-submitted': 'no' }));
  assert.ok(!isBulkMail({}));
});

check('allowlist matches exact address and domain only', () => {
  assert.ok(isAllowlisted('friend@example.com', config.allowAddresses, config.allowDomains));
  assert.ok(isAllowlisted('stranger@gmail.com', config.allowAddresses, config.allowDomains));
  assert.ok(!isAllowlisted('stranger@company.example', config.allowAddresses, config.allowDomains));
  assert.ok(!isAllowlisted('friend@example.com', [], [])); // fail closed
});

check('file keywords match English and Chinese', () => {
  assert.ok(containsFileKeyword('please make a video', ''));
  assert.ok(containsFileKeyword('', '帮我做一个海报'));
  assert.strictEqual(containsFileKeyword('lunch tomorrow?', 'see you at noon'), null);
});

check('trimBody drops quotes, signature and caps size', () => {
  const body = 'hello\n> quoted line\nOn Mon, A wrote:\n> old\n--\nsig';
  assert.strictEqual(trimBody(body), 'hello');
  assert.strictEqual(trimBody('x'.repeat(100), 10).length, 10);
});

check('classify: allowlisted text question gets a reply', () => {
  assert.strictEqual(classifyMessage(msg(), config).action, 'reply');
});

check('classify: file request is relayed', () => {
  const d = classifyMessage(msg({ body: '帮我生成一个视频' }), config);
  assert.strictEqual(d.action, 'relay');
});

check('classify: file request without relay falls back to text reply', () => {
  const noRelay = Object.assign({}, config, { relayAddress: '' });
  assert.strictEqual(
    classifyMessage(msg({ body: 'make a video please' }), noRelay).action, 'reply');
});

check('classify: owner, system, bulk, stranger and relay loops are skipped', () => {
  assert.strictEqual(classifyMessage(msg({ from: 'owner@example.com' }), config).action, 'skip');
  assert.strictEqual(classifyMessage(msg({ from: 'no-reply@gmail.com' }), config).action, 'skip');
  assert.strictEqual(classifyMessage(
    msg({ headers: { 'list-unsubscribe': '<x>' } }), config).action, 'skip');
  assert.strictEqual(classifyMessage(msg({ from: 'sales@company.example' }), config).action, 'skip');
  assert.strictEqual(classifyMessage(msg({ from: 'relay@example.com' }), config).action, 'skip');
  assert.strictEqual(classifyMessage(
    msg({ subject: '[mail-ai-relay] file request: poster' }), config).action, 'skip');
});

check('classify: empty allowlist answers nobody', () => {
  const closed = Object.assign({}, config, { allowAddresses: [], allowDomains: [] });
  assert.strictEqual(classifyMessage(msg(), closed).action, 'skip');
});

console.log(`\n${passed} tests passed`);
