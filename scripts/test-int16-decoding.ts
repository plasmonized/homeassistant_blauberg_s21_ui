import assert from "node:assert/strict";
import {
  decodeRegisterValue,
  encodeRegisterValue,
  repairUnsignedInt16Value,
} from "../server/lib/modbus-value";

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

test("decodes negative S21 int16 temperatures with scale 10", () => {
  assert.equal(decodeRegisterValue(65535, "int16", 10), -0.1);
  assert.equal(decodeRegisterValue(65531, "int16", 10), -0.5);
  assert.equal(decodeRegisterValue(65436, "int16", 10), -10);
  assert.equal(decodeRegisterValue(65286, "int16", 10), -25);
  assert.equal(decodeRegisterValue(32768, "int16", 10), -3276.8);
});

test("decodes zero and positive S21 int16 temperatures with scale 10", () => {
  assert.equal(decodeRegisterValue(0, "int16", 10), 0);
  assert.equal(decodeRegisterValue(8, "int16", 10), 0.8);
  assert.equal(decodeRegisterValue(225, "int16", 10), 22.5);
  assert.equal(decodeRegisterValue(32767, "int16", 10), 3276.7);
});

test("keeps already-signed negative int16 values intact", () => {
  assert.equal(decodeRegisterValue(-5, "int16", 10), -0.5);
  assert.equal(decodeRegisterValue(-100, "int16", 10), -10);
});

test("does not sign-extend uint16 or enum registers", () => {
  assert.equal(decodeRegisterValue(65535, "uint16", 1), 65535);
  assert.equal(decodeRegisterValue(40000, "uint16", 1), 40000);
  assert.equal(decodeRegisterValue(3, "enum", 1), 3);
});

test("decodes bool registers", () => {
  assert.equal(decodeRegisterValue(1, "bool", 1), true);
  assert.equal(decodeRegisterValue(0, "bool", 1), false);
});

test("encodes signed int16 values to two's complement uint16 for Modbus writes", () => {
  assert.equal(encodeRegisterValue(-0.1, "int16", 10), 65535);
  assert.equal(encodeRegisterValue(-10, "int16", 10), 65436);
  assert.equal(encodeRegisterValue(21.5, "int16", 10), 215);
  assert.equal(encodeRegisterValue(2, "uint16", 1), 2);
});

test("repairs previously stored unsigned int16 temperature readings", () => {
  assert.equal(repairUnsignedInt16Value(6553.5, "int16", 10), -0.1);
  assert.equal(repairUnsignedInt16Value(6553.1, "int16", 10), -0.5);
  assert.equal(repairUnsignedInt16Value(6543.6, "int16", 10), -10);
  assert.equal(repairUnsignedInt16Value(3276.8, "int16", 10), -3276.8);
  assert.equal(repairUnsignedInt16Value(65535, "int16", 1), -1);
});

test("leaves valid int16 and uint16 readings untouched and is idempotent", () => {
  for (const valid of [-25, -0.5, 0, 0.8, 20.1, 3276.7]) {
    assert.equal(repairUnsignedInt16Value(valid, "int16", 10), valid);
  }
  assert.equal(repairUnsignedInt16Value(6553.5, "uint16", 10), 6553.5);
  assert.equal(repairUnsignedInt16Value(50000, "uint16", 1), 50000);
  const once = repairUnsignedInt16Value(6553.1, "int16", 10);
  assert.equal(repairUnsignedInt16Value(once, "int16", 10), once);
});

console.log(`All ${passed} int16 decoding tests passed.`);
