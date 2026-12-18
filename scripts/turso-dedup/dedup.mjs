export const CROSS_SOURCE_TIME_WINDOW_MS = 120_000;
export const CROSS_SOURCE_MAX_DISTANCE_KM = 75.0;
export const CROSS_SOURCE_MAX_MAG_DIFF = 1.5;
export const BULLETIN_REVISION_MAX_DISTANCE_KM = 50.0;

const EARTH_RADIUS_KM = 6371.0;
const KM_PER_DEG_LAT = 111.0;
const PHIVOLCS_BULLETIN_RE = /^(phivolcs_\d{4}_\d{4}_\d{4,6})_B(\d+)(F?)$/i;

const COMPLETENESS_FIELDS = [
  "place",
  "magnitude",
  "mag_type",
  "time_ms",
  "updated_ms",
  "longitude",
  "latitude",
  "depth_km",
  "url",
  "detail_url",
  "status",
  "tsunami",
  "significance",
  "felt",
  "cdi",
  "mmi",
  "alert",
  "nst",
  "dmin",
  "rms",
  "gap",
];

export const MERGEABLE_COLUMNS = [
  "place",
  "magnitude",
  "time_ms",
  "time_iso",
  "longitude",
  "latitude",
  "depth_km",
  "ids",
  "sources",
];

/**
 * Return the coarse source family ('phivolcs' or 'usgs') for an earthquake record.
 */
export function sourceFamily(record) {
  const net = typeof record?.net === "string" ? record.net.trim().toLowerCase() : "";
  const id = typeof record?.id === "string" ? record.id : "";
  if (net === "phivolcs" || id.startsWith("phivolcs_")) {
    return "phivolcs";
  }
  return "usgs";
}

/**
 * Parse USGS-style comma-delimited token strings like ',us1,phivolcs_2,'.
 */
export function parseCsvTokens(raw) {
  if (!raw || typeof raw !== "string") {
    return [];
  }
  const tokens = [];
  const seen = new Set();
  for (const part of raw.split(",")) {
    const cleaned = part.trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      tokens.push(cleaned);
    }
  }
  return tokens;
}

/**
 * Format tokens into a USGS-style comma-wrapped string, or null when empty.
 */
export function formatCsvTokens(tokens) {
  const deduped = [];
  const seen = new Set();
  for (const token of tokens) {
    const cleaned = String(token ?? "").trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      deduped.push(cleaned);
    }
  }
  if (deduped.length === 0) {
    return null;
  }
  return `,${deduped.join(",")},`;
}

/**
 * Compute great-circle distance in kilometers between two WGS84 coordinates.
 */
export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = Math.PI / 180;
  const phi1 = lat1 * toRad;
  const phi2 = lat2 * toRad;
  const dphi = (lat2 - lat1) * toRad;
  const dlambda = (lon2 - lon1) * toRad;
  const sinDphi = Math.sin(dphi / 2);
  const sinDlambda = Math.sin(dlambda / 2);
  const a = sinDphi * sinDphi + Math.cos(phi1) * Math.cos(phi2) * sinDlambda * sinDlambda;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Parse PHIVOLCS bulletin revision IDs such as 'phivolcs_2026_1218_090829_B2F'.
 */
export function parsePhivolcsBulletin(eventId) {
  if (typeof eventId !== "string") {
    return null;
  }
  const match = PHIVOLCS_BULLETIN_RE.exec(eventId);
  if (!match) {
    return null;
  }
  return {
    prefix: match[1].toLowerCase(),
    revision: Number(match[2]),
    isFinal: match[3] ? 1 : 0,
  };
}

function completenessScore(record) {
  let count = 0;
  for (const field of COMPLETENESS_FIELDS) {
    if (record[field] !== null && record[field] !== undefined) {
      count += 1;
    }
  }
  return count;
}

/**
 * Return a comparison tuple where larger values represent a more authoritative record.
 */
