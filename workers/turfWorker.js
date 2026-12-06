/**
 * Worker Thread offloading CPU-intensive Turf.js spatial buffer & union calculations
 * from the Node.js API event loop.
 */

const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const turf = require('@turf/turf');

function computeCorridorUnionSync(tracks) {
  const buffers = [];
  for (const tr of tracks || []) {
    const pts = tr.points || [];
    const widthKm = Number(tr.bufferKm) || 0.08;
    if (pts.length >= 2) {
      const line = turf.lineString(pts.map((p) => [Number(p.lon), Number(p.lat)]));
      const buf = turf.buffer(line, widthKm, { units: 'kilometers' });
      if (buf) buffers.push(buf);
    } else if (pts.length === 1) {
      const buf = turf.buffer(turf.point([Number(pts[0].lon), Number(pts[0].lat)]), widthKm, { units: 'kilometers' });
      if (buf) buffers.push(buf);
    }
  }
  let corridorGeoJSON = null;
  let corridorAreaKm2 = 0;
  if (buffers.length === 1) {
    corridorGeoJSON = buffers[0];
  } else if (buffers.length > 1) {
    try {
      corridorGeoJSON = turf.union(turf.featureCollection(buffers));
    } catch {
      corridorGeoJSON = turf.featureCollection(buffers);
    }
  }
  if (corridorGeoJSON) {
    corridorAreaKm2 = Math.round((turf.area(corridorGeoJSON) / 1e6) * 1000) / 1000;
  }
  return { corridorGeoJSON, corridorAreaKm2 };
}

if (!isMainThread) {
  const res = computeCorridorUnionSync(workerData?.tracks || []);
  parentPort.postMessage(res);
}

function runCorridorWorker(tracks) {
  return new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { tracks } });
    w.once('message', resolve);
    w.once('error', reject);
    w.once('exit', (code) => {
      if (code !== 0) reject(new Error(`turfWorker exited with code ${code}`));
    });
  });
}

module.exports = {
  runCorridorWorker,
  computeCorridorUnionSync
};
