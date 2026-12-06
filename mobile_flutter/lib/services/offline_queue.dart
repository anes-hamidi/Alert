import '../models/alert_model.dart';

typedef SightingSender = Future<bool> Function(QueuedSighting sighting);

class OfflineSightingQueue {
  final List<QueuedSighting> _items = [];

  List<QueuedSighting> get items => List.unmodifiable(_items);
  int get length => _items.length;

  void enqueue(QueuedSighting sighting) {
    _items.add(sighting);
  }

  Future<int> flush(SightingSender sender) async {
    int sent = 0;
    final remaining = <QueuedSighting>[];
    for (final item in _items) {
      final ok = await sender(item);
      if (ok) {
        sent += 1;
      } else {
        remaining.add(item);
      }
    }
    _items
      ..clear()
      ..addAll(remaining);
    return sent;
  }
}
