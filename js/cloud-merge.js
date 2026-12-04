/**
 * cloud-merge.js
 *
 * Verlustarme Zusammenführung lokaler und zentraler KAJO-Datenstände.
 * Mit Basisstand werden Änderungen und Löschungen als Drei-Wege-Abgleich
 * erkannt. Ohne Basisstand erfolgt ein konservativer Zwei-Wege-Abgleich:
 * neue Datensätze werden ergänzt, widersprüchliche Felder blockieren den Upload.
 */

const MISSING = Symbol('missing');

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
    return value === MISSING ? MISSING : value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (isObject(value)) {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
    }
    return value;
}

function equal(left, right) {
    if (left === MISSING || right === MISSING) return left === right;
    return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

/**
 * Garmin-Analyse-Cache-Zeitstempel sind geräteabhängige Steuerungsmetadaten.
 * Wenn beide Geräte denselben Cache-Inhalt geprüft haben, darf ein abweichender
 * Prüfzeitpunkt den fachlichen Datenabgleich nicht blockieren. Es gilt jeweils
 * der spätere gültige Zeitpunkt.
 */
function mergeGarminAnalysisTimestamp(local, cloud, path) {
    if (!/\.garminAnalysis\.(?:checkedAt|retryAfter)$/.test(path)) return null;
    const toTimestamp = value => {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string' && value.trim()) {
            const numeric = Number(value);
            if (Number.isFinite(numeric)) return numeric;
            const parsed = Date.parse(value);
            if (Number.isFinite(parsed)) return parsed;
        }
        return null;
    };
    const localTime = toTimestamp(local);
    const cloudTime = toTimestamp(cloud);
    if (localTime === null || cloudTime === null) return null;
    return localTime >= cloudTime ? clone(local) : clone(cloud);
}

function itemKey(item) {
    if (item === null || typeof item !== 'object') return 'value:' + JSON.stringify(item);
    if (item.id != null) return 'id:' + String(item.id);
    if (item.garmin_activity_id != null) return 'garmin:' + String(item.garmin_activity_id);
    if (item.weekStartDate) return 'week:' + String(item.weekStartDate);
    if (item.startDate && item.endDate) return 'period:' + item.startDate + ':' + item.endDate;
    if (item.date && (item.type || item.discipline || item.exercise || item.startTime)) {
        return 'date:' + [item.date, item.startTime || '', item.type || '',
            item.discipline || '', item.exercise || '', item.format || ''].join('|');
    }
    if (item.discipline && item.format) {
        return 'result:' + [item.discipline, item.format, item.partner || ''].join('|');
    }
    return 'json:' + JSON.stringify(stable(item));
}

function mergeArray(base, local, cloud, hasBase, path, conflicts, resolutions = {}) {
    const baseArray = Array.isArray(base) ? base : [];
    const localArray = Array.isArray(local) ? local : [];
    const cloudArray = Array.isArray(cloud) ? cloud : [];

    // Primitive arrays (z. B. Symptome oder Fokus-Tags) werden als Mengen
    // zusammengeführt; Ergänzungen und Löschungen beider Seiten bleiben erhalten.
    const primitive = [...baseArray, ...localArray, ...cloudArray].every(value =>
        value === null || ['string', 'number', 'boolean'].includes(typeof value)
    );
    if (primitive) {
        if (!hasBase) {
            const values = new Map();
            [...cloudArray, ...localArray].forEach(value => values.set(JSON.stringify(value), value));
            return [...values.values()];
        }
        const baseMap = new Map(baseArray.map(value => [JSON.stringify(value), value]));
        const localMap = new Map(localArray.map(value => [JSON.stringify(value), value]));
        const cloudMap = new Map(cloudArray.map(value => [JSON.stringify(value), value]));
        const result = new Map();
        for (const [key, value] of baseMap) {
            if (localMap.has(key) && cloudMap.has(key)) result.set(key, value);
        }
        for (const [key, value] of localMap) if (!baseMap.has(key)) result.set(key, value);
        for (const [key, value] of cloudMap) if (!baseMap.has(key)) result.set(key, value);
        return [...result.values()];
    }

    const toMap = values => {
        const map = new Map();
        const occurrences = new Map();
        for (const value of values) {
            const baseKey = itemKey(value);
            const occurrence = (occurrences.get(baseKey) || 0) + 1;
            occurrences.set(baseKey, occurrence);
            // Doppelte Identitäten bleiben als getrennte Einträge erhalten,
            // statt beim Map-Aufbau unbemerkt überschrieben zu werden.
            map.set(occurrence === 1 ? baseKey : baseKey + '#duplicate:' + occurrence, value);
        }
        return map;
    };
    const baseMap = toMap(baseArray);
    const localMap = toMap(localArray);
    const cloudMap = toMap(cloudArray);
    const keys = new Set([...baseMap.keys(), ...localMap.keys(), ...cloudMap.keys()]);
    const merged = [];
    for (const key of keys) {
        const b = baseMap.has(key) ? baseMap.get(key) : MISSING;
        const l = localMap.has(key) ? localMap.get(key) : MISSING;
        const c = cloudMap.has(key) ? cloudMap.get(key) : MISSING;
        const value = mergeNode(b, l, c, hasBase && b !== MISSING, path + '[' + key + ']', conflicts, resolutions);
        if (value !== MISSING && value !== undefined) merged.push(value);
    }
    return merged;
}

