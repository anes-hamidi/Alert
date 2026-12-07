(() => {
  const siren = new window.EmergencySiren();
  const screenEl = document.getElementById('mobileScreen');
  const dotEl = document.getElementById('dot');
  const statusTxt = document.getElementById('statusTxt');
  const toastEl = document.getElementById('toast');
  const clockTxt = document.getElementById('clockTxt');

  const params = new URLSearchParams(window.location.search);
  let savedVolunteer = null;
  try {
    savedVolunteer = JSON.parse(localStorage.getItem('pilotVolunteer') || 'null');
  } catch {
    savedVolunteer = null;
  }

  const deviceId = params.get('deviceId') || (savedVolunteer && savedVolunteer.deviceId) || 'dev-101';
  let myLoc = savedVolunteer
    ? { lat: Number(savedVolunteer.lat) || 36.758, lon: Number(savedVolunteer.lon) || 3.052 }
    : { lat: 36.758, lon: 3.052 };
  let isArmed = true;
  let deviceLabel = savedVolunteer ? `متطوع: ${savedVolunteer.name}` : 'هاتف تجريبي';
  let activeAlerts = [];
  const silenced = new Set();
  const notifiedIds = new Set();

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toastEl.classList.remove('show'), 3200);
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

  function updateClock() {
    clockTxt.textContent = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }
  updateClock();
  setInterval(updateClock, 15000);

  function maybePushOsNotification(alert, distanceKm) {
    if (notifiedIds.has(alert.id)) return;
    notifiedIds.add(alert.id);
    if ('Notification' in window && Notification.permission === 'granted') {
      const prefix = alert.isDrill ? '[تمرين تجريبي] ' : '🚨 ';
      new Notification(`${prefix}طفل مفقود على بُعد ${distanceKm} كم`, {
        body: `${alert.childName} (${alert.age} سنوات) — ${alert.clothing}`
      });
    }
  }

  function render() {
    if (!isArmed) {
      siren.stop();
      screenEl.classList.remove('alarm-active');
      screenEl.innerHTML = `
        <div style="text-align:center; margin:auto 0;">
          <div style="font-size:2.4rem; margin-bottom:10px;">⏸️</div>
          <div style="font-weight:800; font-size:1rem;">استقبال الإنذارات متوقف مؤقتاً</div>
          <p style="color:var(--muted); font-size:0.82rem; line-height:1.6;">
            حسابك (${escapeHtml(deviceLabel)}) في وضع الإيقاف المؤقت. يمكنك إعادة التفعيل من صفحة حساب المتطوع.
          </p>
        </div>
      `;
      return;
    }

    const active = activeAlerts.filter((a) => a.status === 'ACTIVE' || a.status === 'UPDATED');
    let matched = null;
    for (const a of active) {
      const dist = haversineKm(myLoc.lat, myLoc.lon, a.lat, a.lon);
      if (dist <= a.radiusKm) {
        matched = { alert: a, distanceKm: Math.round(dist * 100) / 100 };
        break;
      }
    }

    if (!matched) {
      siren.stop();
      screenEl.classList.remove('alarm-active');
      screenEl.innerHTML = `
        <div style="text-align:center; margin:auto 0;">
          <div style="font-size:2.6rem; margin-bottom:10px;">🛡️</div>
          <div style="font-weight:800; font-size:1rem;">الهاتف في وضع التأهب</div>
          <div style="font-size:0.78rem; color:var(--amber); margin-top:4px;">${escapeHtml(deviceLabel)}</div>
          <p style="color:var(--muted); font-size:0.82rem; line-height:1.6;">
            لا توجد حالات اختفاء أطفال ضمن النطاق الجغرافي المحيط بك حالياً.
          </p>
          <div class="badge badge-muted">GPS: ${myLoc.lat.toFixed(4)}, ${myLoc.lon.toFixed(4)}</div>
        </div>
      `;
      return;
    }

    const { alert, distanceKm } = matched;
    maybePushOsNotification(alert, distanceKm);
    screenEl.classList.add('alarm-active');
    if (!silenced.has(alert.id) && siren.armed && alert.urgency === 'CRITICAL') {
      siren.start();
    } else {
      siren.stop();
    }

    const avatarHtml = alert.photoDataUrl
      ? `<img src="${alert.photoDataUrl}" class="child-avatar" alt="صورة الطفل" />`
      : `<div class="child-avatar" style="font-size:1.8rem;">🧒</div>`;

    const drillTag = alert.isDrill
      ? `<span class="badge badge-amber" style="margin-bottom:4px;">🧪 تمرين اختباري تجريبي (Pilot Drill)</span>`
      : '';

    screenEl.innerHTML = `
      <div class="emergency-banner">${alert.isDrill ? '🧪 تمرين إنذار تجريبي — طفل مفقود في منطقتك' : '🚨 إنذار عاجل — طفل مفقود في منطقتك'}</div>
      ${drillTag}
      <div class="child-card-phone">
        <div class="child-top">
          ${avatarHtml}
          <div>
            <div style="font-weight:800; font-size:1.05rem;">${escapeHtml(alert.childName)}</div>
            <div style="font-size:0.82rem; color:#fde68a;">العمر: ${alert.age} سنوات • يبعد ${distanceKm} كم</div>
            <div style="font-size:0.76rem; color:var(--muted);">${escapeHtml(alert.areaName)}</div>
          </div>
        </div>
        <div style="font-size:0.82rem; line-height:1.5; border-top:1px solid rgba(255,255,255,0.1); padding-top:8px;">
          <strong>الملابس:</strong> ${escapeHtml(alert.clothing)}<br/>
          <strong>الأوصاف:</strong> ${escapeHtml(alert.description)}
        </div>
      </div>

      <form id="mobileSightingForm" style="display:flex; flex-direction:column; gap:6px; margin-top:auto;">
        <input id="notesInput" type="text" placeholder="تفاصيل المشاهدة ومكانها..." style="background:#050911; border:1px solid #334155; color:#fff; border-radius:8px; padding:8px; font-size:0.82rem; font-family:inherit;" />
        <button type="submit" class="btn btn-amber" style="width:100%;">📍 إرسال بلاغ مشاهدة فوري لغرفة العمليات</button>
      </form>

      <div style="display:flex; gap:6px;">
        <a href="tel:${escapeHtml(alert.contactPhone)}" class="btn btn-green btn-sm" style="flex:1;">📞 اتصال (${escapeHtml(alert.contactPhone)})</a>
        <button id="muteBtn" type="button" class="btn btn-sm" style="flex:1;">🔕 كتم وإقرار</button>
      </div>
    `;

    document.getElementById('muteBtn').addEventListener('click', () => {
      silenced.add(alert.id);
      siren.stop();
      fetch(`/api/alerts/${encodeURIComponent(alert.id)}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId, channel: 'sse', status: 'seen' })
      }).catch(() => {});
      render();
    });

    document.getElementById('mobileSightingForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const notes = document.getElementById('notesInput').value.trim();
      const res = await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/sightings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lat: myLoc.lat,
          lon: myLoc.lon,
          notes: notes || `مشاهدة عبر ${deviceLabel}`,
          deviceId
        })
      });
      if (res.ok) showToast('تم إرسال بلاغ المشاهدة بنجاح');
    });
  }

  document.getElementById('armBtn').addEventListener('click', async () => {
    siren.arm();
    siren.playBurst(220);
    if ('Notification' in window && Notification.permission === 'default') {
      await Notification.requestPermission();
    }
    showToast('تم تفعيل صوت الإنذار للطوارئ');
    render();
  });

  document.getElementById('useGpsBtn').addEventListener('click', () => {
    if (!navigator.geolocation) {
      showToast('المتصفح لا يدعم GPS');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        myLoc = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        await fetch('/api/devices/location', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId, lat: myLoc.lat, lon: myLoc.lon, gpsSource: 'live_gps' })
        });
        showToast('تم تحديث موقعك الفعلي');
        render();
      },
      () => showToast('تعذر الوصول إلى GPS — تم الإبقاء على الموقع المسجل')
    );
  });

  let gpsWatchId = null;
  const watchGpsBtn = document.getElementById('watchGpsBtn');
  watchGpsBtn.addEventListener('click', () => {
    if (!navigator.geolocation) {
      showToast('المتصفح لا يدعم GPS');
      return;
    }
    if (gpsWatchId !== null) {
      navigator.geolocation.clearWatch(gpsWatchId);
      gpsWatchId = null;
      watchGpsBtn.textContent = '📡 بث مباشر للموقع';
      watchGpsBtn.classList.remove('btn-amber');
      showToast('تم إيقاف البث المستمر للموقع');
      return;
    }
    gpsWatchId = navigator.geolocation.watchPosition(
      async (pos) => {
        myLoc = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        await fetch('/api/devices/location', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId, lat: myLoc.lat, lon: myLoc.lon, gpsSource: 'live_gps' })
        });
        render();
      },
      () => showToast('تعذر تتبع GPS المستمر'),
      { enableHighAccuracy: true, maximumAge: 5000 }
    );
    watchGpsBtn.textContent = '⏸️ إيقاف البث المباشر';
    watchGpsBtn.classList.add('btn-amber');
    showToast('تم تفعيل البث المباشر لموقعك لغرفة العمليات');
  });

  const es = new EventSource(`/api/stream?deviceId=${encodeURIComponent(deviceId)}`);
  es.onopen = () => {
    dotEl.className = 'dot online';
    statusTxt.textContent = 'متصل بالإنذار السريع';
  };
  es.onerror = () => {
    dotEl.className = 'dot alert';
    statusTxt.textContent = 'إعادة الاتصال...';
  };
  es.addEventListener('snapshot', (e) => {
    const data = JSON.parse(e.data);
    activeAlerts = data.activeAlerts || [];
    const me = (data.devices || []).find((d) => d.id === deviceId);
    if (me) {
      myLoc = { lat: me.lat, lon: me.lon };
      isArmed = me.armed !== false;
      deviceLabel = me.label || deviceLabel;
    }
    render();
  });
  es.addEventListener('alert_triggered', (e) => {
    const { alert } = JSON.parse(e.data);
    activeAlerts = [alert, ...activeAlerts.filter((a) => a.id !== alert.id)];
    render();
  });
  es.addEventListener('alert_updated', (e) => {
    const { alert } = JSON.parse(e.data);
    activeAlerts = activeAlerts.map((a) => (a.id === alert.id ? alert : a));
    render();
  });
  es.addEventListener('alert_resolved', (e) => {
    const { alert } = JSON.parse(e.data);
    activeAlerts = activeAlerts.map((a) => (a.id === alert.id ? alert : a));
    // End-of-alert guarantee: when the alert is resolved / cancelled / expired the siren must stop immediately.
    siren.stop();
    render();
  });
  es.addEventListener('devices_updated', (e) => {
    const { devices } = JSON.parse(e.data);
    const me = (devices || []).find((d) => d.id === deviceId);
    if (me) {
      myLoc = { lat: me.lat, lon: me.lon };
      isArmed = me.armed !== false;
      deviceLabel = me.label || deviceLabel;
    }
    render();
  });
})();
