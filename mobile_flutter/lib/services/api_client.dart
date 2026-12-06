import 'dart:convert';
import 'dart:io';
import '../models/alert_model.dart';

class NidaaApiClient {
  final String baseUrl;
  final HttpClient _http;

  NidaaApiClient({this.baseUrl = 'http://10.0.2.2:3000', HttpClient? httpClient})
      : _http = httpClient ?? HttpClient();

  Future<Map<String, dynamic>> registerCoarseLocation({
    required String deviceId,
    required double lat,
    required double lon,
    String label = 'Flutter Mobile Client',
  }) async {
    // Quantize to coarse ~2 km grid before transmitting to backend
    final coarseLat = (lat / 0.02).round() * 0.02;
    final coarseLon = (lon / 0.02).round() * 0.02;

    final topicsRes = await _getJson('/api/targeting/topics?lat=$coarseLat&lon=$coarseLon');
    await _postJson('/api/devices/location', {
      'deviceId': deviceId,
      'lat': coarseLat,
      'lon': coarseLon,
      'gpsSource': 'live_gps',
      'label': label,
    });
    return topicsRes;
  }

  Future<void> acknowledgeAlert({
    required String alertId,
    required String deviceId,
    String status = 'seen',
  }) async {
    await _postJson('/api/alerts/$alertId/ack', {
      'deviceId': deviceId,
      'channel': 'push',
      'status': status,
    });
  }

  Future<bool> sendSighting(QueuedSighting sighting) async {
    try {
      final res = await _postJson('/api/alerts/${sighting.alertId}/sightings', sighting.toJson());
      return res.containsKey('sighting');
    } catch (_) {
      return false;
    }
  }

  Future<Map<String, dynamic>> _getJson(String path) async {
    final req = await _http.getUrl(Uri.parse('$baseUrl$path'));
    final res = await req.close();
    final body = await res.transform(utf8.decoder).join();
    if (res.statusCode >= 400) throw HttpException('HTTP ${res.statusCode}');
    return jsonDecode(body) as Map<String, dynamic>;
  }

  Future<Map<String, dynamic>> _postJson(String path, Map<String, dynamic> payload) async {
    final req = await _http.postUrl(Uri.parse('$baseUrl$path'));
    req.headers.contentType = ContentType.json;
    req.write(jsonEncode(payload));
    final res = await req.close();
    final body = await res.transform(utf8.decoder).join();
    if (res.statusCode >= 400) throw HttpException('HTTP ${res.statusCode}: $body');
    return jsonDecode(body) as Map<String, dynamic>;
  }
}