export function recordPriority(record) {
  const isNonPhivolcs = sourceFamily(record) !== "phivolcs" ? 1 : 0;
  const bulletin = parsePhivolcsBulletin(record.id);
  return [
    isNonPhivolcs,
    record.updated_ms ?? 0,
    bulletin ? bulletin.revision : 0,
    bulletin ? bulletin.isFinal : 0,
    completenessScore(record),
  ];
}

/**
 * Compare two records by priority (> 0 means `a` has higher priority than `b`).
 */
export function compareRecordPriority(a, b) {
  const pa = recordPriority(a);
  const pb = recordPriority(b);
  for (let i = 0; i < pa.length; i += 1) {
    if (pa[i] !== pb[i]) {
      return pa[i] - pb[i];
    }
  }
  if (a.id === b.id) {
    return 0;
  }
  return String(a.id) < String(b.id) ? 1 : -1;
}

function knownIds(record) {
  const ids = new Set(parseCsvTokens(record.ids));
  if (record.id) {
    ids.add(record.id);
  }
  return ids;
}

function mergeProvenanceIds(primary, secondary) {
  return formatCsvTokens([
    ...parseCsvTokens(primary.ids),
    primary.id,
    ...parseCsvTokens(secondary.ids),
    secondary.id,
  ]);
}

function mergeProvenanceSources(primary, secondary) {
  let primarySources = parseCsvTokens(primary.sources);
  if (primarySources.length === 0 && primary.net) {
    primarySources = [primary.net];
  }
  let secondarySources = parseCsvTokens(secondary.sources);
  if (secondarySources.length === 0 && secondary.net) {
    secondarySources = [secondary.net];
  }
  return formatCsvTokens([...primarySources, ...secondarySources]);
}

/**
 * Combine provenance and backfill missing core fields from `secondary` into `primary`.
 */
export function mergeEarthquakeRecords(primary, secondary) {
  return {
    ...primary,
    place: primary.place ?? secondary.place ?? null,
    magnitude: primary.magnitude ?? secondary.magnitude ?? null,
    time_ms: primary.time_ms ?? secondary.time_ms ?? null,
    time_iso: primary.time_iso ?? secondary.time_iso ?? null,
    longitude: primary.longitude ?? secondary.longitude ?? null,
    latitude: primary.latitude ?? secondary.latitude ?? null,
    depth_km: primary.depth_km ?? secondary.depth_km ?? null,
    ids: mergeProvenanceIds(primary, secondary),
    sources: mergeProvenanceSources(primary, secondary),
  };
}

function withinDistanceKm(a, b, maxDistanceKm) {
  if (
    a.latitude === null ||
    a.latitude === undefined ||
    a.longitude === null ||
    a.longitude === undefined ||
    b.latitude === null ||
    b.latitude === undefined ||
    b.longitude === null ||
    b.longitude === undefined
  ) {
    return null;
  }
  if (Math.abs(a.latitude - b.latitude) > maxDistanceKm / KM_PER_DEG_LAT + 0.1) {
    return null;
  }
  const dist = haversineKm(a.latitude, a.longitude, b.latitude, b.longitude);
  return dist <= maxDistanceKm ? dist : null;
}

/**
 * Return true if two PHIVOLCS records are different bulletin revisions of one event.
 */
export function areSamePhivolcsBulletin(a, b) {
  const parsedA = parsePhivolcsBulletin(a.id);
  const parsedB = parsePhivolcsBulletin(b.id);
  if (!parsedA || !parsedB || parsedA.prefix !== parsedB.prefix) {
    return false;
  }
  const hasCoordsA =
    a.latitude !== null &&
    a.latitude !== undefined &&
    a.longitude !== null &&
    a.longitude !== undefined;
  const hasCoordsB =
    b.latitude !== null &&
    b.latitude !== undefined &&
    b.longitude !== null &&
    b.longitude !== undefined;

  if (hasCoordsA && hasCoordsB) {
    return withinDistanceKm(a, b, BULLETIN_REVISION_MAX_DISTANCE_KM) !== null;
  }
  return true;
}

/**
 * Return normalized match score when `a` and `b` depict the same cross-source event.
 */
