// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const vm = require('node:vm');
const c = require('./core.js');

const copy = x => structuredClone(x);
const status = (events, id) => c.analyze(events).rows.find(r => r.id === id)?.status;

// The example with every outcome created in telli.
const ready = copy(c.EXAMPLE);
ready.call.outcomes.push(
  { key: 'appointment', dataType: 'boolean', value: true, reason: '2027-01-18T15:30:00Z' },
  { key: 'interest', dataType: 'boolean', value: true, reason: 'Wants to buy an ice cream machine.' },
);
const withoutOld = event => {
  const e = copy(event);
  delete e.call.call_analysis;
  delete e.call.call_outcome;
  return e;
};

test('finds the results that stop, and the one that is safe', () => {
  assert.equal(status([c.EXAMPLE], 'call_analysis.appointment'), 'stops');
  assert.equal(status([c.EXAMPLE], 'call_analysis.interest'), 'stops');
  assert.equal(status([c.EXAMPLE], 'call_outcome.custom_lost_reason'), 'ready');
});

test('everything is safe once the outcomes exist', () => {
  assert.ok(c.analyze([ready]).rows.every(r => r.status === 'ready'));
});

test('flags a new value that differs from the old one', () => {
  const e = copy(ready);
  e.call.outcomes[0].value = 'NOT_INTERESTED';
  assert.equal(status([e], 'call_outcome.custom_lost_reason'), 'differs');
});

test('spots an outcome that only some agents have', () => {
  const other = copy(ready);
  other.call.agent_id = 'agent-munich';
  other.call.outcomes = other.call.outcomes.filter(o => o.key !== 'interest');
  const row = c.analyze([ready, other]).rows.find(r => r.key === 'interest');
  assert.equal(row.status, 'partly');
  assert.deepEqual([...row.missingAgents], ['agent-munich']);
});

test('does not guess when telli sent no outcomes', () => {
  const nul = copy(c.EXAMPLE); nul.call.outcomes = null;
  const old = copy(c.EXAMPLE); delete old.call.outcomes;
  assert.equal(status([nul], 'call_analysis.interest'), 'unknown');
  assert.equal(status([old], 'call_analysis.interest'), 'unknown');
  assert.equal(c.analyze([old]).notes.noOutcomesField, 1);
});

test('a new account has nothing to fix', () => {
  assert.equal(c.analyze([withoutOld(ready)]).rows.length, 0);
});

test('bridge rebuilds the old fields exactly', () => {
  const rows = c.analyze([ready]).rows;
  assert.deepEqual(c.rehearse(ready, rows).call.call_analysis, ready.call.call_analysis);
  assert.deepEqual(c.rehearse(ready, rows).call.call_outcome, ready.call.call_outcome);
});

test('bridge leaves the event alone while telli still sends the old fields', () => {
  const { analysis, outcome } = c.bridgeConfig(c.analyze([ready]).rows);
  assert.deepEqual(c.keepOldFields(copy(ready), analysis, outcome), ready);
});

test('bridge turns a text outcome into the old yes/no shape', () => {
  const e = { call: { outcomes: [{ key: 'summary', dataType: 'string', value: 'Asked for a quote' }] } };
  assert.deepEqual(c.keepOldFields(e, ['summary'], {}).call.call_analysis.summary, { value: true, details: 'Asked for a quote' });
});

test('the JavaScript that customers copy gives the same result', () => {
  const rows = c.analyze([ready]).rows;
  const box = { event: withoutOld(ready), console };
  vm.runInNewContext(c.jsFix(rows) + '\nkeepOldFields(event, OLD_ANALYSIS, OLD_OUTCOME);', box);
  assert.equal(JSON.stringify(box.event.call.call_analysis), JSON.stringify(ready.call.call_analysis));
  assert.equal(JSON.stringify(box.event.call.call_outcome), JSON.stringify(ready.call.call_outcome));
});

test('the Python that customers copy gives the same result', () => {
  const rows = c.analyze([ready]).rows;
  const code = c.pyFix(rows) + '\nimport sys\nprint(json.dumps(keep_old_fields(json.loads(sys.stdin.read()))))';
  const out = JSON.parse(execFileSync('python3', ['-I', '-c', code], { input: JSON.stringify(withoutOld(ready)) }));
  assert.deepEqual(out.call.call_analysis, ready.call.call_analysis);
  assert.deepEqual(out.call.call_outcome, ready.call.call_outcome);
});

test('the Zapier step and the n8n expressions find each value', () => {
  const rows = c.analyze([ready]).rows;
  const zap = { inputData: { body: JSON.stringify(withoutOld(ready)) }, output: null };
  vm.runInNewContext(c.zapierFix(rows), zap);
  assert.equal(JSON.stringify(zap.output), JSON.stringify({ appointment: true, interest: true, custom_lost_reason: 'PRODUCT_TOO_EXPENSIVE' }));
  const values = [...c.n8nFix(rows).matchAll(/\{\{(.+)\}\}/g)].map(m => vm.runInNewContext(m[1], { $json: { body: ready } }));
  assert.deepEqual(values, [true, true, 'PRODUCT_TOO_EXPENSIVE']);
});

