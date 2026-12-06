import 'dart:math' as math;

class MissingChildAlert {
  final String id;
  final String childName;
  final int age;
  final String clothing;
  final String description;
  final String areaName;
  final String contactPhone;
  final String urgency;
  final bool isDrill;
  final double lat;
  final double lon;
  final double radiusKm;
  final String status;

  const MissingChildAlert({
    required this.id,
    required this.childName,
    required this.age,
    required this.clothing,
    required this.description,
    required this.areaName,
    required this.contactPhone,
    required this.urgency,
    required this.isDrill,
    required this.lat,
    required this.lon,
    required this.radiusKm,
    required this.status,
  });

  factory MissingChildAlert.fromJson(Map<String, dynamic> json) {
    return MissingChildAlert(
      id: (json['id'] ?? '').toString(),
      childName: (json['childName'] ?? '').toString(),
      age: (json['age'] as num?)?.toInt() ?? 0,
      clothing: (json['clothing'] ?? '').toString(),
      description: (json['description'] ?? '').toString(),
      areaName: (json['areaName'] ?? '').toString(),
      contactPhone: (json['contactPhone'] ?? '104').toString(),
      urgency: (json['urgency'] ?? 'CRITICAL').toString(),
      isDrill: json['isDrill'] == true,
      lat: (json['lat'] as num?)?.toDouble() ?? 0,
      lon: (json['lon'] as num?)?.toDouble() ?? 0,
      radiusKm: (json['radiusKm'] as num?)?.toDouble() ?? 5,
      status: (json['status'] ?? 'ACTIVE').toString(),
    );
  }

  /// Evaluates exact Haversine distance on-device so fine GPS never needs to leave the phone.
  double distanceFromKm(double devLat, double devLon) {
    const r = 6371.0;
    final dLat = _rad(devLat - lat);
    final dLon = _rad(devLon - lon);
    final a = math.sin(dLat / 2) * math.sin(dLat / 2) +
        math.cos(_rad(lat)) * math.cos(_rad(devLat)) * math.sin(dLon / 2) * math.sin(dLon / 2);
    return r * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a));
  }

  bool isInsidePerimeter(double devLat, double devLon) {
    return distanceFromKm(devLat, devLon) <= radiusKm;
  }

  static double _rad(double deg) => deg * math.pi / 180.0;
}

class QueuedSighting {
  final String alertId;
  final String deviceId;
  final String notes;
  final double lat;
  final double lon;
  final String? photoBase64;
  final DateTime createdAt;

  QueuedSighting({
    required this.alertId,
    required this.deviceId,
    required this.notes,
    required this.lat,
    required this.lon,
    this.photoBase64,
    DateTime? createdAt,
  }) : createdAt = createdAt ?? DateTime.now();

  Map<String, dynamic> toJson() => {
        'deviceId': deviceId,
        'notes': notes,
        'lat': lat,
        'lon': lon,
        if (photoBase64 != null) 'photoDataUrl': photoBase64,
      };
}
