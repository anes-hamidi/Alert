import 'package:flutter_test/flutter_test.dart';
import 'package:nidaa_aman_mobile/l10n/strings.dart';
import 'package:nidaa_aman_mobile/main.dart';
import 'package:nidaa_aman_mobile/models/alert_model.dart';
import 'package:nidaa_aman_mobile/services/offline_queue.dart';

void main() {
  test('On-device geofence calculation & offline queue flush', () async {
    const alert = MissingChildAlert(
      id: 'ALERT-1',
      childName: 'أمين',
      age: 6,
      clothing: 'سترة حمراء',
      description: 'تجريبي',
      areaName: 'الجزائر',
      contactPhone: '104',
      urgency: 'CRITICAL',
      isDrill: true,
      lat: 36.7538,
      lon: 3.0588,
      radiusKm: 5,
      status: 'ACTIVE',
    );

    expect(alert.isInsidePerimeter(36.76, 3.05), isTrue);
    expect(alert.isInsidePerimeter(35.6971, -0.6308), isFalse); // Oran outside 5km

    final queue = OfflineSightingQueue();
    queue.enqueue(QueuedSighting(alertId: 'ALERT-1', deviceId: 'dev-1', notes: 'test', lat: 36.75, lon: 3.05));
    expect(queue.length, 1);

    // Fail offline send -> stays queued
    final sent0 = await queue.flush((_) async => false);
    expect(sent0, 0);
    expect(queue.length, 1);

    // Succeed online -> flushed
    final sent1 = await queue.flush((_) async => true);
    expect(sent1, 1);
    expect(queue.length, 0);
  });

  testWidgets('NidaaAmanApp supports Arabic RTL & French switching plus full-screen alert', (WidgetTester tester) async {
    await tester.pumpWidget(const NidaaAmanApp());
    expect(find.text('نداء أمان — مستقبِل الطوارئ'), findsOneWidget);

    // Switch to French
    await tester.tap(find.text('FR'));
    await tester.pumpAndSettle();
    expect(find.text('Nidaa Aman — Alerte Enfant'), findsOneWidget);

    // Open full-screen emergency alert
    const ar = AppStrings(AppLocale.ar);
    expect(ar.isRtl, isTrue);
    await tester.tap(find.text('🧪 Tester écran alerte'));
    await tester.pumpAndSettle();
    expect(find.text('أمين'), findsNothing);
    expect(find.text('آدم بن علي'), findsOneWidget);
  });
}
