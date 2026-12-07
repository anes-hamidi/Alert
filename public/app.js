(() => {
  const nativeFetch = window.fetch.bind(window);
  function getAuthSession() {
    try {
      return JSON.parse(localStorage.getItem('nidaaSession') || 'null');
    } catch {
      return null;
    }
  }
  async function fetch(url, opts = {}) {
    const sess = getAuthSession();
    const headers = { ...(opts.headers || {}) };
    if (typeof url === 'string' && url.startsWith('/api/') && sess) {
      if (sess.accessToken && !headers.Authorization) {
        headers.Authorization = `Bearer ${sess.accessToken}`;
      }
      if (sess.workstationId && !headers['x-workstation-id']) {
        headers['x-workstation-id'] = sess.workstationId;
      }
      if (sess.workstationSecret && !headers['x-workstation-secret']) {
        headers['x-workstation-secret'] = sess.workstationSecret;
      }
    }
    return nativeFetch(url, { ...opts, headers }).then(async (res) => {
      if (res.status === 401) {
        // Alert launch / ops actions require an authenticated manager (JWT + MFA + preapproved workstation).
        try { localStorage.removeItem('nidaaSession'); } catch (e) { /* noop */ }
        const authModalEl = document.getElementById('authModal');
        if (authModalEl) authModalEl.classList.add('open');
        if (typeof showToast === 'function') {
          showToast('⚠️ يتطلب تنفيذ هذا الإجراء مصادقة مدير (JWT + MFA) عبر محطة عمل معتمدة');
        }
      }
      return res;
    });
  }

  const siren = new window.EmergencySiren();
  const mapEl = document.getElementById('fullMap');

  const state = {
    alerts: [],
    devices: [],
    volunteers: [],
    volunteerRequests: [],
    activeSimDeviceId: 'dev-101',
    clickMode: 'epicenter', // 'epicenter' | 'track' | 'phone'
    photoDataUrl: '',
    silencedAlertIds: new Set(),
    draftTrackPoints: [],
    showSectors: true,
    showExits: true,
    showTerrainColors: false,
    roadTiers: { public: true, branch: true, residential: true },
    previewRoadStats: null,
    previewEngineSummary: null,
    selectedAlertId: null,
    flashReport: null,
    livePatrolTimer: null,
    livePatrolTrackId: null
  };

  const map = new window.GeofenceMap(mapEl, {
    lat: 36.7538,
    lon: 3.0588,
    onMapClick: handleMapClick,
    onEpicenterDrag: async (coords) => {
      latInput.value = coords.lat;
      lonInput.value = coords.lon;
      const active = getOperationalAlert();
      if (active) {
        await shiftAlertEpicenter(active.id, coords.lat, coords.lon, `نقطة محدثة (${coords.lat}, ${coords.lon})`);
      } else {
        syncDraftToMap();
        showToast(`تم تحريك مركز البحث إلى: ${coords.lat}, ${coords.lon}`);
      }
    },
    onPhoneDrag: async (coords) => {
      await moveSimDevice(coords.lat, coords.lon);
      showToast(`تم تحريك هاتف المحاكاة إلى: ${coords.lat}, ${coords.lon}`);
    },
    onToggleSector: async (alertId, sectorId, cleared) => {
      await fetch(`/api/alerts/${encodeURIComponent(alertId)}/sectors/${encodeURIComponent(sectorId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cleared })
      });
      showToast(cleared ? `تم تحديد القطاع ${sectorId} كممسوح ✓` : `تمت إعادة القطاع ${sectorId} للبحث`);
    },
    onChangeSectorTerrain: async (alertId, sectorId, terrain) => {
      await fetch(`/api/alerts/${encodeURIComponent(alertId)}/sectors/${encodeURIComponent(sectorId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ terrain })
      });
      showToast(`تم تحديث طبيعة القطاع ${sectorId}`);
    },
    onToggleExit: async (alertId, exitId, secured) => {
      await fetch(`/api/alerts/${encodeURIComponent(alertId)}/exits/${encodeURIComponent(exitId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secured })
      });
      showToast(secured ? `تم تأمين المخرج ${exitId} بنقطة مراقبة 🛡️` : `تمت إعادة فتح المخرج ${exitId}`);
    },
    onShiftEpicenter: async (alertId, lat, lon, areaLabel) => {
      const target = this.alerts.find((a) => a.id === alertId) || null;
      if (!target || (target.status !== 'ACTIVE' && target.status !== 'UPDATED')) return;
      await shiftAlertEpicenter(alertId, lat, lon, areaLabel);
    },
    onUpdateSightingStatus: async (alertId, sightingId, status) => {
      await updateSightingStatus(alertId, sightingId, status);
    },
    onSelectAlert: (alertId) => {
      state.selectedAlertId = alertId;
      refreshAll();
    }
  });

  // DOM References
  const hudDrawer = document.getElementById('hudDrawer');
  const expandDrawerBtn = document.getElementById('expandDrawerBtn');
  const collapseDrawerBtn = document.getElementById('collapseDrawerBtn');
  const alertForm = document.getElementById('alertForm');
  const latInput = document.getElementById('latInput');
  const lonInput = document.getElementById('lonInput');
  const radiusInput = document.getElementById('radiusInput');
  const radiusValue = document.getElementById('radiusValue');
  const areaNameInput = document.getElementById('areaName');
  const photoInput = document.getElementById('photoInput');

  const kpiCoveragePct = document.getElementById('kpiCoveragePct');
  const kpiAreaDone = document.getElementById('kpiAreaDone');
  const kpiAreaRem = document.getElementById('kpiAreaRem');
  const kpiInside = document.getElementById('kpiInside');
  const kpiActive = document.getElementById('kpiActive');

  const connDot = document.getElementById('connDot');
  const connText = document.getElementById('connText');
  const phoneTabDot = document.getElementById('phoneTabDot');
  const simDeviceSelect = document.getElementById('simDeviceSelect');
  const phoneScreen = document.getElementById('phoneScreen');
  const phoneGeoBadge = document.getElementById('phoneGeoBadge');
  const phoneTime = document.getElementById('phoneTime');

  const noActiveAlertBox = document.getElementById('noActiveAlertBox');
  const activeOpsPanel = document.getElementById('activeOpsPanel');
  const opsChildTitle = document.getElementById('opsChildTitle');
  const opsMeta = document.getElementById('opsMeta');
  const opsCoverageBadge = document.getElementById('opsCoverageBadge');
  const opsCoverageBar = document.getElementById('opsCoverageBar');
  const opsCoverageNumbers = document.getElementById('opsCoverageNumbers');
  const terrainBreakdownList = document.getElementById('terrainBreakdownList');
  const remainingSectorsList = document.getElementById('remainingSectorsList');
  const remSectorsCount = document.getElementById('remSectorsCount');
  const opsSightingsContainer = document.getElementById('opsSightingsContainer');

  const modeEpicenterBtn = document.getElementById('modeEpicenterBtn');
  const modeTrackBtn = document.getElementById('modeTrackBtn');
  const modePhoneBtn = document.getElementById('modePhoneBtn');
  const drawTrackModeBtn = document.getElementById('drawTrackModeBtn');
  const drawTrackActions = document.getElementById('drawTrackActions');
  const draftTrackCount = document.getElementById('draftTrackCount');
  const toggleLivePatrolBtn = document.getElementById('toggleLivePatrolBtn');
  const toggleSectorsBtn = document.getElementById('toggleSectorsBtn');
  const toggleTerrainBtn = document.getElementById('toggleTerrainBtn');

  const capModal = document.getElementById('capModal');
  const capXmlContent = document.getElementById('capXmlContent');
  const cbcModal = document.getElementById('cbcModal');
  const toastEl = document.getElementById('toast');
  const volunteersHudList = document.getElementById('volunteersHudList');
  const volTabCount = document.getElementById('volTabCount');
  const quickVolForm = document.getElementById('quickVolForm');

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toastEl.classList.remove('show'), 3600);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-pane').forEach((p) => {
      p.classList.toggle('active', p.id === `tab-${tabName}`);
    });
  }

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  collapseDrawerBtn.addEventListener('click', () => {
    hudDrawer.classList.add('collapsed');
    expandDrawerBtn.classList.add('visible');
    setTimeout(() => map.invalidate(), 240);
  });

  expandDrawerBtn.addEventListener('click', () => {
    hudDrawer.classList.remove('collapsed');
    expandDrawerBtn.classList.remove('visible');
    setTimeout(() => map.invalidate(), 240);
  });

  function updateClock() {
    phoneTime.textContent = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }
  updateClock();
  setInterval(updateClock, 15000);

  function getActiveAlert() {
    const open = state.alerts.filter((a) => a.status !== 'RESOLVED' && a.status !== 'FOUND_SAFE' && a.status !== 'CANCELLED' && a.status !== 'EXPIRED');
    if (open.length === 0) return null;
    if (state.selectedAlertId) {
      const found = open.find((a) => a.id === state.selectedAlertId);
      if (found) return found;
    }
    const live = open.find((a) => a.status === 'ACTIVE' || a.status === 'UPDATED');
    return live || open[0];
  }

  // Operational view: only ACTIVE/UPDATED alerts drive live map layers, shifts and tracks.
  function getOperationalAlert() {
    const open = state.alerts.filter((a) => a.status === 'ACTIVE' || a.status === 'UPDATED');
    if (open.length === 0) return null;
    if (state.selectedAlertId) {
      const found = open.find((a) => a.id === state.selectedAlertId);
      if (found) return found;
    }
    return open[0];
  }

  async function shiftAlertEpicenter(alertId, lat, lon, areaName) {
    const res = await fetch(`/api/alerts/${encodeURIComponent(alertId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat, lon, areaName: areaName || 'آخر موقع مشاهدة مؤكد' })
    });
    if (res.ok) {
      map.setViewCenter(lat, lon, 14);
      document.getElementById('liveReportFlash').classList.remove('visible');
      showToast('🎯 تم نقل مركز البحث وإعادة تقسيم القطاعات والمخارج حول الموقع الجديد');
    }
  }

  async function updateSightingStatus(alertId, sightingId, status) {
    const res = await fetch(`/api/alerts/${encodeURIComponent(alertId)}/sightings/${encodeURIComponent(sightingId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status })
    });
    if (res.ok) {
      showToast(status === 'verified' ? '✓ تم تأكيد البلاغ' : 'تمت أرشفة البلاغ');
    }
  }

  function showLiveFlashCard(alert, sighting) {
    state.flashReport = { alertId: alert.id, sighting };
    const flashEl = document.getElementById('liveReportFlash');
    const bodyEl = document.getElementById('flashReportBody');
    bodyEl.innerHTML = `
      <div><strong>البلاغ:</strong> ${escapeHtml(alert.childName)}</div>
      <div><strong>التفاصيل:</strong> ${escapeHtml(sighting.notes)}</div>
      <div style="color:var(--muted);font-size:0.75rem;">على بُعد ${sighting.distanceFromCenterKm} كم (${Number(sighting.lat).toFixed(4)}, ${Number(sighting.lon).toFixed(4)})</div>
    `;
    flashEl.classList.add('visible');
  }

  function getDraftFence() {
    return {
      lat: Number(latInput.value) || 36.7538,
      lon: Number(lonInput.value) || 3.0588,
      radiusKm: Number(radiusInput.value) || 5
    };
  }

  let previewTimer = null;
  function syncDraftToMap() {
    const fence = getDraftFence();
    radiusValue.textContent = fence.radiusKm;
    map.setDraftFence(fence);
    updateKpis();

    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      if (getActiveAlert()) return;
      try {
        const ageField = document.getElementById('age');
        const age = Number(ageField?.value) || 7;
        const res = await fetch(
          `/api/urban-preview?lat=${encodeURIComponent(fence.lat)}&lon=${encodeURIComponent(fence.lon)}&radiusKm=${encodeURIComponent(fence.radiusKm)}&age=${encodeURIComponent(age)}&minutesElapsed=30&transportMode=foot`
        );
        if (res.ok) {
          const data = await res.json();
          state.previewRoadStats = data.roadStats || null;
          state.previewEngineSummary = data.pythonPerimeter?.engineSummary || data.engineSummary || null;
          map.setPreviewSectors(data.sectors || [], data.exits || [], data.roadNetworkGeoJSON);
          renderRoadStatsBox(state.previewRoadStats, data.roadNetworkGeoJSON);
          renderEngineSummary(state.previewEngineSummary);
        }
      } catch {
        // ignore transient network errors during preview
      }
    }, 350);
  }

  function setClickMode(mode) {
    state.clickMode = mode;
    modeEpicenterBtn.classList.toggle('btn-amber', mode === 'epicenter');
    modeTrackBtn.classList.toggle('btn-amber', mode === 'track');
    modePhoneBtn.classList.toggle('btn-amber', mode === 'phone');
    drawTrackActions.style.display = mode === 'track' ? 'flex' : 'none';
    if (mode !== 'track') {
      state.draftTrackPoints = [];
      map.setDraftTrackPoints([]);
      draftTrackCount.textContent = '0 نقاط';
    }
  }

  function updateKpis() {
    const activeAlerts = state.alerts.filter((a) => a.status === 'ACTIVE' || a.status === 'UPDATED');
    const primary = activeAlerts[0] || null;
    const refFence = primary || getDraftFence();

    let inside = 0;
    for (const dev of state.devices) {
      if (dev.armed === false) continue;
      const dist = haversineKm(dev.lat, dev.lon, refFence.lat, refFence.lon);
      if (dist <= refFence.radiusKm) inside += 1;
    }

    kpiInside.textContent = inside;
    kpiActive.textContent = activeAlerts.length;

    if (primary && primary.coverage) {
      kpiCoveragePct.textContent = `${primary.coverage.coveragePercent}%`;
      kpiAreaDone.textContent = `${primary.coverage.coveredAreaKm2} كم²`;
      kpiAreaRem.textContent = `متبقي ${primary.coverage.remainingAreaKm2} كم²`;
    } else {
      kpiCoveragePct.textContent = '0%';
      kpiAreaDone.textContent = '0 كم²';
      kpiAreaRem.textContent = 'لا يوجد بحث نشط';
    }
  }

  function renderRoadStatsBox(roadStats, roadGeoJSON) {
    const totalEl = document.getElementById('roadStatsTotalBadge');
    const pubEl = document.getElementById('roadStatPublic');
    const brEl = document.getElementById('roadStatBranch');
    const resEl = document.getElementById('roadStatResidential');
    if (!totalEl || !pubEl || !brEl || !resEl) return;

    let rs = roadStats;
    if (!rs && roadGeoJSON && Array.isArray(roadGeoJSON.features)) {
      const feats = roadGeoJSON.features;
      rs = {
        totalSegments: feats.length,
        totalLengthKm: null,
        publicCount: feats.filter((f) => !f.properties?.roadTier || f.properties.roadTier === 'public').length,
        publicKm: null,
        branchCount: feats.filter((f) => f.properties?.roadTier === 'branch').length,
        branchKm: null,
        residentialCount: feats.filter((f) => f.properties?.roadTier === 'residential').length,
        residentialKm: null
      };
    }

    if (!rs) {
      totalEl.textContent = '0 مقطع';
      pubEl.textContent = '0 • 0 كم';
      brEl.textContent = '0 • 0 كم';
      resEl.textContent = '0 • 0 كم';
      return;
    }

    totalEl.textContent =
      rs.totalLengthKm != null ? `${rs.totalSegments} مقطع • ${rs.totalLengthKm} كم` : `${rs.totalSegments} مقطع`;
    pubEl.textContent = rs.publicKm != null ? `${rs.publicCount} • ${rs.publicKm} كم` : `${rs.publicCount}`;
    brEl.textContent = rs.branchKm != null ? `${rs.branchCount} • ${rs.branchKm} كم` : `${rs.branchCount}`;
    resEl.textContent = rs.residentialKm != null ? `${rs.residentialCount} • ${rs.residentialKm} كم` : `${rs.residentialCount}`;
  }

  function renderEngineSummary(engine) {
    const el = document.getElementById('engineSummaryLine');
    if (!el) return;
    if (!engine) {
      el.style.display = 'none';
      el.innerHTML = '';
      return;
    }

    const rows = [];
    const radius = Number(engine.radiusKm);
    const estimated = Number(engine.estimatedRadiusKm);
    if (Number.isFinite(radius)) {
      const estimateNote =
        engine.radiusSource === 'target' && Number.isFinite(estimated) && Math.abs(estimated - radius) >= 0.05
          ? ` <span style="color:var(--muted);">(تقدير العمر/السرعة: ${estimated} كم)</span>`
          : '';
      rows.push(`📐 نطاق المحرك: <strong>${radius}</strong> كم${estimateNote}`);
    }
    if (Number.isFinite(Number(engine.totalRoadLengthKm))) {
      rows.push(`🛣️ طول الطرق داخل النطاق: <strong>${engine.totalRoadLengthKm}</strong> كم`);
    }
    if (Number.isFinite(Number(engine.boundaryCrossingCount))) {
      rows.push(`🚧 عبور الحدود: <strong>${engine.boundaryCrossingCount}</strong> نقطة • مخارج تشغيلية: <strong>${engine.exitCount ?? 0}</strong>`);
    }
    if (Number.isFinite(Number(engine.sectorCount))) {
      rows.push(`🧩 قطاعات طرق متوازنة: <strong>${engine.sectorCount}</strong> • طرق رئيسية واصلة: <strong>${engine.leadingRoadCount ?? 0}</strong>`);
    }
    if (Array.isArray(engine.topRoads) && engine.topRoads.length) {
      const top = engine.topRoads
        .filter((r) => typeof r.name === 'string' && r.name.trim())
        .slice(0, 3)
        .map((r) => escapeHtml(r.name))
        .filter(Boolean)
        .join('، ');
      if (top) rows.push(`🔝 أبرز الطرق: ${top}`);
    }
    if (engine.radiusCapped) rows.push('⚠️ تم تثبيت النطاق عند الحد الأقصى للمحرك');

    el.innerHTML = rows.join('<br/>');
    el.style.display = rows.length ? 'block' : 'none';
  }

  function renderOpsPanel() {
    const alert = getActiveAlert();
    if (!alert) {
      renderRoadStatsBox(state.previewRoadStats);
      renderEngineSummary(state.previewEngineSummary);
      stopLivePatrol();
      noActiveAlertBox.style.display = 'block';
      activeOpsPanel.style.display = 'none';
      return;
    }

    noActiveAlertBox.style.display = 'none';
    activeOpsPanel.style.display = 'flex';

    const activeAlerts = state.alerts.filter((a) => a.status !== 'RESOLVED' && a.status !== 'FOUND_SAFE' && a.status !== 'CANCELLED' && a.status !== 'EXPIRED');
    const selectorEl = document.getElementById('opsAlertSelector');
    if (activeAlerts.length > 1) {
      selectorEl.style.display = 'block';
      selectorEl.innerHTML = activeAlerts
        .map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.childName)} [${escapeHtml(a.status)}] — ${escapeHtml(a.areaName)}</option>`)
        .join('');
      selectorEl.value = alert.id;
    } else {
      selectorEl.style.display = 'none';
    }

    const statusLabels = {
      DRAFT: 'مسودة (بانتظار الإرسال)',
      PENDING_APPROVAL: 'بانتظار الاعتماد الثاني',
      ACTIVE: 'نشط',
      UPDATED: 'محدّث ميدانياً',
      RESOLVED: 'مغلق'
    };
    const statusBadgeEl = document.getElementById('opsStatusBadge');
    if (statusBadgeEl) {
      statusBadgeEl.textContent = statusLabels[alert.status] || alert.status;
      statusBadgeEl.className = `badge ${
        alert.status === 'ACTIVE' || alert.status === 'UPDATED'
          ? 'badge-red'
          : alert.status === 'PENDING_APPROVAL'
            ? 'badge-amber'
            : 'badge-muted'
      }`;
    }
    const approvalBarEl = document.getElementById('opsApprovalBar');
    const submitApprBtn = document.getElementById('opsSubmitApprovalBtn');
    const approveActBtn = document.getElementById('opsApproveActivateBtn');
    if (approvalBarEl && submitApprBtn && approveActBtn) {
      const showApproval = alert.status === 'DRAFT' || alert.status === 'PENDING_APPROVAL';
      approvalBarEl.style.display = showApproval ? 'flex' : 'none';
      submitApprBtn.style.display = alert.status === 'DRAFT' ? 'inline-flex' : 'none';
      approveActBtn.style.display =
        alert.status === 'PENDING_APPROVAL' || (alert.status === 'DRAFT' && alert.isDrill) ? 'inline-flex' : 'none';
    }

    opsChildTitle.textContent = `${alert.childName} (${alert.age} سنوات)${alert.isDrill ? ' [تمرين]' : ''}`;
    opsMeta.textContent = `ولاية ${alert.wilayaCode || ''} ${alert.wilayaName || ''} • النطاق: ${alert.radiusKm} كم • ${alert.areaName}`;

    const cov = alert.coverage || {
      coveragePercent: 0,
      coveredAreaKm2: 0,
      remainingAreaKm2: 0,
      totalTrackDistanceKm: 0,
      remainingSectors: [],
      terrainStats: [],
      partitionSource: 'urban_arterial'
    };

    const partBadgeEl = document.getElementById('opsPartitionBadge');
    if (partBadgeEl) {
      partBadgeEl.textContent =
        cov.partitionSource === 'python_engine'
          ? '🧠 التقسيم الذكي: محرك البحث بايثون v2 — قطاعات طرق متوازنة ومخارج حدودية دقيقة'
          : cov.partitionSource === 'osm_roads'
            ? '🗺️ التقسيم الذكي: مبني على الطرق والعمران الفعلي (OpenStreetMap)'
            : '📐 التقسيم الذكي: قطاعات عمرانية ومحورية متصلة (تغطية 100% دون فجوات)';
    }

    opsCoverageBadge.textContent = `${cov.coveragePercent}%`;
    opsCoverageBar.style.width = `${cov.coveragePercent}%`;
    opsCoverageNumbers.innerHTML = `
      <span>ممسوحة: <strong style="color:var(--green);">${cov.coveredAreaKm2}</strong> كم²</span>
      <span>متبقية: <strong style="color:var(--red);">${cov.remainingAreaKm2}</strong> كم²</span>
      <span>ممر فعلي: <strong style="color:var(--blue);">${cov.corridorAreaKm2 || 0}</strong> كم²</span>
    `;

    terrainBreakdownList.innerHTML = (cov.terrainStats || [])
      .map(
        (t) => `
      <span class="terrain-pill">
        <span class="legend-dot" style="background:${t.color};"></span>
        <span>${escapeHtml(t.shortLabel)}: ${t.coveredSectors}/${t.totalSectors}</span>
      </span>`
      )
      .join('');

    const rem = cov.remainingSectors || [];
    remSectorsCount.textContent = rem.length;
    if (rem.length === 0) {
      remainingSectorsList.innerHTML = `
        <div class="sightings-box" style="text-align:center;color:var(--green);font-weight:700;">
          ✓ تمت تغطية جميع قطاعات النطاق المحدد بنسبة 100%!
        </div>`;
    } else {
      remainingSectorsList.innerHTML = rem
        .map(
          (sec) => `
        <div class="sector-card" data-focus-sec="${escapeHtml(sec.id)}">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <strong>#${sec.priorityRank || '-'} • ${escapeHtml(sec.id)} • ${escapeHtml(sec.zoneName || sec.terrainLabel)}</strong>
            <span class="badge ${sec.status === 'visited' ? 'badge-amber' : 'badge-red'}">${sec.status === 'visited' ? 'مُزار ' + Math.round((sec.coverageRatio || 0) * 100) + '%' : sec.areaKm2 + ' كم²'}</span>
          </div>
          <div style="color:var(--muted);font-size:0.74rem;">
            ${escapeHtml(sec.terrainLabel)} • احتمال: <strong>${Math.round((sec.probabilityScore || 0) * 100)}%</strong> • ${sec.distanceFromCenterKm} كم
            ${
              Array.isArray(sec.landmarks) && sec.landmarks.length
                ? `<br/>📍 ${escapeHtml(sec.landmarks.join('، '))}`
                : ''
            }
          </div>
        </div>`
        )
        .join('');

      remainingSectorsList.querySelectorAll('[data-focus-sec]').forEach((el) => {
        el.addEventListener('click', () => {
          const sec = rem.find((s) => s.id === el.dataset.focusSec);
          if (sec) {
            map.focusSector(sec);
            showToast(`تم توجيه الخريطة إلى القطاع المتبقي ${sec.id} (${sec.terrainLabel})`);
          }
        });
      });
    }

    const sightings = alert.sightings || [];
    if (sightings.length > 0) {
      opsSightingsContainer.style.display = 'flex';
      opsSightingsContainer.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="color:var(--amber);">⚡ البلاغات اللحظية الواردة (${sightings.length})</strong>
        </div>
        ${sightings
          .map((s) => {
            const stBadge =
              s.status === 'verified'
                ? '<span class="badge badge-green">مؤكد ✓</span>'
                : s.status === 'dismissed'
                  ? '<span class="badge badge-muted">مستبعد</span>'
                  : '<span class="badge badge-amber">جديد</span>';
            return `
              <div class="sighting-entry" style="display:flex;flex-direction:column;gap:5px;padding:6px 0;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                  <span>${escapeHtml(s.notes)} <small style="color:var(--muted);">(${s.distanceFromCenterKm} كم)</small></span>
                  ${stBadge}
                </div>
                <div style="display:flex;gap:5px;flex-wrap:wrap;">
                  <button type="button" class="btn btn-sm btn-danger" data-s-act="shift" data-sid="${escapeHtml(s.id)}">🎯 نقل البحث هنا</button>
                  <button type="button" class="btn btn-sm btn-blue" data-s-act="zoom" data-sid="${escapeHtml(s.id)}">📍 الخريطة</button>
                  <button type="button" class="btn btn-sm btn-green" data-s-act="verify" data-sid="${escapeHtml(s.id)}">✓ تأكيد</button>
                  <button type="button" class="btn btn-sm" data-s-act="dismiss" data-sid="${escapeHtml(s.id)}">✕ استبعاد</button>
                </div>
              </div>`;
          })
          .join('')}
      `;
    } else {
      opsSightingsContainer.style.display = 'flex';
      opsSightingsContainer.innerHTML = `
        <strong style="color:var(--blue);">⚡ البلاغات اللحظية الواردة</strong>
        <div style="font-size:0.76rem;color:var(--muted);">لا توجد مشاهدات واردة حتى الآن — ستظهر هنا فور إرسالها من المتطوعين أو الهواتف.</div>
      `;
    }

    // 3-Tier Extracted Road Network Stats + Python engine v2 summary
    renderRoadStatsBox(alert.roadStats, alert.roadNetworkGeoJSON);
    renderEngineSummary(alert.roadStats?.engine || alert.pythonPerimeter?.engineSummary || null);

    // Nearest Exploitable Roads Around Epicenter
    const nearest = alert.nearestRoads || [];
    document.getElementById('nearestRoadsCount').textContent = nearest.length;
    const nearestListEl = document.getElementById('nearestRoadsList');
    if (nearest.length === 0) {
      nearestListEl.innerHTML = `<div style="font-size:0.75rem;color:var(--muted);">اضغط «🧠 تحليل عمراني» لاستخراج أقرب الطرق المحيطة بنقطة البحث.</div>`;
    } else {
      nearestListEl.innerHTML = nearest
        .map(
          (nr) => `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:5px 7px;background:rgba(8,13,23,0.65);border:1px solid var(--border);border-right:3px solid var(--blue);border-radius:8px;font-size:0.76rem;">
          <div style="cursor:pointer;flex:1;" data-nr-focus="${escapeHtml(nr.id)}">
            <strong>🛣️ ${escapeHtml(nr.roadName)}</strong>
            <div style="color:var(--muted);font-size:0.7rem;">على بُعد ${nr.distanceM} م • اتجاه ${escapeHtml(nr.direction)}</div>
          </div>
          <button type="button" class="btn btn-sm btn-blue" data-nr-deploy="${escapeHtml(nr.id)}">🧭 تمشيط</button>
        </div>`
        )
        .join('');
    }

    // Perimeter Exits Control List
    const exits = alert.exits || [];
    const securedCount = exits.filter((e) => e.secured).length;
    document.getElementById('exitsSummaryBadge').textContent = `${securedCount} مؤمّن / ${exits.length} إجمالي`;
    const exitsListEl = document.getElementById('opsExitsList');
    exitsListEl.innerHTML = exits
      .map(
        (ex) => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:5px 7px;background:rgba(8,13,23,0.65);border:1px solid var(--border);border-right:3px solid ${
          ex.secured ? 'var(--green)' : 'var(--amber)'
        };border-radius:8px;font-size:0.76rem;">
        <div style="cursor:pointer;flex:1;" data-exit-focus="${escapeHtml(ex.id)}">
          <strong>${ex.secured ? '🛡️' : '🚧'} ${escapeHtml(ex.roadName)}</strong>
          <div style="color:var(--muted);font-size:0.7rem;">${escapeHtml(ex.direction)} • ${ex.estimatedReachMin != null ? `وصول ~${ex.estimatedReachMin} د (${ex.checkpointPriority || ex.priority})` : escapeHtml(ex.roadClass)}</div>
        </div>
        <button type="button" class="btn btn-sm ${ex.secured ? '' : 'btn-green'}" data-exit-toggle="${escapeHtml(ex.id)}">
          ${ex.secured ? 'فتح' : '🛡️ تأمين'}
        </button>
      </div>`
      )
      .join('');
  }

  function renderDeviceSelector() {
    const prev = state.activeSimDeviceId;
    simDeviceSelect.innerHTML = state.devices
      .map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.label)}${d.armed === false ? ' (متوقف)' : ''}</option>`)
      .join('');
    if (state.devices.some((d) => d.id === prev)) {
      simDeviceSelect.value = prev;
    } else if (state.devices.length > 0) {
      state.activeSimDeviceId = state.devices[0].id;
    }
  }

  function getActiveSimDevice() {
    return state.devices.find((d) => d.id === state.activeSimDeviceId) || state.devices[0];
  }

  function renderPhoneSimulator() {
    const dev = getActiveSimDevice();
    if (!dev) return;

    const activeAlerts = state.alerts.filter((a) => a.status === 'ACTIVE' || a.status === 'UPDATED');
    let matched = null;
    for (const alert of activeAlerts) {
      const dist = haversineKm(dev.lat, dev.lon, alert.lat, alert.lon);
      if (dist <= alert.radiusKm) {
        matched = { alert, distanceKm: Math.round(dist * 100) / 100 };
        break;
      }
    }

    if (!matched) {
      siren.stop();
      phoneScreen.classList.remove('alarm-active');
      phoneTabDot.className = 'dot';
      phoneGeoBadge.className = 'badge badge-muted';
      phoneGeoBadge.textContent = activeAlerts.length > 0 ? 'خارج النطاق' : 'مراقبة نشطة';

      let nearestNote = 'لا توجد إنذارات نشطة ضمن نطاقك الجغرافي الحالي.';
      if (activeAlerts.length > 0) {
        const nearestDist = haversineKm(dev.lat, dev.lon, activeAlerts[0].lat, activeAlerts[0].lon);
        nearestNote = `أقرب بلاغ نشط يبعد ${nearestDist.toFixed(1)} كم (نطاق البلاغ ${activeAlerts[0].radiusKm} كم). لم يتم تفعيل الصافرة خارج المنطقة.`;
      }

      phoneScreen.innerHTML = `
        <div style="text-align:center; margin:auto 0;">
          <div style="font-size:2.2rem; margin-bottom:8px;">🛡️</div>
          <div style="font-weight:700; font-size:0.92rem;">وضع الاستقبال الجغرافي مفعّل</div>
          <p style="color:var(--muted); font-size:0.78rem; line-height:1.6;">${escapeHtml(nearestNote)}</p>
          <div class="badge badge-muted" style="margin-top:8px;">GPS: ${dev.lat.toFixed(4)}, ${dev.lon.toFixed(4)}</div>
        </div>
      `;
      return;
    }

    const { alert, distanceKm } = matched;
    phoneScreen.classList.add('alarm-active');
    phoneTabDot.className = 'dot alert';
    phoneGeoBadge.className = 'badge badge-red';
    phoneGeoBadge.textContent = `إنذار مفعّل (${distanceKm} كم)`;

    const silenced = state.silencedAlertIds.has(alert.id);
    if (!silenced && siren.armed && alert.urgency === 'CRITICAL') {
      siren.start();
    } else {
      siren.stop();
    }

    const avatarHtml = alert.photoDataUrl
      ? `<img src="${alert.photoDataUrl}" class="child-avatar" alt="صورة الطفل" />`
      : `<div class="child-avatar" style="font-size:1.7rem;">🧒</div>`;

    phoneScreen.innerHTML = `
      <div class="emergency-banner">
        ${alert.isDrill ? '🧪 تمرين تجريبي — طفل مفقود في منطقتك' : '🚨 إنذار طوارئ — طفل مفقود في منطقتك'}
      </div>
      <div class="child-card-phone">
        <div class="child-top">
          ${avatarHtml}
          <div>
            <div style="font-weight:800; font-size:0.95rem;">${escapeHtml(alert.childName)}</div>
            <div style="font-size:0.78rem; color:#fde68a;">العمر: ${alert.age} سنوات • يبعد ${distanceKm} كم</div>
            <div style="font-size:0.74rem; color:var(--muted);">${escapeHtml(alert.areaName)}</div>
          </div>
        </div>
        <div style="font-size:0.78rem; line-height:1.5; border-top:1px solid rgba(255,255,255,0.1); padding-top:6px;">
          <strong>الملابس:</strong> ${escapeHtml(alert.clothing)}
        </div>
      </div>

      <form id="phoneSightingForm" style="display:flex; flex-direction:column; gap:6px; margin-top:auto;">
        <input id="sightingNotes" type="text" placeholder="أين رأيته؟ اكتب تفاصيل المشاهدة..." style="background:#050911; border:1px solid #334155; color:#fff; border-radius:8px; padding:7px 9px; font-size:0.78rem; font-family:inherit;" />
        <button type="submit" class="btn btn-amber btn-sm" style="width:100%;">📍 إرسال بلاغ مشاهدة فوري بموقعي</button>
      </form>

      <div style="display:flex; gap:6px;">
        <a href="tel:${escapeHtml(alert.contactPhone)}" class="btn btn-green btn-sm" style="flex:1;">📞 اتصال (${escapeHtml(alert.contactPhone)})</a>
        <button id="mutePhoneBtn" type="button" class="btn btn-sm" style="flex:1;">${silenced ? 'تم الكتم' : '🔕 كتم وإقرار'}</button>
      </div>
    `;

    document.getElementById('mutePhoneBtn').addEventListener('click', () => {
      state.silencedAlertIds.add(alert.id);
      siren.stop();
      renderPhoneSimulator();
    });

    document.getElementById('phoneSightingForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const notes = document.getElementById('sightingNotes').value.trim();
      const res = await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/sightings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lat: dev.lat,
          lon: dev.lon,
          notes: notes || 'مشاهدة مؤكدة من مواطن داخل النطاق',
          deviceId: dev.id
        })
      });
      if (res.ok) showToast('تم تثبيت بلاغ المشاهدة على الخريطة');
    });
  }

  function renderVolunteersTab() {
    const activeVols = state.volunteers.filter((v) => v.active);
    volTabCount.textContent = activeVols.length;

    if (state.volunteers.length === 0) {
      volunteersHudList.innerHTML = `
        <div class="sightings-box" style="text-align:center; padding:14px;">
          <div style="font-size:1.3rem; margin-bottom:5px;">🤝</div>
          <div style="font-weight:700;">لا يوجد متطوعون مسجلون بعد</div>
          <p style="margin:6px 0 0; font-size:0.77rem; color:var(--muted);">
            اضغط «➕ إضافة متطوع سريع» أعلاه أو شارك رابط التطوع عبر ملصق QR.
          </p>
        </div>`;
      return;
    }

    const ROLE_MAP = {
      search_volunteer: 'متطوع بحث ميداني',
      resident: 'مواطن في الحي',
      partner_org: 'جمعية / فرقة شريكة'
    };

    const refFence = getOperationalAlert() || getDraftFence();
    const activeAlertForReq = getOperationalAlert();

    volunteersHudList.innerHTML = state.volunteers
      .map((v) => {
        const dist = haversineKm(v.lat, v.lon, refFence.lat, refFence.lon);
        const inside = dist <= refFence.radiusKm;
        const cleanDigits = String(v.contact || '').replace(/[^0-9+]/g, '');
        const waDigits = cleanDigits.startsWith('0') ? `213${cleanDigits.slice(1)}` : cleanDigits.replace(/^\+/, '');
        const updatedStr = v.lastLocationAt
          ? new Date(v.lastLocationAt).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })
          : '';
        const vReq = activeAlertForReq
          ? state.volunteerRequests.find((r) => r.alertId === activeAlertForReq.id && r.volunteerId === v.id)
          : null;
        const reqBadge = vReq
          ? vReq.status === 'approved'
            ? '<span class="badge badge-green" style="margin-right:3px;">✓ وافق على المشاركة</span>'
            : vReq.status === 'declined'
              ? '<span class="badge badge-muted" style="margin-right:3px;">✕ اعتذر</span>'
              : '<span class="badge badge-amber" style="margin-right:3px;">⏳ بانتظار موافقته</span>'
          : '';

        return `
          <div class="alert-item ${v.active ? '' : 'resolved'}" style="border-right-color:${
          v.active ? (inside ? 'var(--green)' : 'var(--blue)') : 'var(--muted)'
        }; margin:0;">
            <div class="alert-header">
              <div>
                <strong style="font-size:0.9rem;">${escapeHtml(v.name)}</strong>
                <span class="badge ${v.active ? 'badge-green' : 'badge-muted'}" style="margin-right:4px;">
                  ${v.active ? 'نشط' : 'متوقف'}
                </span>
                ${v.gpsSource === 'live_gps' ? '<span class="badge badge-amber" style="margin-right:3px;">📡 GPS فعلي</span>' : ''}
                ${reqBadge}
              </div>
              <span style="font-size:0.72rem; color:var(--muted);">${ROLE_MAP[v.role] || v.role}</span>
            </div>

            <div style="font-size:0.76rem; color:var(--muted); line-height:1.55;">
              📍 ${escapeHtml(v.areaLabel || 'موقع مسجل')} (${Number(v.lat).toFixed(4)}, ${Number(v.lon).toFixed(4)})<br/>
              📏 على بُعد <strong>${dist.toFixed(2)} كم</strong> —
              <span style="color:${inside ? 'var(--green)' : 'var(--amber)'};">${inside ? 'داخل النطاق ✓' : 'خارج النطاق'}</span>
              ${updatedStr ? ` • آخر تحديث: ${updatedStr}` : ''}
            </div>

            <div class="alert-actions">
              <a href="tel:${escapeHtml(v.contact)}" class="btn btn-sm btn-green">📞 اتصال (${escapeHtml(v.contact)})</a>
              ${
                waDigits.length >= 8
                  ? `<a href="https://wa.me/${encodeURIComponent(waDigits)}" target="_blank" class="btn btn-sm btn-blue">💬 واتساب</a>`
                  : ''
              }
              <button type="button" class="btn btn-sm btn-blue" data-vol-action="request" data-id="${escapeHtml(v.id)}">📩 طلب مشاركة</button>
              <button type="button" class="btn btn-sm" data-vol-action="locate" data-id="${escapeHtml(v.id)}">📍 الخريطة</button>
              <button type="button" class="btn btn-sm btn-amber" data-vol-action="gps" data-id="${escapeHtml(v.id)}">📡 تحديث GPS</button>
              <button type="button" class="btn btn-sm" data-vol-action="toggle" data-id="${escapeHtml(v.id)}">${
          v.active ? '⏸️ إيقاف' : '▶️ تفعيل'
        }</button>
            </div>
          </div>`;
      })
      .join('');
  }

  function refreshAll() {
    const active = getOperationalAlert();
    map.setData({
      alerts: state.alerts,
      devices: state.devices,
      activeSimDeviceId: state.activeSimDeviceId,
      selectedAlertId: active ? active.id : state.selectedAlertId
    });
    updateKpis();
    renderOpsPanel();
    renderVolunteersTab();
    renderPhoneSimulator();
  }

  async function moveSimDevice(lat, lon) {
    const dev = getActiveSimDevice();
    if (!dev) return;
    const res = await fetch('/api/devices/location', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: dev.id, lat, lon })
    });
    if (res.ok) {
      const data = await res.json();
      const idx = state.devices.findIndex((d) => d.id === dev.id);
      if (idx !== -1) state.devices[idx] = data.device;
      refreshAll();
    }
  }

  async function handleMapClick(coords) {
    if (state.clickMode === 'epicenter') {
      latInput.value = coords.lat;
      lonInput.value = coords.lon;
      const active = getOperationalAlert();
      if (active) {
        await shiftAlertEpicenter(active.id, coords.lat, coords.lon, `نقطة محدثة (${coords.lat}, ${coords.lon})`);
      } else {
        syncDraftToMap();
        showToast(`تم تحديد مركز الاختفاء: ${coords.lat}, ${coords.lon}`);
      }
    } else if (state.clickMode === 'phone') {
      await moveSimDevice(coords.lat, coords.lon);
      showToast(`تم نقل هاتف المحاكاة إلى: ${coords.lat}, ${coords.lon}`);
    } else if (state.clickMode === 'track') {
      if (!getOperationalAlert()) {
        showToast('يرجى إطلاق إنذار نشط أولاً لتسجيل مسارات البحث');
        return;
      }
      state.draftTrackPoints.push(coords);
      draftTrackCount.textContent = `${state.draftTrackPoints.length} نقاط`;
      map.setDraftTrackPoints(state.draftTrackPoints);
    }
  }

  function stopLivePatrol() {
    if (state.livePatrolTimer) {
      clearInterval(state.livePatrolTimer);
      state.livePatrolTimer = null;
      state.livePatrolTrackId = null;
      toggleLivePatrolBtn.textContent = '▶ محاكاة حركة فرق البحث';
      toggleLivePatrolBtn.classList.add('btn-green');
      toggleLivePatrolBtn.classList.remove('btn-amber');
    }
  }

  function startLivePatrol() {
    const alert = getOperationalAlert();
    if (!alert) return;
    stopLivePatrol();

    state.livePatrolTrackId = `TRK-LIVE-${Date.now().toString(36).toUpperCase()}`;
    toggleLivePatrolBtn.textContent = '⏸️ إيقاف المحاكاة';
    toggleLivePatrolBtn.classList.remove('btn-green');
    toggleLivePatrolBtn.classList.add('btn-amber');

    const step = async () => {
      const current = getOperationalAlert();
      if (!current || !current.coverage) {
        stopLivePatrol();
        return;
      }
      const rem = current.coverage.remainingSectors || [];
      if (rem.length === 0) {
        stopLivePatrol();
        showToast('اكتمل مسح جميع القطاعات المتبقية بنسبة 100%!');
        return;
      }
      const target = rem[0];
      const existingTrack = (current.tracks || []).find((t) => t.id === state.livePatrolTrackId);
      const pointsToSend = existingTrack
        ? [{ lat: target.centerLat, lon: target.centerLon }]
        : [
            { lat: current.lat, lon: current.lon },
            { lat: target.centerLat, lon: target.centerLon }
          ];

      await fetch(`/api/alerts/${encodeURIComponent(current.id)}/tracks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trackId: state.livePatrolTrackId,
          teamName: 'فرقة البحث الميدانية #1',
          points: pointsToSend
        })
      });
    };

    step();
    state.livePatrolTimer = setInterval(step, 1700);
  }

  // Controls
  toggleLivePatrolBtn.addEventListener('click', () => {
    if (state.livePatrolTimer) stopLivePatrol();
    else startLivePatrol();
  });

  modeEpicenterBtn.addEventListener('click', () => setClickMode('epicenter'));
  modePhoneBtn.addEventListener('click', () => setClickMode('phone'));
  modeTrackBtn.addEventListener('click', () => setClickMode('track'));
  drawTrackModeBtn.addEventListener('click', () => {
    setClickMode('track');
    showToast('انقر على الخريطة لتحديد نقاط مسار فريق البحث ثم اضغط حفظ');
  });

  document.getElementById('saveDraftTrackBtn').addEventListener('click', async () => {
    const alert = getOperationalAlert();
    if (!alert || state.draftTrackPoints.length === 0) return;
    await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/tracks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        teamName: `مسار متطوعين #${(alert.tracks || []).length + 1}`,
        points: state.draftTrackPoints
      })
    });
    setClickMode('epicenter');
    showToast('تم حفظ مسار البحث وتحديث نسبة التغطية');
  });

  document.getElementById('cancelDraftTrackBtn').addEventListener('click', () => {
    setClickMode('epicenter');
  });

  document.getElementById('clearTracksBtn').addEventListener('click', async () => {
    const alert = getOperationalAlert();
    if (!alert) return;
    stopLivePatrol();
    await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/tracks`, { method: 'DELETE' });
    showToast('تم تصفير مسارات البحث لإعادة التقييم');
  });

  toggleSectorsBtn.addEventListener('click', () => {
    state.showSectors = !state.showSectors;
    toggleSectorsBtn.classList.toggle('btn-green', state.showSectors);
    map.setLayerOptions({ showSectors: state.showSectors });
  });

  document.getElementById('toggleExitsBtn').addEventListener('click', (e) => {
    state.showExits = !state.showExits;
    e.currentTarget.classList.toggle('btn-amber', state.showExits);
    map.setLayerOptions({ showExits: state.showExits });
  });

  document.getElementById('toggle3DBtn').addEventListener('click', (e) => {
    const enabled = map.toggle3D();
    e.currentTarget.classList.toggle('btn-blue', enabled);
  });

  document.getElementById('toggleBaseMapBtn').addEventListener('click', (e) => {
    const mode = map.toggleBaseMap();
    const labels = {
      satellite: '🛰️ ساتيلايت عالي الدقة',
      esri: '🛰️ ساتيلايت Esri',
      streets: '🗺️ خريطة شوارع'
    };
    e.currentTarget.textContent = labels[mode] || '🛰️ ساتيلايت + طرق';
  });

  toggleTerrainBtn.addEventListener('click', () => {
    state.showTerrainColors = !state.showTerrainColors;
    toggleTerrainBtn.classList.toggle('btn-amber', state.showTerrainColors);
    map.setLayerOptions({ showTerrainColors: state.showTerrainColors });
  });

  const roadTierControlsEl = document.getElementById('roadTierControls');
  if (roadTierControlsEl) {
    roadTierControlsEl.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-road-tier]');
      if (!cb) return;
      const tier = cb.dataset.roadTier;
      state.roadTiers[tier] = cb.checked;
      map.setLayerOptions({ roadTiers: state.roadTiers });
    });
  }

  document.getElementById('cityPreset').addEventListener('change', (e) => {
    const [latStr, lonStr, label] = e.target.value.split(',');
    const lat = Number(latStr);
    const lon = Number(lonStr);
    latInput.value = lat;
    lonInput.value = lon;
    areaNameInput.value = label;
    map.setViewCenter(lat, lon);
    syncDraftToMap();
  });

  document.getElementById('zoomInBtn').addEventListener('click', () => map.zoomIn());
  document.getElementById('zoomOutBtn').addEventListener('click', () => map.zoomOut());

  latInput.addEventListener('input', syncDraftToMap);
  lonInput.addEventListener('input', syncDraftToMap);
  radiusInput.addEventListener('input', syncDraftToMap);
  const ageInput = document.getElementById('age');
  if (ageInput) ageInput.addEventListener('input', syncDraftToMap);

  photoInput.addEventListener('change', () => {
    const file = photoInput.files[0];
    if (!file) {
      state.photoDataUrl = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.photoDataUrl = typeof reader.result === 'string' ? reader.result : '';
    };
    reader.readAsDataURL(file);
  });

  armAudioBtn.addEventListener('click', () => {
    siren.arm();
    siren.playBurst(220);
    armAudioBtn.textContent = '🔊 الصوت مفعّل';
    showToast('تم تفعيل صوت الإنذار');
    renderPhoneSimulator();
  });

  simDeviceSelect.addEventListener('change', () => {
    state.activeSimDeviceId = simDeviceSelect.value;
    refreshAll();
  });

  document.getElementById('moveInsideBtn').addEventListener('click', () => {
    const active = getOperationalAlert() || getDraftFence();
    moveSimDevice(Number((active.lat + 0.008).toFixed(5)), Number((active.lon + 0.008).toFixed(5)));
    showToast('تم نقل الهاتف إلى داخل النطاق المستهدف');
  });

  document.getElementById('moveOutsideBtn').addEventListener('click', () => {
    const active = getOperationalAlert() || getDraftFence();
    const offset = Math.max(0.14, (active.radiusKm + 6) / 110);
    moveSimDevice(Number((active.lat - offset).toFixed(5)), Number((active.lon + offset).toFixed(5)));
    showToast('تم نقل الهاتف إلى خارج النطاق الجغرافي');
  });

  function fillDemoForm() {
    document.getElementById('childName').value = 'يوسف أمين بن عمر';
    document.getElementById('age').value = '6';
    document.getElementById('gender').value = 'male';
    document.getElementById('clothing').value = 'سترة حمراء، سروال جينز أزرق، حذاء رياضي أبيض';
    document.getElementById('description').value = 'بشرة حنطية، شعر أسود قصير، حقيبة ظهر صفراء';
    document.getElementById('areaName').value = 'ساحة أول ماي - قرب المحطة';
    document.getElementById('contactPhone').value = '104';
    document.getElementById('radiusInput').value = '5';
    syncDraftToMap();
  }

  document.getElementById('fillDemoBtn').addEventListener('click', () => {
    fillDemoForm();
    showToast('تمت تعبئة النموذج التجريبي');
  });

  document.getElementById('quickStartOpsBtn').addEventListener('click', async () => {
    siren.arm();
    fillDemoForm();
    const fence = getDraftFence();
    const res = await fetch('/api/alerts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        childName: 'يوسف أمين بن عمر',
        age: 6,
        gender: 'male',
        clothing: 'سترة حمراء، سروال جينز أزرق',
        description: 'تمرين بحث ميداني تجريبي',
        areaName: 'ساحة أول ماي - قرب المحطة',
        contactPhone: '104',
        urgency: 'CRITICAL',
        isDrill: true,
        lat: fence.lat,
        lon: fence.lon,
        radiusKm: fence.radiusKm
      })
    });
    if (res.ok) {
      const data = await res.json();
      state.alerts = [data.alert, ...state.alerts.filter((a) => a.id !== data.alert.id)];
      state.selectedAlertId = data.alert.id;
      refreshAll();
      switchTab('ops');
      await fetch(`/api/alerts/${encodeURIComponent(data.alert.id)}/tracks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          teamName: 'دورية الاستجابة الأولى',
          points: [
            { lat: fence.lat, lon: fence.lon },
            { lat: fence.lat + 0.015, lon: fence.lon + 0.012 },
            { lat: fence.lat + 0.025, lon: fence.lon + 0.02 }
          ]
        })
      });
      showToast('تم إطلاق سيناريو البحث التجريبي وتفعيل خريطة القطاعات والمسارات');
    }
  });

  alertForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    siren.arm();
    const payload = {
      childName: document.getElementById('childName').value,
      age: Number(document.getElementById('age').value),
      gender: document.getElementById('gender').value,
      clothing: document.getElementById('clothing').value,
      description: document.getElementById('description').value,
      areaName: areaNameInput.value,
      contactPhone: document.getElementById('contactPhone').value,
      urgency: document.getElementById('urgency').value,
      isDrill: document.getElementById('isDrillInput').checked,
      lat: Number(latInput.value),
      lon: Number(lonInput.value),
      radiusKm: Number(radiusInput.value),
      photoDataUrl: state.photoDataUrl
    };

    const res = await fetch('/api/alerts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || 'تعذر إطلاق الإنذار');
      return;
    }
    state.alerts = [data.alert, ...state.alerts.filter((a) => a.id !== data.alert.id)];
    state.selectedAlertId = data.alert.id;
    refreshAll();
    switchTab('ops');
    showToast(`تم حفظ مسودة الإنذار (${data.alert.status}) — أرسله للاعتماد الثنائي لتفعيله`);
  });

  const suggestRadiusBtn = document.getElementById('suggestRadiusBtn');
  if (suggestRadiusBtn) {
    suggestRadiusBtn.addEventListener('click', async () => {
      const age = Number(document.getElementById('age').value) || 7;
      const res = await fetch(`/api/policy/radius?age=${encodeURIComponent(age)}&minutesElapsed=30&transportMode=foot`);
      if (!res.ok) return;
      const pol = await res.json();
      const bounded = Math.min(25, pol.recommendedRadiusKm);
      radiusInput.value = bounded;
      syncDraftToMap();
      const hintEl = document.getElementById('radiusPolicyHint');
      if (hintEl) {
        hintEl.textContent = `التوصية حسب السياسة (${pol.ageBracket}): ${pol.recommendedRadiusKm} كم (الحد الصارم للنظام ${pol.hardCapKm} كم).`;
      }
      showToast(`تم ضبط النطاق الموصى به: ${bounded} كم`);
    });
  }

  const opsSubmitApprovalBtn = document.getElementById('opsSubmitApprovalBtn');
  if (opsSubmitApprovalBtn) {
    opsSubmitApprovalBtn.addEventListener('click', async () => {
      const alert = getActiveAlert();
      if (!alert) return;
      const res = await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/submit`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'تعذر إرسال طلب الاعتماد');
        return;
      }
      showToast('📤 تم تسجيل الاعتماد الأول (PENDING_APPROVAL) — بانتظار المُعتمد الثاني');
    });
  }

  const opsApproveActivateBtn = document.getElementById('opsApproveActivateBtn');
  if (opsApproveActivateBtn) {
    opsApproveActivateBtn.addEventListener('click', async () => {
      const alert = getActiveAlert();
      if (!alert) return;
      const res = await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/approve`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'تعذر الاعتماد والتفعيل النهائي');
        return;
      }
      showToast('✅ تم اعتماد وتفعيل الإنذار وبثه داخل النطاق');
    });
  }

  document.getElementById('opsExpandBtn').addEventListener('click', async () => {
    const alert = getOperationalAlert();
    if (!alert) return;
    await fetch(`/api/alerts/${encodeURIComponent(alert.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ radiusKm: alert.radiusKm + 3 })
    });
    showToast(`تم توسيع النطاق إلى ${alert.radiusKm + 3} كم وإعادة التقسيم العمراني`);
  });

  document.getElementById('opsRepartitionBtn').addEventListener('click', async () => {
    const alert = getOperationalAlert();
    if (!alert) return;
    showToast('جارٍ تحليل الطرق والتقسيم العمراني للمنطقة...');
    const res = await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/repartition`, {
      method: 'POST'
    });
    if (res.ok) {
      const data = await res.json();
      const source = data.alert?.coverage?.partitionSource;
      const src =
        source === 'python_engine'
          ? 'محرك البحث بايثون v2 (عمر/سرعة + طرق)'
          : source === 'osm_roads'
            ? 'طرق OpenStreetMap'
            : 'النسيج المحوري';
      showToast(`تم تحديث التقسيم الذكي حسب (${src})`);
    }
  });

  document.getElementById('opsAlertSelector').addEventListener('change', (e) => {
    state.selectedAlertId = e.target.value;
    const active = getOperationalAlert();
    if (active) map.setViewCenter(active.lat, active.lon, 13);
    refreshAll();
  });

  document.querySelectorAll('[data-set-radius]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const alert = getOperationalAlert();
      if (!alert) return;
      const r = Number(btn.dataset.setRadius);
      await fetch(`/api/alerts/${encodeURIComponent(alert.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ radiusKm: r })
      });
      showToast(`تم ضبط نطاق البحث على ${r} كم`);
    });
  });

  const commanderEditForm = document.getElementById('commanderEditForm');
  document.getElementById('opsToggleEditBtn').addEventListener('click', () => {
    const alert = getActiveAlert();
    if (!alert) return;
    const isHidden = commanderEditForm.style.display === 'none';
    commanderEditForm.style.display = isHidden ? 'grid' : 'none';
    if (isHidden) {
      document.getElementById('cmdEditArea').value = alert.areaName || '';
      document.getElementById('cmdEditClothing').value = alert.clothing || '';
    }
  });

  commanderEditForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const alert = getActiveAlert();
    if (!alert) return;
    const res = await fetch(`/api/alerts/${encodeURIComponent(alert.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        areaName: document.getElementById('cmdEditArea').value,
        clothing: document.getElementById('cmdEditClothing').value
      })
    });
    if (res.ok) {
      commanderEditForm.style.display = 'none';
      showToast('تم تحديث معطيات البلاغ وبثها لجميع الهواتف فوراً');
    }
  });

  opsSightingsContainer.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-s-act]');
    if (!btn) return;
    const alert = getOperationalAlert();
    if (!alert) return;
    const s = (alert.sightings || []).find((x) => x.id === btn.dataset.sid);
    if (!s) return;
    const act = btn.dataset.sAct;
    if (act === 'shift') {
      await shiftAlertEpicenter(alert.id, s.lat, s.lon, s.notes);
    } else if (act === 'zoom') {
      map.focusSighting(s.lat, s.lon);
    } else if (act === 'verify') {
      await updateSightingStatus(alert.id, s.id, 'verified');
    } else if (act === 'dismiss') {
      await updateSightingStatus(alert.id, s.id, 'dismissed');
    }
  });

  document.getElementById('nearestRoadsList').addEventListener('click', async (e) => {
    const alert = getOperationalAlert();
    if (!alert) return;
    const focusEl = e.target.closest('[data-nr-focus]');
    if (focusEl) {
      const nr = (alert.nearestRoads || []).find((x) => x.id === focusEl.dataset.nrFocus);
      if (nr) map.focusSighting(nr.lat, nr.lon);
      return;
    }
    const deployBtn = e.target.closest('button[data-nr-deploy]');
    if (deployBtn) {
      const nr = (alert.nearestRoads || []).find((x) => x.id === deployBtn.dataset.nrDeploy);
      if (!nr) return;
      const pts =
        Array.isArray(nr.routeCoords) && nr.routeCoords.length >= 2
          ? nr.routeCoords
          : [
              { lat: alert.lat, lon: alert.lon },
              { lat: nr.lat, lon: nr.lon }
            ];
      await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/tracks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          teamName: `تمشيط: ${nr.roadName}`,
          points: pts
        })
      });
      map.focusSighting(nr.lat, nr.lon);
      showToast(`🧭 تم توجيه مسار تمشيط على ${nr.roadName}`);
    }
  });

  document.getElementById('opsExitsList').addEventListener('click', async (e) => {
    const alert = getOperationalAlert();
    if (!alert) return;
    const focusEl = e.target.closest('[data-exit-focus]');
    if (focusEl) {
      const ex = (alert.exits || []).find((x) => x.id === focusEl.dataset.exitFocus);
      if (ex) map.focusExit(ex.id, ex.lat, ex.lon);
      return;
    }
    const toggleBtn = e.target.closest('button[data-exit-toggle]');
    if (toggleBtn) {
      const ex = (alert.exits || []).find((x) => x.id === toggleBtn.dataset.exitToggle);
      if (!ex) return;
      await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/exits/${encodeURIComponent(ex.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secured: !ex.secured })
      });
      showToast(!ex.secured ? `🛡️ تم تأمين ${ex.roadName}` : `⚠️ تم فتح ${ex.roadName}`);
    }
  });

  // Floating Flash Card Actions
  document.getElementById('closeFlashBtn').addEventListener('click', () => {
    document.getElementById('liveReportFlash').classList.remove('visible');
  });
  document.getElementById('flashShiftBtn').addEventListener('click', async () => {
    if (!state.flashReport) return;
    const { alertId, sighting } = state.flashReport;
    const alert = state.alerts.find((a) => a.id === alertId) || null;
    if (!alert) return;
    if (alert.status !== 'ACTIVE' && alert.status !== 'UPDATED') return;
    await shiftAlertEpicenter(alert.id, sighting.lat, sighting.lon, sighting.notes);
  });
  document.getElementById('flashExpandBtn').addEventListener('click', async () => {
    if (!state.flashReport) return;
    const alert = state.alerts.find((a) => a.id === state.flashReport.alertId) || null;
    if (!alert) return;
    if (alert.status !== 'ACTIVE' && alert.status !== 'UPDATED') return;
    await fetch(`/api/alerts/${encodeURIComponent(alert.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ radiusKm: alert.radiusKm + 3 })
    });
    document.getElementById('liveReportFlash').classList.remove('visible');
    showToast(`تم توسيع النطاق إلى ${alert.radiusKm + 3} كم`);
  });
  document.getElementById('flashZoomBtn').addEventListener('click', () => {
    if (!state.flashReport) return;
    map.focusSighting(state.flashReport.sighting.lat, state.flashReport.sighting.lon);
  });

  document.getElementById('opsCapBtn').addEventListener('click', async () => {
    const alert = getActiveAlert();
    if (!alert) return;
    const res = await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/cap`);
    capXmlContent.textContent = await res.text();
    capModal.classList.add('open');
  });

  document.getElementById('opsResolveBtn').addEventListener('click', async () => {
    const alert = getActiveAlert();
    if (!alert) return;
    stopLivePatrol();
    await fetch(`/api/alerts/${encodeURIComponent(alert.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'FOUND_SAFE' })
    });
    siren.stop();
    showToast('تم إغلاق الإنذار وإشعار جميع الهواتف بالعثور على الطفل بأمان');
  });

  document.getElementById('closeCapModal').addEventListener('click', () => capModal.classList.remove('open'));
  document.getElementById('cbcGuideBtn').addEventListener('click', () => cbcModal.classList.add('open'));
  document.getElementById('closeCbcModal').addEventListener('click', () => cbcModal.classList.remove('open'));

  function locateUserOnMap() {
    if (!navigator.geolocation) {
      showToast('المتصفح لا يدعم تحديد الموقع الفعلي (GPS)');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(5));
        const lon = Number(pos.coords.longitude.toFixed(5));
        latInput.value = lat;
        lonInput.value = lon;
        map.setViewCenter(lat, lon, 15);
        syncDraftToMap();
        showToast(`تم تحديد موقعك الفعلي على الخريطة: ${lat}, ${lon}`);
      },
      () => showToast('تعذر الوصول إلى GPS — تأكد من منح إذن الموقع للمتصفح')
    );
  }

  document.getElementById('locateMyGpsBtn').addEventListener('click', locateUserOnMap);
  document.getElementById('dockGpsBtn').addEventListener('click', locateUserOnMap);

  let qVolCoords = null;
  document.getElementById('toggleQuickAddVolBtn').addEventListener('click', () => {
    quickVolForm.style.display = quickVolForm.style.display === 'none' ? 'grid' : 'none';
  });

  document.getElementById('qVolUseGpsBtn').addEventListener('click', () => {
    if (!navigator.geolocation) {
      showToast('المتصفح لا يدعم GPS');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        qVolCoords = {
          lat: Number(pos.coords.latitude.toFixed(5)),
          lon: Number(pos.coords.longitude.toFixed(5)),
          gpsSource: 'live_gps'
        };
        showToast(`تم التقاط GPS الفعلي للمتطوع: ${qVolCoords.lat}, ${qVolCoords.lon}`);
      },
      () => showToast('تعذر التقاط GPS — سيتم استخدام موقع مركز الخريطة')
    );
  });

  quickVolForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const center = getDraftFence();
    const coords = qVolCoords || { lat: center.lat, lon: center.lon, gpsSource: 'manual' };
    const res = await fetch('/api/volunteers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: document.getElementById('qVolName').value,
        contact: document.getElementById('qVolContact').value,
        role: document.getElementById('qVolRole').value,
        areaLabel: areaNameInput.value || 'نطاق البحث',
        lat: coords.lat,
        lon: coords.lon,
        gpsSource: coords.gpsSource,
        consentAccepted: true
      })
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || 'تعذر إضافة المتطوع');
      return;
    }
    quickVolForm.reset();
    qVolCoords = null;
    quickVolForm.style.display = 'none';
    map.focusVolunteer(data.volunteer.deviceId, data.volunteer.lat, data.volunteer.lon);
    showToast(`تمت إضافة المتطوع ${data.volunteer.name} وإظهاره على الخريطة`);
  });

  volunteersHudList.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-vol-action]');
    if (!btn) return;
    const action = btn.dataset.volAction;
    const vol = state.volunteers.find((v) => v.id === btn.dataset.id);
    if (!vol) return;

    if (action === 'locate') {
      map.focusVolunteer(vol.deviceId, vol.lat, vol.lon);
      showToast(`موقع المتطوع ${vol.name}: ${vol.lat.toFixed(4)}, ${vol.lon.toFixed(4)}`);
    } else if (action === 'request') {
      const active = getOperationalAlert();
      if (!active) {
        showToast('أنشئ أو فعّل إنذاراً أولاً لطلب مشاركة المتطوع');
        return;
      }
      const res = await fetch(`/api/alerts/${encodeURIComponent(active.id)}/volunteer-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          volunteerId: vol.id,
          message: `طلب مشاركة في البحث الميداني لحالة: ${active.childName}`
        })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'تعذر إرسال طلب المشاركة');
        return;
      }
      state.volunteerRequests = [data.request, ...state.volunteerRequests.filter((r) => r.id !== data.request.id)];
      renderVolunteersTab();
      showToast(`📩 تم إرسال طلب مشاركة إلى ${vol.name} وبانتظار موافقته`);
    } else if (action === 'toggle') {
      await fetch(`/api/volunteers/${encodeURIComponent(vol.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: !vol.active })
      });
      showToast(vol.active ? `تم إيقاف المتطوع ${vol.name} مؤقتاً` : `تم تفعيل المتطوع ${vol.name}`);
    } else if (action === 'gps') {
      if (!navigator.geolocation) {
        showToast('المتصفح لا يدعم GPS');
        return;
      }
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          const lat = Number(pos.coords.latitude.toFixed(5));
          const lon = Number(pos.coords.longitude.toFixed(5));
          await fetch(`/api/volunteers/${encodeURIComponent(vol.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lat, lon, gpsSource: 'live_gps', areaLabel: 'موقع GPS فعلي' })
          });
          map.focusVolunteer(vol.deviceId, lat, lon);
          showToast(`تم تحديث الموقع الفعلي للمتطوع ${vol.name}`);
        },
        () => showToast('تعذر الوصول إلى GPS — تأكد من إذن الموقع')
      );
    }
  });

  const authModal = document.getElementById('authModal');
  const authOpenBtn = document.getElementById('authOpenBtn');
  const authCurrentStatus = document.getElementById('authCurrentStatus');
  function refreshAuthButton() {
    const sess = getAuthSession();
    if (sess && sess.user) {
      authOpenBtn.textContent = `🔐 ${sess.user.fullName} (${sess.workstationId || sess.user.role})`;
      authOpenBtn.classList.add('btn-green');
      authCurrentStatus.textContent = `مسجل كـ: ${sess.user.fullName} • الدور: ${sess.user.role} • المحطة: ${sess.workstationId || '—'} • MFA: ${sess.mfaVerified ? 'مؤكد ✓' : 'غير مؤكد'}`;
    } else {
      authOpenBtn.textContent = '🔐 دخول / محطة';
      authOpenBtn.classList.remove('btn-green');
      authCurrentStatus.textContent = 'غير مسجل الدخول — أدخل بيانات المشغل/المُعتمد ومعرّف المحطة المعتمدة.';
    }
  }
  if (authOpenBtn && authModal) {
    refreshAuthButton();
    authOpenBtn.addEventListener('click', () => {
      refreshAuthButton();
      authModal.classList.add('open');
    });
    document.getElementById('closeAuthModal').addEventListener('click', () => authModal.classList.remove('open'));
    document.getElementById('authLogoutBtn').addEventListener('click', () => {
      localStorage.removeItem('nidaaSession');
      refreshAuthButton();
      connectStream();
      showToast('تم تسجيل الخروج');
    });
    document.getElementById('authLoginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const wsId = document.getElementById('authWorkstationId').value.trim();
      const wsSec = document.getElementById('authWorkstationSecret').value.trim();
      const res = await nativeFetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: document.getElementById('authEmail').value.trim(),
          password: document.getElementById('authPassword').value,
          workstationId: wsId || undefined,
          totpCode: document.getElementById('authTotpCode').value.trim() || undefined
        })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'تعذر تسجيل الدخول');
        return;
      }
      localStorage.setItem(
        'nidaaSession',
        JSON.stringify({
          accessToken: data.accessToken,
          refreshToken: data.refreshToken,
          user: data.user,
          mfaVerified: data.mfaVerified,
          workstationId: wsId || data.user.workstationId || '',
          workstationSecret: wsSec || ''
        })
      );
      refreshAuthButton();
      authModal.classList.remove('open');
      connectStream();
      showToast(`✓ مرحباً ${data.user.fullName}`);
    });
  }

  let activeEventSource = null;
  function connectStream() {
    if (activeEventSource) {
      activeEventSource.close();
      activeEventSource = null;
    }
    const sess = getAuthSession();
    const streamUrl = sess && sess.accessToken
      ? `/api/stream?token=${encodeURIComponent(sess.accessToken)}`
      : '/api/stream';
    const es = new EventSource(streamUrl);
    activeEventSource = es;
    es.onopen = () => {
      connDot.className = 'dot online';
      connText.textContent = 'بث مباشر متصل (SSE)';
    };
    es.onerror = () => {
      connDot.className = 'dot alert';
      connText.textContent = 'إعادة الاتصال...';
    };

    es.addEventListener('snapshot', (e) => {
      const data = JSON.parse(e.data);
      Promise.all([
        fetch('/api/alerts').then((r) => r.json()).catch(() => ({})),
        fetch('/api/volunteer-requests').then((r) => r.json()).catch(() => ({}))
      ]).then(([all, vreqs]) => {
        state.alerts = all.alerts || data.activeAlerts || [];
        state.devices = data.devices || [];
        state.volunteers = data.volunteers || [];
        state.volunteerRequests = vreqs.requests || [];
        renderDeviceSelector();
        refreshAll();
        const active = getOperationalAlert();
        if (active) map.setViewCenter(active.lat, active.lon, 13);
      });
    });

    es.addEventListener('volunteer_request_created', (e) => {
      const { request } = JSON.parse(e.data);
      state.volunteerRequests = [request, ...state.volunteerRequests.filter((r) => r.id !== request.id)];
      renderVolunteersTab();
      showToast(`📩 طلب مشاركة جديد للمتطوع ${request.volunteerName}`);
    });

    es.addEventListener('volunteer_request_updated', (e) => {
      const { request } = JSON.parse(e.data);
      state.volunteerRequests = state.volunteerRequests.map((r) => (r.id === request.id ? request : r));
      renderVolunteersTab();
      showToast(
        request.status === 'approved'
          ? `✅ وافق المتطوع ${request.volunteerName} على المشاركة في البحث`
          : `ℹ️ اعتذر المتطوع ${request.volunteerName} عن المشاركة`
      );
    });

    es.addEventListener('alert_triggered', (e) => {
      const { alert } = JSON.parse(e.data);
      state.alerts = [alert, ...state.alerts.filter((a) => a.id !== alert.id)];
      map.setViewCenter(alert.lat, alert.lon, 13);
      refreshAll();
    });

    es.addEventListener('alert_updated', (e) => {
      const { alert } = JSON.parse(e.data);
      state.alerts = state.alerts.map((a) => (a.id === alert.id ? alert : a));
      refreshAll();
    });

    es.addEventListener('alert_resolved', (e) => {
      const { alert } = JSON.parse(e.data);
      state.alerts = state.alerts.map((a) => (a.id === alert.id ? alert : a));
      // End-of-alert guarantee: stop the operational siren the moment the alert is closed.
      siren.stop();
      refreshAll();
    });

    es.addEventListener('sighting_reported', (e) => {
      const { alert, sighting } = JSON.parse(e.data);
      state.alerts = state.alerts.map((a) => (a.id === alert.id ? alert : a));
      refreshAll();
      if (sighting) {
        showLiveFlashCard(alert, sighting);
      }
      showToast('⚡ ورد بلاغ مشاهدة لحظي جديد!');
    });

    es.addEventListener('devices_updated', (e) => {
      const { devices } = JSON.parse(e.data);
      state.devices = devices;
      renderDeviceSelector();
      refreshAll();
    });

    es.addEventListener('volunteers_updated', (e) => {
      const { volunteers } = JSON.parse(e.data);
      state.volunteers = volunteers || [];
      refreshAll();
    });
  }

  async function loadAlgeriaWilayas() {
    try {
      const res = await fetch('/api/algeria/wilayas');
      if (!res.ok) return;
      const data = await res.json();
      const selectEl = document.getElementById('cityPreset');
      selectEl.innerHTML = (data.wilayas || [])
        .map((w) => `<option value="${w.lat},${w.lon},${escapeHtml(w.code + ' - ' + w.name)}">${escapeHtml(w.code)} - ${escapeHtml(w.name)}</option>`)
        .join('');
      selectEl.value = '36.7538,3.0588,16 - الجزائر العاصمة';
    } catch {
      // keep default option
    }
  }

  loadAlgeriaWilayas();
  syncDraftToMap();
  connectStream();
})();
