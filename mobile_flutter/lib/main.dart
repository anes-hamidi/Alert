import 'package:flutter/material.dart';
import 'l10n/strings.dart';
import 'models/alert_model.dart';
import 'screens/alert_fullscreen.dart';
import 'screens/sighting_report_screen.dart';
import 'services/api_client.dart';
import 'services/offline_queue.dart';

void main() {
  runApp(const NidaaAmanApp());
}

class NidaaAmanApp extends StatefulWidget {
  const NidaaAmanApp({super.key});

  @override
  State<NidaaAmanApp> createState() => _NidaaAmanAppState();
}

class _NidaaAmanAppState extends State<NidaaAmanApp> {
  AppLocale _locale = AppLocale.ar;
  final OfflineSightingQueue _queue = OfflineSightingQueue();
  final NidaaApiClient _api = NidaaApiClient();

  bool _registered = false;
  bool _locationGranted = false;
  final String _deviceId = 'flutter-dev-01';
  final double _lat = 36.7538;
  final double _lon = 3.0588;
  List<String> _topics = const ['wilaya:16', 'gh:sn3x8'];

  @override
  Widget build(BuildContext context) {
    final s = AppStrings(_locale);
    return MaterialApp(
      title: s.appTitle,
      debugShowCheckedModeBanner: false,
      theme: ThemeData.dark(useMaterial3: true).copyWith(
        colorScheme: ColorScheme.fromSeed(seedColor: Colors.amber, brightness: Brightness.dark),
      ),
      home: Directionality(
        textDirection: s.isRtl ? TextDirection.rtl : TextDirection.ltr,
        child: Scaffold(
          appBar: AppBar(
            title: Text(s.appTitle),
            actions: [
              TextButton(
                onPressed: () {
                  setState(() => _locale = _locale == AppLocale.ar ? AppLocale.fr : AppLocale.ar);
                },
                child: Text(_locale == AppLocale.ar ? 'FR' : 'AR', style: const TextStyle(color: Colors.amber)),
              ),
            ],
          ),
          body: Builder(
            builder: (innerCtx) => ListView(
              padding: const EdgeInsets.all(16),
              children: [
                Card(
                  child: ListTile(
                    leading: Icon(Icons.phone_android, color: _registered ? Colors.green : Colors.amber),
                    title: Text(_registered ? s.deviceRegistered : s.registerDevice),
                    subtitle: Text('ID: $_deviceId • Topics: ${_topics.join(', ')}'),
                    trailing: ElevatedButton(
                      onPressed: () async {
                        setState(() => _registered = true);
                        try {
                          final res = await _api.registerCoarseLocation(deviceId: _deviceId, lat: _lat, lon: _lon);
                          final t = (res['subscribeTopics'] as List?)?.map((e) => e.toString()).toList();
                          if (t != null && t.isNotEmpty) setState(() => _topics = t);
                        } catch (_) {}
                      },
                      child: const Text('OK'),
                    ),
                  ),
                ),
                const SizedBox(height: 10),
                Card(
                  child: ListTile(
                    leading: Icon(Icons.my_location, color: _locationGranted ? Colors.green : Colors.blue),
                    title: Text(s.locationPermissionTitle),
                    subtitle: Text(_locationGranted ? s.locationGranted : '${_lat.toStringAsFixed(4)}, ${_lon.toStringAsFixed(4)}'),
                    trailing: OutlinedButton(
                      onPressed: () => setState(() => _locationGranted = true),
                      child: Text(s.grantLocation),
                    ),
                  ),
                ),
                const SizedBox(height: 14),
                Card(
                  child: Padding(
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      children: [
                        const Icon(Icons.shield, size: 42, color: Colors.greenAccent),
                        const SizedBox(height: 8),
                        Text(s.standbyTitle, style: const TextStyle(fontSize: 18, fontWeight: FontWeight.bold)),
                        const SizedBox(height: 6),
                        Text(s.standbySub, textAlign: TextAlign.center, style: const TextStyle(color: Colors.white70)),
                      ],
                    ),
                  ),
                ),
                if (_queue.length > 0) ...[
                  const SizedBox(height: 12),
                  Card(
                    color: Colors.amber.withValues(alpha: 0.15),
                    child: ListTile(
                      title: Text('${s.offlineQueuePrefix}${_queue.length}'),
                      trailing: ElevatedButton(
                        onPressed: () async {
                          await _queue.flush(_api.sendSighting);
                          setState(() {});
                        },
                        child: Text(s.flushQueue),
                      ),
                    ),
                  ),
                ],
                const SizedBox(height: 16),
                ElevatedButton.icon(
                  onPressed: () {
                    const demo = MissingChildAlert(
                      id: 'ALERT-DEMO-MOBILE',
                      childName: 'آدم بن علي',
                      age: 6,
                      clothing: 'سترة حمراء',
                      description: 'قرب ساحة أول ماي',
                      areaName: 'الجزائر الوسطى',
                      contactPhone: '104',
                      urgency: 'CRITICAL',
                      isDrill: true,
                      lat: 36.7538,
                      lon: 3.0588,
                      radiusKm: 5,
                      status: 'ACTIVE',
                    );
                    Navigator.of(innerCtx).push(
                      MaterialPageRoute(
                        builder: (_) => AlertFullScreenPage(
                          alert: demo,
                          distanceKm: demo.distanceFromKm(_lat, _lon),
                          strings: s,
                          onAcknowledge: () {
                            _api.acknowledgeAlert(alertId: demo.id, deviceId: _deviceId).catchError((_) {});
                          },
                          onOpenSighting: () {
                            Navigator.of(innerCtx).push(
                              MaterialPageRoute(
                                builder: (_) => SightingReportScreen(
                                  alertId: demo.id,
                                  deviceId: _deviceId,
                                  lat: _lat,
                                  lon: _lon,
                                  strings: s,
                                  onSubmit: (sighting) async {
                                    final ok = await _api.sendSighting(sighting);
                                    if (!ok) {
                                      _queue.enqueue(sighting);
                                      setState(() {});
                                    }
                                  },
                                ),
                              ),
                            );
                          },
                        ),
                      ),
                    );
                  },
                  icon: const Icon(Icons.warning_amber_rounded),
                  label: Text(s.triggerDemoAlert),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
