/**
 * MapLibre GL JS vector & terrain geofence controller for Nidaa Aman.
 * High-performance hardware-accelerated map with sector prioritization,
 * 3D terrain pitch & building extrusion, tactical search corridors, and live markers.
 */

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function safeTel(v) {
  return String(v ?? '').replace(/[^\d+]/g, '');
}

function distanceKm(lat1, lon1, lat2, lon2) {
  if (typeof turf !== 'undefined' && typeof turf.distance === 'function') {
    return turf.distance([Number(lon1), Number(lat1)], [Number(lon2), Number(lat2)], { units: 'kilometers' });
  }
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLon = toRad(Number(lon2) - Number(lon1));
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(Number(lat1))) * Math.cos(toRad(Number(lat2))) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bindAccessibleButton(el, ariaLabel, onKeyActivate) {
  el.classList.add('map-marker-btn');
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.setAttribute('aria-label', ariaLabel);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      onKeyActivate();
    }
  });
}

class GeofenceMap {
  constructor(containerEl, options = {}) {
    this.container = containerEl;
    this.onMapClick = options.onMapClick || (() => {});
    this.onEpicenterDrag = options.onEpicenterDrag || (() => {});
    this.onPhoneDrag = options.onPhoneDrag || (() => {});
    this.onToggleSector = options.onToggleSector || (() => {});
    this.onChangeSectorTerrain = options.onChangeSectorTerrain || (() => {});
    this.onToggleExit = options.onToggleExit || (() => {});
    this.onShiftEpicenter = options.onShiftEpicenter || (() => {});
    this.onUpdateSightingStatus = options.onUpdateSightingStatus || (() => {});
    this.onSelectAlert = options.onSelectAlert || (() => {});

    this.draftFence = { lat: options.lat || 36.7538, lon: options.lon || 3.0588, radiusKm: 5 };
    this.viewCenter = { lat: this.draftFence.lat, lon: this.draftFence.lon };
    this.alerts = [];
    this.selectedAlertId = options.selectedAlertId || null;
    this.devices = [];
    this.activeSimDeviceId = null;
    this.previewSectors = [];
    this.previewExits = [];
    this.previewRoads = null;
    this.draftTrackPoints = [];

    this.showSectors = true;
    this.showTerrainColors = false;
    this.showExits = true;
    this.roadTiers = { public: true, branch: true, residential: true };
    this.is3D = false;
    this.baseMap = 'sat'; // 'sat' | 'streets'
    this._loaded = false;
    this._destroyed = false;
    this._rafId = null;
    this._pendingDrawMode = null; // 'devices' | 'all'
    this._lastAlertsRef = null;
    this._lastSelectedAlertId = null;

    // Diffed marker registries (preserve DOM nodes & keep popup closures bound to live entry.data)
    this.sectorBadgesById = new Map();
    this.originMarkersById = new Map();
    this.sightingMarkersById = new Map();
    this.trackMarkersById = new Map();
    this.exitMarkersById = new Map();
    this.deviceMarkersById = new Map();

    this.epicenterMarker = null;
    this.simPhoneMarker = null;
    this.activeSectorPopup = null;
    this._errorBannerEl = null;
    this._tileErrorCount = 0;

    this._initErrorBanner();
    this._initMap();
  }

