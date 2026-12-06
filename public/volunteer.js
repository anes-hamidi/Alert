(() => {
  const form = document.getElementById('volunteerForm');
  const volLat = document.getElementById('volLat');
  const volLon = document.getElementById('volLon');
  const volArea = document.getElementById('volArea');
  const notifBadge = document.getElementById('notifStatusBadge');
  const myProfileBox = document.getElementById('myProfileBox');
  const volunteersList = document.getElementById('volunteersList');
  const volCountBadge = document.getElementById('volCountBadge');
  const toastEl = document.getElementById('toast');

  const ROLE_LABELS = {
    resident: 'مواطن مشترك',
    search_volunteer: 'متطوع بحث ميداني',
    partner_org: 'جمعية / فرقة شريكة'
  };

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toastEl.classList.remove('show'), 3500);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function updateNotifStatus() {
    if (!('Notification' in window)) {
      notifBadge.className = 'badge badge-muted';
      notifBadge.textContent = 'غير مدعومة هنا';
      return;
    }
    if (Notification.permission === 'granted') {
      notifBadge.className = 'badge badge-green';
      notifBadge.textContent = 'إشعارات النظام مفعّلة ✓';
    } else if (Notification.permission === 'denied') {
      notifBadge.className = 'badge badge-red';
      notifBadge.textContent = 'مرفوضة من المتصفح';
    } else {
      notifBadge.className = 'badge badge-amber';
      notifBadge.textContent = 'بانتظار السماح';
    }
  }

  function renderSavedVolunteer(vol) {
    if (!vol) {
      myProfileBox.style.display = 'none';
      return;
    }
    const receiverUrl = `${window.location.origin}/phone?deviceId=${encodeURIComponent(vol.deviceId)}`;
    myProfileBox.style.display = 'block';
    myProfileBox.innerHTML = `
      <div style="font-weight:800; color:var(--green); margin-bottom:4px;">✓ اشتراكك التجريبي مفعّل (${escapeHtml(vol.id)})</div>
      <div><strong>الاسم:</strong> ${escapeHtml(vol.name)} • <strong>الصفة:</strong> ${ROLE_LABELS[vol.role] || vol.role}</div>
      <div><strong>النطاق المسجل:</strong> ${escapeHtml(vol.areaLabel)} (${Number(vol.lat).toFixed(4)}, ${Number(vol.lon).toFixed(4)})</div>
      <div><strong>الحالة:</strong> ${vol.active ? 'نشط ويستقبل الإنذارات' : 'متوقف مؤقتاً'}</div>
      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:8px;">
        <a href="${receiverUrl}" class="btn btn-sm btn-blue">📱 فتح مستقبل الإنذار الخاص بي</a>
        <button id="toggleMyPauseBtn" type="button" class="btn btn-sm btn-amber">${vol.active ? '⏸️ إيقاف مؤقت' : '▶️ إعادة التفعيل'}</button>
        <button id="leavePilotBtn" type="button" class="btn btn-sm btn-danger">🗑️ إلغاء الاشتراك</button>
      </div>
    `;

    document.getElementById('toggleMyPauseBtn').addEventListener('click', async () => {
      const res = await fetch(`/api/volunteers/${encodeURIComponent(vol.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: !vol.active })
      });
      if (res.ok) {
        const data = await res.json();
        localStorage.setItem('pilotVolunteer', JSON.stringify(data.volunteer));
        renderSavedVolunteer(data.volunteer);
        loadVolunteers();
        showToast(data.volunteer.active ? 'تمت إعادة تفعيل استقبال الإنذارات' : 'تم إيقاف الإنذارات مؤقتاً لحسابك');
      }
    });

    document.getElementById('leavePilotBtn').addEventListener('click', async () => {
      const res = await fetch(`/api/volunteers/${encodeURIComponent(vol.id)}`, { method: 'DELETE' });
      if (res.ok) {
        localStorage.removeItem('pilotVolunteer');
        renderSavedVolunteer(null);
        loadVolunteers();
        showToast('تم إلغاء اشتراكك وإزالة جهازك من القائمة التجريبية');
      }
    });
  }

  async function loadVolunteers() {
    const res = await fetch('/api/volunteers');
    const data = await res.json();
    const list = data.volunteers || [];
    const activeCount = list.filter((v) => v.active).length;
    volCountBadge.textContent = `${activeCount} نشط / ${list.length} إجمالي`;

    if (list.length === 0) {
      volunteersList.innerHTML = `<div style="color:var(--muted); font-size:0.83rem; padding:12px;">لا يوجد متطوعون مسجلون بعد — كن أول مشترك في النسخة التجريبية!</div>`;
      return;
    }

    volunteersList.innerHTML = list
      .map(
        (v) => `
      <div class="alert-item ${v.active ? '' : 'resolved'}" style="border-right-color:${v.active ? 'var(--green)' : 'var(--muted)'};">
        <div class="alert-header">
          <div>
            <strong>${escapeHtml(v.name)}</strong>
            <span class="badge ${v.active ? 'badge-green' : 'badge-muted'}" style="margin-right:6px;">
              ${v.active ? 'نشط' : 'متوقف مؤقتاً'}
            </span>
          </div>
          <span style="font-size:0.74rem; color:var(--muted);">${ROLE_LABELS[v.role] || v.role}</span>
        </div>
        <div style="font-size:0.78rem; color:var(--muted);">
          المنطقة: ${escapeHtml(v.areaLabel)} (${Number(v.lat).toFixed(4)}, ${Number(v.lon).toFixed(4)})
        </div>
      </div>`
      )
      .join('');
  }

  document.getElementById('enableNotifBtn').addEventListener('click', async () => {
    if (!('Notification' in window)) {
      showToast('هذا المتصفح لا يدعم إشعارات سطح المكتب/الهاتف');
      return;
    }
    const perm = await Notification.requestPermission();
    updateNotifStatus();
    if (perm === 'granted') {
      new Notification('نداء أمان (تجريبي)', { body: 'تم تفعيل الإشعارات الفورية لهاتفك بنجاح.' });
      showToast('تم تفعيل الإشعارات بنجاح');
    }
  });

  let gpsSource = 'manual';

  document.getElementById('volGpsBtn').addEventListener('click', () => {
    if (!navigator.geolocation) {
      showToast('المتصفح لا يدعم GPS');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        volLat.value = pos.coords.latitude.toFixed(5);
        volLon.value = pos.coords.longitude.toFixed(5);
        volArea.value = 'موقعي الفعلي (GPS)';
        gpsSource = 'live_gps';
        showToast('تم التقاط إحداثيات موقعك الفعلي');
      },
      () => showToast('تعذر الوصول إلى GPS — يمكنك إدخال الإحداثيات يدوياً')
    );
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      name: document.getElementById('volName').value,
      contact: document.getElementById('volContact').value,
      role: document.getElementById('volRole').value,
      areaLabel: volArea.value,
      lat: Number(volLat.value),
      lon: Number(volLon.value),
      gpsSource,
      consentAccepted: document.getElementById('volConsent').checked
    };

    const res = await fetch('/api/volunteers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || 'تعذر إتمام التسجيل');
      return;
    }
    localStorage.setItem('pilotVolunteer', JSON.stringify(data.volunteer));
    if (data.volunteerToken) {
      localStorage.setItem('pilotVolunteerToken', data.volunteerToken);
    }
    renderSavedVolunteer(data.volunteer);
    loadVolunteerRequests(data.volunteer.id);
    loadVolunteers();
    showToast('تم تسجيلك في النسخة التجريبية! يمكنك الآن فتح شاشة استقبال الإنذار.');
  });

  async function loadVolunteerRequests(volunteerId) {
    const box = document.getElementById('myRequestsBox');
    const listEl = document.getElementById('myRequestsList');
    if (!box || !listEl || !volunteerId) return;
    const res = await fetch(`/api/volunteer-requests?volunteerId=${encodeURIComponent(volunteerId)}`);
    if (!res.ok) return;
    const data = await res.json();
    const reqs = data.requests || [];
    if (reqs.length === 0) {
      box.style.display = 'none';
      return;
    }
    box.style.display = 'flex';
    listEl.innerHTML = reqs
      .map((r) => {
        const stLabel =
          r.status === 'approved' ? '✓ تمت الموافقة' : r.status === 'declined' ? '✕ معتذر' : '⏳ بانتظار موافقتك';
        return `
          <div style="padding:8px; border-radius:8px; background:rgba(8,13,23,0.7); border:1px solid var(--border); font-size:0.8rem; display:flex; flex-direction:column; gap:5px;">
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <strong>إنذار: ${escapeHtml(r.alertId)}</strong>
              <span class="badge ${r.status === 'approved' ? 'badge-green' : r.status === 'declined' ? 'badge-muted' : 'badge-amber'}">${stLabel}</span>
            </div>
            <div>${escapeHtml(r.message || '')} ${r.sectorCode ? `(القطاع ${escapeHtml(r.sectorCode)})` : ''}</div>
            ${
              r.status === 'pending'
                ? `<div style="display:flex; gap:6px;">
                    <button type="button" class="btn btn-sm btn-green" style="flex:1;" data-vreq-id="${escapeHtml(r.id)}" data-vreq-act="approved">✓ موافقة على المشاركة</button>
                    <button type="button" class="btn btn-sm" data-vreq-id="${escapeHtml(r.id)}" data-vreq-act="declined">✕ اعتذار</button>
                  </div>`
                : ''
            }
          </div>`;
      })
      .join('');

    listEl.querySelectorAll('button[data-vreq-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const token = localStorage.getItem('pilotVolunteerToken') || '';
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const resp = await fetch(`/api/volunteer-requests/${encodeURIComponent(btn.dataset.vreqId)}/respond`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ status: btn.dataset.vreqAct })
        });
        if (resp.ok) {
          showToast(btn.dataset.vreqAct === 'approved' ? '✓ تم تأكيد مشاركتك في البحث' : 'تم إرسال اعتذارك');
          loadVolunteerRequests(volunteerId);
        }
      });
    });
  }

  updateNotifStatus();
  try {
    const saved = JSON.parse(localStorage.getItem('pilotVolunteer') || 'null');
    if (saved && saved.id) {
      loadVolunteerRequests(saved.id);
      fetch('/api/volunteers')
        .then((r) => r.json())
        .then((d) => {
          const fresh = (d.volunteers || []).find((v) => v.id === saved.id);
          if (fresh) {
            localStorage.setItem('pilotVolunteer', JSON.stringify(fresh));
            renderSavedVolunteer(fresh);
          }
        });
    }
  } catch {
    // ignore invalid localStorage
  }
  loadVolunteers();
})();
