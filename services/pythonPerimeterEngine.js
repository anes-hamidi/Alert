/**
 * Node.js adapter for the external Python search perimeter engine
 * (python/search_perimeter_engine.py).
 *
 * Responsibilities:
 * - Spawn the Python engine as an external process.
 * - Compute the search perimeter from age + average walking speed (m/min) with temporal refresh.
 * - Track roads intersecting the search perimeter.
 * - Compute geographic division (total road length / number of segments).
 * - Return the full perimeter pipeline result.
 *
 * The complex perimeter logic lives in Python; the interactive map / ops layer
 * consumes this adapter so the heavy geospatial work is externalized.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PYTHON_ENGINE = path.join(__dirname, '..', 'python', 'search_perimeter_engine.py');
const PYTHON_BIN = process.env.PYTHON_BIN || 'python';

function runPython(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_BIN, [PYTHON_ENGINE, ...args], {
      cwd: path.join(__dirname, '..'),
      shell: false
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      const e = new Error(`Failed to start Python perimeter engine: ${err.message}`);
      (e).stderr = stderr;
      reject(e);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        const e = new Error(`Python perimeter engine exited with code ${code}: ${stderr}`);
        reject(e);
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new Error(`Python perimeter engine returned invalid JSON: ${err.message}`));
      }
    });
  });
}

async function computePerimeter({ ageYears, avgSpeedMpm, minutesElapsed, epicentre, transportMode }) {
  const out = await runPython([
    '--age', String(Number(ageYears) || 0),
    '--speed', String(Number(avgSpeedMpm) || 70),
    '--minutes', String(Number(minutesElapsed) || 30),
    '--lat', String(Number(epicentre?.lat) || 0),
    '--lon', String(Number(epicentre?.lon) || 0)
  ]);
  return {
    radiusKm: out?.radius_km ?? null,
    perimeter: out?.perimeter ?? null,
    epicentre: out?.epicentre ?? epicentre,
    ageYears: out?.age_years ?? ageYears,
    avgSpeedMpm: out?.avg_speed_m_per_min ?? avgSpeedMpm,
    minutesElapsed: out?.minutes_elapsed ?? minutesElapsed,
    transportMode: out?.transport_mode ?? transportMode
  };
}

async function trackRoadsAgainstPerimeter(perimeter, roads) {
  const roadsPath = path.join(os.tmpdir(), `nidaa-perimeter-roads-${Date.now()}.json`);
  try {
    fs.writeFileSync(roadsPath, JSON.stringify({ roads: roads || [] }));
    const out = await runPython(['--roads', roadsPath]);
    return {
      intersectingRoadCount: out?.intersecting_road_count ?? 0,
      intersectingRoads: out?.intersecting_roads ?? [],
      totalRoadLengthKm: out?.total_road_length_km ?? 0,
      leadingRoadsToMain: out?.leading_roads_to_main ?? [],
      geographicSegments: out?.geographic_segments ?? null
    };
  } finally {
    try {
      if (fs.existsSync(roadsPath)) fs.unlinkSync(roadsPath);
    } catch (_) {
      /* best effort temp cleanup */
    }
  }
}

async function divideArea(totalRoadLengthKm, segmentLengthKm = 0.5) {
  const total = Number(totalRoadLengthKm) || 0;
  if (!Number.isFinite(total) || total <= 0) return 1;
  const segment = Number(segmentLengthKm) || 0.5;
  return Math.max(1, Math.floor(total / segment));
}

async function runPerimeterPipeline({ ageYears, avgSpeedMpm, minutesElapsed, epicentre, transportMode, roads }) {
  const perimeter = await computePerimeter({ ageYears, avgSpeedMpm, minutesElapsed, epicentre, transportMode });
  const tracked = await trackRoadsAgainstPerimeter(perimeter.perimeter, roads);
  const segments = await divideArea(tracked.totalRoadLengthKm, 0.5);
  return {
    ...perimeter,
    ...tracked,
    geographicSegments: segments
  };
}

module.exports = {
  runPython,
  computePerimeter,
  trackRoadsAgainstPerimeter,
  divideArea,
  runPerimeterPipeline
};
