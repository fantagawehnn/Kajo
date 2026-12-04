import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const sourcePath = fileURLToPath(new URL('../js/cloud-merge.js', import.meta.url));
const source = readFileSync(sourcePath, 'utf8')
    .replace(/export function/g, 'function')
    + '\nmodule.exports = { mergeCloudSnapshots, createCloudSnapshotForUpload };';

const { mergeCloudSnapshots, createCloudSnapshotForUpload } = (() => {
    const sandbox = { module: { exports: {} } };
    vm.runInNewContext(source, sandbox, { filename: 'cloud-merge.js' });
    return sandbox.module.exports;
})();

test('keeps only self-checkins local while taking health data from cloud', () => {
    const base = {
        checkins: { '2026-11-30': { fatigue: 2, sleepQuality: 4 } },
        health: { hrv: 55 },
        activities: [{ id: 'old', name: 'Old' }]
    };
    const local = {
        checkins: { '2026-12-01': { fatigue: 5, sleepQuality: 2 } },
        health: { hrv: 40 },
        activities: [{ id: 'local', name: 'Local' }]
    };
    const cloud = {
        checkins: { '2026-11-30': { fatigue: 1, sleepQuality: 5 } },
        health: { hrv: 62, restingHeartRate: 48 },
        activities: [{ id: 'cloud', name: 'Cloud' }]
    };

    const result = mergeCloudSnapshots(base, local, cloud);

    assert.deepEqual(JSON.parse(JSON.stringify(result.snapshot.checkins)), local.checkins);
    assert.deepEqual(JSON.parse(JSON.stringify(result.snapshot.health)), cloud.health);
    assert.deepEqual(JSON.parse(JSON.stringify(result.snapshot.activities)), cloud.activities);
    assert.equal(result.conflicts.some(path => path.startsWith('checkins')), false);
});

test('local checkins stay local even if a saved conflict choice says cloud', () => {
    const local = { checkins: { today: { fatigue: 3 } }, health: {} };
    const cloud = { checkins: { today: { fatigue: 1 } }, health: { hrv: 60 } };
    const result = mergeCloudSnapshots(null, local, cloud, { checkins: 'cloud' });

    assert.deepEqual(JSON.parse(JSON.stringify(result.snapshot.checkins)), local.checkins);
    assert.deepEqual(JSON.parse(JSON.stringify(result.snapshot.health)), cloud.health);
});


test('never uploads daily self-checkins in a cloud snapshot', () => {
    const localSnapshot = {
        checkins: { today: { fatigue: 4 } },
        health: { hrv: 58 },
        profile: { name: 'Athlete' },
        activities: [{ id: 'legacy' }]
    };
    const payload = createCloudSnapshotForUpload(localSnapshot, ['garmin-1']);

    assert.equal(Object.prototype.hasOwnProperty.call(payload, 'checkins'), false);
    assert.deepEqual(JSON.parse(JSON.stringify(payload.health)), localSnapshot.health);
    assert.deepEqual(JSON.parse(JSON.stringify(payload.profile)), localSnapshot.profile);
    assert.deepEqual(JSON.parse(JSON.stringify(payload.activityIds)), ['garmin-1']);
    assert.deepEqual(JSON.parse(JSON.stringify(payload.activities)), []);
    assert.deepEqual(localSnapshot.checkins, { today: { fatigue: 4 } });
});
