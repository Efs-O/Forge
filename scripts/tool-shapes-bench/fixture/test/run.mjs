import assert from 'node:assert/strict';
import { greet } from '../src/greet.js';
import { add, sub, mul } from '../src/math.js';
import { config } from '../src/config.js';

assert.equal(greet('Ada'), 'Hello, Ada!');
assert.equal(add(2, 3), 5);
assert.equal(sub(5, 3), 2);
assert.equal(mul(4, 3), 12);
assert.equal(config.retries, 3);
assert.equal(config.label, 'bench');
console.log('ALL PASS');
