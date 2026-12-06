import 'package:flutter/material.dart';
import '../l10n/strings.dart';
import '../models/alert_model.dart';

class AlertFullScreenPage extends StatefulWidget {
  final MissingChildAlert alert;
  final double distanceKm;
  final AppStrings strings;
  final VoidCallback onAcknowledge;
  final VoidCallback onOpenSighting;

  const AlertFullScreenPage({
    super.key,
    required this.alert,
    required this.distanceKm,
    required this.strings,
    required this.onAcknowledge,
    required this.onOpenSighting,
  });

  @override
  State<AlertFullScreenPage> createState() => _AlertFullScreenPageState();
}

class _AlertFullScreenPageState extends State<AlertFullScreenPage> {
  bool _sirenSilenced = false;

  @override
  Widget build(BuildContext context) {
    final s = widget.strings;
    final a = widget.alert;
    return Directionality(
      textDirection: s.isRtl ? TextDirection.rtl : TextDirection.ltr,
      child: Scaffold(
        backgroundColor: const Color(0xFF7F1D1D),
        body: SafeArea(
          child: Padding(
            padding: const EdgeInsets.all(20),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Container(
                  padding: const EdgeInsets.symmetric(vertical: 12, horizontal: 14),
                  decoration: BoxDecoration(
                    color: a.isDrill ? Colors.amber.shade800 : Colors.red.shade900,
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(color: Colors.white38),
                  ),
                  child: Text(
                    a.isDrill ? s.drillBanner : s.emergencyBanner,
                    textAlign: TextAlign.center,
                    style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w900, fontSize: 17),
                  ),
                ),
                const SizedBox(height: 14),
                if (!_sirenSilenced)
                  Container(
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: Colors.black38,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Text(
                      s.sirenActive,
                      textAlign: TextAlign.center,
                      style: const TextStyle(color: Colors.amberAccent, fontWeight: FontWeight.bold),
                    ),
                  ),
                const SizedBox(height: 18),
                Card(
                  color: const Color(0xFF0F172A),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
                  child: Padding(
                    padding: const EdgeInsets.all(18),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            const CircleAvatar(
                              radius: 30,
                              backgroundColor: Colors.amber,
                              child: Icon(Icons.child_care, size: 34, color: Colors.black),
                            ),
                            const SizedBox(width: 14),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    a.childName,
                                    style: const TextStyle(color: Colors.white, fontSize: 20, fontWeight: FontWeight.bold),
                                  ),
                                  Text(
                                    '${a.age} yrs • ${widget.distanceKm.toStringAsFixed(2)} km',
                                    style: const TextStyle(color: Colors.amberAccent, fontSize: 14),
                                  ),
                                  Text(a.areaName, style: const TextStyle(color: Colors.white70, fontSize: 13)),
                                ],
                              ),
                            ),
                          ],
                        ),
                        const Divider(color: Colors.white24, height: 24),
                        Text(a.clothing, style: const TextStyle(color: Colors.white, fontSize: 15)),
                        const SizedBox(height: 8),
                        Text(a.description, style: const TextStyle(color: Colors.white70, fontSize: 14)),
                      ],
                    ),
                  ),
                ),
                const Spacer(),
                ElevatedButton.icon(
                  style: ElevatedButton.styleFrom(
                    backgroundColor: Colors.amber,
                    foregroundColor: Colors.black,
                    padding: const EdgeInsets.symmetric(vertical: 14),
                  ),
                  onPressed: widget.onOpenSighting,
                  icon: const Icon(Icons.visibility),
                  label: Text(s.reportSighting, style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 16)),
                ),
                const SizedBox(height: 10),
                OutlinedButton(
                  style: OutlinedButton.styleFrom(
                    foregroundColor: Colors.white,
                    side: const BorderSide(color: Colors.white54),
                    padding: const EdgeInsets.symmetric(vertical: 14),
                  ),
                  onPressed: () {
                    setState(() => _sirenSilenced = true);
                    widget.onAcknowledge();
                  },
                  child: Text(s.ackButton),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
