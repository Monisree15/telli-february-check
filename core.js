// The checking logic. Plain functions: no network calls, nothing stored.
// index.html loads this file in the browser and test.js loads the same file in Node.

const REMOVAL_DATE = [2027, 1, 1]; // 1 February 2027 (months start at 0)

// ---------- 1. Read what was pasted ----------

// Accepts a call_ended webhook or a Get Call / List Calls response.
// Several can be pasted at once, as a JSON array or one JSON object per line.
function readEvents(text) {
  const clean = text.trim().replace(/^```\w*\s*/, '').replace(/```$/, '').trim();
  if (!clean) return { events: [], error: null };
  let data;
  try {
    data = JSON.parse(clean);
  } catch (first) {
    try {
      data = clean.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    } catch {
      return { events: [], error: 'This is not complete JSON. Copy the whole payload, from the first { to the last }.' };
    }
  }
  const events = unwrap(data);
  if (!events.length) {
    return { events: [], error: 'This JSON has no telli call in it. Paste a call_ended webhook, or a Get Call or List Calls response.' };
  }
  return { events, error: null };
}

// Returns every call found. Webhooks and Get Call nest it under "call", List Calls
// puts an array under "calls", and tools like n8n wrap the whole payload in "body".
function unwrap(item) {
  if (!item || typeof item !== 'object') return [];
  if (Array.isArray(item)) return item.flatMap(unwrap);
  if (item.event === 'contact_status_changed') return [item];
  if (Array.isArray(item.calls)) return item.calls.flatMap(unwrap);
  if (item.call && typeof item.call === 'object') return [item];
  for (const key of ['body', 'payload', 'data']) {
    if (item[key] && typeof item[key] === 'object') return unwrap(item[key]);
  }
  if ('call_id' in item || 'call_analysis' in item || 'call_outcome' in item || 'outcomes' in item) {
    return [{ event: 'call_ended', call: item }];
  }
  return [];
}

// ---------- 2. Compare old fields with the new one ----------

// Old results that telli also sends somewhere else, in a similar but not identical form.
const RELATED = {
  appointment: 'If you only need real bookings, telli also sends them in call.appointments.',
  voicemail: 'telli also sends this as call.status = "voicemail".',
  transfer: 'telli also sends transfer details in call.transfer.',
};

function analyze(events) {
  const rows = new Map();
  const notes = { calls: 0, noOutcomesField: 0, outcomesNull: 0, contactStatus: 0, callStatus: false, bookedSlot: false };

  for (const event of events) {
    if (event.event === 'contact_status_changed') { notes.contactStatus++; continue; }
    const call = event.call;
    notes.calls++;
    if (call.call_status != null) notes.callStatus = true;
    if (call.booked_slot_for != null) notes.bookedSlot = true;

    const known = Array.isArray(call.outcomes);
    if (call.outcomes === undefined) notes.noOutcomesField++;
    else if (!known) notes.outcomesNull++;
    const byKey = new Map(known ? call.outcomes.map(o => [o.key, o]) : []);

    for (const source of ['call_analysis', 'call_outcome']) {
      for (const [key, old] of Object.entries(call[source] ?? {})) {
        const id = `${source}.${key}`;
        if (!rows.has(id)) {
          rows.set(id, {
            id, source, key, related: source === 'call_analysis' ? RELATED[key] ?? null : null,
            type: 'boolean', usesReason: false, schema: null,
            matched: 0, missing: 0, differs: 0, unknown: 0, missingAgents: new Set(), oldValue: null, newValue: null,
          });
        }
        const row = rows.get(id);
        if (source === 'call_outcome') {
          row.schema = old?.fieldSchema ?? row.schema;
          row.type = typeFromSchema(row.schema);
          row.usesReason ||= Boolean(old?.reason);
        } else {
          row.usesReason ||= Boolean(old?.details);
        }
        row.oldValue ??= old?.value ?? null;

        const fresh = byKey.get(key);
        if (!known) row.unknown++;
        else if (!fresh) { row.missing++; if (call.agent_id) row.missingAgents.add(call.agent_id); }
        else {
          row.matched++;
          row.newValue ??= fresh.value ?? null;
          const comparable = source === 'call_outcome' || fresh.dataType === 'boolean';
          if (comparable && JSON.stringify(fresh.value ?? null) !== JSON.stringify(old?.value ?? null)) row.differs++;
        }
      }
    }
  }

  for (const row of rows.values()) {
    row.status =
      row.missing && row.matched ? 'partly' :
      row.missing ? 'stops' :
      row.differs ? 'differs' :
      row.matched ? 'ready' : 'unknown';
  }
  return { rows: [...rows.values()], notes };
}

function typeFromSchema(schema) {
  if (!schema) return 'string';
  if (schema.type === 'array') return 'multi_category';
  if (schema.enum) return 'category';
  return schema.type === 'integer' ? 'number' : schema.type ?? 'string';
}