test('reads arrays, one-per-line, code fences, wrapped and API-style payloads', () => {
  const one = JSON.stringify(c.EXAMPLE);
  assert.equal(c.readEvents(`[${one},${one}]`).events.length, 2);
  assert.equal(c.readEvents(`${one}\n${one}`).events.length, 2);
  assert.equal(c.readEvents('```json\n' + one + '\n```').events.length, 1);
  assert.equal(c.readEvents(JSON.stringify({ headers: {}, body: c.EXAMPLE })).events.length, 1);
  assert.equal(c.readEvents(JSON.stringify(c.EXAMPLE.call)).events.length, 1);
});

test('reads Get Call and List Calls responses', () => {
  const get = { call: c.EXAMPLE.call, contact: {} };
  const list = { calls: [c.EXAMPLE.call, ready.call], next_cursor: null };
  assert.equal(c.readEvents(JSON.stringify(get)).events.length, 1);
  const { events } = c.readEvents(JSON.stringify(list));
  assert.equal(events.length, 2);
  assert.equal(status(events, 'call_analysis.interest'), 'partly');
});

test('bridge works on one item from List Calls', () => {
  const { analysis, outcome } = c.bridgeConfig(c.analyze([ready]).rows);
  const item = c.keepOldFields(withoutOld(ready).call, analysis, outcome);
  assert.deepEqual(item.call_analysis, ready.call.call_analysis);
});

test('missing, empty and list values come out the same in JavaScript and Python', () => {
  const old = { a: { value: true }, b: { value: true }, c: { value: true } };
  const event = { call: { call_analysis: old, call_outcome: { d: { value: 'x', fieldSchema: { type: 'string' } } }, outcomes: [
    { key: 'a', dataType: 'string' },
    { key: 'b', dataType: 'string', value: null },
    { key: 'c', dataType: 'multi_category', value: ['RED', 'BLUE'] },
    { key: 'd', dataType: 'string' },
  ] } };
  const rows = c.analyze([event]).rows;
  const { analysis, outcome } = c.bridgeConfig(rows);
  const js = c.keepOldFields(withoutOld(event), analysis, outcome).call;
  const none = { value: false, details: null };
  assert.deepEqual(js.call_analysis, { a: none, b: none, c: { value: true, details: 'RED, BLUE' } });
  assert.equal(js.call_outcome.d.value, null);
  const code = c.pyFix(rows) + '\nimport sys\nprint(json.dumps(keep_old_fields(json.loads(sys.stdin.read()))))';
  const py = JSON.parse(execFileSync('python3', ['-I', '-c', code], { input: JSON.stringify(withoutOld(event)) })).call;
  assert.deepEqual(py.call_analysis, js.call_analysis);
  assert.deepEqual(py.call_outcome, js.call_outcome);
});

test('explains bad input instead of crashing', () => {
  assert.match(c.readEvents('{"event": "call_en').error, /not complete JSON/);
  assert.match(c.readEvents('{"hello": 1}').error, /no telli call/);
  assert.match(c.readEvents('null').error, /no telli call/);
  assert.equal(c.readEvents('').error, null);
});

test('odd key names cannot break out of the generated code', () => {
  const e = copy(c.EXAMPLE);
  const nasty = 'a"]; throw 1; //\n\'x\\';
  e.call.call_analysis = { [nasty]: { value: true } };
  e.call.outcomes.push({ key: nasty, dataType: 'boolean', value: true });
  const rows = c.analyze([e]).rows;
  const box = { event: withoutOld(e), console };
  vm.runInNewContext(c.jsFix(rows) + '\nkeepOldFields(event, OLD_ANALYSIS, OLD_OUTCOME);', box);
  assert.equal(box.event.call.call_analysis[nasty].value, true);
  const out = execFileSync('python3', ['-I', '-c', c.pyFix(rows) + '\nprint(json.dumps(OLD_ANALYSIS))']);
  assert.deepEqual(JSON.parse(out), [nasty]);
});

test('the customer reply names what to create and what to move', () => {
  const reply = c.customerReply(c.analyze([c.EXAMPLE]).rows);
  assert.match(reply, /- interest \(Boolean, with the reason option on\)/);
  assert.match(reply, /already in the new call\.outcomes list[\s\S]*- custom_lost_reason/);
});

test('counts the days', () => {
  assert.equal(c.daysLeft(new Date(2026, 11, 30)), 33);
  assert.equal(c.daysLeft(new Date(2027, 1, 1)), 0);
});