export function crossSourceMatchScore(a, b) {
  if (sourceFamily(a) === sourceFamily(b)) {
    return null;
  }
  if (
    a.time_ms === null ||
    a.time_ms === undefined ||
    b.time_ms === null ||
    b.time_ms === undefined
  ) {
    return null;
  }

  const dtMs = Math.abs(a.time_ms - b.time_ms);
  if (dtMs > CROSS_SOURCE_TIME_WINDOW_MS) {
    return null;
  }

  const distKm = withinDistanceKm(a, b, CROSS_SOURCE_MAX_DISTANCE_KM);
  if (distKm === null) {
    return null;
  }

  let dmag = 0;
  if (
    a.magnitude !== null &&
    a.magnitude !== undefined &&
    b.magnitude !== null &&
    b.magnitude !== undefined
  ) {
    dmag = Math.abs(a.magnitude - b.magnitude);
    if (dmag > CROSS_SOURCE_MAX_MAG_DIFF) {
      return null;
    }
  }

  return (
    dtMs / CROSS_SOURCE_TIME_WINDOW_MS +
    distKm / CROSS_SOURCE_MAX_DISTANCE_KM +
    dmag / CROSS_SOURCE_MAX_MAG_DIFF
  );
}

function createDisjointSet(size) {
  const parent = Array.from({ length: size }, (_, idx) => idx);
  const find = (node) => {
    let cur = node;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]];
      cur = parent[cur];
    }
    return cur;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) {
      parent[rootB] = rootA;
    }
    return rootA !== rootB;
  };
  return { find, union };
}

function groupExactAndBulletinClusters(records) {
  const dsu = createDisjointSet(records.length);
  const idOwner = new Map();
  const bulletinGroups = new Map();

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    for (const id of knownIds(rec)) {
      const existingIdx = idOwner.get(id);
      if (existingIdx === undefined) {
        idOwner.set(id, i);
      } else {
        dsu.union(existingIdx, i);
      }
    }

    const parsed = parsePhivolcsBulletin(rec.id);
    if (parsed) {
      let indices = bulletinGroups.get(parsed.prefix);
      if (!indices) {
        indices = [];
        bulletinGroups.set(parsed.prefix, indices);
      }
      for (const candidateIdx of indices) {
        if (areSamePhivolcsBulletin(records[candidateIdx], rec)) {
          dsu.union(candidateIdx, i);
        }
      }
      indices.push(i);
    }
  }

  const buckets = new Map();
  for (let i = 0; i < records.length; i += 1) {
    const root = dsu.find(i);
    let list = buckets.get(root);
    if (!list) {
      list = [];
      buckets.set(root, list);
    }
    list.push(records[i]);
  }

  const clusters = [];
  for (const members of buckets.values()) {
    members.sort((a, b) => compareRecordPriority(b, a));
    let merged = members[0];
    const families = new Set([sourceFamily(members[0])]);
    const absorbedIds = [];
    for (let i = 1; i < members.length; i += 1) {
      merged = mergeEarthquakeRecords(merged, members[i]);
      families.add(sourceFamily(members[i]));
      absorbedIds.push(members[i].id);
    }
    clusters.push({
      winnerOriginal: members[0],
      mergedRecord: merged,
      families,
      absorbedIds,
    });
  }

  return clusters;
}

function findCrossSourcePairs(clusters) {
  const timedIndices = [];
  for (let i = 0; i < clusters.length; i += 1) {
    const t = clusters[i].mergedRecord.time_ms;
    if (t !== null && t !== undefined) {
      timedIndices.push(i);
    }
  }
  timedIndices.sort(
    (a, b) => clusters[a].mergedRecord.time_ms - clusters[b].mergedRecord.time_ms
  );

  const candidates = [];
  for (let pos = 0; pos < timedIndices.length; pos += 1) {
    const idxA = timedIndices[pos];
    const recA = clusters[idxA].mergedRecord;
    for (let nextPos = pos + 1; nextPos < timedIndices.length; nextPos += 1) {
      const idxB = timedIndices[nextPos];
      const recB = clusters[idxB].mergedRecord;
      if (recB.time_ms - recA.time_ms > CROSS_SOURCE_TIME_WINDOW_MS) {
        break;
      }
      const score = crossSourceMatchScore(recA, recB);
      if (score !== null) {
        candidates.push({ score, idxA, idxB });
      }
    }
  }

  candidates.sort((a, b) => a.score - b.score || a.idxA - b.idxA || a.idxB - b.idxB);
  return candidates;
}