const TYPE_NAMES = { boolean: 'Boolean', string: 'Text', number: 'Number', category: 'Category', multi_category: 'Multi Category' };

// ---------- 3. The bridge: keeps old fields alive after the removal ----------

// The page prints this exact function for customers, so what they copy is what the tests run.
function keepOldFields(event, oldAnalysis, oldOutcome) {
  const call = event.call ?? event;
  if (!Array.isArray(call.outcomes)) return event;
  const byKey = new Map(call.outcomes.map(o => [o.key, o]));

  for (const key of oldAnalysis) {
    if (call.call_analysis?.[key]) continue; // telli still sends it
    const o = byKey.get(key);
    if (!o) { console.warn(`No telli outcome named "${key}" yet`); continue; }
    const text = Array.isArray(o.value) ? o.value.join(', ') : String(o.value);
    const entry = o.dataType === 'boolean'
      ? { value: o.value === true, details: o.reason ?? null }
      : { value: o.value != null, details: o.value == null ? null : text }; // != null also catches a missing value
    call.call_analysis = { ...call.call_analysis, [key]: entry };
  }

  for (const [key, fieldSchema] of Object.entries(oldOutcome)) {
    if (call.call_outcome?.[key]) continue; // telli still sends it
    const o = byKey.get(key);
    if (!o) { console.warn(`No telli outcome named "${key}" yet`); continue; }
    const entry = { value: o.value ?? null, fieldSchema };
    if (o.reason) entry.reason = o.reason;
    call.call_outcome = { ...call.call_outcome, [key]: entry };
  }
  return event;
}

// Runs the bridge on a copy of the call as it would look after 1 February.
function rehearse(event, rows) {
  const after = structuredClone(event);
  delete after.call.call_analysis;
  delete after.call.call_outcome;
  const { analysis, outcome } = bridgeConfig(rows);
  const warn = console.warn;
  console.warn = () => {};
  try { keepOldFields(after, analysis, outcome); } finally { console.warn = warn; }
  return after;
}

function bridgeConfig(rows) {
  return {
    analysis: rows.filter(r => r.source === 'call_analysis').map(r => r.key),
    outcome: Object.fromEntries(rows.filter(r => r.source === 'call_outcome').map(r => [r.key, r.schema ?? { type: 'string' }])),
  };
}

// ---------- 4. Copy-ready fixes ----------

function jsFix(rows) {
  const { analysis, outcome } = bridgeConfig(rows);
  return `// Keeps call_analysis and call_outcome working after telli removes them.
// Safe to add today: while telli still sends the old fields, it leaves them alone.
const OLD_ANALYSIS = ${JSON.stringify(analysis)};
const OLD_OUTCOME = ${JSON.stringify(outcome, null, 2)};

${keepOldFields.toString()}

// In your webhook handler, after you verify the signature and parse the body:
// event = keepOldFields(event, OLD_ANALYSIS, OLD_OUTCOME);
// If you use the API, pass it the Get Call response, or each item in "calls" from List Calls.
`;
}

function pyFix(rows) {
  const { analysis, outcome } = bridgeConfig(rows);
  return `# Keeps call_analysis and call_outcome working after telli removes them.
# Safe to add today: while telli still sends the old fields, it leaves them alone.
import json
import logging

OLD_ANALYSIS = json.loads(${JSON.stringify(JSON.stringify(analysis))})
OLD_OUTCOME = json.loads(${JSON.stringify(JSON.stringify(outcome))})


def keep_old_fields(event):
    call = event.get("call", event)
    if not isinstance(call.get("outcomes"), list):
        return event
    by_key = {o["key"]: o for o in call["outcomes"]}

    analysis = dict(call.get("call_analysis") or {})
    for key in OLD_ANALYSIS:
        if analysis.get(key):
            continue  # telli still sends it
        o = by_key.get(key)
        if o is None:
            logging.warning("No telli outcome named %s yet", key)
        elif o.get("dataType") == "boolean":
            analysis[key] = {"value": o.get("value") is True, "details": o.get("reason")}
        else:
            value = o.get("value")
            text = ", ".join(map(str, value)) if isinstance(value, list) else str(value)
            analysis[key] = {"value": value is not None, "details": None if value is None else text}
    if analysis:
        call["call_analysis"] = analysis

    outcome = dict(call.get("call_outcome") or {})
    for key, schema in OLD_OUTCOME.items():
        if outcome.get(key):
            continue  # telli still sends it
        o = by_key.get(key)
        if o is None:
            logging.warning("No telli outcome named %s yet", key)
            continue
        outcome[key] = {"value": o.get("value"), "fieldSchema": schema}
        if o.get("reason"):
            outcome[key]["reason"] = o["reason"]
    if outcome:
        call["call_outcome"] = outcome
    return event


# In your webhook handler, after you verify the signature and parse the body:
# event = keep_old_fields(event)
# If you use the API, pass it the Get Call response, or each item in "calls" from List Calls.
`;
}

