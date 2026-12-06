#!/usr/bin/env bash
set -euo pipefail

mkdir -p infra/osrm-data infra/tiles-data

echo "Downloading Algeria OSM extract from Geofabrik..."
curl -L -o infra/osrm-data/algeria-latest.osm.pbf \
  https://download.geofabrik.de/africa/algeria-latest.osm.pbf

echo "Extracting & customizing OSRM driving/foot graph..."
docker run --rm -t -v "$(pwd)/infra/osrm-data:/data" ghcr.io/project-osrm/osrm-backend osrm-extract -p /opt/car.lua /data/algeria-latest.osm.pbf
docker run --rm -t -v "$(pwd)/infra/osrm-data:/data" ghcr.io/project-osrm/osrm-backend osrm-partition /data/algeria-latest.osrm
docker run --rm -t -v "$(pwd)/infra/osrm-data:/data" ghcr.io/project-osrm/osrm-backend osrm-customize /data/algeria-latest.osrm

echo "OSRM Algeria graph ready. Start self-hosted geo with: docker compose --profile selfhosted-geo up -d"