  _getTileConfig() {
    const custom = (typeof window !== 'undefined' && window.NIDAA_TILE_CONFIG) || {};
    return {
      satTiles: custom.satTiles || [
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
      ],
      satAttribution: custom.satAttribution || '© Esri, Maxar, Earthstar Geographics',
      streetsTiles: custom.streetsTiles || [
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}'
      ],
      streetsAttribution: custom.streetsAttribution || '© Esri, OpenStreetMap contributors',
      vectorTileUrl: custom.vectorTileUrl || 'https://tiles.openfreemap.org/planet',
      glyphs: custom.glyphs || 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
      maxZoom: Number.isFinite(Number(custom.maxZoom)) ? Number(custom.maxZoom) : 19
    };
  }

  _initErrorBanner() {
    const host = this.container.parentElement || this.container;
    const banner = document.createElement('div');
    banner.className = 'map-error-banner';
    banner.setAttribute('role', 'status');

    const msgSpan = document.createElement('span');
    msgSpan.textContent = 'تعذر تحميل بعض طبقات الخريطة الخارجية — تأكد من الاتصال أو جرب الخريطة البديلة.';

    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.textContent = 'تبديل الخريطة';
    switchBtn.addEventListener('click', () => {
      this.toggleBaseMap();
      this._hideErrorBanner();
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = 'إغلاق';
    closeBtn.addEventListener('click', () => this._hideErrorBanner());

    banner.append(msgSpan, switchBtn, closeBtn);
    host.appendChild(banner);
    this._errorBannerEl = banner;
    this._errorMsgSpan = msgSpan;
  }

  _showErrorBanner(message) {
    if (!this._errorBannerEl || this._destroyed) return;
    if (message) this._errorMsgSpan.textContent = message;
    this._errorBannerEl.classList.add('show');
  }

  _hideErrorBanner() {
    if (!this._errorBannerEl) return;
    this._errorBannerEl.classList.remove('show');
  }

  _initMap() {
    const tileCfg = this._getTileConfig();

    // Locked strictly to Algeria's national geographic bounds
    const algeriaBounds = [
      [-8.68, 18.96],
      [12.02, 37.14]
    ];

    this.map = new maplibregl.Map({
      container: this.container,
      center: [this.viewCenter.lon, this.viewCenter.lat],
      zoom: 12.6,
      minZoom: 5,
      maxZoom: tileCfg.maxZoom,
      maxBounds: algeriaBounds,
      pitch: 0,
      bearing: 0,
      attributionControl: false,
      style: {
        version: 8,
        glyphs: tileCfg.glyphs,
        sources: {
          'esri-sat': {
            type: 'raster',
            tiles: tileCfg.satTiles,
            tileSize: 256,
            maxzoom: 18,
            attribution: tileCfg.satAttribution
          },
          'esri-streets': {
            type: 'raster',
            tiles: tileCfg.streetsTiles,
            tileSize: 256,
            maxzoom: 18,
            attribution: tileCfg.streetsAttribution
          },
          'ofm-openmaptiles': {
            type: 'vector',
            url: tileCfg.vectorTileUrl
          }
        },
        layers: [
          {
            id: 'sat-base',
            type: 'raster',
            source: 'esri-sat',
            layout: { visibility: 'visible' }
          },
          {
            id: 'streets-base',
            type: 'raster',
            source: 'esri-streets',
            layout: { visibility: 'none' }
          },
          {
            id: 'buildings-3d',
            type: 'fill-extrusion',
            source: 'ofm-openmaptiles',
            'source-layer': 'building',
            minzoom: 14,
            layout: { visibility: 'none' },
            paint: {
              'fill-extrusion-color': '#334155',
              'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 10],
              'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
              'fill-extrusion-opacity': 0.7
            }
          },
          {
            id: 'sat-roads',
            type: 'line',
            source: 'ofm-openmaptiles',
            'source-layer': 'transportation',
            minzoom: 11,
            layout: { visibility: 'visible' },
            paint: {
              'line-color': 'rgba(255, 255, 255, 0.28)',
              'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 15, 2.2]
            }
          },
          {
            id: 'sat-street-labels',
            type: 'symbol',
            source: 'ofm-openmaptiles',
            'source-layer': 'transportation_name',
            minzoom: 13.5,
            layout: {
              visibility: 'visible',
              'symbol-placement': 'line',
              'text-field': ['coalesce', ['get', 'name:ar'], ['get', 'name'], ['get', 'name:latin']],
              'text-font': ['Noto Sans Regular'],
              'text-size': 11,
              'text-max-angle': 30
            },
            paint: {
              'text-color': '#f8fafc',
              'text-halo-color': 'rgba(15, 23, 42, 0.9)',
              'text-halo-width': 1.4
            }
          },
          {
            id: 'sat-labels',
            type: 'symbol',
            source: 'ofm-openmaptiles',
            'source-layer': 'place',
            layout: {
              visibility: 'visible',
              'text-field': ['coalesce', ['get', 'name:ar'], ['get', 'name'], ['get', 'name:latin']],
              'text-font': ['Noto Sans Bold'],
              'text-size': ['interpolate', ['linear'], ['zoom'], 6, 11, 13, 14]
            },
            paint: {
              'text-color': '#ffffff',
              'text-halo-color': 'rgba(15, 23, 42, 0.9)',
              'text-halo-width': 1.6
            }
          }
        ]
      }
    });

    this.map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');

    this.map.on('error', (ev) => {
      const msg = ev?.error?.message || '';
      if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || ev?.sourceId) {
        this._tileErrorCount += 1;
        if (this._tileErrorCount >= 2 || ev?.sourceId === 'esri-sat' || ev?.sourceId === 'esri-streets') {
          this._showErrorBanner('تعذر تحميل طبقة من الخريطة الخارجية — قد يكون هناك انقطاع مؤقت في المزود.');
        }
      }
    });

    this.map.on('sourcedata', (ev) => {
      if (ev.isSourceLoaded && (ev.sourceId === 'esri-sat' || ev.sourceId === 'esri-streets')) {
        this._tileErrorCount = 0;
        this._hideErrorBanner();
      }
    });

    this.map.on('load', () => {
      if (this._destroyed) return;
      this._loaded = true;

      const emptyFC = { type: 'FeatureCollection', features: [] };
      this.map.addSource('draft-circle-src', { type: 'geojson', data: emptyFC });
      this.map.addSource('active-circle-src', { type: 'geojson', data: emptyFC });
      this.map.addSource('sectors-src', { type: 'geojson', data: emptyFC });
      this.map.addSource('road-network-src', { type: 'geojson', data: emptyFC });
      this.map.addSource('corridor-src', { type: 'geojson', data: emptyFC });
      this.map.addSource('exits-vec-src', { type: 'geojson', data: emptyFC });
      this.map.addSource('tracks-src', { type: 'geojson', data: emptyFC });
      this.map.addSource('draft-track-src', { type: 'geojson', data: emptyFC });

      this.map.addLayer({
        id: 'draft-circle-fill',
        type: 'fill',
        source: 'draft-circle-src',
        paint: { 'fill-color': '#3b82f6', 'fill-opacity': 0.1 }
      });
      this.map.addLayer({
        id: 'draft-circle-line',
        type: 'line',
        source: 'draft-circle-src',
        paint: { 'line-color': '#3b82f6', 'line-width': 2.2, 'line-dasharray': [3, 3] }
      });

      this.map.addLayer({
        id: 'active-circle-fill',
        type: 'fill',
        source: 'active-circle-src',
        paint: {
          'fill-color': ['case', ['==', ['get', 'isPrimary'], true], '#dc2626', '#f97316'],
          'fill-opacity': ['case', ['==', ['get', 'isPrimary'], true], 0.08, 0.04]
        }
      });
      this.map.addLayer({
        id: 'active-circle-line',
        type: 'line',
        source: 'active-circle-src',
        paint: {
          'line-color': ['case', ['==', ['get', 'isPrimary'], true], '#dc2626', '#f97316'],
          'line-width': ['case', ['==', ['get', 'isPrimary'], true], 3, 2],
          'line-dasharray': [4, 3]
        }
      });

      this.map.addLayer({
        id: 'sectors-fill',
        type: 'fill',
        source: 'sectors-src',
        paint: {
          'fill-color': ['get', 'fillColor'],
          'fill-opacity': ['get', 'fillOpacity']
        }
      });
      this.map.addLayer({
        id: 'sectors-line',
        type: 'line',
        source: 'sectors-src',
        paint: {
          'line-color': ['get', 'strokeColor'],
          'line-width': ['get', 'strokeWidth'],
          'line-dasharray': ['case', ['==', ['get', 'isPreview'], true], ['literal', [2, 2]], ['literal', [1, 0]]]
        }
      });

      this.map.addLayer({
        id: 'road-network-public',
        type: 'line',
        source: 'road-network-src',
        filter: ['==', ['get', 'roadTier'], 'public'],
        paint: { 'line-color': '#f97316', 'line-width': 3.4, 'line-opacity': 0.9 }
      });
      this.map.addLayer({
        id: 'road-network-branch',
        type: 'line',
        source: 'road-network-src',
        filter: ['==', ['get', 'roadTier'], 'branch'],
        paint: { 'line-color': '#38bdf8', 'line-width': 2.2, 'line-opacity': 0.8 }
      });
      this.map.addLayer({
        id: 'road-network-residential',
        type: 'line',
        source: 'road-network-src',
        filter: ['==', ['get', 'roadTier'], 'residential'],
        paint: { 'line-color': '#94a3b8', 'line-width': 1.2, 'line-opacity': 0.65 }
      });

      this.map.addLayer({
        id: 'corridor-fill',
        type: 'fill',
        source: 'corridor-src',
        paint: { 'fill-color': '#22c55e', 'fill-opacity': 0.24 }
      });
      this.map.addLayer({
        id: 'corridor-line',
        type: 'line',
        source: 'corridor-src',
        paint: { 'line-color': '#16a34a', 'line-width': 1.6 }
      });

      this.map.addLayer({
        id: 'tracks-casing',
        type: 'line',
        source: 'tracks-src',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 7.5, 'line-opacity': 0.85 }
      });
      this.map.addLayer({
        id: 'tracks-line',
        type: 'line',
        source: 'tracks-src',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': 4.5, 'line-opacity': 0.95 }
      });

      this.map.addLayer({
        id: 'draft-track-line',
        type: 'line',
        source: 'draft-track-src',
        paint: { 'line-color': '#f59e0b', 'line-width': 3.5, 'line-dasharray': [2, 2] }
      });

      this.map.addLayer({
        id: 'exits-vec-halo',
        type: 'circle',
        source: 'exits-vec-src',
        paint: {
          'circle-radius': 8.5,
          'circle-color': ['case', ['==', ['get', 'secured'], true], '#16a34a', '#dc2626'],
          'circle-stroke-width': 2.2,
          'circle-stroke-color': '#ffffff'
        }
      });

      this.map.on('mouseenter', 'sectors-fill', () => {
        this.map.getCanvas().style.cursor = 'pointer';
      });
      this.map.on('mouseleave', 'sectors-fill', () => {
        this.map.getCanvas().style.cursor = '';
      });

      // Draggable draft epicenter marker
      const epiEl = document.createElement('div');
      epiEl.className = 'map-marker-btn';
      epiEl.style.cssText =
        'width:22px;height:22px;border-radius:50%;background:#3b82f6;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.45);cursor:grab;';
      epiEl.title = 'اسحب لتحديد نقطة مركز البحث';
      epiEl.setAttribute('aria-label', 'نقطة مركز البحث');
      this.epicenterMarker = new maplibregl.Marker({ element: epiEl, draggable: true })
        .setLngLat([this.draftFence.lon, this.draftFence.lat])
        .addTo(this.map);
      this.epicenterMarker.on('dragend', () => {
        const ll = this.epicenterMarker.getLngLat();
        this.onEpicenterDrag({ lat: +ll.lat.toFixed(5), lon: +ll.lng.toFixed(5) });
      });

      this.draw();
    });

    // Single synchronous click handler checks sectors first via queryRenderedFeatures
    this.map.on('click', (e) => {
      if (this.map.getLayer('sectors-fill')) {
        const feats = this.map.queryRenderedFeatures(e.point, { layers: ['sectors-fill'] });
        if (feats.length) {
          const sectorProps = feats[0].properties;
          // Preview sectors are planning aids; they must not swallow map clicks
          // meant for the epicenter / placement / track tools.
          if (!sectorProps.isPreview) {
            this._openSectorPopup(sectorProps, e.lngLat);
            return;
          }
        }
      }
      this.onMapClick({ lat: +e.lngLat.lat.toFixed(5), lon: +e.lngLat.lng.toFixed(5) });
    });
  }

  _findLiveSector(alertId, sectorId) {
    const alert = this.alerts.find((a) => a.id === alertId);
    const live = alert?.sectors?.find((s) => s.id === sectorId);
    return { alert, sector: live };
  }

  _openSectorPopup(props, lngLat) {
    if (this.activeSectorPopup) this.activeSectorPopup.remove();

    const { sector } = this._findLiveSector(props.alertId, props.id);
    const s = sector ? { ...props, ...sector } : props;
    const isPreview = Boolean(s.isPreview);
    const isCleared = Boolean(s.cleared);
    const isVisited = !isCleared && (Number(s.coverageRatio) || 0) > 0;
    const covPct = Math.round((Number(s.coverageRatio) || 0) * 100);
    const probPct = Math.round((Number(s.probabilityScore) || 0) * 100);
    const statusText = isPreview
      ? 'معاينة قبل الإطلاق'
      : isCleared
        ? 'تم مسحه بالكامل ✓'
        : isVisited
          ? `قيد المسح (${covPct}% ممسوح ميدانياً)`
          : 'مطلوب مسحه';

    const el = document.createElement('div');
    el.className = 'map-popup-rtl';

    if (isPreview) {
      el.innerHTML = `
        <strong>القطاع ${esc(s.id)} — ${esc(s.zoneName || s.terrainLabel || 'منطقة')}</strong><br/>
        <span style="color:#16a34a;font-weight:700;">معاينة قبل الإطلاق</span><br/>
        <strong>طبيعة المنطقة:</strong> ${esc(s.terrainLabel || 'غير محدد')}<br/>
        <strong>المساحة التقديرية:</strong> ~${esc(s.estimatedAreaKm2 ?? '-')} كم²<br/>
        ${s.landmarksText ? `<strong>المعالم:</strong> ${esc(s.landmarksText)}<br/>` : ''}
        <strong>مؤشر الاحتمال:</strong> ${probPct}%
      `;
    } else {
      el.innerHTML = `
        <strong>القطاع ${esc(s.id)} — ${esc(s.zoneName || s.terrainLabel || 'منطقة')}</strong><br/>
        <strong>الحالة:</strong> ${esc(statusText)}<br/>
        <strong>طبيعة المنطقة:</strong> ${esc(s.terrainLabel || 'غير محدد')}<br/>
        <strong>المساحة التقديرية:</strong> ~${esc(s.estimatedAreaKm2 ?? '-')} كم²<br/>
        ${s.landmarksText ? `<strong>المعالم:</strong> ${esc(s.landmarksText)}<br/>` : ''}
        <strong>أولوية البحث:</strong> #${esc(s.priorityRank || '-')} (${probPct}%)<br/>
        <div style="margin-top:6px;display:flex;flex-direction:column;gap:5px;">
          <label style="font-size:11px;color:#475569;">تعديل طبيعة التضاريس:
            <select data-terrain-sec="1" style="padding:4px;border-radius:6px;border:1px solid #cbd5e1;font-size:11px;">
              <option value="urban" ${s.terrain === 'urban' ? 'selected' : ''}>سكنية</option>
              <option value="roads" ${s.terrain === 'roads' ? 'selected' : ''}>طرق ومحطات</option>
              <option value="open" ${s.terrain === 'open' ? 'selected' : ''}>مساحات مفتوحة</option>
              <option value="rough" ${s.terrain === 'rough' ? 'selected' : ''}>وعرة / أحراش</option>
            </select>
          </label>
          <button type="button" data-toggle-sec="1"
            style="padding:5px 10px;border-radius:6px;border:none;background:${isCleared ? '#d97706' : '#16a34a'};color:#fff;cursor:pointer;font-size:12px;">
            ${isCleared ? 'إعادة القطاع للبحث' : 'تحديد كممسوح ✓'}
          </button>
        </div>
      `;
      el.querySelector('[data-toggle-sec]').addEventListener('click', () => {
        this.onToggleSector(s.alertId, s.id, !isCleared);
        this.activeSectorPopup?.remove();
      });
      el.querySelector('[data-terrain-sec]').addEventListener('change', (ev) => {
        this.onChangeSectorTerrain(s.alertId, s.id, ev.target.value);
        this.activeSectorPopup?.remove();
      });
    }

    this.activeSectorPopup = new maplibregl.Popup({ maxWidth: '300px' })
      .setLngLat(lngLat)
      .setDOMContent(el)
      .addTo(this.map);
  }

  toggle3D() {
    this.is3D = !this.is3D;
    if (this._loaded) {
      if (this.map.getLayer('buildings-3d')) {
        this.map.setLayoutProperty('buildings-3d', 'visibility', this.is3D ? 'visible' : 'none');
      }
      this.map.easeTo({ pitch: this.is3D ? 48 : 0, bearing: this.is3D ? -12 : 0, duration: 500 });
    }
    return this.is3D;
  }

  toggleBaseMap() {
    this.baseMap = this.baseMap === 'sat' ? 'streets' : 'sat';
    if (this._loaded) {
      const isSat = this.baseMap === 'sat';
      this.map.setLayoutProperty('sat-base', 'visibility', isSat ? 'visible' : 'none');
      this.map.setLayoutProperty('sat-roads', 'visibility', isSat ? 'visible' : 'none');
      this.map.setLayoutProperty('sat-street-labels', 'visibility', isSat ? 'visible' : 'none');
      this.map.setLayoutProperty('sat-labels', 'visibility', isSat ? 'visible' : 'none');
      this.map.setLayoutProperty('streets-base', 'visibility', !isSat ? 'visible' : 'none');
    }
    return this.baseMap;
  }

  setViewCenter(lat, lon, zoom = 13.5) {
    this.viewCenter = { lat: Number(lat), lon: Number(lon) };
    if (this.map) {
      this.map.flyTo({ center: [this.viewCenter.lon, this.viewCenter.lat], zoom, duration: 750 });
    }
  }

  focusSector(sector) {
    if (!sector || !this.map) return;
    this.map.flyTo({ center: [Number(sector.centerLon), Number(sector.centerLat)], zoom: 14.5, duration: 600 });
  }

  focusSighting(lat, lon) {
    if (!this.map) return;
    this.map.flyTo({ center: [Number(lon), Number(lat)], zoom: 14.8, duration: 600 });
  }

  focusExit(exitId, lat, lon) {
    if (!this.map) return;
    this.map.flyTo({ center: [Number(lon), Number(lat)], zoom: 14.8, duration: 600 });
    const entry = this.exitMarkersById.get(exitId);
    if (entry && entry.marker.getPopup() && !entry.marker.getPopup().isOpen()) {
      entry.marker.togglePopup();
    }
  }

  focusVolunteer(deviceId, lat, lon) {
    if (!this.map) return;
    this.map.flyTo({ center: [Number(lon), Number(lat)], zoom: 15, duration: 600 });
    const entry = this.deviceMarkersById.get(deviceId);
    if (entry && entry.marker.getPopup() && !entry.marker.getPopup().isOpen()) {
      entry.marker.togglePopup();
    }
  }

  zoomIn() {
    if (this.map) this.map.zoomIn();
  }

  zoomOut() {
    if (this.map) this.map.zoomOut();
  }

  invalidate() {
    if (this.map) this.map.resize();
  }

  setDraftFence(fence) {
    this.draftFence = { ...fence };
    this._scheduleDraw('all');
  }

  setPreviewSectors(sectors, exits, roadNetworkGeoJSON) {
    this.previewSectors = Array.isArray(sectors) ? sectors : [];
    if (exits !== undefined) this.previewExits = Array.isArray(exits) ? exits : [];
    if (roadNetworkGeoJSON !== undefined) {
      this.previewRoads = roadNetworkGeoJSON || { type: 'FeatureCollection', features: [] };
    }
    this._scheduleDraw('all');
  }

  setLayerOptions({ showSectors, showTerrainColors, showExits, roadTiers }) {
    if (typeof showSectors === 'boolean') this.showSectors = showSectors;
    if (typeof showTerrainColors === 'boolean') this.showTerrainColors = showTerrainColors;
    if (typeof showExits === 'boolean') this.showExits = showExits;
    if (roadTiers) this.roadTiers = { ...this.roadTiers, ...roadTiers };
    this._scheduleDraw('all');
  }

  setDraftTrackPoints(points) {
    this.draftTrackPoints = Array.isArray(points) ? points : [];
    this._scheduleDraw('all');
  }

  setSelectedAlertId(alertId) {
    this.selectedAlertId = alertId || null;
    this._scheduleDraw('all');
  }

  setData({ alerts, devices, activeSimDeviceId, selectedAlertId }) {
    const prevAlertsRef = this._lastAlertsRef;
    const prevSelectedId = this._lastSelectedAlertId;

    this.alerts = Array.isArray(alerts) ? alerts : [];
    this.devices = Array.isArray(devices) ? devices : [];
    if (activeSimDeviceId !== undefined) this.activeSimDeviceId = activeSimDeviceId;
    if (selectedAlertId !== undefined) this.selectedAlertId = selectedAlertId || null;

    const alertsUnchanged = prevAlertsRef === this.alerts && prevSelectedId === this.selectedAlertId;
    this._lastAlertsRef = this.alerts;
    this._lastSelectedAlertId = this.selectedAlertId;

    this._scheduleDraw(alertsUnchanged ? 'devices' : 'all');
  }

  _scheduleDraw(mode = 'all') {
    if (this._destroyed) return;
    if (mode === 'all' || !this._pendingDrawMode) {
      this._pendingDrawMode = mode;
    }
    if (this._rafId) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    this._rafId = raf(() => {
      this._rafId = null;
      const runMode = this._pendingDrawMode || 'all';
      this._pendingDrawMode = null;
      if (runMode === 'devices') {
        this.drawDevices();
      } else {
        this.draw();
      }
    });
  }

  _reconcileMarkers(registryMap, items, getKey, createFn, updateFn) {
    const seen = new Set();
    for (const item of items) {
      const key = getKey(item);
      seen.add(key);
      const existing = registryMap.get(key);
      if (existing) {
        existing.data = item;
        updateFn(existing, item);
      } else {
        const entry = createFn(item);
        entry.data = item;
        registryMap.set(key, entry);
      }
    }
    for (const [key, entry] of registryMap.entries()) {
      if (!seen.has(key)) {
        entry.marker.remove();
        registryMap.delete(key);
      }
    }
  }

  _createPopup(buildDomFn, entryRef, maxWidth = '280px') {
    const popup = new maplibregl.Popup({ maxWidth });
    const placeholder = document.createElement('div');
    popup.setDOMContent(placeholder);
    popup.on('open', () => {
      popup.setDOMContent(buildDomFn(entryRef.data, popup));
    });
    return popup;
  }

  _getPrimaryAlert() {
    const activeAlerts = this.alerts.filter((a) => a.status === 'ACTIVE' || a.status === 'UPDATED');
    return (
      (this.selectedAlertId ? activeAlerts.find((a) => a.id === this.selectedAlertId) : null) ||
      activeAlerts[0] ||
      null
    );
  }

  drawDevices() {
    if (!this._loaded || this._destroyed) return;
    const primaryAlert = this._getPrimaryAlert();
    const refFence = primaryAlert || this.draftFence;

    const regularDevices = this.devices.filter((d) => d.id !== this.activeSimDeviceId);
    this._reconcileMarkers(
      this.deviceMarkersById,
      regularDevices,
      (dev) => dev.id,
      (dev) => {
        const el = document.createElement('div');
        const entry = { data: dev, el, marker: null };
        const popup = this._createPopup((liveDev) => {
          const curPrimary = this._getPrimaryAlert();
          const curFence = curPrimary || this.draftFence;
          const dist = distanceKm(liveDev.lat, liveDev.lon, curFence.lat, curFence.lon).toFixed(2);
          const isVol = liveDev.kind === 'volunteer';
          const cleanTel = safeTel(liveDev.contact);
          const div = document.createElement('div');
          div.className = 'map-popup-rtl compact';
          div.innerHTML = `
            <strong>${isVol ? '🤝 ' : '📱 '}${esc(liveDev.label || liveDev.id || 'جهاز')}</strong><br/>
            المسافة عن المركز: ${esc(dist)} كم<br/>
            ${liveDev.locationCoarse ? '<span style="color:#64748b;font-size:11px;">إحداثيات تقريبية</span><br/>' : ''}
            ${cleanTel ? `<a href="tel:${esc(cleanTel)}" style="color:#16a34a;font-weight:700;text-decoration:none;">📞 ${esc(liveDev.contact)}</a>` : ''}
          `;
          return div;
        }, entry);

        const marker = new maplibregl.Marker({ element: el })
          .setLngLat([Number(dev.lon), Number(dev.lat)])
          .setPopup(popup)
          .addTo(this.map);
        entry.marker = marker;
        bindAccessibleButton(el, `جهاز ${dev.label || dev.id}`, () => {
          if (marker.getPopup()) marker.togglePopup();
        });
        this._styleDeviceMarker(entry, dev, refFence);
        return entry;
      },
      (entry, dev) => {
        entry.marker.setLngLat([Number(dev.lon), Number(dev.lat)]);
        this._styleDeviceMarker(entry, dev, refFence);
      }
    );

    const simDevice = this.devices.find((d) => d.id === this.activeSimDeviceId && d.armed !== false);
    if (simDevice) {
      if (!this.simPhoneMarker) {
        const simEl = document.createElement('div');
        simEl.className = 'map-marker-btn';
        simEl.textContent = '📲';
        simEl.style.cssText =
          'width:30px;height:30px;border-radius:50%;background:#1e40af;border:3px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;font-size:15px;cursor:grab;';
        simEl.title = 'اسحب هاتف المحاكاة لتجربة الخوارزمية';
        simEl.setAttribute('aria-label', 'هاتف المحاكاة');
        this.simPhoneMarker = new maplibregl.Marker({ element: simEl, draggable: true })
          .setLngLat([Number(simDevice.lon), Number(simDevice.lat)])
          .addTo(this.map);
        this.simPhoneMarker.on('dragend', () => {
          const ll = this.simPhoneMarker.getLngLat();
          this.onPhoneDrag({ lat: +ll.lat.toFixed(5), lon: +ll.lng.toFixed(5) });
        });
      } else {
        this.simPhoneMarker.setLngLat([Number(simDevice.lon), Number(simDevice.lat)]);
      }
    } else if (this.simPhoneMarker) {
      this.simPhoneMarker.remove();
      this.simPhoneMarker = null;
    }
  }

  _styleDeviceMarker(entry, dev, refFence) {
    const inside = distanceKm(dev.lat, dev.lon, refFence.lat, refFence.lon) <= refFence.radiusKm;
    const isVol = dev.kind === 'volunteer';
    entry.el.textContent = isVol ? '🤝' : '';
    entry.el.style.cssText = isVol
      ? `width:22px;height:22px;border-radius:50%;background:${inside ? '#16a34a' : '#2563eb'};border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.4);display:flex;align-items:center;justify-content:center;font-size:12px;cursor:pointer;`
      : `width:13px;height:13px;border-radius:50%;background:${inside ? '#16a34a' : '#64748b'};border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.4);cursor:pointer;`;
  }

  draw() {
    if (!this._loaded || this._destroyed) return;

    const activeAlerts = this.alerts.filter((a) => a.status === 'ACTIVE' || a.status === 'UPDATED');
    const primaryAlert = this._getPrimaryAlert();

    // 1. Draft Circle & Epicenter Marker
    const draftCircleFeat = turf.circle([Number(this.draftFence.lon), Number(this.draftFence.lat)], this.draftFence.radiusKm, {
      steps: 72,
      units: 'kilometers'
    });
    if (primaryAlert) {
      // An operational alert owns the visible fence: only the active circle is rendered.
      this.map.getSource('draft-circle-src').setData({ type: 'FeatureCollection', features: [] });
    } else {
      this.map.getSource('draft-circle-src').setData(turf.featureCollection([draftCircleFeat]));
    }
    if (this.epicenterMarker) {
      if (primaryAlert) {
        this.epicenterMarker.setLngLat([Number(primaryAlert.lon), Number(primaryAlert.lat)]);
        this.epicenterMarker.setDraggable(false);
      } else {
        this.epicenterMarker.setLngLat([Number(this.draftFence.lon), Number(this.draftFence.lat)]);
        this.epicenterMarker.setDraggable(true);
      }
    }

    // 2. Active Alert Circles
    const activeCircleFeatures = activeAlerts.map((alert) => {
      const feat = turf.circle([Number(alert.lon), Number(alert.lat)], alert.radiusKm, { steps: 72, units: 'kilometers' });
      feat.properties = { id: alert.id, isPrimary: Boolean(primaryAlert && alert.id === primaryAlert.id) };
      return feat;
    });
    this.map.getSource('active-circle-src').setData(turf.featureCollection(activeCircleFeatures));

    // Origin pins (diffed)
    this._reconcileMarkers(
      this.originMarkersById,
      activeAlerts,
      (alert) => alert.id,
      (alert) => {
        const el = document.createElement('div');
        const entry = { data: alert, el, marker: null };
        const popup = this._createPopup((liveAlert) => {
          const isSelected = Boolean(this._getPrimaryAlert()?.id === liveAlert.id);
          const div = document.createElement('div');
          div.className = 'map-popup-rtl';
          div.innerHTML = `
            <strong>${liveAlert.isDrill ? '[تدريب] ' : ''}${esc(liveAlert.childName)} (${esc(liveAlert.age ?? '؟')} سنوات)</strong><br/>
            <span>${esc(liveAlert.wilayaName || '')} — ${esc(liveAlert.areaName || '')}</span><br/>
            <span>نصف القطر: ${esc(liveAlert.radiusKm)} كم</span>
            ${!isSelected ? '<br/><button type="button" data-select-alert="1" style="margin-top:6px;padding:4px 8px;border:none;border-radius:5px;background:#2563eb;color:#fff;cursor:pointer;font-size:11px;">عرض قطاعات ومخارج هذا الإنذار</button>' : ''}
          `;
          const btn = div.querySelector('[data-select-alert]');
          if (btn) {
            btn.addEventListener('click', () => {
              this.onSelectAlert(liveAlert.id);
              popup.remove();
            });
          }
          return div;
        }, entry);

        const marker = new maplibregl.Marker({ element: el })
          .setLngLat([Number(alert.lon), Number(alert.lat)])
          .setPopup(popup)
          .addTo(this.map);
        entry.marker = marker;
        bindAccessibleButton(el, `نقطة اختفاء ${alert.childName || alert.id}`, () => {
          this.onSelectAlert(entry.data.id);
          if (marker.getPopup()) marker.togglePopup();
        });
        el.addEventListener('click', () => {
          if (this._getPrimaryAlert()?.id !== entry.data.id) {
            this.onSelectAlert(entry.data.id);
          }
        });
        this._styleOriginMarker(entry, alert, primaryAlert);
        return entry;
      },
      (entry, alert) => {
        entry.marker.setLngLat([Number(alert.lon), Number(alert.lat)]);
        this._styleOriginMarker(entry, alert, primaryAlert);
      }
    );

    // 3. Sectors Polygon & Badge Layer (Note: sec.polygon coords arrive as [lat, lon], GeoJSON needs [lon, lat])
    const contextAlert = primaryAlert || this.alerts.find((a) => a.id === this.selectedAlertId) || null;
    const sectorsToDraw = contextAlert
      ? contextAlert.sectors || (this.showSectors ? this.previewSectors : [])
      : this.showSectors
        ? this.previewSectors
        : [];
    const sectorFeatures = [];
    const sectorBadgeItems = [];

    if (this.showSectors && sectorsToDraw.length) {
      for (const sec of sectorsToDraw) {
        const isPreview = !primaryAlert;
        const isCleared = Boolean(sec.cleared);
        const isVisited = !isCleared && (Number(sec.coverageRatio) || 0) > 0;
        const strokeColor = this.showTerrainColors
          ? sec.terrainColor || '#64748b'
          : isPreview
            ? '#38bdf8'
            : isCleared
              ? '#16a34a'
              : isVisited
                ? '#0284c7'
                : sec.priorityRank <= 2
                  ? '#dc2626'
                  : '#d97706';
        const fillColor = this.showTerrainColors
          ? sec.terrainColor || '#64748b'
          : isPreview
            ? '#38bdf8'
            : isCleared
              ? '#22c55e'
              : isVisited
                ? '#38bdf8'
                : sec.priorityRank <= 2
                  ? '#ef4444'
                  : '#f59e0b';

        if (Array.isArray(sec.polygon) && sec.polygon.length >= 3) {
          const ring = sec.polygon.map(([lat, lon]) => [Number(lon), Number(lat)]);
          const first = ring[0];
          const last = ring[ring.length - 1];
          if (first[0] !== last[0] || first[1] !== last[1]) ring.push(first);

          sectorFeatures.push({
            type: 'Feature',
            properties: {
              id: sec.id,
              alertId: contextAlert ? contextAlert.id : '',
              isPreview,
              cleared: isCleared,
              coverageRatio: Number(sec.coverageRatio) || 0,
              priorityRank: sec.priorityRank || null,
              zoneName: sec.zoneName || '',
              terrain: sec.terrain || 'urban',
              terrainLabel: sec.terrainLabel || '',
              estimatedAreaKm2: sec.estimatedAreaKm2 ?? '-',
              landmarksText: Array.isArray(sec.landmarks) && sec.landmarks.length ? sec.landmarks.join('، ') : '',
              probabilityScore: Number(sec.probabilityScore) || 0,
              fillColor,
              strokeColor,
              strokeWidth: isPreview ? 1.5 : 2,
              fillOpacity: this.showTerrainColors ? (isCleared ? 0.14 : 0.24) : isPreview ? 0.05 : isCleared ? 0.16 : isVisited ? 0.12 : 0.08
            },
            geometry: { type: 'Polygon', coordinates: [ring] }
          });

          sectorBadgeItems.push({ sec, isPreview, isCleared, isVisited, strokeColor });
        }
      }
    }
    this.map.getSource('sectors-src').setData(turf.featureCollection(sectorFeatures));

    this._reconcileMarkers(
      this.sectorBadgesById,
      sectorBadgeItems,
      (item) => `${contextAlert ? contextAlert.id : 'preview'}:${item.sec.id}`,
      (item) => {
        const badge = document.createElement('div');
        badge.className = 'sector-badge';
        const marker = new maplibregl.Marker({ element: badge, anchor: 'center' })
          .setLngLat([Number(item.sec.centerLon), Number(item.sec.centerLat)])
          .addTo(this.map);
        const entry = { data: item, el: badge, marker };
        this._styleSectorBadge(entry, item);
        return entry;
      },
      (entry, item) => {
        entry.marker.setLngLat([Number(item.sec.centerLon), Number(item.sec.centerLat)]);
        this._styleSectorBadge(entry, item);
      }
    );

    // 4. OpenFreeMap Classified Road Network
    const rawRoads = primaryAlert?.roadNetworkGeoJSON || (!primaryAlert && this.showSectors ? this.previewRoads : null);
    if (rawRoads && Array.isArray(rawRoads.features)) {
      const filteredFeatures = rawRoads.features.filter((f) => this.roadTiers[f?.properties?.roadTier] !== false);
      this.map.getSource('road-network-src').setData({
        type: 'FeatureCollection',
        features: filteredFeatures
      });
    } else {
      this.map.getSource('road-network-src').setData({ type: 'FeatureCollection', features: [] });
    }

    // 5. Search Corridor Buffer Union Polygon
    let corridorData = { type: 'FeatureCollection', features: [] };
    if (primaryAlert && primaryAlert.coverageCorridorGeoJSON) {
      corridorData = primaryAlert.coverageCorridorGeoJSON;
    }
    this.map.getSource('corridor-src').setData(corridorData);

    // 6. Search Tracks Vector Lines + Team Head Badges (Note: track.points use [lat, lon], GeoJSON needs [lon, lat])
    const trackFeatures = [];
    const trackHeadItems = [];
    if (contextAlert && Array.isArray(contextAlert.tracks)) {
      for (const tr of primaryAlert.tracks) {
        const pts = tr.snappedPoints || tr.points || [];
        if (pts.length >= 2) {
          trackFeatures.push({
            type: 'Feature',
            properties: { id: tr.id, color: tr.color || '#0284c7' },
            geometry: {
              type: 'LineString',
              coordinates: pts.map((p) => [Number(p.lon), Number(p.lat)])
            }
          });
        }
        if (pts.length >= 1) {
          const head = pts[pts.length - 1];
          trackHeadItems.push({ tr, head });
        }
      }
    }
    this.map.getSource('tracks-src').setData(turf.featureCollection(trackFeatures));

    this._reconcileMarkers(
      this.trackMarkersById,
      trackHeadItems,
      (item) => item.tr.id,
      (item) => {
        const el = document.createElement('div');
        el.className = 'team-badge';
        const entry = { data: item, el, marker: null };
        const popup = this._createPopup(({ tr }) => {
          const div = document.createElement('div');
          div.className = 'map-popup-rtl compact';
          div.innerHTML = `
            <strong>${esc(tr.teamName || 'فريق بحث')}</strong><br/>
            نقاط: ${esc(tr.pointCount ?? 0)} (${esc(tr.roadSource === 'osrm_match' ? 'مطابق للطرق' : 'خط GPS')})
          `;
          return div;
        }, entry);

        const marker = new maplibregl.Marker({ element: el })
          .setLngLat([Number(item.head.lon), Number(item.head.lat)])
          .setPopup(popup)
          .addTo(this.map);
        entry.marker = marker;
        bindAccessibleButton(el, `فريق البحث ${item.tr.teamName || ''}`, () => {
          if (marker.getPopup()) marker.togglePopup();
        });
        this._styleTrackMarker(entry, item);
        return entry;
      },
      (entry, item) => {
        entry.marker.setLngLat([Number(item.head.lon), Number(item.head.lat)]);
        this._styleTrackMarker(entry, item);
      }
    );

    // 7. Draft Track Preview
    const draftTrackFeatures = [];
    if (this.draftTrackPoints.length >= 2) {
      draftTrackFeatures.push({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: this.draftTrackPoints.map((p) => [Number(p.lon), Number(p.lat)])
        }
      });
    }
    this.map.getSource('draft-track-src').setData(turf.featureCollection(draftTrackFeatures));

    // 8. Sightings Pins (diffed)
    const sightingsList = contextAlert && Array.isArray(contextAlert.sightings) ? contextAlert.sightings : [];
    this._reconcileMarkers(
      this.sightingMarkersById,
      sightingsList,
      (s) => s.id,
      (s) => {
        const el = document.createElement('div');
        const entry = { data: s, el, marker: null };
        const popup = this._createPopup((liveS, p) => {
          const alertId = primaryAlert?.id || '';
          const div = document.createElement('div');
          div.className = 'map-popup-rtl wide';
          div.innerHTML = `
            <strong>👁️ بلاغ مشاهدة</strong><br/>
            <span>${esc(liveS.notes || 'لا توجد ملاحظات')}</span><br/>
            <small>المسافة: ${esc(liveS.distanceFromCenterKm ?? '0')} كم</small>
            <div class="map-popup-actions">
              <button type="button" data-sight-act="verified" style="flex:1;padding:5px;border:none;border-radius:6px;background:#16a34a;color:#fff;cursor:pointer;font-size:11px;">✓ تأكيد</button>
              <button type="button" data-sight-act="shift" style="flex:1;padding:5px;border:none;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer;font-size:11px;">🎯 إزاحة المركز</button>
              <button type="button" data-sight-act="dismissed" style="padding:5px 8px;border:none;border-radius:6px;background:#94a3b8;color:#fff;cursor:pointer;font-size:11px;">✕</button>
            </div>
          `;
          div.querySelectorAll('[data-sight-act]').forEach((btn) => {
            btn.addEventListener('click', () => {
              const act = btn.getAttribute('data-sight-act');
              if (act === 'shift') {
                this.onShiftEpicenter(alertId, liveS.lat, liveS.lon, 'موقع مشاهدة مؤكدة');
              } else {
                this.onUpdateSightingStatus(alertId, liveS.id, act);
              }
              p.remove();
            });
          });
          return div;
        }, entry);

        const marker = new maplibregl.Marker({ element: el })
          .setLngLat([Number(s.lon), Number(s.lat)])
          .setPopup(popup)
          .addTo(this.map);
        entry.marker = marker;
        bindAccessibleButton(el, `بلاغ مشاهدة ${s.id}`, () => {
          if (marker.getPopup()) marker.togglePopup();
        });
        this._styleSightingMarker(entry, s);
        return entry;
      },
      (entry, s) => {
        entry.marker.setLngLat([Number(s.lon), Number(s.lat)]);
        this._styleSightingMarker(entry, s);
      }
    );

    // 9. Perimeter Exits Vectors + Interactive Checkpoints (diffed)
    const exitsToDraw = this.showExits ? (contextAlert ? contextAlert.exits || [] : this.previewExits) : [];
    const exitVecFeatures = [];
    const exitMarkerItems = [];
    for (const ex of exitsToDraw) {
      const isSecured = Boolean(ex.secured);
      exitVecFeatures.push({
        type: 'Feature',
        properties: { id: ex.id, secured: isSecured },
        geometry: { type: 'Point', coordinates: [Number(ex.lon), Number(ex.lat)] }
      });
      if (ex.outLat != null && ex.outLon != null) {
        exitVecFeatures.push({
          type: 'Feature',
          properties: { id: `${ex.id}-arrow`, secured: isSecured },
          geometry: {
            type: 'LineString',
            coordinates: [
              [Number(ex.lon), Number(ex.lat)],
              [Number(ex.outLon), Number(ex.outLat)]
            ]
          }
        });
      }
      exitMarkerItems.push({ ex, isPreview: !primaryAlert, alertId: primaryAlert?.id || '' });
    }
    this.map.getSource('exits-vec-src').setData(turf.featureCollection(exitVecFeatures));

    this._reconcileMarkers(
      this.exitMarkersById,
      exitMarkerItems,
      (item) => `${item.isPreview ? 'preview' : item.alertId}:${item.ex.id}`,
      (item) => {
        const el = document.createElement('div');
        const entry = { data: item, el, marker: null };
        const popup = this._createPopup(({ ex, isPreview, alertId }, p) => {
          const isSecured = Boolean(ex.secured);
          const div = document.createElement('div');
          div.className = 'map-popup-rtl';
          div.innerHTML = `
            <strong>🚧 ${esc(ex.roadName || 'مخرج محتمل')}</strong><br/>
            الاتجاه: ${esc(ex.direction || 'غير محدد')} • ${esc(ex.roadClass || 'طريق')}<br/>
            ${isPreview
              ? '<span style="color:#0284c7;">معاينة قبل الإطلاق</span>'
              : `<button type="button" data-exit-btn="1" style="margin-top:6px;padding:5px 10px;border:none;border-radius:6px;background:${isSecured ? '#d97706' : '#16a34a'};color:#fff;cursor:pointer;font-size:12px;">${isSecured ? 'إعادة فتح المخرج' : 'تأمين بنقطة مراقبة 🛡️'}</button>`}
          `;
          const btn = div.querySelector('[data-exit-btn]');
          if (btn) {
            btn.addEventListener('click', () => {
              this.onToggleExit(alertId, ex.id, !isSecured);
              p.remove();
            });
          }
          return div;
        }, entry);

        const marker = new maplibregl.Marker({ element: el })
          .setLngLat([Number(item.ex.lon), Number(item.ex.lat)])
          .setPopup(popup)
          .addTo(this.map);
        entry.marker = marker;
        bindAccessibleButton(el, `مخرج ${item.ex.roadName || item.ex.id}`, () => {
          if (marker.getPopup()) marker.togglePopup();
        });
        this._styleExitMarker(entry, item);
        return entry;
      },
      (entry, item) => {
        entry.marker.setLngLat([Number(item.ex.lon), Number(item.ex.lat)]);
        this._styleExitMarker(entry, item);
      }
    );

    // 10. Regular Devices, Volunteers & Simulated Phone Marker
    this.drawDevices();
  }

  _styleOriginMarker(entry, alert, primaryAlert) {
    const isPrimary = Boolean(primaryAlert && primaryAlert.id === alert.id);
    entry.el.textContent = '📍';
    entry.el.style.cssText = `width:${isPrimary ? 28 : 24}px;height:${isPrimary ? 28 : 24}px;border-radius:50%;background:${isPrimary ? '#dc2626' : '#f97316'};border:3px solid #fff;box-shadow:0 2px 10px rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;font-size:${isPrimary ? 14 : 12}px;cursor:pointer;`;
  }

  _styleSectorBadge(entry, { sec, isPreview, isCleared, isVisited, strokeColor }) {
    entry.el.style.background = isCleared ? '#16a34a' : isPreview ? 'rgba(14,116,144,0.88)' : 'rgba(15,23,42,0.88)';
    entry.el.style.borderColor = strokeColor;
    const short = sec.terrainShort ?? '';
    const covPct = Math.round((Number(sec.coverageRatio) || 0) * 100);
    entry.el.textContent = `${sec.id} ${
      isPreview
        ? short ? `• ${short}` : ''
        : isCleared
          ? '✓'
          : isVisited
            ? `${covPct}%`
            : `#${sec.priorityRank || ''} ${short}`.trim()
    }`.trim();
  }

  _styleTrackMarker(entry, { tr }) {
    entry.el.textContent = `👥 ${tr.teamName || 'فريق بحث'}`;
    entry.el.style.borderColor = tr.color || '#0284c7';
  }

  _styleSightingMarker(entry, s) {
    const sColor = s.status === 'verified' ? '#16a34a' : s.status === 'dismissed' ? '#64748b' : '#f59e0b';
    entry.el.textContent = '👁️';
    entry.el.style.cssText = `width:26px;height:26px;border-radius:50%;background:${sColor};border:2.5px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;font-size:13px;cursor:pointer;`;
  }

  _styleExitMarker(entry, { ex, isPreview }) {
    const isSecured = Boolean(ex.secured);
    entry.el.textContent = isPreview ? '🚧' : isSecured ? '🛡️' : '🚧';
    entry.el.style.cssText = `width:24px;height:24px;border-radius:50%;background:${isPreview ? '#0284c7' : isSecured ? '#16a34a' : '#dc2626'};border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;font-size:12px;cursor:pointer;`;
  }

  destroy() {
    this._destroyed = true;
    if (this._rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    this.activeSectorPopup?.remove();
    this.activeSectorPopup = null;
    if (this.epicenterMarker) {
      this.epicenterMarker.remove();
      this.epicenterMarker = null;
    }
    if (this.simPhoneMarker) {
      this.simPhoneMarker.remove();
      this.simPhoneMarker = null;
    }
    for (const reg of [
      this.sectorBadgesById,
      this.originMarkersById,
      this.sightingMarkersById,
      this.trackMarkersById,
      this.exitMarkersById,
      this.deviceMarkersById
    ]) {
      for (const entry of reg.values()) entry.marker.remove();
      reg.clear();
    }
    if (this._errorBannerEl) {
      this._errorBannerEl.remove();
      this._errorBannerEl = null;
    }
    if (this.map) {
      this.map.remove();
      this.map = null;
    }
  }
}

window.GeofenceMap = GeofenceMap;