function mergeNode(base, local, cloud, hasBase, path, conflicts, resolutions = {}) {
    // Der tägliche Self-Check-in bleibt geräte-lokal. Gesundheitsdaten liegen
    // separat unter `health` und werden regulär aus der Cloud übernommen.
    // Diese Regel gilt auch bei vorhandener Basis und expliziten Konfliktwahlen.
    if (path === 'checkins') return clone(local);
    if (Object.prototype.hasOwnProperty.call(resolutions, path)) return resolutions[path] === 'cloud' ? clone(cloud) : clone(local);
    if (hasBase) {
        if (equal(local, base)) return clone(cloud);
        if (equal(cloud, base)) return clone(local);
        if (equal(local, cloud)) return clone(local);
    } else {
        if (local === MISSING) return clone(cloud);
        if (cloud === MISSING) return clone(local);
        // Ohne gespeicherten gemeinsamen Basisstand lässt sich null nicht sicher
        // als bewusste Löschung interpretieren. Der vorhandene Inhalt bleibt daher
        // erhalten; spätere Löschungen werden mit dem Basisstand eindeutig erkannt.
        if (local === null && cloud !== null) return clone(cloud);
        if (cloud === null && local !== null) return clone(local);
        if (equal(local, cloud)) return clone(local);
    }

    const mergedCacheTimestamp = mergeGarminAnalysisTimestamp(local, cloud, path);
    if (mergedCacheTimestamp !== null) return mergedCacheTimestamp;

    if (local === MISSING || cloud === MISSING) {
        conflicts.push(path + ' (Löschung gegen Änderung)');
        return clone(local);
    }

    if (Array.isArray(local) && Array.isArray(cloud)) {
        return mergeArray(hasBase ? base : [], local, cloud, hasBase, path, conflicts, resolutions);
    }

    if (isObject(local) && isObject(cloud)) {
        const baseObject = hasBase && isObject(base) ? base : {};
        const keys = new Set([...Object.keys(baseObject), ...Object.keys(local), ...Object.keys(cloud)]);
        const result = {};
        for (const key of keys) {
            const b = Object.prototype.hasOwnProperty.call(baseObject, key) ? baseObject[key] : MISSING;
            const l = Object.prototype.hasOwnProperty.call(local, key) ? local[key] : MISSING;
            const c = Object.prototype.hasOwnProperty.call(cloud, key) ? cloud[key] : MISSING;
            const value = mergeNode(b, l, c, hasBase && b !== MISSING, path ? path + '.' + key : key, conflicts, resolutions);
            if (value !== MISSING && value !== undefined) result[key] = value;
        }
        return result;
    }

    conflicts.push(path + ' (abweichende Werte)');
    return clone(local);
}


/**
 * Automatische Konfliktlösung ausschließlich für unkritische Garmin-Importmetadaten.
 * Fachliche Aktivitätsdaten (Name, Startzeit, Dauer, Distanz, Sportart, Notizen,
 * Belastungswerte und Telemetrie) werden bewusst nie automatisch entschieden.
 */
