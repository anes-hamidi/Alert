enum AppLocale { ar, fr }

class AppStrings {
  final AppLocale locale;
  const AppStrings(this.locale);

  bool get isRtl => locale == AppLocale.ar;

  String get appTitle => locale == AppLocale.ar ? 'نداء أمان — مستقبِل الطوارئ' : 'Nidaa Aman — Alerte Enfant';
  String get deviceRegistered => locale == AppLocale.ar ? 'الجهاز مسجّل ومستعد' : 'Appareil enregistré';
  String get registerDevice => locale == AppLocale.ar ? 'تسجيل الجهاز في الشبكة' : 'Enregistrer cet appareil';
  String get locationPermissionTitle => locale == AppLocale.ar ? 'إذن الموقع الجغرافي (التحقق محلياً)' : 'Autorisation de localisation';
  String get grantLocation => locale == AppLocale.ar ? 'منح إذن الموقع التقريبي' : 'Autoriser la localisation';
  String get locationGranted => locale == AppLocale.ar ? 'الموقع مفعّل — التحقق على الجهاز فقط' : 'Localisation active (calcul local)';
  String get standbyTitle => locale == AppLocale.ar ? 'الهاتف في وضع التأهب' : 'En veille active';
  String get standbySub => locale == AppLocale.ar
      ? 'لا توجد حالات اختفاء أطفال ضمن نطاقك الحالي. يتم فحص المسافة محلياً حفاظاً على خصوصيتك.'
      : 'Aucune alerte active dans votre périmètre. Le contrôle de distance est effectué localement.';
  String get emergencyBanner => locale == AppLocale.ar ? '🚨 إنذار عاجل — طفل مفقود في منطقتك' : '🚨 ALERTE URGENTE — Enfant disparu';
  String get drillBanner => locale == AppLocale.ar ? '🧪 تمرين اختباري تجريبي (Drill)' : '🧪 Exercice de simulation (Drill)';
  String get sirenActive => locale == AppLocale.ar ? '🔊 صافرة الطوارئ + شاشة كاملة مفعّلة' : '🔊 Sirène d\'urgence + plein écran actifs';
  String get ackButton => locale == AppLocale.ar ? '✓ تأكيد الاستلام وكتم الصافرة' : '✓ Accuser réception et couper';
  String get reportSighting => locale == AppLocale.ar ? '📍 إرسال بلاغ مشاهدة' : '📍 Signaler une observation';
  String get sightingTitle => locale == AppLocale.ar ? 'بلاغ مشاهدة محتملة' : 'Signalement d\'observation';
  String get sightingNotesHint => locale == AppLocale.ar ? 'أين رأيت الطفل؟ اكتب التفاصيل...' : 'Où avez-vous vu l\'enfant ? Détails...';
  String get attachPhoto => locale == AppLocale.ar ? '📷 إرفاق صورة (اختياري)' : '📷 Joindre une photo (optionnel)';
  String get photoAttached => locale == AppLocale.ar ? 'تم إرفاق الصورة ✓' : 'Photo jointe ✓';
  String get submitSighting => locale == AppLocale.ar ? 'إرسال البلاغ الفوري' : 'Envoyer le signalement';
  String get offlineQueuePrefix => locale == AppLocale.ar ? 'بلاغات بانتظار الإرسال (أوفلاين): ' : 'Signalements en file hors-ligne : ';
  String get flushQueue => locale == AppLocale.ar ? 'مزامنة الآن' : 'Synchroniser';
  String get triggerDemoAlert => locale == AppLocale.ar ? '🧪 اختبار شاشة الإنذار الكاملة' : '🧪 Tester écran alerte';
}
