/**
 * Async Alert Enrichment Queue (BullMQ on Redis + in-process fallback when Redis is absent).
 * Keeps POST /api/alerts fast (instant creation + SSE broadcast) while urban partitioning,
 * MVT road extraction, OSRM perimeter exits, and Turf worker_threads run asynchronously.
 */

const { Queue, Worker } = require('bullmq');
const { getOrComputeUrbanCached } = require('../lib/resilientGeo');
const { findNearestWilaya } = require('../lib/algeriaGeo');

function createEnrichmentSystem({
  redisUrl,
  redisClient,
  repo,
  resolveUrbanFn,
  onEnriched,
  logger
}) {
  const useBull = Boolean(redisUrl);
  let queue = null;
  let worker = null;
  let pendingAsyncCount = 0;

  async function processJobData({ alertId, lat, lon, radiusKm, ageYears, minutesElapsed, transportMode }) {
    const engineOptions = {
      ageYears: Number.isFinite(Number(ageYears)) ? Number(ageYears) : 7,
      minutesElapsed: Number.isFinite(Number(minutesElapsed)) ? Number(minutesElapsed) : 30,
      transportMode: transportMode || 'foot'
    };
    const { data: urbanMeta, cached } = await getOrComputeUrbanCached(
      redisClient,
      { lat, lon, radiusKm, ...engineOptions, ttlSec: 600 },
      () => resolveUrbanFn(lat, lon, radiusKm, engineOptions)
    );
    const wilaya = findNearestWilaya(lat, lon);
    const updated = await repo.updateAlertFields(
      alertId,
      {
        wilayaCode: wilaya.code,
        wilayaName: wilaya.name,
        urbanSeeds: urbanMeta.urbanSeeds,
        exits: urbanMeta.exits,
        nearestRoads: urbanMeta.nearestRoads,
        roadNetworkGeoJSON: urbanMeta.roadNetworkGeoJSON,
        roadStats: urbanMeta.roadStats,
        partitionSource: urbanMeta.partitionSource
      },
      { reason: cached ? 'Async enrichment (cached)' : 'Async urban & road enrichment' }
    );
    if (updated && onEnriched) {
      await onEnriched(updated);
    }
    return updated;
  }

  if (useBull) {
    const connection = { url: redisUrl };
    queue = new Queue('alert_enrichment', { connection });
    worker = new Worker(
      'alert_enrichment',
      async (job) => processJobData(job.data),
      { connection, concurrency: 4 }
    );
    worker.on('failed', (job, err) => {
      logger?.error?.({ jobId: job?.id, err }, 'BullMQ enrichment job failed');
    });
  }

  async function enqueueEnrichment(payload) {
    if (queue) {
      await queue.add('enrich_alert', payload, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 500 },
        removeOnComplete: 100
      });
      return { queued: true, driver: 'bullmq' };
    }
    // Non-blocking immediate async dispatch for in-memory/dev mode
    pendingAsyncCount += 1;
    setImmediate(async () => {
      try {
        await processJobData(payload);
      } catch (err) {
        logger?.warn?.({ err, alertId: payload.alertId }, 'Async enrichment fallback failed');
      } finally {
        pendingAsyncCount = Math.max(0, pendingAsyncCount - 1);
      }
    });
    return { queued: true, driver: 'in-process-async' };
  }

  async function getDepth() {
    if (queue) {
      const counts = await queue.getJobCounts('wait', 'active', 'delayed');
      return (counts.wait || 0) + (counts.active || 0) + (counts.delayed || 0);
    }
    return pendingAsyncCount;
  }

  async function close() {
    if (worker) await worker.close().catch(() => {});
    if (queue) await queue.close().catch(() => {});
  }

  return {
    enqueueEnrichment,
    processJobData,
    getDepth,
    close
  };
}

module.exports = { createEnrichmentSystem };
