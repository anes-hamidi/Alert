import 'package:flutter/material.dart';
import '../l10n/strings.dart';
import '../models/alert_model.dart';

class SightingReportScreen extends StatefulWidget {
  final String alertId;
  final String deviceId;
  final double lat;
  final double lon;
  final AppStrings strings;
  final Future<void> Function(QueuedSighting sighting) onSubmit;

  const SightingReportScreen({
    super.key,
    required this.alertId,
    required this.deviceId,
    required this.lat,
    required this.lon,
    required this.strings,
    required this.onSubmit,
  });

  @override
  State<SightingReportScreen> createState() => _SightingReportScreenState();
}

class _SightingReportScreenState extends State<SightingReportScreen> {
  final _notesController = TextEditingController();
  String? _photoPlaceholder;
  bool _submitting = false;

  @override
  void dispose() {
    _notesController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = widget.strings;
    return Directionality(
      textDirection: s.isRtl ? TextDirection.rtl : TextDirection.ltr,
      child: Scaffold(
        appBar: AppBar(title: Text(s.sightingTitle)),
        body: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              TextField(
                controller: _notesController,
                maxLines: 4,
                decoration: InputDecoration(
                  hintText: s.sightingNotesHint,
                  border: const OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 12),
              OutlinedButton.icon(
                onPressed: () {
                  setState(() => _photoPlaceholder = 'data:image/jpeg;base64,ATTACHED_VIA_CAMERA_HOOK');
                },
                icon: const Icon(Icons.camera_alt),
                label: Text(_photoPlaceholder == null ? s.attachPhoto : s.photoAttached),
              ),
              const Spacer(),
              ElevatedButton(
                onPressed: _submitting
                    ? null
                    : () async {
                        setState(() => _submitting = true);
                        await widget.onSubmit(
                          QueuedSighting(
                            alertId: widget.alertId,
                            deviceId: widget.deviceId,
                            notes: _notesController.text.trim().isEmpty
                                ? 'Sighting near ${widget.lat.toStringAsFixed(4)}, ${widget.lon.toStringAsFixed(4)}'
                                : _notesController.text.trim(),
                            lat: widget.lat,
                            lon: widget.lon,
                            photoBase64: _photoPlaceholder,
                          ),
                        );
                        if (context.mounted) Navigator.of(context).pop();
                      },
                child: Text(s.submitSighting),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