function makeFix(rows) {
  return rows.map(r => `${r.id}\n{{get(map(1.call.outcomes; "value"; "key"; ${JSON.stringify(r.key)}); 1)}}`).join('\n\n')
    + '\n\nIf your webhook is not module 1 in the scenario, change the 1 before .call to its number.';
}

function n8nFix(rows) {
  return rows.map(r => `${r.id}\n{{ $json.body.call.outcomes?.find(o => o.key === ${JSON.stringify(r.key)})?.value }}`).join('\n\n');
}

function zapierFix(rows) {
  const keys = [...new Set(rows.map(r => r.key))];
  return `// Trigger: Webhooks by Zapier, "Catch Raw Hook".
// Add a "Code by Zapier" JavaScript step. Under Input Data, set body to the Raw Body.
const { call } = JSON.parse(inputData.body);
const pick = key => (call.outcomes ?? []).find(o => o.key === key)?.value ?? null;

output = {
${keys.map(k => `  ${JSON.stringify(k)}: pick(${JSON.stringify(k)}),`).join('\n')}
};
`;
}

// ---------- 5. The reply a support person can send ----------

function customerReply(rows) {
  const create = rows.filter(r => r.status === 'stops' || r.status === 'partly');
  const move = rows.filter(r => r.status === 'ready' || r.status === 'differs');
  const lines = [
    'Hi,',
    '',
    'Thank you for sending your webhook. I checked it against the change on 1 February 2027, when telli stops sending call_analysis and call_outcome. Everything still works today, and there is time to switch.',
  ];
  let step = 1;
  if (create.length) {
    lines.push('', `${step++}. In telli, open Outcomes and create ${create.length === 1 ? 'this one' : 'these'}. Without ${create.length === 1 ? 'it, this result stops' : 'them, these results stop'} on 1 February:`);
    for (const r of create) {
      const agents = r.status === 'partly' ? `, for ${r.missingAgents.size === 1 ? 'the agent' : 'the agents'} still missing it` : '';
      lines.push(`   - ${r.key} (${TYPE_NAMES[r.type] ?? 'Text'}${r.usesReason ? ', with the reason option on' : ''})${agents}`);
    }
  }
  if (move.length) {
    lines.push('', `${step++}. ${move.length === 1 ? 'This result is' : 'These results are'} already in the new call.outcomes list. Point your system there, and look ${move.length === 1 ? 'it up by its key, not its position' : 'them up by key, not by position'}:`);
    for (const r of move) lines.push(`   - ${r.key}${r.status === 'differs' ? ' (the new value differs from the old one, so please check its instructions in telli)' : ''}`);
  }
  if (create.length || move.length) {
    lines.push('', `${step++}. Make one test call, then send me the new webhook. I'll check it again with you.`);
    lines.push('', 'If your developer cannot change this before February, I can share a short function that keeps the old fields working in the meantime.');
  } else {
    lines.push('', 'I need a newer webhook to finish the check. Could you send one from a call where telli recorded results?');
  }
  return lines.join('\n');
}

function daysLeft(today = new Date()) {
  const start = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.round((Date.UTC(...REMOVAL_DATE) - start) / 86400000);
}

// Shaped like the call_ended example in telli's docs, shortened. All values are made up.
const EXAMPLE = {
  event: 'call_ended',
  call: {
    call_id: 'call-0001',
    agent_id: 'agent-berlin',
    call_status: 'COMPLETED',
    state: 'ended',
    status: 'connected',
    follow_up: null,
    call_analysis: {
      appointment: { value: true, details: '2027-01-18T15:30:00Z' },
      interest: { value: true, details: 'Wants to buy an ice cream machine.' },
    },
    call_outcome: {
      custom_lost_reason: {
        value: 'PRODUCT_TOO_EXPENSIVE',
        fieldSchema: { type: 'string', enum: ['PRODUCT_TOO_EXPENSIVE', 'CHOSE_COMPETITOR', 'NOT_INTERESTED'] },
        reason: 'The contact said the price was too high.',
      },
    },
    outcomes: [
      { key: 'custom_lost_reason', dataType: 'category', value: 'PRODUCT_TOO_EXPENSIVE', reason: 'The contact said the price was too high.' },
    ],
    booked_slot_for: null,
    appointments: [],
  },
};

if (typeof module !== 'undefined') {
  module.exports = { readEvents, analyze, keepOldFields, rehearse, bridgeConfig, jsFix, pyFix, makeFix, n8nFix, zapierFix, customerReply, daysLeft, TYPE_NAMES, EXAMPLE };
}
