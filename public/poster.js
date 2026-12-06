(() => {
  const qrTargetInput = document.getElementById('qrTargetInput');
  const headlineInput = document.getElementById('posterHeadlineInput');
  const areaInput = document.getElementById('posterAreaInput');
  const hotlineInput = document.getElementById('posterHotlineInput');

  const previewHeadline = document.getElementById('previewHeadline');
  const previewArea = document.getElementById('previewArea');
  const previewHotline = document.getElementById('previewHotline');
  const qrPreviewImg = document.getElementById('qrPreviewImg');
  const downloadSvgLink = document.getElementById('downloadSvgLink');
  const toastEl = document.getElementById('toast');

  const defaultUrl = `${window.location.origin}/volunteer`;
  qrTargetInput.value = defaultUrl;

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toastEl.classList.remove('show'), 3200);
  }

  let currentQrDataUrl = '';

  async function refreshQr() {
    const text = qrTargetInput.value.trim() || defaultUrl;
    const res = await fetch(`/api/qr?text=${encodeURIComponent(text)}`);
    if (!res.ok) return;
    const data = await res.json();
    currentQrDataUrl = data.dataUrl;
    qrPreviewImg.src = data.dataUrl;
    downloadSvgLink.href = `/api/qr?text=${encodeURIComponent(text)}&format=svg`;
  }

  function syncText() {
    previewHeadline.textContent = headlineInput.value.trim() || 'كن سبباً في عودة طفل لأسرته';
    previewArea.textContent = areaInput.value.trim() || 'النسخة التجريبية المجتمعية';
    previewHotline.textContent = hotlineInput.value.trim() || '104';
  }

  qrTargetInput.addEventListener('input', refreshQr);
  headlineInput.addEventListener('input', syncText);
  areaInput.addEventListener('input', syncText);
  hotlineInput.addEventListener('input', syncText);

  document.getElementById('printPosterBtn').addEventListener('click', () => {
    window.print();
  });

  document.getElementById('downloadPngBtn').addEventListener('click', async () => {
    if (!currentQrDataUrl) await refreshQr();
    const canvas = document.createElement('canvas');
    canvas.width = 1080;
    canvas.height = 1480;
    const ctx = canvas.getContext('2d');

    // Background gradient
    const grad = ctx.createLinearGradient(0, 0, 1080, 1480);
    grad.addColorStop(0, '#0f172a');
    grad.addColorStop(0.55, '#172542');
    grad.addColorStop(1, '#080d17');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 1080, 1480);

    // Outer amber frame
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 10;
    ctx.strokeRect(36, 36, 1008, 1408);

    // Top red banner
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(72, 74, 936, 94);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 34px "Segoe UI", Tahoma, Arial';
    ctx.textAlign = 'center';
    ctx.fillText('منظومة نداء أمان — إنذار الأطفال المفقودين (تجريبي)', 540, 134);

    // Headline & Area
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 54px "Segoe UI", Tahoma, Arial';
    ctx.fillText(previewHeadline.textContent, 540, 255);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '30px "Segoe UI", Tahoma, Arial';
    ctx.fillText(previewArea.textContent, 540, 315);

    // White QR Card
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(275, 370, 530, 585);
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 8;
    ctx.strokeRect(275, 370, 530, 585);

    const qrImg = new Image();
    qrImg.onload = () => {
      ctx.drawImage(qrImg, 315, 398, 450, 450);
      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 28px "Segoe UI", Tahoma, Arial';
      ctx.fillText('امسح الرمز بكاميرا هاتفك للاشتراك الفوري', 540, 912);

      // 3 Steps boxes
      const steps = [
        { num: '1', title: 'امسح الرمز', sub: 'سجّل خلال ثوانٍ' },
        { num: '2', title: 'حدد منطقتك', sub: 'تنبيهات حيك فقط' },
        { num: '3', title: 'ساهم في البحث', sub: 'أبلغ عن أي مشاهدة' }
      ];
      steps.forEach((st, idx) => {
        const bx = 740 - idx * 310;
        ctx.fillStyle = '#111c33';
        ctx.fillRect(bx, 1015, 270, 210);
        ctx.strokeStyle = '#334155';
        ctx.lineWidth = 3;
        ctx.strokeRect(bx, 1015, 270, 210);

        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(bx + 135, 1068, 26, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#0b111e';
        ctx.font = 'bold 26px Arial';
        ctx.fillText(st.num, bx + 135, 1077);

        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 28px "Segoe UI", Tahoma, Arial';
        ctx.fillText(st.title, bx + 135, 1138);

        ctx.fillStyle = '#94a3b8';
        ctx.font = '23px "Segoe UI", Tahoma, Arial';
        ctx.fillText(st.sub, bx + 135, 1184);
      });

      // Footer
      ctx.fillStyle = '#fde68a';
      ctx.font = 'bold 30px "Segoe UI", Tahoma, Arial';
      ctx.fillText(`طوارئ: ${previewHotline.textContent}  •  الخصوصية محفوظة ويمكنك الإلغاء بأي وقت`, 540, 1345);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '21px monospace';
      ctx.fillText(qrTargetInput.value.trim() || defaultUrl, 540, 1395);

      const link = document.createElement('a');
      link.download = 'nidaa-aman-volunteer-poster.png';
      link.href = canvas.toDataURL('image/png');
      link.click();
      showToast('تم تنزيل صورة بطاقة الملصق بنجاح');
    };
    qrImg.src = currentQrDataUrl;
  });

  syncText();
  refreshQr();
})();