export function getSafeCloudConflictResolutions(conflictPaths, localSnapshot, cloudSnapshot) {
    const resolutions = {};
    const readPath = (root, path) => {
        let value = root;
        for (const token of path.split('.')) {
            if (value == null) return undefined;
            const bracketIndex = token.indexOf('[');
            const property = bracketIndex < 0 ? token : token.slice(0, bracketIndex);
            value = value[property];
            if (bracketIndex >= 0) {
                if (!token.endsWith(']') || !Array.isArray(value)) return undefined;
                const key = token.slice(bracketIndex + 1, -1).replace(/^id:/, '');
                value = value.find(item => String(item?.id) === key);
            }
        }
        return value;
    };
    for (const rawPath of Array.isArray(conflictPaths) ? conflictPaths : []) {
        const path = String(rawPath).split(' (')[0];
        // Der Importzeitpunkt ist nur ein technischer Zeitstempel, kein Trainingswert.
        const isImportTimestamp = path === 'garminJsonImportedAt'
            || (path.startsWith('activities[') && path.endsWith('].garminJsonImportedAt'));
        if (!isImportTimestamp) continue;
        const localValue = readPath(localSnapshot, path);
        const cloudValue = readPath(cloudSnapshot, path);
        const localTime = typeof localValue === 'string' ? Date.parse(localValue) : NaN;
        const cloudTime = typeof cloudValue === 'string' ? Date.parse(cloudValue) : NaN;
        if (!Number.isFinite(localTime) || !Number.isFinite(cloudTime)) continue;
        resolutions[path] = localTime >= cloudTime ? 'local' : 'cloud';
    }
    return resolutions;
}

export function mergeCloudSnapshots(baseSnapshot, localSnapshot, cloudSnapshot, resolutions = {}) {
    if (!localSnapshot || typeof localSnapshot !== 'object' || Array.isArray(localSnapshot)) {
        throw new Error('Der lokale KAJO-Datenstand ist ungültig.');
    }
    if (!cloudSnapshot || typeof cloudSnapshot !== 'object' || Array.isArray(cloudSnapshot)) {
        throw new Error('Der Cloud-Datenstand ist ungültig.');
    }
    const hasBase = Boolean(baseSnapshot && typeof baseSnapshot === 'object' && !Array.isArray(baseSnapshot));
    const conflicts = [];
    const snapshot = mergeNode(
        hasBase ? baseSnapshot : {},
        localSnapshot,
        cloudSnapshot,
        hasBase,
        '',
        conflicts,
        resolutions
    );
    return {
        snapshot,
        conflicts: [...new Set(conflicts)],
        hasBase
    };
}

/**
 * Ergänzt das aus Aktivitäten abgeleitete Cloud-Metadatum konsistent.
 * Der lokale Storage-Snapshot enthält activityIds absichtlich nicht; vor
 * Vergleichen mit Cloud-Snapshots muss das Feld daher rekonstruiert werden.
 */
export function withCloudActivityIds(snapshot, activityIds) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        throw new Error('Der lokale KAJO-Datenstand ist ungültig.');
    }
    return { ...snapshot, activityIds: Array.isArray(activityIds) ? [...activityIds] : [] };
}

export function cloudSnapshotsEqual(left, right) {
    return equal(left, right);
}

/**
 * Ermittelt einen flachen JSON-Patch, der den aktuellen Cloud-Snapshot in
 * den gewünschten Zustand überführt. Nicht geänderte Top-Level-Bereiche
 * werden bewusst ausgelassen und bleiben serverseitig unangetastet.
 */
export function createCloudSnapshotPatch(targetSnapshot, currentSnapshot) {
    if (!targetSnapshot || typeof targetSnapshot !== 'object' || Array.isArray(targetSnapshot)
        || !currentSnapshot || typeof currentSnapshot !== 'object' || Array.isArray(currentSnapshot)) {
        throw new Error('Für einen Cloud-Patch werden zwei gültige Snapshot-Objekte benötigt.');
    }
    const patch = {};
    for (const [key, value] of Object.entries(targetSnapshot)) {
        if (!equal(value, currentSnapshot[key])) patch[key] = value;
    }
    return patch;
}

/**
 * Builds the snapshot payload for cloud persistence. Daily self-check-ins are
 * intentionally device-local and must never be uploaded from this device.
 */
export function createCloudSnapshotForUpload(snapshot, activityIds) {
    const { checkins: _deviceLocalCheckins, ...cloudSnapshotData } = snapshot || {};
    return {
        ...cloudSnapshotData,
        activityIds,
        activities: []
    };
}