function setsOverlap(a, b) {
  for (const item of a) {
    if (b.has(item)) {
      return true;
    }
  }
  return false;
}

function extractChangedFields(original, merged) {
  const changed = {};
  let hasChanges = false;
  for (const field of MERGEABLE_COLUMNS) {
    if (original[field] !== merged[field]) {
      changed[field] = merged[field];
      hasChanges = true;
    }
  }
  return hasChanges ? changed : null;
}

/**
 * Compute an exact deduplication plan across existing earthquake rows.
 */
export function planEarthquakeDeduplication(records) {
  if (!Array.isArray(records) || records.length === 0) {
    return {
      totalScanned: 0,
      survivingCount: 0,
      duplicateGroupCount: 0,
      updates: [],
      deletedIds: [],
      groups: [],
    };
  }

  const ordered = [...records].sort((a, b) => {
    const timeDiff = (b.time_ms ?? -Infinity) - (a.time_ms ?? -Infinity);
    return timeDiff !== 0 ? timeDiff : String(a.id).localeCompare(String(b.id));
  });

  const stage1 = groupExactAndBulletinClusters(ordered);
  const candidates = findCrossSourcePairs(stage1);

  const dsu = createDisjointSet(stage1.length);
  const clusterBuckets = stage1.map((_, idx) => [idx]);
  const clusterFamilies = stage1.map((c) => new Set(c.families));

  for (const { idxA, idxB } of candidates) {
    const rootA = dsu.find(idxA);
    const rootB = dsu.find(idxB);
    if (rootA === rootB || setsOverlap(clusterFamilies[rootA], clusterFamilies[rootB])) {
      continue;
    }
    dsu.union(rootA, rootB);
    const newRoot = dsu.find(rootA);
    const mergedFrom = newRoot === rootA ? rootB : rootA;
    clusterBuckets[newRoot].push(...clusterBuckets[mergedFrom]);
    clusterBuckets[mergedFrom] = [];
    for (const fam of clusterFamilies[mergedFrom]) {
      clusterFamilies[newRoot].add(fam);
    }
  }

  const updates = [];
  const deletedIds = [];
  const groups = [];
  let survivingCount = 0;

  for (let i = 0; i < stage1.length; i += 1) {
    if (dsu.find(i) !== i) {
      continue;
    }
    survivingCount += 1;

    const memberClusters = clusterBuckets[i].map((idx) => stage1[idx]);
    memberClusters.sort((a, b) => compareRecordPriority(b.mergedRecord, a.mergedRecord));

    const winnerCluster = memberClusters[0];
    let finalWinner = winnerCluster.mergedRecord;
    const groupDeletedIds = [...winnerCluster.absorbedIds];

    for (let j = 1; j < memberClusters.length; j += 1) {
      const secondary = memberClusters[j];
      finalWinner = mergeEarthquakeRecords(finalWinner, secondary.mergedRecord);
      groupDeletedIds.push(secondary.winnerOriginal.id, ...secondary.absorbedIds);
    }

    if (groupDeletedIds.length === 0) {
      continue;
    }

    const changedFields = extractChangedFields(winnerCluster.winnerOriginal, finalWinner);
    if (changedFields) {
      updates.push({
        id: winnerCluster.winnerOriginal.id,
        fields: changedFields,
        mergedRecord: finalWinner,
      });
    }

    deletedIds.push(...groupDeletedIds);
    groups.push({
      winnerId: winnerCluster.winnerOriginal.id,
      deletedIds: groupDeletedIds,
      winnerTitle: finalWinner.title,
      timeIso: finalWinner.time_iso,
      sources: finalWinner.sources,
    });
  }

  return {
    totalScanned: records.length,
    survivingCount,
    duplicateGroupCount: groups.length,
    updates,
    deletedIds,
    groups,
  };
}
