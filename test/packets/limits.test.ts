import assert from 'node:assert/strict';
import test from 'node:test';
import { Answer } from '../../src/packets/answer.ts';
import { Job } from '../../src/packets/job.ts';
import { PacketRecord } from '../../src/packets/record.ts';
import { Receipt } from '../../src/packets/receipt.ts';
import { checkStructuredOutputLimits } from '../../src/packets/limits.ts';

test('packet schemas fit structured output limits', () => {
  for (const schema of [PacketRecord, Job, Answer, Receipt]) assert.deepEqual(checkStructuredOutputLimits(schema), []);
});

test('limits report forbidden keywords in traversal order and pointer paths', () => {
  assert.deepEqual(checkStructuredOutputLimits({ allOf: [{ type: 'object' }] }), ['uses allOf at /allOf']);
  assert.deepEqual(checkStructuredOutputLimits({ if: {}, then: {} }), ['uses if/then/else at /if']);
  assert.deepEqual(checkStructuredOutputLimits({ then: {}, else: {} }), ['uses if/then/else at /then']);
  assert.deepEqual(checkStructuredOutputLimits({ type: 'object', properties: { a: { anyOf: [{ allOf: [{}] }, { else: {} }] } } }), ['uses allOf at /properties/a/anyOf/0/allOf', 'uses if/then/else at /properties/a/anyOf/1/else']);
  assert.deepEqual(checkStructuredOutputLimits({ type: 'object', properties: { 'a/b': { allOf: [{}] } } }), ['uses allOf at /properties/a/b/allOf']);
  assert.deepEqual(checkStructuredOutputLimits(true), []);
  assert.deepEqual(checkStructuredOutputLimits({ items: [{ allOf: [{}] }], prefixItems: [{ else: {} }], $defs: { x: { if: {} } } }), ['uses allOf at /items/0/allOf', 'uses if/then/else at /prefixItems/0/else', 'uses if/then/else at /$defs/x/if']);
});

function chain(levels: number): any {
  let node: any = { type: 'object', properties: {} };
  for (let i = 1; i < levels; i++) node = { type: 'object', properties: { next: node } };
  return node;
}

test('limits count object nesting through wrapper schemas', () => {
  assert.deepEqual(checkStructuredOutputLimits(chain(10)), []);
  assert.deepEqual(checkStructuredOutputLimits(chain(11)), ['nests 11 levels, more than 10']);
  const wrapped: any = chain(11);
  wrapped.properties.next = { anyOf: [wrapped.properties.next, { type: 'null' }] };
  assert.deepEqual(checkStructuredOutputLimits(wrapped), ['nests 11 levels, more than 10']);
  assert.deepEqual(checkStructuredOutputLimits({ ...chain(11), if: {} }), ['uses if/then/else at /if', 'nests 11 levels, more than 10']);
});

test('limits count properties across object schemas', () => {
  const properties = Object.fromEntries(Array.from({ length: 5001 }, (_, i) => [`p${i}`, { type: 'string' }]));
  assert.deepEqual(checkStructuredOutputLimits({ type: 'object', properties }), ['has 5001 properties, more than 5,000']);
  delete properties.p5000;
  assert.deepEqual(checkStructuredOutputLimits({ type: 'object', properties }), []);
});

test('limits ignore non-schema values and count only object schema properties', () => {
  for (const schema of [null, [], 42, 'text']) assert.deepEqual(checkStructuredOutputLimits(schema), []);
  assert.deepEqual(checkStructuredOutputLimits({ type: 'string', properties: { a: { type: 'object', properties: {} } } }), []);
  const properties = Object.fromEntries(Array.from({ length: 5001 }, (_, i) => [`p${i}`, { type: 'string' }]));
  assert.deepEqual(checkStructuredOutputLimits({ type: 'string', properties }), []);
  assert.deepEqual(checkStructuredOutputLimits({ type: 'object', properties: null, items: null, $defs: null }), []);
  assert.deepEqual(checkStructuredOutputLimits({ type: 'object', properties: [], items: 42, $defs: [] }), []);
});

test('limits traverse scalar and array children in keyword order', () => {
  const schema = { items: { allOf: [{}] }, prefixItems: [{ then: {} }], anyOf: [{ else: {} }], allOf: [{ if: {} }], $defs: { leaf: { allOf: [{}] } } };
  assert.deepEqual(checkStructuredOutputLimits(schema), [
    'uses allOf at /allOf',
    'uses allOf at /items/allOf',
    'uses if/then/else at /prefixItems/0/then',
    'uses if/then/else at /anyOf/0/else',
    'uses if/then/else at /allOf/0/if',
    'uses allOf at /$defs/leaf/allOf',
  ]);
});
