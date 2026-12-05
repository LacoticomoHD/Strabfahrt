import test from 'node:test';
import assert from 'node:assert/strict';
import { reportUnits, unitsForMap } from '../api/_live.mjs';
import { unitsSeen } from '../api/_kvv.mjs';

test('Doppeltraktion: Meldung gilt heute live und bleibt gelernt, "nur eines" hebt es auf', () => {
  assert.equal(reportUnits('fahrt-a', 2, 'x').ok, true);
  assert.equal(unitsForMap().u['fahrt-a'], 2);
  // Der KVV meldet 1: das darf die Meldung nicht löschen
  unitsSeen.set('fahrt-a', { n: 1, at: Date.now() });
  assert.equal(unitsForMap().u['fahrt-a'], 2);
  assert.equal(reportUnits('fahrt-a', 1, 'y').ok, true);
  const m = unitsForMap();
  assert.equal(m.u['fahrt-a'], undefined);
  assert.equal(m.ul['fahrt-a'], undefined);
});

test('Doppeltraktion: höchstens 20 Meldungen pro Stunde je Absender', () => {
  for (let i = 0; i < 20; i++) reportUnits(`f${i}`, 2, 'viel');
  assert.equal(reportUnits('f-extra', 2, 'viel').ok, false);
});
