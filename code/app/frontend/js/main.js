import DOMPurify from 'dompurify';
import { API, API_BASE, set503Callback } from './api.js';
import { checkSession, currentUser } from './auth.js';
import { importLibrary, setOptions } from '@googlemaps/js-api-loader';
import { loadTheme, toggleTheme, currentTheme } from './theme.js';
import { MapPin } from './ui/MapPin.js';
import { DataTile } from './ui/DataTile.js';
import { Stepper } from './ui/Stepper.js';
import { ScoreRing } from './ui/ScoreRing.js';
import { LookoutBox, normalizeLookoutIcon, deduplicateLookoutAlerts } from './ui/LookoutBox.js';
import { PilotNotesBox, renderPilotNotesHTML } from './ui/PilotNotesBox.js';

import { announce, displayLocationName, ensureRecommendationsArray, esc, renderReferences, isDayTrip, formatVoyageDateRange, getDebriefStopTitle, generateDebriefsHTML, calculateTimeVariance, isWithinTrackingWindow, classifyFacilityReportCats, formatFacilityLinkLabel, buildStaticMapTrackPathsParam, assignTrackColors, classifyAlertReportCat, parseReportFilterFromLocation, buildReportFilterSearch, applyReportFilterToDOM, groupColocatedStops, findNearbyJoinTargetStop, getDayStartCoords, getDayEndCoords, getDayStartName, getDayEndName, isSameStartAndEnd, isDayStartOnly, getDayStopovers, groupFacilitiesByStop } from './utils.js';
import { MARKER_ACCENTS, MARKER_ICONS, markerAccent, tokenColor, markerColor, accentDot, getIconForWeather, directionToDegrees, getWindScale, getWindArrowSVG } from './tokens.js';
import { hashString, smoothPolygon, chaikin, getCirclePolygon, nmBetween } from './geometry.js';
import { getRadarSweepClass } from './animations/RadarSweep.js';
import { getSearchRingClass } from './animations/SearchRing.js';
import { showNotification } from './notifications.js';
import { initAdminUI } from './admin.js';

const GOOGLE_MAPS_API_KEY = __GOOGLE_MAPS_API_KEY__;
setOptions({ key: GOOGLE_MAPS_API_KEY, version: 'weekly' });

// Pre-warm large library bundles so they're ready when first needed.
importLibrary('maps');

let ChartLib = null;
async function loadChart() {
    if (ChartLib) return ChartLib;
    ChartLib = (await import('chart.js/auto')).default;
    return ChartLib;
}
loadChart();

// ─── Shared State ────────────────────────────────────────────────────────────
let voyages = [];
let currentVoyage = null;
let currentStops = [];
let selectedDate = null;
let selectedDayEndpoint = 'start'; // 'start' | 'end'
// 'multiday' | 'daytrip' — which mode the New/Edit Voyage modal is currently in.
let voyageModalMode = 'multiday';
let map = null;
let mapInitPromise = null;
let currentMapTypeId = 'roadmap';
let voyagePreviewCircle = null;
let voyagePreviewMarker = null;
let voyagePreviewRadiusMarker = null;
let voyagePreviewRadiusLabel = null;
let markers = [];
let routePolyline = null;
let routePolylines = [];
let facilityMarkers = []; // each entry: { marker: AdvancedMarkerElement, type: string }
let facilityClusters = []; // per-stop: { position, clusterMarker, markers: [{marker,type}] }
let facilityClusterListener = null;
// At/above this zoom, individual facility markers are shown (filtered by type);
// below it, each stop's facilities collapse into a single cluster bubble.
const FACILITY_CLUSTER_ZOOM = 12;
const activeFacilityFilters = new Set(['anchorage', 'marina', 'mooring', 'bar', 'restaurant', 'fuel', 'cafe', 'store', 'pharmacy', 'services']);
let recommendationMarkers = []; // each entry: { marker: AdvancedMarkerElement, type: string }
const activeFilters = new Set(['start_end', 'marina', 'anchorage', 'mooring', 'hub', 'fuel']);
let voyageRecommendations = [];
let pilotCircle = null;
let pilotCenterMarker = null;
let pilotRadiusMarker = null;
let isPilotResearching = false;
let radarSweep = null;
let searchRing = null;
// Module-level handles for pilot SSE streams and poll so clearRecommendations() can tear them down.
let _pilotEventSource = null;
let _pilotProgressES = null;
let _pilotPoll = null;
// Module-level handles for other long-running research polls cleared on voyage exit.
let _fullResPoll = null;
let _fullResProgressES = null;
let _guidePoll = null;
let _guideProgressES = null;
let _stopPoll = null;
let _stopProgressES = null;
let pilotProgressSteps = [];
let researchAllProgressSteps = [];

function pushProgressStep(stepsArray, message, markAllDone = false) {
    if (!message || typeof message !== 'string') return;
    const trimmed = message.trim();
    if (!trimmed) return;
    stepsArray.forEach(s => {
        if (s.state === 'active') s.state = 'done';
    });
    const last = stepsArray[stepsArray.length - 1];
    if (!last || last.label !== trimmed) {
        stepsArray.push({ label: trimmed, state: markAllDone ? 'done' : 'active' });
    } else if (markAllDone) {
        last.state = 'done';
    }
    while (stepsArray.length > 6) {
        stepsArray.shift();
    }
}

function updateStepperInCard(cardEl, stepsArray) {
    if (!cardEl || !Array.isArray(stepsArray) || stepsArray.length === 0) return;
    const existing = cardEl.querySelector('.np-stepper');
    const nextStepper = Stepper({ steps: stepsArray });
    if (existing) {
        existing.replaceWith(nextStepper);
    } else {
        cardEl.appendChild(nextStepper);
    }
}

// GPX Tracks state
let currentTracks = [];
let trackPolylines = [];
let showPlannedTracks = true;
let showRecordedTracks = true;

// ─── Sweep Manager ────────────────────────────────────────────────────────────
const STOP_SWEEP_RADIUS_M = 9260; // 5 nautical miles
const stopSweepInstances = new Map(); // stopId → RadarSweep instance
let stopSweepQueue = [];
let _routeLineAnimInterval = null;

async function startStopSweepSequence(stops) {
    clearStopSweeps();
    stopSweepQueue = [...stops];
    markers.forEach(m => m.map = null);

    // Launch one continuous sweep per stop simultaneously
    const Cls = await getRadarSweepClass();
    for (const stop of stopSweepQueue) {
        const endPos = getDayEndCoords(stop); if (!endPos) continue; const inst = new Cls(map, endPos, STOP_SWEEP_RADIUS_M);
        stopSweepInstances.set(stop.id, inst);
    }

    // Animated outer ring around the full voyage search area
    if (map && currentVoyage && currentVoyage.latitude != null && currentVoyage.longitude != null) {
        if (searchRing) { searchRing.stop(); searchRing = null; }
        const radiusMeters = (currentVoyage.search_radius || 20) * 1852;
        const SearchRingClass = await getSearchRingClass();
        searchRing = new SearchRingClass(
            map,
            { lat: currentVoyage.latitude, lng: currentVoyage.longitude },
            radiusMeters
        );
    }

    // Marching-ants route line
    const activeRouteLines = routePolylines.length > 0 ? routePolylines : (routePolyline ? [routePolyline] : []);
    if (activeRouteLines.length > 0) {
        let iconOffset = 0;
        if (_routeLineAnimInterval) clearInterval(_routeLineAnimInterval);
        _routeLineAnimInterval = setInterval(() => {
            iconOffset = (iconOffset + 1) % 20;
            activeRouteLines.forEach(pl => {
                if (pl) {
                    pl.set('icons', [{
                        icon: { path: 'M 0,-1 0,1', strokeOpacity: 1, scale: 4 },
                        offset: iconOffset + 'px',
                        repeat: '20px'
                    }]);
                }
            });
        }, 50);
    }
}

function removeStopFromSweepQueue(stopId) {
    // Stop and remove just this stop's sweep synchronously — no async race
    const inst = stopSweepInstances.get(stopId);
    if (inst) { inst.stop(); stopSweepInstances.delete(stopId); }
    stopSweepQueue = stopSweepQueue.filter(s => s.id !== stopId);
    if (stopSweepQueue.length === 0) clearStopSweeps();
}

function clearStopSweeps() {
    stopSweepInstances.forEach(inst => inst.stop());
    stopSweepInstances.clear();
    stopSweepQueue = [];
    if (searchRing) { searchRing.stop(); searchRing = null; }
    if (_routeLineAnimInterval) {
        clearInterval(_routeLineAnimInterval);
        _routeLineAnimInterval = null;
        const activeRouteLines = routePolylines.length > 0 ? routePolylines : (routePolyline ? [routePolyline] : []);
        activeRouteLines.forEach(pl => {
            if (pl) {
                pl.set('icons', [{
                    icon: { path: 'M 0,-1 0,1', strokeOpacity: 1, scale: 4 },
                    offset: '0',
                    repeat: '20px'
                }]);
            }
        });
    }
    markers.forEach(m => m.map = map);
}

let isResearchAllRunning = false;
let activeInfoWindow = null;
let lastKnownItineraryFull = false;
let lastKnownResearchDone = false;
// Briefing cache keyed by stop_id — populated on demand, cleared on stop delete
const briefingCache = new Map();
let healthCheckInterval = null;
// Chart.js instance registry — keyed by canvas ID so we can destroy before re-render.
const chartInstances = new Map();

/** Convert degrees to cardinal compass direction. */
function degreesToCompass(deg) {
    if (deg === undefined || deg === null) return '';
    const directions = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
    const val = Math.floor((deg / 22.5) + 0.5);
    return directions[(val % 16)];
}

let editingVoyageId = null;
let currentMode = 'planner'; // 'planner' or 'discovery'
let discoveryRegions = [];

// Research Area Sync State
let syncTimeout;
const syncToBackend = (force = false) => {
    return new Promise((resolve, reject) => {
        clearTimeout(syncTimeout);
        const runSync = async () => {
            if (!pilotCircle) return resolve();
            const c = pilotCircle.getCenter();
            const rMeters = pilotCircle.getRadius();
            const rNm = Math.round(rMeters / 1852);
            
            try {
                // Update local state first for immediate UI responsiveness
                currentVoyage.latitude = c.lat();
                currentVoyage.longitude = c.lng();
                currentVoyage.search_radius = rNm;
                currentVoyage.search_radius_unit = currentVoyage.search_radius_unit || 'nm';
                
                const updated = await API.updateVoyage(currentVoyage.id, {
                    ...currentVoyage,
                    latitude: c.lat(),
                    longitude: c.lng(),
                    search_radius: rNm,
                    search_radius_unit: currentVoyage.search_radius_unit
                });
                currentVoyage = updated;
                console.log("NavalPlan: Voyage research area synced to DB:", rNm, "nm");
                resolve(updated);
            } catch (err) {
                console.error("NavalPlan: Failed to sync voyage research area:", err);
                reject(err);
            }
        };

        if (force) {
            runSync();
        } else {
            syncTimeout = setTimeout(runSync, 1000);
        }
    });
};

// ─── Pagination State ─────────────────────────────────────────────────────────
let currentVoyagePage = 1;
const VOYAGE_PAGE_LIMIT = 20;
let currentStopPage = 1;
const STOP_PAGE_LIMIT = 50;


// ─── App Init & Routing ───────────────────────────────────────────────────────

let last503Alert = 0;
document.addEventListener('DOMContentLoaded', () => {
  set503Callback((count) => {
    const now = Date.now();
    const warning = document.getElementById('health-warning');
    if (!warning) return;

    if (count >= 2) {
      last503Alert = now;
      warning.classList.add('warning');
      warning.innerHTML = `<span class="material-symbols-outlined">warning</span> AI Models are Busy — retrying...`;
      warning.classList.remove('hidden');

      // Automatically hide after 15 seconds of no more errors
      setTimeout(() => {
          if (Date.now() - last503Alert >= 15000) {
              warning.classList.add('hidden');
              warning.classList.remove('warning');
          }
      }, 15500);
    }
  });
  initApp();
});

function initApp() {
  console.log('NavalPlan: Initializing...');

  const path = window.location.pathname;

  // Shared/Public View Handler
  if (path.startsWith('/shared/')) {
      const parts = path.split('/').filter(p => p !== '');
      const token = parts[1];
      const sailing = parts[2] === 'sailing';
      if (token) {
          initSharedMode(token, sailing);
          return;
      }
  }

  // Print View Handler
  const printMatch = path.match(/^\/voyages\/(\d+)\/print(?:\/sailing)?$/);
  if (printMatch) {
      initPrintMode(parseInt(printMatch[1], 10));
      return;
  }

  checkSession();
  mapInitPromise = initMap();
  initUI();
  initAdminUI();
  initOnboarding();

  // Back button handling
  window.addEventListener('popstate', async (e) => {
      handleRoute(window.location.pathname, false);
  });

  // Load data and handle initial route
  loadVoyages().then(async () => {
      handleRoute(path, false);
  });

  startHealthCheck();
}

async function handleRoute(path, doPushState = true) {
    if (path === '/' || path === '/index.html' || path === '') {
        if (currentMode === 'discovery') {
            toggleDiscoveryMode(false, null, false);
        } else {
            showVoyageList(doPushState);
        }
        return;
    }

    const parts = path.split('/').filter(p => p !== '');

    if (parts[0] === 'discover') {
        const month = parseMonthSlug(parts[1]);
        const canonicalSlug = MONTH_SLUGS[month - 1];
        if (currentMode !== 'discovery') {
            toggleDiscoveryMode(true, month, false);
        } else {
            setDiscoveryMonth(month, false);
        }
        if (window.location.pathname !== `/discover/${canonicalSlug}`) {
            window.history.replaceState({ mode: 'discovery', month }, '', `/discover/${canonicalSlug}`);
        }
        return;
    }

    if (currentMode === 'discovery') {
        toggleDiscoveryMode(false, null, false);
    }

    // Expect: ['voyages', '{id}', ...]
    if (parts[0] === 'voyages' && parts[1]) {
        const id = parseInt(parts[1]);
        if (isNaN(id)) return;

        // Ensure voyage is selected
        if (!currentVoyage || currentVoyage.id !== id) {
            const v = voyages.find(v => v.id === id) || { id };
            await selectVoyage(v, doPushState);
        }

        // Handle sub-views
        if (parts[2] === 'guide') {
            const btn = document.getElementById('btn-view-guide');
            handleGuideClick(currentVoyage, btn, doPushState);
        } else if (parts[2] === 'report') {
            const sailing = parts[3] === 'sailing';
            const parsed = parseReportFilterFromLocation(window.location, sailing);
            handleShowReport(doPushState, sailing, parsed);
        } else if (parts[2] === 'stops' && parts[3]) {
            const stopId = parseInt(parts[3]);
            if (!isNaN(stopId)) {
                // Fetch briefing and show
                try {
                    const b = await API.getBriefing(stopId);
                    showBriefing(b, doPushState);
                } catch (e) {
                    console.error("Failed to load briefing for deep link", e);
                }
            }
        } else {
            // Just the voyage view, close any modals
            closeAllModals();
        }
    }
}

function closeAllModals() {
    document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden'));
    document.getElementById('modal-overlay').classList.add('hidden');
}

function startHealthCheck() {
    const warning = document.getElementById('health-warning');
    if (!warning) return;

    const check = async () => {
        const result = await API.checkHealth();
        if (result.ok) {
            warning.classList.add('hidden');
            warning.classList.remove('warning');
        } else {
            // Differentiate text
            let text = 'Backend Connection Lost';
            let isWarning = false;

            if (result.status === 503) {
                isWarning = true;
                if (result.message.includes('Agent')) {
                    text = 'AI Model Service Busy';
                } else {
                    text = 'Service Temporarily Unavailable';
                }
            } else if (result.status === 500) {
                 text = 'Internal Server Error';
            }
            
            if (isWarning) {
                warning.classList.add('warning');
            } else {
                warning.classList.remove('warning');
            }

            warning.innerHTML = `<span class="material-symbols-outlined">warning</span> ${text}`;
            warning.classList.remove('hidden');
        }
    };

    // Check every 10 seconds; clear any previous interval first
    if (healthCheckInterval) clearInterval(healthCheckInterval);
    healthCheckInterval = setInterval(check, 10000);
    // Initial check
    check();
}

/**
 * reverseGeocode — shared helper that converts a lat/lng to a human-readable
 * location name and plus-code precise location.
 * Returns { locationName, preciseLocation }.
 */
async function reverseGeocode(latLng) {
    const { lat, lng } = typeof latLng.lat === 'function'
        ? { lat: latLng.lat(), lng: latLng.lng() }
        : latLng;

    const { Geocoder } = await importLibrary("geocoding");
    const geocoder = new Geocoder();
    const response = await geocoder.geocode({ location: { lat, lng } });
    const results = response.results || [];
    if (results.length === 0) return { locationName: `${lat.toFixed(3)}, ${lng.toFixed(3)}`, preciseLocation: '' };

    const { spherical } = await importLibrary("geometry");
    const targetPos = { lat, lng };

    // Filter out distant or bogus reverse-geocode results (> 150 km from the requested lat/lng),
    // such as a Plus Code or POI on open water that resolves to a different country (e.g. Hanoi, Vietnam).
    const validResults = results.filter(res => {
        const loc = res?.geometry?.location;
        if (!loc) return false;
        const rLat = typeof loc.lat === 'function' ? loc.lat() : loc.lat;
        const rLng = typeof loc.lng === 'function' ? loc.lng() : loc.lng;
        if (typeof rLat !== 'number' || typeof rLng !== 'number') return false;
        const distMeters = spherical.computeDistanceBetween(targetPos, { lat: rLat, lng: rLng });
        return distMeters <= 150000;
    });

    const extractPlaceLabel = (res) => {
        if (!res || !Array.isArray(res.address_components)) return '';
        const getComp = (type) => res.address_components.find(c => c.types.includes(type))?.long_name;
        const locality = getComp('locality') || getComp('sublocality') || getComp('postal_town') || getComp('administrative_area_level_3');
        const natural = getComp('natural_feature') || getComp('archipelago') || getComp('colloquial_area');
        const county = getComp('administrative_area_level_2');
        const region = getComp('administrative_area_level_1');
        const country = getComp('country');
        const place = locality || natural || county;
        if (place && country) {
            return region && region !== place ? `${place}, ${region}, ${country}` : `${place}, ${country}`;
        }
        if (region && country) {
            return `${region}, ${country}`;
        }
        return '';
    };

    const pool = validResults.length > 0 ? validResults : [];
    const preferred = pool.find(res =>
        Array.isArray(res.types) && res.types.some(t => [
            'locality', 'sublocality', 'natural_feature', 'colloquial_area',
            'administrative_area_level_2', 'administrative_area_level_1'
        ].includes(t)) && extractPlaceLabel(res) !== ''
    ) || pool[0];

    let locationName = preferred ? extractPlaceLabel(preferred) : '';
    if (!locationName) {
        for (const res of pool) {
            locationName = extractPlaceLabel(res);
            if (locationName) break;
        }
    }

    // If open-water reverse geocoding returned no local place or a distant country mismatch,
    // sample 4 cardinal shore points (~12 km W/E/N/S) to find the surrounding state/bay/town.
    if (!locationName) {
        for (const bearing of [270, 90, 0, 180]) {
            try {
                const shorePt = spherical.computeOffset(targetPos, 12000, bearing);
                const shoreResp = await geocoder.geocode({ location: shorePt });
                const shoreHit = (shoreResp.results || []).find(r => extractPlaceLabel(r) !== '');
                if (shoreHit) {
                    locationName = extractPlaceLabel(shoreHit);
                    break;
                }
            } catch (_) {}
        }
    }

    if (!locationName) {
        locationName = `${lat.toFixed(3)}, ${lng.toFixed(3)}`;
    }

    let preciseLocation = '';
    for (const res of pool) {
        if (res.plus_code) {
            preciseLocation = res.plus_code.compound_code || res.plus_code.global_code || '';
            if (preciseLocation) break;
        }
    }

    return { locationName, preciseLocation };
}

async function handleCheckin() {
    if (!currentVoyage || !isWithinTrackingWindow(currentVoyage)) return;
    
    if (!navigator.geolocation) {
        showNotification('Error', 'Geolocation is not supported by your browser.');
        return;
    }

    const btn = document.getElementById('btn-checkin');
    const icon = btn.querySelector('.material-symbols-outlined');
    const originalIcon = icon.textContent;
    
    icon.textContent = 'hourglass_empty';
    btn.disabled = true;

    navigator.geolocation.getCurrentPosition(async (position) => {
        try {
            const lat = position.coords.latitude;
            const lng = position.coords.longitude;
            
            let locationName = "At Sea";
            
            try {
                const { Geocoder } = await importLibrary("geocoding");
                const geocoder = new Geocoder();
                const response = await geocoder.geocode({ location: { lat, lng } });
                
                if (response.results && response.results.length > 0) {
                    // Look for a result that isn't just a Plus Code or generic
                    // Prefer: locality, sublocality, natural_feature, point_of_interest
                    const preferred = response.results.find(r => 
                        r.types.includes('locality') || 
                        r.types.includes('sublocality') || 
                        r.types.includes('natural_feature') ||
                        r.types.includes('point_of_interest') ||
                        r.types.includes('neighborhood')
                    );
                    
                    if (preferred) {
                        locationName = preferred.formatted_address.split(',')[0];
                    } else {
                        // Check if the top result is very generic (like a country or postal code only)
                        const top = response.results[0];
                        const isGeneric = top.types.every(t => ['country', 'postal_code', 'administrative_area_level_1'].includes(t));
                        if (!isGeneric) {
                            locationName = top.formatted_address.split(',')[0];
                        }
                    }
                    
                    // If it's a plus code (has a + and is short), it's likely open water
                    if (locationName.includes('+') && locationName.length < 15) {
                        locationName = "At Sea";
                    }
                }
            } catch (geoErr) {
                console.warn("Reverse geocoding failed, defaulting to 'At Sea'", geoErr);
            }

            await API.postCheckin(currentVoyage.id, lat, lng, locationName);
            
            // Update local state and map
            currentVoyage.checkin_latitude = lat;
            currentVoyage.checkin_longitude = lng;
            currentVoyage.checkin_location = locationName;
            currentVoyage.checkin_at = new Date().toISOString();
            renderMapStops();
            
            // Update the static map screenshot for the report
            captureAndUploadMap(currentVoyage.id).catch(err => console.warn("Failed to update report map after check-in", err));

            showNotification('Success', `Checked in at ${locationName}!`);
        } catch (err) {
            console.error('Check-in failed', err);
            showNotification('Error', 'Check-in failed. Try again.');
        } finally {
            icon.textContent = originalIcon;
            btn.disabled = false;
        }
    }, (err) => {
        console.error('Geolocation error', err);
        showNotification('Error', `Location access denied or failed: ${err.message}`);
        icon.textContent = originalIcon;
        btn.disabled = false;
    }, {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 0
    });
}

function initUI() {
    loadTheme();
    initThemeToggle();
    initMapTypeToggle();
    initPilotAndFilterListeners();
    initDiscoveryListeners();
    initMobileMenuListeners();
    initVoyageModalListeners();
    initNavigationListeners();
    initModalCloseListeners();
    initTrackListeners();
}

function initMapTypeToggle() {
    const container = document.getElementById('auth-container');
    if (!container) return;
    container.addEventListener('click', (e) => {
        const btn = e.target.closest('#btn-map-type-toggle');
        if (!btn) return;
        currentMapTypeId = currentMapTypeId === 'hybrid' ? 'roadmap' : 'hybrid';
        const isSat = currentMapTypeId === 'hybrid';
        btn.classList.toggle('active', isSat);
        btn.setAttribute('aria-pressed', isSat ? 'true' : 'false');
        btn.title = isSat ? 'Switch to Map View' : 'Toggle Satellite View';
        const iconEl = btn.querySelector('.material-symbols-outlined');
        if (iconEl) iconEl.textContent = isSat ? 'map' : 'satellite_alt';
        if (map) {
            map.setMapTypeId(currentMapTypeId);
        }
    });
}

function getValidMapId(isDark) {
    const mmId = typeof __GOOGLE_MAPS_MAP_ID_MM__ !== 'undefined' ? __GOOGLE_MAPS_MAP_ID_MM__ : '';
    const defaultId = typeof __GOOGLE_MAPS_MAP_ID__ !== 'undefined' ? __GOOGLE_MAPS_MAP_ID__ : '';
    const isPlaceholder = (id) => !id || id === 'midnight_mariner_id' || id === 'your_map_id' || id === 'placeholder';
    if (isDark && !isPlaceholder(mmId)) {
        return mmId;
    }
    if (!isPlaceholder(defaultId)) {
        return defaultId;
    }
    return 'DEMO_MAP_ID';
}

async function applyMapTheme() {
    if (!map) return;
    const center = map.getCenter();
    const zoom = map.getZoom();
    await initMap();
    if (map && center) map.setCenter(center);
    if (map && zoom != null) map.setZoom(zoom);
    if (currentVoyage) {
        await renderMapStops();
        await renderTrackPolylines();
    }
    if (recommendationMarkers && recommendationMarkers.length > 0) {
        recommendationMarkers.forEach(({ marker, type }) => {
            marker.map = activeFilters.has(type) ? map : null;
        });
    }
}

function initThemeToggle() {
    // btn-theme-toggle is injected by auth.js after session check,
    // so listen on the container with event delegation.
    const container = document.getElementById('auth-container');
    if (!container) return;
    container.addEventListener('click', (e) => {
        if (e.target.closest('#btn-theme-toggle')) {
            const next = toggleTheme();
            // Update button state without reload for fast feedback
            const btn = document.getElementById('btn-theme-toggle');
            if (btn) {
                btn.innerHTML = `<span class="material-symbols-outlined">${next === 'dark' ? 'light_mode' : 'dark_mode'}</span>`;
                btn.setAttribute('aria-pressed', next === 'dark' ? 'true' : 'false');
            }
            applyMapTheme();
        }
    });
}

function initPilotAndFilterListeners() {
    const btnSetDates = document.getElementById('btn-set-dates');
    if (btnSetDates) {
        btnSetDates.addEventListener('click', () => { if (currentVoyage) openEditModal(currentVoyage); });
    }

    const btnPilotSuggestions = document.getElementById('btn-pilot-suggestions');
    if (btnPilotSuggestions) {
        btnPilotSuggestions.addEventListener('click', () => handlePilotSuggestionsClick());
    }

    // Pilot recommendation filter buttons
    document.querySelectorAll('.pilot-filter-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const type = btn.dataset.type;
            if (activeFilters.has(type)) {
                activeFilters.delete(type);
                btn.classList.remove('active');
            } else {
                activeFilters.add(type);
                btn.classList.add('active');
            }
            recommendationMarkers.forEach(({ marker, type: markerType }) => {
                marker.map = activeFilters.has(markerType) ? map : null;
            });
        });
    });

    // Facility filter buttons
    document.querySelectorAll('.facility-filter-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const type = btn.dataset.type;
            if (activeFacilityFilters.has(type)) {
                activeFacilityFilters.delete(type);
                btn.classList.remove('active');
            } else {
                activeFacilityFilters.add(type);
                btn.classList.add('active');
            }
            applyFacilityClustering();
        });
    });

    // Empty Voyage Prompt
    const modalOverlay = document.getElementById('modal-overlay');
    const btnEmptyPilot = document.getElementById('btn-empty-pilot');
    const btnEmptyManual = document.getElementById('btn-empty-manual');
    const modalEmptyVoyage = document.getElementById('modal-empty-voyage');

    if (btnEmptyPilot) {
        btnEmptyPilot.addEventListener('click', () => {
            modalEmptyVoyage.classList.add('hidden');
            modalOverlay.classList.add('hidden');
            handlePilotSuggestionsClick();
        });
    }

    if (btnEmptyManual) {
        btnEmptyManual.addEventListener('click', () => {
            modalEmptyVoyage.classList.add('hidden');
            modalOverlay.classList.add('hidden');
            if (currentVoyage) {
                const start = new Date(currentVoyage.start_date).toISOString().split('T')[0];
                selectDate(start);
            }
        });
    }
}

const MONTH_SLUGS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const FULL_MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

function parseMonthSlug(slug) {
    if (!slug) return new Date().getMonth() + 1;
    const lower = String(slug).toLowerCase().trim();
    if (/^\d+$/.test(lower)) {
        const num = parseInt(lower, 10);
        if (num >= 1 && num <= 12) return num;
    }
    const abbrIndex = MONTH_SLUGS.indexOf(lower);
    if (abbrIndex !== -1) return abbrIndex + 1;
    const fullNameIndex = FULL_MONTH_NAMES.indexOf(lower);
    if (fullNameIndex !== -1) return fullNameIndex + 1;
    return new Date().getMonth() + 1;
}

// Track selected discovery month (1-based)
let currentDiscoveryMonth = new Date().getMonth() + 1;

function initDiscoveryListeners() {
    const btnDiscover = document.getElementById('btn-discover');
    const btnCloseDiscovery = document.getElementById('btn-close-discovery');

    if (btnDiscover) btnDiscover.addEventListener('click', () => toggleDiscoveryMode(true));
    if (btnCloseDiscovery) btnCloseDiscovery.addEventListener('click', () => toggleDiscoveryMode(false));

    window.addEventListener('discovery:updated', () => {
        if (currentMode === 'discovery') {
            loadDiscoveryRegions(currentDiscoveryMonth);
        }
    });

    const btnCloseDiscoveryIntro = document.getElementById('btn-close-discovery-intro');
    if (btnCloseDiscoveryIntro) {
        btnCloseDiscoveryIntro.addEventListener('click', () => {
            document.getElementById('modal-discovery-intro').classList.add('hidden');
            document.getElementById('modal-overlay').classList.add('hidden');
        });
    }

    // Build 12-square month picker
    const squaresContainer = document.getElementById('month-squares');
    if (squaresContainer) {
        const MONTH_ABBR = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        MONTH_ABBR.forEach((abbr, i) => {
            const num = i + 1;
            const sq = document.createElement('button');
            sq.type = 'button';
            sq.className = 'np-month-sq';
            sq.dataset.month = num;
            sq.setAttribute('aria-label', abbr);
            sq.setAttribute('aria-pressed', String(num === currentDiscoveryMonth));
            sq.textContent = abbr;
            if (num === currentDiscoveryMonth) sq.classList.add('active');
            sq.addEventListener('click', () => {
                setDiscoveryMonth(num, true);
            });
            squaresContainer.appendChild(sq);
        });
    }
}

function initMobileMenuListeners() {
    const appContainer = document.getElementById('app');
    const btnMobileMenu = document.getElementById('btn-mobile-menu');
    const btnCloseSidebar = document.getElementById('btn-close-sidebar');

    if (btnMobileMenu) btnMobileMenu.addEventListener('click', () => appContainer.classList.add('menu-open'));
    if (btnCloseSidebar) btnCloseSidebar.addEventListener('click', () => appContainer.classList.remove('menu-open'));

    // Bottom tab bar
    const tabBar = document.getElementById('mobile-tab-bar');
    if (!tabBar) return;

    function setActiveTab(name) {
        tabBar.querySelectorAll('.np-tab').forEach(t => {
            const isActive = t.dataset.tab === name;
            t.setAttribute('aria-pressed', String(isActive));
            t.classList.toggle('active', isActive);
        });
    }

    document.getElementById('tab-map')?.addEventListener('click', () => {
        appContainer.classList.remove('menu-open');
        setActiveTab('map');
        document.getElementById('auth-container')?.classList.remove('mobile-hidden');
    });

    document.getElementById('tab-plan')?.addEventListener('click', () => {
        appContainer.classList.add('menu-open');
        setActiveTab('list');
        document.getElementById('auth-container')?.classList.add('mobile-hidden');
    });

    document.getElementById('tab-guide')?.addEventListener('click', () => {
        appContainer.classList.remove('menu-open');
        setActiveTab('guide');
        if (currentVoyage) {
            const btn = document.getElementById('btn-view-guide');
            handleGuideClick(currentVoyage, btn || document.getElementById('tab-guide'));
        }
    });

    document.getElementById('tab-profile')?.addEventListener('click', () => {
        appContainer.classList.remove('menu-open');
        setActiveTab('profile');
        // Show auth container info — toggle a small popover
        const authContainer = document.getElementById('auth-container');
        if (authContainer) authContainer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });

    // Sync active tab when sidebar opens/closes via other means
    const observer = new MutationObserver(() => {
        const isOpen = appContainer.classList.contains('menu-open');
        const authContainer = document.getElementById('auth-container');
        if (isOpen) {
            setActiveTab('list');
            authContainer?.classList.add('mobile-hidden');
        } else {
            // Only reset if no modal is open
            const anyModal = document.querySelector('.modal:not(.hidden)');
            if (!anyModal) {
                setActiveTab('map');
                authContainer?.classList.remove('mobile-hidden');
            }
        }
    });
    observer.observe(appContainer, { attributes: true, attributeFilter: ['class'] });
}

/**
 * Switches the New/Edit Voyage modal between "Multi-Day Voyage" and
 * "Day Trip" mode: toggles the tab buttons, collapses the End Date field
 * down to a single "Trip Date" field, and keeps the (still-present but
 * hidden) end-date input in sync with the start date so the existing
 * start_date/end_date payload shape needs no change.
 */
function applyVoyageModalMode(mode) {
    voyageModalMode = mode;
    const isDayTripMode = mode === 'daytrip';

    const btnMulti = document.getElementById('btn-mode-multiday');
    const btnDay = document.getElementById('btn-mode-daytrip');
    const startLabel = document.getElementById('voyage-start-label');
    const endGroup = document.getElementById('voyage-end-date-group');
    const dateFields = document.getElementById('voyage-date-fields');
    const pill = document.getElementById('modal-voyage-pill');
    const inputStart = document.getElementById('voyage-start');
    const inputEnd = document.getElementById('voyage-end');

    if (btnMulti) {
        btnMulti.classList.toggle('active', !isDayTripMode);
        btnMulti.setAttribute('aria-selected', String(!isDayTripMode));
    }
    if (btnDay) {
        btnDay.classList.toggle('active', isDayTripMode);
        btnDay.setAttribute('aria-selected', String(isDayTripMode));
    }

    if (isDayTripMode) {
        if (startLabel) startLabel.textContent = 'Trip Date';
        if (endGroup) endGroup.classList.add('hidden');
        // A day trip needs its date up front — skip the "Discovery First" hide.
        if (dateFields) dateFields.classList.remove('hidden');
        if (inputStart && inputEnd && inputStart.value) inputEnd.value = inputStart.value;
        if (pill) pill.textContent = 'DAY TRIP';
    } else {
        if (startLabel) startLabel.textContent = 'Start Date (Optional)';
        if (endGroup) endGroup.classList.remove('hidden');
        if (pill) pill.textContent = editingVoyageId ? 'EDIT VOYAGE' : 'NEW VOYAGE';
    }
}

function clearVoyageModalMapPreview() {
    if (voyagePreviewCircle) {
        voyagePreviewCircle.setMap(null);
        voyagePreviewCircle = null;
    }
    if (voyagePreviewMarker) {
        voyagePreviewMarker.map = null;
        voyagePreviewMarker = null;
    }
    if (voyagePreviewRadiusMarker) {
        voyagePreviewRadiusMarker.map = null;
        voyagePreviewRadiusMarker = null;
    }
    voyagePreviewRadiusLabel = null;
    if (pilotCircle && currentVoyage) {
        pilotCircle.setMap(map);
        if (pilotCenterMarker) pilotCenterMarker.map = map;
        if (pilotRadiusMarker) pilotRadiusMarker.map = map;
    }
}

async function setVoyageModalTargetCoords(lat, lng, { pan = false, geocode = true } = {}) {
    const inputLat = document.getElementById('voyage-lat');
    const inputLng = document.getElementById('voyage-lng');
    const displayCoords = document.getElementById('voyage-coords-display');
    if (inputLat) inputLat.value = lat;
    if (inputLng) inputLng.value = lng;
    if (displayCoords) displayCoords.textContent = `Lat: ${lat.toFixed(4)}, Lng: ${lng.toFixed(4)}`;
    if (pan && map) {
        map.panTo({ lat, lng });
    }
    await updateVoyageModalMapPreview();
    if (geocode) {
        try {
            const { locationName, preciseLocation } = await reverseGeocode({ lat, lng });
            // Guard against out-of-order async geocode responses if coordinates changed while awaiting
            if (inputLat && Math.abs(parseFloat(inputLat.value) - lat) > 1e-4) return;
            const locInput = document.getElementById('voyage-location-name');
            const preciseInput = document.getElementById('voyage-precise-location');
            if (locInput) locInput.value = locationName;
            if (preciseInput) preciseInput.value = preciseLocation;
        } catch (e) {
            console.warn('Failed to geocode target coordinates', e);
        }
    }
}

async function updateVoyageModalMapPreview() {
    const modalNewVoyage = document.getElementById('modal-new-voyage');
    if (!map || !modalNewVoyage || modalNewVoyage.classList.contains('hidden')) {
        clearVoyageModalMapPreview();
        return;
    }

    // Hide underlying voyage pilotCircle while modal preview is active so they don't stack
    if (pilotCircle) pilotCircle.setMap(null);
    if (pilotCenterMarker) pilotCenterMarker.map = null;
    if (pilotRadiusMarker) pilotRadiusMarker.map = null;

    const inputLat = document.getElementById('voyage-lat');
    const inputLng = document.getElementById('voyage-lng');
    const inputRadius = document.getElementById('voyage-radius');
    const radiusDisplay = document.getElementById('voyage-radius-display');

    let lat = parseFloat(inputLat?.value);
    let lng = parseFloat(inputLng?.value);
    if (Number.isNaN(lat) || Number.isNaN(lng)) {
        const center = map.getCenter();
        if (!center) return;
        lat = center.lat();
        lng = center.lng();
    }

    const radiusNm = Math.max(1, Math.min(150, Math.round(parseFloat(inputRadius?.value) || 20)));
    const radiusMeters = radiusNm * 1852;
    const position = { lat, lng };
    const skyColor = tokenColor('sky') || '#1A5BCE';

    const { Circle } = await importLibrary('maps');
    const { AdvancedMarkerElement } = await importLibrary('marker');
    const { spherical } = await importLibrary('geometry');

    if (!voyagePreviewCircle) {
        voyagePreviewCircle = new Circle({
            map,
            center: position,
            radius: radiusMeters,
            strokeColor: skyColor,
            strokeOpacity: 0.6,
            strokeWeight: 2.5,
            fillColor: skyColor,
            fillOpacity: 0.06,
            clickable: false,
            zIndex: 5
        });
    } else {
        voyagePreviewCircle.setMap(map);
        voyagePreviewCircle.setCenter(position);
        voyagePreviewCircle.setRadius(radiusMeters);
    }

    const handlePos = spherical.computeOffset(position, radiusMeters, 90);

    if (!voyagePreviewMarker) {
        const centerContainer = document.createElement('div');
        centerContainer.className = 'pilot-center-container';

        const centerDot = document.createElement('div');
        centerDot.style.cssText = 'width:18px;height:18px;border-radius:50%;background:var(--sky);border:2.5px solid var(--surface);box-shadow:0 1px 4px rgba(0,0,0,.35);cursor:move';

        voyagePreviewRadiusLabel = document.createElement('span');
        voyagePreviewRadiusLabel.className = 'pilot-radius-label';
        voyagePreviewRadiusLabel.textContent = `${radiusNm} nm`;

        centerContainer.appendChild(centerDot);
        centerContainer.appendChild(voyagePreviewRadiusLabel);

        voyagePreviewMarker = new AdvancedMarkerElement({
            map,
            position,
            content: centerContainer,
            title: 'Drag to move search area',
            gmpDraggable: true,
            zIndex: 100
        });

        voyagePreviewMarker.addListener('gmp-drag', (e) => {
            const newCenter = e?.latLng || voyagePreviewMarker.position;
            if (!newCenter || !voyagePreviewCircle) return;
            voyagePreviewCircle.setCenter(newCenter);
            const currentRadius = voyagePreviewCircle.getRadius();
            if (voyagePreviewRadiusMarker) {
                voyagePreviewRadiusMarker.position = spherical.computeOffset(newCenter, currentRadius, 90);
            }
            const displayCoords = document.getElementById('voyage-coords-display');
            if (displayCoords) {
                const cLat = typeof newCenter.lat === 'function' ? newCenter.lat() : newCenter.lat;
                const cLng = typeof newCenter.lng === 'function' ? newCenter.lng() : newCenter.lng;
                displayCoords.textContent = `Lat: ${cLat.toFixed(4)}, Lng: ${cLng.toFixed(4)}`;
            }
        });

        const onCenterDragEnd = async (e) => {
            const pos = e?.latLng || voyagePreviewMarker.position;
            if (!pos) return;
            const dLat = typeof pos.lat === 'function' ? pos.lat() : pos.lat;
            const dLng = typeof pos.lng === 'function' ? pos.lng() : pos.lng;
            await setVoyageModalTargetCoords(dLat, dLng, { pan: false, geocode: true });
        };
        voyagePreviewMarker.addListener('dragend', onCenterDragEnd);
        voyagePreviewMarker.addListener('gmp-dragend', onCenterDragEnd);
    } else {
        voyagePreviewMarker.map = map;
        voyagePreviewMarker.position = position;
        if (voyagePreviewRadiusLabel) {
            voyagePreviewRadiusLabel.textContent = `${radiusNm} nm`;
        }
    }

    if (!voyagePreviewRadiusMarker) {
        const handleDot = document.createElement('div');
        handleDot.style.cssText = 'width:14px;height:14px;border-radius:50%;background:var(--surface);border:2.5px solid var(--sky);box-shadow:0 1px 4px rgba(0,0,0,.3);cursor:ew-resize';

        voyagePreviewRadiusMarker = new AdvancedMarkerElement({
            map,
            position: handlePos,
            content: handleDot,
            title: 'Drag to resize search radius',
            gmpDraggable: true,
            zIndex: 101
        });

        voyagePreviewRadiusMarker.addListener('drag', (e) => {
            if (!e.latLng || !voyagePreviewCircle) return;
            const currentCenter = voyagePreviewCircle.getCenter();
            const newRadiusMeters = spherical.computeDistanceBetween(currentCenter, e.latLng);
            const clampedNm = Math.max(1, Math.min(150, Math.round(newRadiusMeters / 1852)));
            const clampedMeters = clampedNm * 1852;
            voyagePreviewCircle.setRadius(clampedMeters);
            if (voyagePreviewRadiusLabel) {
                voyagePreviewRadiusLabel.textContent = `${clampedNm} nm`;
            }
            const rInput = document.getElementById('voyage-radius');
            const rDisplay = document.getElementById('voyage-radius-display');
            if (rInput) rInput.value = clampedNm;
            if (rDisplay) rDisplay.textContent = clampedNm;
            if (!inputLat?.value || !inputLng?.value) {
                if (inputLat) inputLat.value = currentCenter.lat();
                if (inputLng) inputLng.value = currentCenter.lng();
                const displayCoords = document.getElementById('voyage-coords-display');
                if (displayCoords) {
                    displayCoords.textContent = `Lat: ${currentCenter.lat().toFixed(4)}, Lng: ${currentCenter.lng().toFixed(4)}`;
                }
            }
        });

        voyagePreviewRadiusMarker.addListener('dragend', () => {
            if (!voyagePreviewCircle) return;
            const currentCenter = voyagePreviewCircle.getCenter();
            const currentRadius = voyagePreviewCircle.getRadius();
            voyagePreviewRadiusMarker.position = spherical.computeOffset(currentCenter, currentRadius, 90);
        });
    } else {
        voyagePreviewRadiusMarker.map = map;
        voyagePreviewRadiusMarker.position = handlePos;
    }
}

function initVoyageModalListeners() {
    const btnNewVoyage = document.getElementById('btn-new-voyage');
    const btnModeMultiday = document.getElementById('btn-mode-multiday');
    const btnModeDaytrip = document.getElementById('btn-mode-daytrip');
    const modalOverlay = document.getElementById('modal-overlay');
    const modalNewVoyage = document.getElementById('modal-new-voyage');
    const modalHeader = document.getElementById('modal-new-voyage-header');
    const btnCancelVoyage = document.getElementById('btn-cancel-voyage');
    const formNewVoyage = document.getElementById('form-new-voyage');
    const btnUseMapCenter = document.getElementById('btn-use-map-center');
    const displayCoords = document.getElementById('voyage-coords-display');
    const inputLat = document.getElementById('voyage-lat');
    const inputLng = document.getElementById('voyage-lng');
    const inputRadius = document.getElementById('voyage-radius');
    const radiusDisplay = document.getElementById('voyage-radius-display');
    const locInput = document.getElementById('voyage-location-name');
    const modalTitle = modalNewVoyage.querySelector('h2');
    const submitBtn = formNewVoyage.querySelector('button[type="submit"]');

    // Make floating modal draggable via its header
    if (modalHeader && modalNewVoyage) {
        let isDragging = false;
        let dragOffsetX = 0;
        let dragOffsetY = 0;

        modalHeader.addEventListener('pointerdown', (e) => {
            if (e.target.closest('button')) return;
            isDragging = true;
            const rect = modalNewVoyage.getBoundingClientRect();
            dragOffsetX = e.clientX - rect.left;
            dragOffsetY = e.clientY - rect.top;
            modalNewVoyage.style.left = `${rect.left}px`;
            modalNewVoyage.style.top = `${rect.top}px`;
            modalNewVoyage.style.right = 'auto';
            modalNewVoyage.style.transform = 'none';
            modalHeader.setPointerCapture(e.pointerId);
        });

        modalHeader.addEventListener('pointermove', (e) => {
            if (!isDragging) return;
            const maxX = Math.max(0, window.innerWidth - modalNewVoyage.offsetWidth);
            const maxY = Math.max(0, window.innerHeight - modalNewVoyage.offsetHeight);
            const nextLeft = Math.min(maxX, Math.max(0, e.clientX - dragOffsetX));
            const nextTop = Math.min(maxY, Math.max(0, e.clientY - dragOffsetY));
            modalNewVoyage.style.left = `${nextLeft}px`;
            modalNewVoyage.style.top = `${nextTop}px`;
        });

        const endDrag = (e) => {
            if (!isDragging) return;
            isDragging = false;
            try { modalHeader.releasePointerCapture(e.pointerId); } catch (_) {}
        };
        modalHeader.addEventListener('pointerup', endDrag);
        modalHeader.addEventListener('pointercancel', endDrag);
    }

    inputRadius.addEventListener('input', () => {
        radiusDisplay.textContent = inputRadius.value;
        updateVoyageModalMapPreview();
    });

    let locationDirty = false;
    let locationGeocodeTimer = null;
    const geocodeLocationInput = async () => {
        if (!locInput) return;
        const address = locInput.value.trim();
        if (!address) return;
        try {
            const { Geocoder } = await importLibrary('geocoding');
            const geocoder = new Geocoder();
            const res = await geocoder.geocode({ address });
            if (res.results && res.results.length > 0) {
                const loc = res.results[0].geometry.location;
                locationDirty = false;
                await setVoyageModalTargetCoords(loc.lat(), loc.lng(), { pan: true, geocode: false });
            }
        } catch (err) {
            console.warn('Failed to geocode location input', err);
        }
    };

    if (locInput) {
        locInput.addEventListener('input', () => {
            locationDirty = true;
            if (locationGeocodeTimer) clearTimeout(locationGeocodeTimer);
            locationGeocodeTimer = setTimeout(() => {
                if (locationDirty) geocodeLocationInput();
            }, 500);
        });
        locInput.addEventListener('change', async () => {
            if (locationGeocodeTimer) {
                clearTimeout(locationGeocodeTimer);
                locationGeocodeTimer = null;
            }
            if (locationDirty || !inputLat.value || !inputLng.value) {
                await geocodeLocationInput();
            }
        });
    }

    // Open Modal (Create Mode)
    btnNewVoyage.addEventListener('click', () => {
        editingVoyageId = null;
        modalTitle.textContent = 'Plan a New Voyage';
        submitBtn.textContent = 'Create Voyage';
        modalNewVoyage.classList.remove('hidden');
        document.getElementById('voyage-start').value = '';
        document.getElementById('voyage-end').value = '';
        document.getElementById('voyage-title').value = '';
        document.getElementById('voyage-location-name').value = '';
        document.getElementById('voyage-radius').value = 60;
        document.getElementById('voyage-radius-display').textContent = 60;
        displayCoords.textContent = '';
        inputLat.value = '';
        inputLng.value = '';
        // Default to Multi-Day mode with date fields hidden (Discovery First).
        applyVoyageModalMode('multiday');
        document.getElementById('voyage-date-fields').classList.add('hidden');
        updateVoyageModalMapPreview();
    });

    if (btnModeMultiday) {
        btnModeMultiday.addEventListener('click', () => applyVoyageModalMode('multiday'));
    }
    if (btnModeDaytrip) {
        btnModeDaytrip.addEventListener('click', () => applyVoyageModalMode('daytrip'));
    }

    const closeModal = () => {
        modalOverlay.classList.add('hidden');
        modalNewVoyage.classList.add('hidden');
        clearVoyageModalMapPreview();
        formNewVoyage.reset();
        displayCoords.textContent = '';
        inputLat.value = '';
        inputLng.value = '';
        document.getElementById('voyage-precise-location').value = '';
        editingVoyageId = null;
    };

    btnCancelVoyage.addEventListener('click', closeModal);
    modalOverlay.addEventListener('click', closeModal);

    // Auto-set End Date (Multi-Day mode) / keep End Date synced (Day Trip mode)
    const inputStart = document.getElementById('voyage-start');
    const inputEnd = document.getElementById('voyage-end');
    inputStart.addEventListener('change', () => {
        if (!inputStart.value) return;
        if (voyageModalMode === 'daytrip') {
            inputEnd.value = inputStart.value;
        } else if (!inputEnd.value) {
            const d = new Date(inputStart.value);
            d.setUTCDate(d.getUTCDate() + 1);
            inputEnd.value = d.toISOString().split('T')[0];
        }
    });

    // Use Map Center
    if (btnUseMapCenter) {
        btnUseMapCenter.addEventListener('click', async () => {
            if (!map) return;
            const center = map.getCenter();
            const lat = center.lat();
            const lng = center.lng();
            const zoom = map.getZoom();

            // At zoom 10, ~20nm is good coverage. Higher zoom = smaller radius.
            let radius = Math.round(20 * Math.pow(2, 10 - zoom));
            radius = Math.max(1, Math.min(150, radius));
            const inputRadius = document.getElementById('voyage-radius');
            if (inputRadius) {
                inputRadius.value = radius;
                document.getElementById('voyage-radius-display').textContent = radius;
            }

            await setVoyageModalTargetCoords(lat, lng, { pan: false, geocode: true });
        });
    }

    // Form Submit
    formNewVoyage.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (locationGeocodeTimer) {
            clearTimeout(locationGeocodeTimer);
            locationGeocodeTimer = null;
        }
        if (locationDirty || (!inputLat.value && locInput && locInput.value.trim())) {
            await geocodeLocationInput();
        }
        if (!inputLat.value || !inputLng.value) {
            const fallbackCenter = voyagePreviewCircle?.getCenter() || (map ? map.getCenter() : null);
            const cLat = fallbackCenter ? (typeof fallbackCenter.lat === 'function' ? fallbackCenter.lat() : fallbackCenter.lat) : null;
            const cLng = fallbackCenter ? (typeof fallbackCenter.lng === 'function' ? fallbackCenter.lng() : fallbackCenter.lng) : null;
            const isDefaultSahara = Number.isFinite(cLat) && Number.isFinite(cLng) && Math.abs(cLat - 20) < 1e-4 && Math.abs(cLng - 0) < 1e-4;
            const titleVal = document.getElementById('voyage-title')?.value?.trim();

            if (isDefaultSahara && titleVal && (!locInput || !locInput.value.trim())) {
                try {
                    const { Geocoder } = await importLibrary('geocoding');
                    const geocoder = new Geocoder();
                    const res = await geocoder.geocode({ address: titleVal });
                    if (res.results && res.results.length > 0) {
                        const loc = res.results[0].geometry.location;
                        inputLat.value = loc.lat();
                        inputLng.value = loc.lng();
                        if (locInput) locInput.value = titleVal;
                    }
                } catch (_) {}
            }

            if ((!inputLat.value || !inputLng.value) && Number.isFinite(cLat) && Number.isFinite(cLng)) {
                inputLat.value = cLat;
                inputLng.value = cLng;
                if (locInput && !locInput.value.trim()) {
                    try {
                        const { locationName, preciseLocation } = await reverseGeocode({ lat: cLat, lng: cLng });
                        if (locationName) locInput.value = locationName;
                        const preciseInput = document.getElementById('voyage-precise-location');
                        if (preciseInput && preciseLocation) preciseInput.value = preciseLocation;
                    } catch (_) {}
                }
            }
        }
        const formData = new FormData(formNewVoyage);
        const start = formData.get('start_date');
        // In Day Trip mode the End Date field is hidden — always force it to
        // match the trip date, regardless of what's left in the input.
        const end = voyageModalMode === 'daytrip' ? start : formData.get('end_date');
        const parsedLat = parseFloat(formData.get('latitude'));
        const parsedLng = parseFloat(formData.get('longitude'));
        const voyageData = {
            title: formData.get('title'),
            start_date: start ? start + 'T00:00:00Z' : null,
            end_date: end ? end + 'T00:00:00Z' : null,
            location_name: formData.get('location_name'),
            precise_location: formData.get('precise_location'),
            latitude: Number.isFinite(parsedLat) ? parsedLat : null,
            longitude: Number.isFinite(parsedLng) ? parsedLng : null,
            search_radius: parseInt(formData.get('search_radius')) || 20,
            search_radius_unit: 'nm'
        };
        try {
            let savedVoyage;
            if (editingVoyageId) {
                savedVoyage = await API.updateVoyage(editingVoyageId, voyageData);
            } else {
                savedVoyage = await API.createVoyage(voyageData);
            }
            closeModal();
            await loadVoyages();
            const freshVoyage = voyages.find(v => v.id === savedVoyage.id);
            await selectVoyage(freshVoyage || savedVoyage);
        } catch (err) {
            console.error(err);
            showNotification('Error', 'Failed to save voyage. Check console.');
        }
    });
}

function initNavigationListeners() {
    const btnBack = document.getElementById('btn-back-voyages');
    const btnExport = document.getElementById('btn-export-voyage');
    const btnEditVoyage = document.getElementById('btn-edit-voyage');

    if (btnBack) btnBack.addEventListener('click', showVoyageList);
    if (btnExport) btnExport.addEventListener('click', handleShowReport);

    if (btnEditVoyage) {
        btnEditVoyage.addEventListener('click', () => { if (currentVoyage) openEditModal(currentVoyage); });
    }

    const btnCheckin = document.getElementById('btn-checkin');
    if (btnCheckin) {
        btnCheckin.addEventListener('click', handleCheckin);
    }

    const btnViewGuide = document.getElementById('btn-view-guide');
    if (btnViewGuide) {
        btnViewGuide.addEventListener('click', () => { if (currentVoyage) handleGuideClick(currentVoyage, btnViewGuide); });
    }

    const btnResearchAll = document.getElementById('btn-research-all');
    if (btnResearchAll) btnResearchAll.addEventListener('click', () => handleResearchAll(true));

    const btnVoyageTracks = document.getElementById('btn-voyage-tracks');
    if (btnVoyageTracks) {
        btnVoyageTracks.addEventListener('click', openTracksModal);
    }
}

function initModalCloseListeners() {
    const modalOverlay = document.getElementById('modal-overlay');

    // Report modal
    const modalReport = document.getElementById('modal-report');
    const btnCloseReport = document.getElementById('btn-close-report');
    const btnCopyReport = document.getElementById('btn-copy-report');
    const closeReport = () => {
        if (modalReport) modalReport.classList.add('hidden');
        if (document.getElementById('modal-new-voyage')?.classList.contains('hidden')) {
            if (modalOverlay) modalOverlay.classList.add('hidden');
        }
        if (currentVoyage && window.location.pathname.includes('/report')) {
            window.history.pushState({}, '', `/voyages/${currentVoyage.id}`);
        }
    };
    const btnPrintVoyage = document.getElementById('btn-print-report') || document.getElementById('btn-print-voyage');
    if (btnCloseReport) btnCloseReport.onclick = closeReport;
    if (btnCopyReport) btnCopyReport.onclick = handleCopyReport;
    if (btnPrintVoyage) btnPrintVoyage.addEventListener('click', () => {
        if (currentVoyage) {
            const reportEl = document.getElementById('modal-report');
            const tab = reportEl?.getAttribute('data-report-tab') || 'all';
            const day = reportEl?.getAttribute('data-report-day') || 'all';
            const qs = buildReportFilterSearch(tab, day);
            window.open(`/voyages/${currentVoyage.id}/print${qs}`, '_blank');
        }
    });

    // Keyboard navigation for Full-Screen Report (Escape to close, ArrowLeft/ArrowRight to step days)
    document.addEventListener('keydown', (e) => {
        const reportEl = document.getElementById('modal-report');
        if (!reportEl || reportEl.classList.contains('hidden')) return;
        const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
        if (e.key === 'Escape') {
            closeReport();
            return;
        }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            const curDay = reportEl.getAttribute('data-report-day') || 'all';
            if (curDay === 'all') return;
            const dayNum = parseInt(curDay, 10);
            const totalDays = reportEl.querySelectorAll('.np-report-stop[data-stop-day]').length;
            if (Number.isNaN(dayNum) || totalDays < 1) return;
            const nextDay = e.key === 'ArrowLeft' ? dayNum - 1 : dayNum + 1;
            if (nextDay >= 1 && nextDay <= totalDays) {
                e.preventDefault();
                setReportFilter({ day: String(nextDay) }, { root: reportEl, updateHistory: true });
            }
        }
    });

    // Notification modal
    const modalNotification = document.getElementById('modal-notification');
    const btnCloseNotification = document.getElementById('btn-close-notification');
    if (btnCloseNotification) {
        btnCloseNotification.onclick = () => {
            modalNotification.classList.add('hidden');
            if (document.getElementById('modal-new-voyage').classList.contains('hidden') &&
                document.getElementById('modal-briefing').classList.contains('hidden') &&
                document.getElementById('modal-report').classList.contains('hidden') &&
                document.getElementById('modal-guide').classList.contains('hidden') &&
                document.getElementById('modal-tracks').classList.contains('hidden')) {
                modalOverlay.classList.add('hidden');
            }
        };
    }

    // Guide modal
    const modalGuide = document.getElementById('modal-guide');
    const btnCloseGuide = document.getElementById('btn-close-guide');
    const closeGuide = () => {
        modalGuide.classList.add('hidden');
        if (document.getElementById('modal-new-voyage').classList.contains('hidden')) {
            modalOverlay.classList.add('hidden');
        }
    };
    if (btnCloseGuide) btnCloseGuide.onclick = closeGuide;

    // Tracks modal
    const modalTracks = document.getElementById('modal-tracks');
    const btnCloseTracks = document.getElementById('btn-close-tracks');
    const closeTracks = () => {
        if (modalTracks) modalTracks.classList.add('hidden');
        if (document.getElementById('modal-new-voyage').classList.contains('hidden') &&
            document.getElementById('modal-briefing').classList.contains('hidden') &&
            document.getElementById('modal-report').classList.contains('hidden') &&
            document.getElementById('modal-guide').classList.contains('hidden')) {
            modalOverlay.classList.add('hidden');
        }
    };
    if (btnCloseTracks) btnCloseTracks.onclick = closeTracks;
}

function initTrackListeners() {
    const btnTogglePlanned = document.getElementById('btn-toggle-planned-tracks');
    if (btnTogglePlanned) {
        btnTogglePlanned.addEventListener('click', () => toggleTrackLayer('planned'));
    }

    const btnToggleRecorded = document.getElementById('btn-toggle-recorded-tracks');
    if (btnToggleRecorded) {
        btnToggleRecorded.addEventListener('click', () => toggleTrackLayer('recorded'));
    }

    const formUploadTrack = document.getElementById('form-upload-track');
    if (formUploadTrack) {
        formUploadTrack.addEventListener('submit', handleTrackUpload);
    }
}

async function handleCopyReport() {
    const btnCopyReport = document.getElementById('btn-copy-report');
    const content = document.getElementById('report-content');
    const originalText = btnCopyReport.textContent;
    btnCopyReport.textContent = 'Processing...';
    btnCopyReport.disabled = true;

    // 0. Convert Remote Images (like the Map) to Data URIs
    const remoteImages = content.querySelectorAll('img');
    const processedImages = [];
    for (const img of remoteImages) {
        if (img.src.startsWith('data:')) continue;
        try {
            const resp = await fetch(img.src);
            const blob = await resp.blob();
            const dataUrl = await new Promise(resolve => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.readAsDataURL(blob);
            });
            processedImages.push({ el: img, src: img.src });
            img.src = dataUrl;
        } catch (err) {
            console.warn('Failed to embed image:', img.src, err);
        }
    }

    // 1. Convert Canvases to Images
    const canvases = content.querySelectorAll('canvas');
    const tempImages = [];
    canvases.forEach(canvas => {
        const img = document.createElement('img');
        img.src = canvas.toDataURL();
        img.style.width = '100%';
        img.style.height = 'auto';
        canvas.parentNode.insertBefore(img, canvas);
        canvas.style.display = 'none';
        tempImages.push({ canvas, img });
    });

    // 2. Remove Icons (to avoid copying their text)
    const icons = content.querySelectorAll('.material-symbols-outlined');
    const removedIcons = [];
    icons.forEach(icon => {
        const placeholder = document.createComment('icon-placeholder');
        const parent = icon.parentNode;
        removedIcons.push({ icon, parent, next: icon.nextSibling, placeholder });
        parent.replaceChild(placeholder, icon);
    });

    // 2b. Convert Facility Lists to Divs with H4s
    const facilityLists = content.querySelectorAll('.facility-list');
    const modifiedLists = [];
    facilityLists.forEach(ul => {
        const container = document.createElement('div');
        const listItems = ul.querySelectorAll('li.facility-item');
        const originalItems = [];
        listItems.forEach(li => {
            const h4 = document.createElement('h4');
            while (li.firstChild) h4.appendChild(li.firstChild);
            container.appendChild(h4);
            originalItems.push({ li, h4 });
        });
        ul.parentNode.insertBefore(container, ul);
        ul.style.display = 'none';
        modifiedLists.push({ ul, container, originalItems });
    });

    // 2c. Convert Overview Grid to Table
    const overviewGrid = content.querySelector('.overview-grid');
    const overviewReplacements = [];
    if (overviewGrid) {
        const table = document.createElement('table');
        table.style.width = '100%';
        table.style.borderCollapse = 'separate';
        table.style.borderSpacing = '10px';
        const cards = Array.from(overviewGrid.querySelectorAll('.overview-card'));
        let currentRow = null;
        cards.forEach((card, index) => {
            if (index % 4 === 0) {
                currentRow = document.createElement('tr');
                table.appendChild(currentRow);
            }
            const td = document.createElement('td');
            td.style.border = '1px solid #ccc';
            td.style.borderRadius = '8px';
            td.style.padding = '10px';
            td.style.backgroundColor = '#fff';
            td.style.verticalAlign = 'top';
            td.style.width = '25%';
            while (card.firstChild) td.appendChild(card.firstChild);
            currentRow.appendChild(td);
        });
        overviewGrid.parentNode.insertBefore(table, overviewGrid);
        overviewGrid.style.display = 'none';
        overviewReplacements.push({ grid: overviewGrid, table, originalCards: cards });
    }

    // 2d. Convert grid/flex layouts to tables for Google Docs compatibility
    const gridLayouts = [];
    const convertGridToTable = (selector, colOverride = null) => {
        content.querySelectorAll(selector).forEach(container => {
            const children = Array.from(container.children);
            if (!children.length) return;
            const cols = colOverride ?? (() => {
                const tpl = window.getComputedStyle(container).gridTemplateColumns;
                return tpl ? tpl.trim().split(/\s+/).length : children.length;
            })();
            const table = document.createElement('table');
            table.style.cssText = 'width:100%;border-collapse:separate;border-spacing:6px;margin:8px 0';
            let row = null;
            children.forEach((child, i) => {
                if (i % cols === 0) { row = document.createElement('tr'); table.appendChild(row); }
                const td = document.createElement('td');
                const cs = window.getComputedStyle(child);
                const bg = cs.getPropertyValue('background-color');
                if (bg && bg !== 'rgba(0, 0, 0, 0)') td.style.backgroundColor = bg;
                td.style.borderRadius = cs.getPropertyValue('border-top-left-radius');
                td.style.padding = [
                    cs.getPropertyValue('padding-top'), cs.getPropertyValue('padding-right'),
                    cs.getPropertyValue('padding-bottom'), cs.getPropertyValue('padding-left'),
                ].join(' ');
                td.style.verticalAlign = 'top';
                td.style.width = `${Math.floor(100 / cols)}%`;
                td.appendChild(child);
                row.appendChild(td);
            });
            // Pad last row with borderless empty cells
            if (row) {
                while (row.children.length < cols) {
                    const empty = document.createElement('td');
                    empty.style.border = 'none';
                    row.appendChild(empty);
                }
            }
            container.parentNode.insertBefore(table, container);
            container.style.display = 'none';
            gridLayouts.push({ container, table, children });
        });
    };
    convertGridToTable('.np-metric-grid');
    convertGridToTable('.np-day-grid');
    convertGridToTable('.np-weather-grid');
    convertGridToTable('.np-wind-forecast', 4);
    convertGridToTable('.np-report-hero', 2);
    convertGridToTable('.np-guide-grid', 2);

    // 2e. Replace circular stop number badges — they render as full-width colored bars in Docs
    const stopNumberData = [];
    content.querySelectorAll('.np-report-stop').forEach(stopEl => {
        const numEl = stopEl.querySelector('.np-report-stop__number');
        const titleEl = stopEl.querySelector('.np-report-stop__title');
        if (numEl && titleEl) {
            stopNumberData.push({ numEl, titleEl, origTitle: titleEl.textContent });
            numEl.style.display = 'none';
            titleEl.textContent = `Stop ${numEl.textContent.trim()}: ${titleEl.textContent}`;
        }
    });

    // 3. Inline computed styles so Google Docs preserves colors, weights, and backgrounds
    const INLINE_PROPS = [
        'color', 'background-color',
        'font-family', 'font-size', 'font-weight', 'font-style',
        'text-transform', 'letter-spacing', 'line-height', 'text-align',
        'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
        'border-top-width', 'border-top-style', 'border-top-color',
        'border-right-width', 'border-right-style', 'border-right-color',
        'border-bottom-width', 'border-bottom-style', 'border-bottom-color',
        'border-left-width', 'border-left-style', 'border-left-color',
        'border-top-left-radius', 'border-top-right-radius',
        'border-bottom-left-radius', 'border-bottom-right-radius',
        'vertical-align', 'white-space',
    ];
    const allElements = content.querySelectorAll('*');
    const originalAttributes = [];
    allElements.forEach(el => {
        if (tempImages.some(t => t.img === el)) return;
        if (modifiedLists.some(m => m.ul === el)) return;
        if (overviewReplacements.some(r => r.grid === el)) return;
        originalAttributes.push({ el, style: el.getAttribute('style'), class: el.getAttribute('class') });

        const cs = window.getComputedStyle(el);
        if (cs.getPropertyValue('display') === 'none') {
            el.setAttribute('style', 'display:none');
            el.removeAttribute('class');
            return;
        }
        // Skip background on circle elements — they lose their shape in Docs and become colored bars
        const isCircle = el.offsetWidth > 0 &&
            parseFloat(cs.getPropertyValue('border-top-left-radius')) >= el.offsetWidth / 2;
        const parts = [];
        for (const prop of INLINE_PROPS) {
            const val = cs.getPropertyValue(prop);
            if (!val) continue;
            if (prop === 'background-color' && (val === 'rgba(0, 0, 0, 0)' || val === 'transparent')) continue;
            if (prop === 'background-color' && isCircle) continue;
            parts.push(`${prop}:${val}`);
        }
        el.setAttribute('style', parts.join(';'));
        el.removeAttribute('class');
    });

    // 3a. Override with clipboard-friendly table/image styles
    content.querySelectorAll('th').forEach(th => {
        th.style.textAlign = 'left';
        th.style.backgroundColor = 'rgb(227, 220, 211)';
        th.style.padding = '4px 8px';
        th.style.border = '1px solid #cccccc';
        th.style.textTransform = 'capitalize';
        const attr = originalAttributes.find(a => a.el === th);
        if (attr && attr.class && attr.class.includes('briefing-table-label-width')) {
            th.style.width = '20ch';
            th.style.whiteSpace = 'nowrap';
        }
    });
    content.querySelectorAll('thead').forEach(thead => { thead.style.backgroundColor = 'rgba(0,0,0,0.05)'; });
    content.querySelectorAll('td').forEach(td => {
        if (!td.textContent.trim() && !td.children.length) { td.style.border = 'none'; return; }
        td.style.padding = '4px 8px'; td.style.border = '1px solid #cccccc'; td.style.verticalAlign = 'top';
    });
    content.querySelectorAll('table').forEach(table => { table.style.borderCollapse = 'collapse'; table.style.width = '100%'; table.style.marginTop = '1rem'; table.style.marginBottom = '1rem'; });
    content.querySelectorAll('img').forEach(img => { img.style.width = '100%'; img.style.maxWidth = '600px'; img.style.height = 'auto'; img.style.display = 'block'; img.style.margin = '1rem 0'; });

    // 4. Copy to clipboard (Clipboard API with HTML, fallback to execCommand)
    try {
        const clone = content.cloneNode(true);
        clone.querySelectorAll('[style*="display:none"], [style*="display: none"]').forEach(n => n.remove());
        const htmlBlob = new Blob([clone.outerHTML], { type: 'text/html' });
        const textBlob = new Blob([content.innerText], { type: 'text/plain' });
        await navigator.clipboard.write([new ClipboardItem({ 'text/html': htmlBlob, 'text/plain': textBlob })]);
        btnCopyReport.textContent = 'Copied!';
        setTimeout(() => btnCopyReport.textContent = originalText, 2000);
    } catch (_clipboardErr) {
        const range = document.createRange();
        range.selectNode(content);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        try {
            document.execCommand('copy');
            btnCopyReport.textContent = 'Copied!';
            setTimeout(() => btnCopyReport.textContent = originalText, 2000);
        } catch (err) {
            console.error('Failed to copy', err);
            showNotification('Error', 'Failed to copy report to clipboard');
            btnCopyReport.textContent = originalText;
        } finally {
            window.getSelection().removeAllRanges();
        }
    } finally {
        // 5. Restore everything
        window.getSelection().removeAllRanges();
        originalAttributes.forEach(({ el, style, class: cls }) => {
            if (style !== null) el.setAttribute('style', style); else el.removeAttribute('style');
            if (cls !== null) el.setAttribute('class', cls); else el.removeAttribute('class');
        });
        modifiedLists.forEach(({ ul, container, originalItems }) => {
            originalItems.forEach(({ li, h4 }) => { while (h4.firstChild) li.appendChild(h4.firstChild); });
            container.remove();
            ul.style.display = '';
        });
        removedIcons.forEach(({ icon, parent, placeholder }) => { parent.replaceChild(icon, placeholder); });
        tempImages.forEach(({ canvas, img }) => { canvas.style.display = ''; img.remove(); });
        overviewReplacements.forEach(({ grid, table, originalCards }) => {
            table.querySelectorAll('td').forEach((td, i) => {
                const card = originalCards[i];
                if (card) { while (td.firstChild) card.appendChild(td.firstChild); }
            });
            table.remove();
            grid.style.display = '';
        });
        gridLayouts.forEach(({ container, table, children }) => {
            children.forEach(child => container.appendChild(child));
            table.remove();
            container.style.display = '';
        });
        stopNumberData.forEach(({ numEl, titleEl, origTitle }) => {
            numEl.style.display = '';
            titleEl.textContent = origTitle;
        });
        processedImages.forEach(({ el, src }) => { el.src = src; });
        btnCopyReport.disabled = false;
    }
}

// ─── Voyage Management ────────────────────────────────────────────────────────

async function loadVoyages() {
  const listContainer = document.getElementById('voyage-list');
  listContainer.innerHTML = '<p class="loading-text">Loading voyages...</p>';

  try {
    voyages = await API.getVoyages(currentVoyagePage, VOYAGE_PAGE_LIMIT);
    renderVoyageList();
  } catch (err) {
    console.error(err);
    if (err.message === 'Unauthorized') {
        listContainer.innerHTML = '<p class="loading-text">Login to view and plan your voyages.</p>';
    } else {
        listContainer.innerHTML = '<p class="loading-text error">Failed to load voyages.</p>';
    }
  }
}

const VOYAGE_ACCENTS = ['coral', 'teal', 'violet', 'amber', 'sky'];
const VOYAGE_DATED_ACCENT = 'teal';
const VOYAGE_UNDATED_ACCENT = 'muted';
const VOYAGE_DATED_ICON = 'sailing';
const VOYAGE_UNDATED_ICON = 'explore';
const VOYAGE_CLUSTER_PIXEL_RADIUS = 44;
let voyageOverviewMarkers = [];
let voyageOverviewItems = [];
let voyageOverviewZoomListener = null;
let _voyageOverviewRetryTimer = null;

function isVoyageDated(voyage) {
  return Boolean(voyage && (voyage.start_date || voyage.end_date));
}

function getVoyageCoordinates(voyage) {
  if (!voyage) return null;
  if (typeof voyage.latitude === 'number' && typeof voyage.longitude === 'number' &&
      !Number.isNaN(voyage.latitude) && !Number.isNaN(voyage.longitude)) {
    return { lat: voyage.latitude, lng: voyage.longitude };
  }
  if (Array.isArray(voyage.stops) && voyage.stops.length > 0) {
    const validStop = voyage.stops.find(
      s => typeof s.latitude === 'number' && typeof s.longitude === 'number' &&
           !Number.isNaN(s.latitude) && !Number.isNaN(s.longitude)
    );
    if (validStop) {
      return { lat: validStop.latitude, lng: validStop.longitude };
    }
  }
  if (typeof voyage.checkin_latitude === 'number' && typeof voyage.checkin_longitude === 'number' &&
      !Number.isNaN(voyage.checkin_latitude) && !Number.isNaN(voyage.checkin_longitude)) {
    return { lat: voyage.checkin_latitude, lng: voyage.checkin_longitude };
  }
  return null;
}

function latLngToWorldPixel(lat, lng, zoom) {
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lng + 180) / 360) * scale;
  const sinLat = Math.max(-0.9999, Math.min(0.9999, Math.sin((lat * Math.PI) / 180)));
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function clusterVoyageOverviewItems(items, zoom) {
  const projected = items.map(item => ({
    ...item,
    pixel: latLngToWorldPixel(item.coords.lat, item.coords.lng, zoom),
  }));
  const clusters = [];
  const assigned = new Set();

  for (let i = 0; i < projected.length; i++) {
    if (assigned.has(i)) continue;
    assigned.add(i);
    const group = [projected[i]];
    let changed = true;
    while (changed) {
      changed = false;
      for (let j = 0; j < projected.length; j++) {
        if (assigned.has(j)) continue;
        const candidate = projected[j];
        const overlapsGroup = group.some(member => {
          const dx = member.pixel.x - candidate.pixel.x;
          const dy = member.pixel.y - candidate.pixel.y;
          return Math.hypot(dx, dy) <= VOYAGE_CLUSTER_PIXEL_RADIUS;
        });
        if (overlapsGroup) {
          assigned.add(j);
          group.push(candidate);
          changed = true;
        }
      }
    }
    const lat = group.reduce((sum, m) => sum + m.coords.lat, 0) / group.length;
    const lng = group.reduce((sum, m) => sum + m.coords.lng, 0) / group.length;
    clusters.push({ position: { lat, lng }, items: group });
  }
  return clusters;
}

function createVoyageOverviewMarkerElement(voyage) {
  const hasDates = isVoyageDated(voyage);
  const accent = hasDates ? VOYAGE_DATED_ACCENT : VOYAGE_UNDATED_ACCENT;
  const iconName = hasDates ? VOYAGE_DATED_ICON : VOYAGE_UNDATED_ICON;
  const dateSummary = hasDates
    ? (formatVoyageDateRange(voyage.start_date, voyage.end_date) || 'Dated trip')
    : 'No dates set';

  const el = document.createElement('div');
  el.className = `np-voyage-marker ${hasDates ? 'np-voyage-marker--dated' : 'np-voyage-marker--undated'}`;
  el.dataset.dated = hasDates ? 'true' : 'false';
  el.dataset.voyageId = String(voyage.id || '');
  el.dataset.icon = iconName;
  el.style.setProperty('--accent', `var(--voyage-${hasDates ? 'dated' : 'undated'}-accent, var(--${accent}))`);
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.setAttribute('aria-label', `${voyage.title} (${dateSummary})`);

  const pin = document.createElement('div');
  pin.className = 'np-voyage-marker__pin';
  const icon = document.createElement('span');
  icon.className = 'material-symbols-outlined np-voyage-marker__icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = iconName;
  pin.appendChild(icon);

  const label = document.createElement('span');
  label.className = 'np-voyage-marker__label';
  label.textContent = voyage.title;

  el.appendChild(pin);
  el.appendChild(label);
  return el;
}

function bindVoyageMarkerInteraction(el, voyage, markerInstance) {
  const handleSelect = (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    selectVoyage(voyage);
  };
  el.addEventListener('click', handleSelect);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      selectVoyage(voyage);
    }
  });
  if (markerInstance) {
    el.addEventListener('mouseenter', () => { markerInstance.zIndex = 200; });
    el.addEventListener('mouseleave', () => { markerInstance.zIndex = 10; });
  }
}

function createVoyageClusterElement(groupItems, onExpandChange) {
  const hasAnyDated = groupItems.some(item => isVoyageDated(item.voyage));
  const hasAnyUndated = groupItems.some(item => !isVoyageDated(item.voyage));
  const clusterEl = document.createElement('div');
  clusterEl.className = [
    'np-voyage-cluster',
    hasAnyDated ? 'np-voyage-cluster--dated' : 'np-voyage-cluster--undated',
    hasAnyDated && hasAnyUndated ? 'np-voyage-cluster--mixed' : '',
  ].filter(Boolean).join(' ');
  clusterEl.dataset.count = String(groupItems.length);

  const count = groupItems.length;
  const splitRadius = count === 2 ? 28 : Math.max(34, Math.min(64, count * 11));
  clusterEl.style.setProperty('--cluster-hit-size', `${(splitRadius + 28) * 2}px`);

  const hitpad = document.createElement('div');
  hitpad.className = 'np-voyage-cluster__hitpad';
  clusterEl.appendChild(hitpad);

  const hub = document.createElement('div');
  hub.className = 'np-voyage-cluster__hub';
  hub.setAttribute('role', 'button');
  hub.setAttribute('tabindex', '0');
  hub.setAttribute('aria-label', `${count} overlapping trips — hover to expand`);

  const hubPin = document.createElement('div');
  hubPin.className = 'np-voyage-cluster__pin';
  const hubIcon = document.createElement('span');
  hubIcon.className = 'material-symbols-outlined np-voyage-cluster__icon';
  hubIcon.setAttribute('aria-hidden', 'true');
  hubIcon.textContent = hasAnyDated ? VOYAGE_DATED_ICON : VOYAGE_UNDATED_ICON;
  hubPin.appendChild(hubIcon);

  const badge = document.createElement('span');
  badge.className = 'np-voyage-cluster__badge';
  badge.textContent = String(count);

  hub.appendChild(hubPin);
  hub.appendChild(badge);
  clusterEl.appendChild(hub);

  groupItems.forEach((item, idx) => {
    const angle = count === 2
      ? (idx === 0 ? Math.PI : 0)
      : (-Math.PI / 2 + (2 * Math.PI * idx) / count);
    const dx = Math.round(Math.cos(angle) * splitRadius);
    const dy = Math.round(Math.sin(angle) * splitRadius);

    const spoke = document.createElement('div');
    spoke.className = 'np-voyage-cluster__spoke';
    spoke.style.setProperty('--spoke-length', `${splitRadius}px`);
    spoke.style.setProperty('--spoke-angle', `${(angle * 180) / Math.PI}deg`);
    clusterEl.appendChild(spoke);

    const markerEl = createVoyageOverviewMarkerElement(item.voyage);
    markerEl.classList.add('np-voyage-marker--split');
    markerEl.style.setProperty('--split-x', `${dx}px`);
    markerEl.style.setProperty('--split-y', `${dy}px`);
    bindVoyageMarkerInteraction(markerEl, item.voyage, null);
    clusterEl.appendChild(markerEl);
  });

  let collapseTimer = null;
  const expandCluster = () => {
    if (collapseTimer) {
      clearTimeout(collapseTimer);
      collapseTimer = null;
    }
    clusterEl.classList.add('is-expanded');
    if (onExpandChange) onExpandChange(true);
  };
  const collapseCluster = () => {
    if (collapseTimer) clearTimeout(collapseTimer);
    collapseTimer = setTimeout(() => {
      clusterEl.classList.remove('is-expanded');
      if (onExpandChange) onExpandChange(false);
    }, 140);
  };

  clusterEl.addEventListener('mouseenter', expandCluster);
  clusterEl.addEventListener('mouseleave', collapseCluster);
  hub.addEventListener('click', (e) => {
    e.stopPropagation();
    if (clusterEl.classList.contains('is-expanded')) {
      clusterEl.classList.remove('is-expanded');
      if (onExpandChange) onExpandChange(false);
    } else {
      expandCluster();
    }
  });
  hub.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      expandCluster();
    }
  });

  return clusterEl;
}

function clearVoyageOverviewMarkerInstances() {
  voyageOverviewMarkers.forEach(m => {
    if (m) m.map = null;
  });
  voyageOverviewMarkers = [];
}

function clearVoyageOverviewMarkers() {
  if (_voyageOverviewRetryTimer) {
    clearTimeout(_voyageOverviewRetryTimer);
    _voyageOverviewRetryTimer = null;
  }
  if (voyageOverviewZoomListener && typeof voyageOverviewZoomListener.remove === 'function') {
    voyageOverviewZoomListener.remove();
    voyageOverviewZoomListener = null;
  }
  voyageOverviewItems = [];
  clearVoyageOverviewMarkerInstances();
}

function rebuildVoyageOverviewClusters(AdvancedMarkerElement) {
  clearVoyageOverviewMarkerInstances();
  if (!map || currentVoyage || currentMode === 'discovery' || voyageOverviewItems.length === 0) return;

  const zoom = map.getZoom() ?? 3;
  const clusters = clusterVoyageOverviewItems(voyageOverviewItems, zoom);

  for (const cluster of clusters) {
    if (cluster.items.length === 1) {
      const { voyage, coords } = cluster.items[0];
      const contentEl = createVoyageOverviewMarkerElement(voyage);
      const marker = new AdvancedMarkerElement({
        map,
        position: coords,
        content: contentEl,
        zIndex: 10,
      });
      bindVoyageMarkerInteraction(contentEl, voyage, marker);
      marker.addListener('gmp-click', () => selectVoyage(voyage));
      voyageOverviewMarkers.push(marker);
    } else {
      let markerRef = null;
      const clusterEl = createVoyageClusterElement(cluster.items, (expanded) => {
        if (markerRef) markerRef.zIndex = expanded ? 250 : 20;
      });
      markerRef = new AdvancedMarkerElement({
        map,
        position: cluster.position,
        content: clusterEl,
        zIndex: 20,
      });
      voyageOverviewMarkers.push(markerRef);
    }
  }
}

async function renderVoyageOverviewMarkers(retryCount = 0) {
  clearVoyageOverviewMarkers();
  if (currentVoyage || currentMode === 'discovery') return;
  if (!Array.isArray(voyages) || voyages.length === 0) return;
  if (!map) {
    if (retryCount < 20) {
      _voyageOverviewRetryTimer = setTimeout(() => renderVoyageOverviewMarkers(retryCount + 1), 150);
    }
    return;
  }

  try {
    const { AdvancedMarkerElement } = await importLibrary("marker");
    if (!map || currentVoyage || currentMode === 'discovery') return;

    clearVoyageOverviewMarkers();

    const resolvedItems = [];
    for (const voyage of voyages) {
      let coords = getVoyageCoordinates(voyage);
      if (!coords && voyage.id && !Array.isArray(voyage.stops)) {
        try {
          const stops = await API.getDays(voyage.id);
          if (Array.isArray(stops) && stops.length > 0) {
            voyage.stops = stops;
            coords = getVoyageCoordinates(voyage);
          }
        } catch (_) {
          // Ignore per-voyage stop lookup failure on overview map
        }
      }
      if (!coords) continue;
      if (!map || currentVoyage || currentMode === 'discovery') return;
      resolvedItems.push({ voyage, coords });
    }

    voyageOverviewItems = resolvedItems;
    rebuildVoyageOverviewClusters(AdvancedMarkerElement);

    if (map && !voyageOverviewZoomListener && voyageOverviewItems.length > 0) {
      voyageOverviewZoomListener = map.addListener('zoom_changed', () => {
        rebuildVoyageOverviewClusters(AdvancedMarkerElement);
      });
    }
  } catch (err) {
    console.error('Failed to render voyage overview markers:', err);
  }
}

function renderVoyageList() {
  const listContainer = document.getElementById('voyage-list');
  listContainer.innerHTML = '';

  if ((!voyages || voyages.length === 0) && currentVoyagePage === 1) {
    listContainer.innerHTML = '<p class="np-empty-state">No voyages yet. Plan your first trip!</p>';
    clearVoyageOverviewMarkers();
    return;
  }

  const dated = voyages
    .filter(v => isVoyageDated(v))
    .sort((a, b) => {
      const dateDiff = new Date(b.start_date || b.end_date) - new Date(a.start_date || a.end_date);
      return dateDiff !== 0 ? dateDiff : a.title.localeCompare(b.title);
    });

  const undated = voyages
    .filter(v => !isVoyageDated(v))
    .sort((a, b) => a.title.localeCompare(b.title));

  const sorted = [...dated, ...undated];

  if (dated.length > 0 && undated.length > 0) {
    sorted.splice(dated.length, 0, 'SEPARATOR');
    sorted.splice(0, 0, 'DATED_HEADER');
  }

  sorted.forEach(voyage => {
    if (voyage === 'DATED_HEADER') {
      const hdr = document.createElement('p');
      hdr.className = 'np-voyage-label np-voyage-label--top';
      hdr.textContent = 'Upcoming & Recent';
      listContainer.appendChild(hdr);
      return;
    }
    if (voyage === 'SEPARATOR') {
      const sep = document.createElement('p');
      sep.className = 'np-voyage-label np-voyage-label--sep';
      sep.textContent = 'Undated';
      listContainer.appendChild(sep);
      return;
    }

    const hasDates = isVoyageDated(voyage);
    const accent = hasDates ? VOYAGE_DATED_ACCENT : VOYAGE_UNDATED_ACCENT;

    const el = document.createElement('div');
    el.className = `voyage-item ${hasDates ? 'voyage-item--dated' : 'voyage-item--undated'}`;
    el.dataset.dated = hasDates ? 'true' : 'false';
    el.style.setProperty('--accent', `var(--voyage-${hasDates ? 'dated' : 'undated'}-accent, var(--${accent}))`);

    const startDate = voyage.start_date ? new Date(voyage.start_date).toLocaleDateString(undefined, {timeZone: 'UTC'}) : null;
    const dateRangeDisplay = formatVoyageDateRange(voyage.start_date, voyage.end_date);

    // Build info column
    const info = document.createElement('div');
    info.className = 'voyage-info';

    const titleEl = document.createElement('h2');
    titleEl.className = 'voyage-title';
    titleEl.textContent = voyage.title;
    info.appendChild(titleEl);

    // Chip row
    const chipRow = document.createElement('div');
    chipRow.className = 'np-chip-row';

    if (hasDates && (startDate || dateRangeDisplay)) {
      const dateChip = document.createElement('span');
      dateChip.className = 'np-chip np-chip--date';
      dateChip.textContent = dateRangeDisplay || startDate;
      chipRow.appendChild(dateChip);
    } else {
      const dateChip = document.createElement('span');
      dateChip.className = 'np-chip np-chip--nodates';
      dateChip.textContent = 'No dates set';
      chipRow.appendChild(dateChip);
    }

    if (voyage.location_name) {
      const locChip = document.createElement('span');
      locChip.className = 'np-chip np-chip--loc';
      locChip.textContent = `📍 ${displayLocationName(voyage.location_name)}`;
      chipRow.appendChild(locChip);
    }

    info.appendChild(chipRow);

    // Action buttons
    const actions = document.createElement('div');
    actions.className = 'voyage-actions';
    actions.innerHTML = `
      <button class="btn-icon edit" title="Edit">
        <span class="material-symbols-outlined">edit</span>
      </button>
      <button class="btn-icon delete" title="Delete">
        <span class="material-symbols-outlined">delete</span>
      </button>`;

    el.appendChild(info);
    el.appendChild(actions);
    
    // Select Voyage
    el.querySelector('.voyage-info').addEventListener('click', () => selectVoyage(voyage));

    // Edit Voyage
    const btnEdit = el.querySelector('.edit');
    btnEdit.addEventListener('click', (e) => {
      e.stopPropagation();
      openEditModal(voyage);
    });

    // Delete Voyage
    const btnDelete = el.querySelector('.delete');
    btnDelete.addEventListener('click', async (e) => {
      e.stopPropagation();
      showNotification('Delete Voyage', `Are you sure you want to delete "${voyage.title}"?`, [
          {
              label: 'Delete',
              type: 'danger',
              hideClose: true,
              callback: async () => {
                  try {
                      await API.deleteVoyage(voyage.id);
                      loadVoyages();
                      if (currentVoyage && currentVoyage.id === voyage.id) {
                          showVoyageList(); // Reset view if we deleted the current voyage
                      }
                  } catch (err) {
                      console.error(err);
                      showNotification('Error', 'Failed to delete voyage');
                  }
              }
          },
          {
              label: 'Cancel',
              type: 'secondary'
          }
      ]);
    });

    listContainer.appendChild(el);
  });

  // Pagination Controls
  const paginationControls = document.createElement('div');
  paginationControls.className = 'flex justify-center align-center gap-md mt-md p-sm';
  
  const prevBtn = document.createElement('button');
  prevBtn.className = 'btn secondary';
  prevBtn.disabled = currentVoyagePage === 1;
  prevBtn.innerHTML = '<span class="material-symbols-outlined">chevron_left</span>';
  prevBtn.onclick = () => {
      if (currentVoyagePage > 1) {
          currentVoyagePage--;
          loadVoyages();
      }
  };

  const pageLabel = document.createElement('span');
  pageLabel.className = 'text-gray font-sm';
  pageLabel.textContent = `Page ${currentVoyagePage}`;

  const nextBtn = document.createElement('button');
  nextBtn.className = 'btn secondary';
  // If we got fewer items than limit, we are likely on the last page
  nextBtn.disabled = voyages.length < VOYAGE_PAGE_LIMIT;
  nextBtn.innerHTML = '<span class="material-symbols-outlined">chevron_right</span>';
  nextBtn.onclick = () => {
      currentVoyagePage++;
      loadVoyages();
  };

  paginationControls.appendChild(prevBtn);
  paginationControls.appendChild(pageLabel);
  paginationControls.appendChild(nextBtn);

  if (voyages.length > 0 || currentVoyagePage > 1) {
      listContainer.appendChild(paginationControls);
  }

  if (!currentVoyage && currentMode !== 'discovery') {
      renderVoyageOverviewMarkers();
  }
}

function openEditModal(voyage) {
    editingVoyageId = voyage.id;
    const modalOverlay = document.getElementById('modal-overlay');
    const modalNewVoyage = document.getElementById('modal-new-voyage');
    const modalTitle = modalNewVoyage.querySelector('h2');
    const submitBtn = document.querySelector('#form-new-voyage button[type="submit"]');

    modalTitle.textContent = 'Edit Voyage';
    submitBtn.textContent = 'Update Voyage';

    document.getElementById('voyage-title').value = voyage.title;
    document.getElementById('voyage-start').value = voyage.start_date ? voyage.start_date.split('T')[0] : '';
    document.getElementById('voyage-end').value = voyage.end_date ? voyage.end_date.split('T')[0] : '';

    // Show date fields in edit mode, and open in Day Trip mode if the
    // voyage's start and end dates already match (sets the DAY TRIP pill).
    applyVoyageModalMode(isDayTrip(voyage) ? 'daytrip' : 'multiday');
    document.getElementById('voyage-date-fields').classList.remove('hidden');
    document.getElementById('voyage-location-name').value = voyage.location_name || '';
    document.getElementById('voyage-radius').value = voyage.search_radius || 20;
    document.getElementById('voyage-radius-display').textContent = voyage.search_radius || 20;
    document.getElementById('voyage-precise-location').value = voyage.precise_location || '';
    
    if (voyage.latitude != null && voyage.longitude != null) {
        document.getElementById('voyage-lat').value = voyage.latitude;
        document.getElementById('voyage-lng').value = voyage.longitude;
        document.getElementById('voyage-coords-display').textContent = `Lat: ${voyage.latitude.toFixed(4)}, Lng: ${voyage.longitude.toFixed(4)}`;
    } else {
        document.getElementById('voyage-lat').value = '';
        document.getElementById('voyage-lng').value = '';
        document.getElementById('voyage-coords-display').textContent = '';
    }

    modalNewVoyage.classList.remove('hidden');
    updateVoyageModalMapPreview();
}

function showVoyageList(doPushState = true) {
    if (doPushState && window.location.pathname !== '/') {
        window.history.pushState({}, '', '/');
    }
    document.getElementById('voyage-list').classList.remove('hidden');
    document.getElementById('itinerary-view').classList.add('hidden');
    document.querySelector('.sidebar-actions').classList.remove('hidden');
    document.getElementById('btn-checkin')?.classList.add('hidden');
    // On mobile keep sidebar open on voyage list view
    document.querySelectorAll('#mobile-tab-bar .np-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === 'plan'));

    currentVoyage = null;
    currentTracks = [];
    selectedDate = null;
    lastKnownItineraryFull = false;
    clearRecommendations();   // also clears pilot poll/SSE
    clearPilotCircle();
    clearMap({ clearTracks: true });
    clearStopSweeps();
    renderVoyageOverviewMarkers();
    // Cancel any other in-flight research polls
    if (_fullResPoll) { clearInterval(_fullResPoll); _fullResPoll = null; }
    if (_fullResProgressES) { _fullResProgressES.close(); _fullResProgressES = null; }
    if (_guidePoll) { clearInterval(_guidePoll); _guidePoll = null; }
    if (_guideProgressES) { _guideProgressES.close(); _guideProgressES = null; }
    if (_stopPoll) { clearInterval(_stopPoll); _stopPoll = null; }
    if (_stopProgressES) { _stopProgressES.close(); _stopProgressES = null; }
}

function updateItineraryHeader(voyage) {
    document.getElementById('itinerary-title').textContent = voyage.title;
    
    const datesEl = document.getElementById('itinerary-dates');
    const btnSetDates = document.getElementById('btn-set-dates');

    if (voyage.start_date && voyage.end_date) {
        datesEl.textContent = formatVoyageDateRange(voyage.start_date, voyage.end_date, { separator: ' - ' });
        if (btnSetDates) btnSetDates.classList.add('hidden');
    } else {
        datesEl.textContent = 'No dates set for this voyage';
        if (btnSetDates) btnSetDates.classList.remove('hidden');
    }
    document.getElementById('btn-checkin')?.classList.toggle('hidden', !isWithinTrackingWindow(voyage));
}

async function selectVoyage(voyage, doPushState = true) {
    clearVoyageOverviewMarkers();
    if (doPushState) {
        window.history.pushState({ voyageId: voyage.id }, '', `/voyages/${voyage.id}`);
    }
    try {
        // Fetch full voyage details to ensure we have search_radius and other fields
        const fullVoyage = await API.getVoyage(voyage.id);
        currentVoyage = fullVoyage;
    } catch (err) {
        console.warn("Failed to fetch full voyage details, using list data", err);
        currentVoyage = voyage;
    }

    document.getElementById('voyage-list').classList.add('hidden');
    document.getElementById('itinerary-view').classList.remove('hidden');
    document.querySelector('.sidebar-actions').classList.add('hidden');
    document.getElementById('btn-checkin')?.classList.toggle('hidden', !isWithinTrackingWindow(currentVoyage));
    
    // For mobile — show sidebar (itinerary), activate Plan tab
    document.getElementById('app').classList.add('menu-open');
    document.getElementById('tab-plan')?.setAttribute('aria-pressed', 'true');
    document.querySelectorAll('#mobile-tab-bar .np-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === 'plan'));

    lastKnownItineraryFull = false;
    lastKnownResearchDone = false;
    document.getElementById('btn-export-voyage')?.classList.add('hidden');
    document.getElementById('btn-voyage-tracks')?.classList.add('hidden');
    clearRecommendations();
    clearPilotCircle();
    updateItineraryHeader(currentVoyage);

    // Hide/Show Stop-based actions in Discovery Mode
    const hasDates = currentVoyage.start_date && currentVoyage.end_date;
    const btnResearchAll = document.getElementById('btn-research-all');
    if (btnResearchAll) {
        if (!hasDates) btnResearchAll.classList.add('hidden');
    }

    // Reset pagination
    currentStopPage = 1;
    loadStops();
}

// ─── Stop & Itinerary Management ──────────────────────────────────────────────

function resolveDefaultDayStart(dateStr, fallbackEnd = null) {
    const sorted = [...currentStops].sort((a, b) => new Date(a.target_date) - new Date(b.target_date));
    const priorDays = sorted.filter(d => String(d.target_date || "").split("T")[0] < dateStr);

    if (priorDays.length > 0) {
        const prevDay = priorDays[priorDays.length - 1];
        const prevEnd = !isDayStartOnly(prevDay) ? getDayEndCoords(prevDay) : getDayStartCoords(prevDay);
        const prevName = !isDayStartOnly(prevDay)
            ? (prevDay.end_location_name || prevDay.location_name || "")
            : (prevDay.start_location_name || "");
        const prevPrecise = !isDayStartOnly(prevDay)
            ? (prevDay.end_precise_location || prevDay.precise_location || "")
            : (prevDay.start_precise_location || "");
        if (prevEnd && prevName) {
            return {
                start_location_name: prevName,
                start_precise_location: prevPrecise,
                start_latitude: prevEnd.lat,
                start_longitude: prevEnd.lng,
            };
        }
    }

    if (fallbackEnd) {
        return {
            start_location_name: fallbackEnd.location_name || "",
            start_precise_location: fallbackEnd.precise_location || "",
            start_latitude: fallbackEnd.latitude,
            start_longitude: fallbackEnd.longitude,
        };
    }

    return null;
}

function getDefaultEndpointForDate(dateStr) {
    if (!dateStr) return 'start';
    const stop = currentStops.find(s => s.target_date && s.target_date.startsWith(dateStr));
    if (stop) {
        return 'end';
    }
    const chainedStart = resolveDefaultDayStart(dateStr);
    return chainedStart ? 'end' : 'start';
}

function resolveActiveTargetDateAndEndpoint() {
    if (!currentVoyage || !currentVoyage.start_date || !currentVoyage.end_date) {
        return { targetDate: null, dayNum: 1, endpoint: 'start' };
    }
    const start = new Date(currentVoyage.start_date);
    const end = new Date(currentVoyage.end_date);
    const dates = [];
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
        dates.push(d.toISOString().split('T')[0]);
    }
    if (selectedDate && dates.includes(selectedDate)) {
        return {
            targetDate: selectedDate,
            dayNum: dates.indexOf(selectedDate) + 1,
            endpoint: selectedDayEndpoint || getDefaultEndpointForDate(selectedDate)
        };
    }
    for (let i = 0; i < dates.length; i++) {
        const dateStr = dates[i];
        const stop = currentStops.find(s => s.target_date && s.target_date.startsWith(dateStr));
        if (!stop) {
            return {
                targetDate: dateStr,
                dayNum: i + 1,
                endpoint: getDefaultEndpointForDate(dateStr)
            };
        }
        if (isDayStartOnly(stop)) {
            return {
                targetDate: dateStr,
                dayNum: i + 1,
                endpoint: 'end'
            };
        }
    }
    const fallbackDate = dates[dates.length - 1] || null;
    return {
        targetDate: fallbackDate,
        dayNum: dates.length || 1,
        endpoint: 'end'
    };
}

async function loadStops() {
    const list = document.getElementById('itinerary-list');
    list.innerHTML = '<div class="loading-state"><p>Loading stops...</p></div>';

    try {
        if (currentVoyage.start_date && currentVoyage.end_date) {
            currentStops = await API.getDays(currentVoyage.id, currentStopPage, STOP_PAGE_LIMIT);
        } else {
            currentStops = [];
        }
        
        renderItinerary();
        if (!map && mapInitPromise) {
            try { await mapInitPromise; } catch (_) {}
        }
        await renderMapStops();

        if (currentVoyage && currentVoyage.id) {
            await loadAndRenderTracks(currentVoyage.id);
        }

        // Toggle visibility of Research All and Tracks buttons
        const btnResearchAll = document.getElementById('btn-research-all');
        if (btnResearchAll) {
            const hasDates = currentVoyage.start_date && currentVoyage.end_date;
            if (currentStops.length > 0 && hasDates) {
                btnResearchAll.classList.remove('hidden');
            } else {
                btnResearchAll.classList.add('hidden');
            }
        }
        document.getElementById('btn-voyage-tracks')?.classList.toggle('hidden', !(currentStops && currentStops.length > 0));

        // Auto-load recommendations if they exist
        try {
            const res = await API.getRecommendations(currentVoyage.id);
            voyageRecommendations = ensureRecommendationsArray(res);
            await renderRecommendations();
            
            // Re-render itinerary now that we have recommendations (to hide the prompt in Discovery Mode)
            renderItinerary();
        } catch (e) {
            voyageRecommendations = [];
            console.warn("No recommendations found or failed to load", e);
        }

        // Check if itinerary is empty AND research hasn't been done - Show Prompt
        const hasDates = currentVoyage.start_date && currentVoyage.end_date;
        if (hasDates && currentStops.length === 0 && currentStopPage === 1 && voyageRecommendations.length === 0) {
            document.getElementById('modal-empty-voyage').classList.remove('hidden');
            document.getElementById('modal-overlay').classList.remove('hidden');
        } else if (voyageRecommendations.length > 0) {
            // Ensure empty voyage modal is hidden if we have recommendations (Discovery Mode or Planner)
            document.getElementById('modal-empty-voyage').classList.add('hidden');
            const modalNewVoyage = document.getElementById('modal-new-voyage');
            if (modalNewVoyage.classList.contains('hidden')) {
                document.getElementById('modal-overlay').classList.add('hidden');
            }
        }

        await checkItineraryFullness();

        if (map) {
            const { LatLngBounds } = await importLibrary("core");
            const bounds = new LatLngBounds();

            if (currentStops.length > 0) {
                currentStops.forEach(day => {
                    const sPos = getDayStartCoords(day);
                    const ePos = getDayEndCoords(day);
                    if (sPos) bounds.extend(sPos);
                    if (ePos) bounds.extend(ePos);
                });
            }
            
            if (Number.isFinite(currentVoyage.latitude) && Number.isFinite(currentVoyage.longitude)) {
                bounds.extend({ lat: currentVoyage.latitude, lng: currentVoyage.longitude });
                
                // If we have no stops yet, zoom to the search radius
                if (currentStops.length === 0) {
                    const { Circle } = await importLibrary("maps");
                    const radiusMeters = (currentVoyage.search_radius || 20) * 1852;
                    const tempCircle = new Circle({
                        center: { lat: currentVoyage.latitude, lng: currentVoyage.longitude },
                        radius: radiusMeters
                    });
                    const tempBounds = tempCircle.getBounds?.();
                    if (tempBounds) bounds.union(tempBounds);
                }
            }

            // Include Pilot Circle in bounds if it exists
            if (pilotCircle) {
                const pilotBounds = pilotCircle.getBounds?.();
                if (pilotBounds) bounds.union(pilotBounds);
            }

            // Include Track points in bounds if they exist
            if (currentTracks && currentTracks.length > 0) {
                currentTracks.forEach(tr => {
                    const rawGeo = tr.simplified_geojson || tr.geojson;
                    let geoData = rawGeo;
                    if (typeof rawGeo === 'string') {
                        try { geoData = JSON.parse(rawGeo); } catch (e) {}
                    }
                    const coords = geoData?.geometry?.coordinates;
                    if (Array.isArray(coords)) {
                        coords.forEach(pt => bounds.extend({ lat: pt[1], lng: pt[0] }));
                    }
                });
            }

            if (!bounds.isEmpty()) {
                map.fitBounds(bounds, { padding: 50, maxZoom: 14 });
            }
        }
    } catch (err) {
        console.error(err);
        showNotification('Error', 'Failed to load stops');
        list.innerHTML = '<div class="error-state"><p>Failed to load stops.</p></div>';
    }
}

async function executeResearchAll() {
    if (!currentVoyage) return;
    
    researchAllProgressSteps = [
        { label: 'Starting full voyage research…', state: 'active' }
    ];
    isResearchAllRunning = true;
    renderItinerary();

    // 1. Visual Indicators: Spin all icons
    const researchBtns = document.querySelectorAll('.day-actions .research');
    researchBtns.forEach(btn => {
        // Only spin if not already done/spinning
        if (!btn.querySelector('.spin') && !btn.querySelector('.material-symbols-outlined').textContent.includes('check_circle')) {
           btn.dataset.originalContent = btn.innerHTML;
           btn.innerHTML = '<span class="material-symbols-outlined spin">sync</span>';
           btn.disabled = true;
        }
    });

    try {
        // 1b. Snapshot timestamps to distinguish new data from old
        const initialTimestamps = {};
        try {
            const existingGuide = await API.getVoyageGuide(currentVoyage.id);
            if (existingGuide) initialTimestamps['guide'] = new Date(existingGuide.created_at).getTime();
            
            const existingBriefings = (await API.getVoyageBriefings(currentVoyage.id)) || [];
            existingBriefings.forEach(b => {
                const bDayId = b && (b.day_id ?? b.stop_id); if (bDayId) initialTimestamps['stop_' + bDayId] = new Date(b.created_at).getTime();
            });
        } catch (e) { console.warn("Failed to snapshot timestamps", e); }

        // Helper to check freshness
        const isNewData = (item, type, id) => {
            const key = type + (id ? '_' + id : '');
            const prevTime = initialTimestamps[key];
            if (!prevTime) return true; // No previous data, so this must be new
            const newTime = new Date(item.created_at).getTime();
            return newTime > prevTime;
        };

        const fullResRes = await API.triggerFullResearch(currentVoyage.id);
        showNotification('Research Started', 'Full voyage research has started. Individual stops will update as they complete.');

        // Start radar sweep sequence cycling through all stops
        if (map && currentStops.length > 0) {
            startStopSweepSequence(currentStops);
        }

        // Stream progress updates
        if (fullResRes && fullResRes.session_id) {
            _fullResProgressES = API.streamProgress(fullResRes.session_id, (evt) => {
                if (evt.stage === 'error_503') {
                    set503Callback((count) => {})(1); // Force a 503 check/notification
                    showNotification('Model Busy', 'Our AI models are currently experiencing high demand. Please try again in a few minutes.');
                    return;
                }
                if (evt && evt.message && !(typeof evt.stage === 'string' && evt.stage.startsWith('error'))) {
                    pushProgressStep(researchAllProgressSteps, evt.message, evt.stage === 'done');
                    const card = document.querySelector('#itinerary-list .np-research-card');
                    if (card) {
                        updateStepperInCard(card, researchAllProgressSteps);
                    } else if (isResearchAllRunning) {
                        renderItinerary();
                    }
                }
            });
        }

        // 2. Poll for completion
        const startTime = Date.now();
        const TIMEOUT_MS = 240000; // 4 minutes timeout

        let pendingStops = [...currentStops];
        let guideComplete = false;
        let consecutiveErrors = 0;

        _fullResPoll = setInterval(async () => {
            // Check timeout
            if (Date.now() - startTime > TIMEOUT_MS) {
                clearInterval(_fullResPoll); _fullResPoll = null;
                if (_fullResProgressES) { _fullResProgressES.close(); _fullResProgressES = null; }
                clearStopSweeps();

                // Revert stuck spinners
                const stuckBtns = document.querySelectorAll('.day-actions .research:disabled');
                stuckBtns.forEach(btn => {
                       btn.innerHTML = btn.dataset.originalContent || '<span class="material-symbols-outlined">science</span>';
                       btn.disabled = false;
                });
                showNotification('Research Timeout', 'Research is taking longer than expected. Some stops may still be processing.');
                return;
            }

            try {
                // Check Guide
                if (!guideComplete) {
                    const g = await API.getVoyageGuide(currentVoyage.id);
                    if (g && isNewData(g, 'guide')) {
                        guideComplete = true;
                    }
                }

                // Check Stops
                try {
                    const briefings = (await API.getVoyageBriefings(currentVoyage.id)) || [];

                    for (let i = pendingStops.length - 1; i >= 0; i--) {
                        const stop = pendingStops[i];
                        const b = (briefings || []).find(br => (br.day_id ?? br.stop_id) === stop.id);

                        if (b && isNewData(b, 'stop', stop.id)) {
                            pendingStops.splice(i, 1);
                            removeStopFromSweepQueue(stop.id);

                            const btn = document.querySelector(`.research[data-stop-id="${stop.id}"]`);
                            if (btn) {
                                btn.innerHTML = '<span class="material-symbols-outlined" style="color: var(--brand-green);">check_circle</span>';
                                btn.disabled = false;
                                btn.title = "View Briefing";
                                btn.classList.remove('spin');
                            }
                        }
                    }
                } catch (e) {
                    console.warn("Poll: Briefings fetch failed", e);
                    consecutiveErrors++;
                }

                // If all done
                if (guideComplete && pendingStops.length === 0) {
                    clearInterval(_fullResPoll); _fullResPoll = null;
                    if (_fullResProgressES) { _fullResProgressES.close(); _fullResProgressES = null; }
                    clearStopSweeps();
                    isResearchAllRunning = false;
                    await loadStops();
                    await checkItineraryFullness();
                    showNotification('Research Complete', 'All research tasks have been completed successfully.');
                } else if (consecutiveErrors > 15) {
                    clearInterval(_fullResPoll); _fullResPoll = null;
                    if (_fullResProgressES) { _fullResProgressES.close(); _fullResProgressES = null; }
                    clearStopSweeps();
                    isResearchAllRunning = false;
                    renderItinerary();
                    showNotification('Research Failed', 'Connection to server lost. Please try again.');
                } else {
                    consecutiveErrors = 0;
                }

            } catch (err) {
                console.error("Polling cycle error", err);
                consecutiveErrors++;
            }
        }, 5000); // Poll every 5 seconds

    } catch (err) {
        console.error(err);
        clearInterval(_fullResPoll); _fullResPoll = null;
        if (_fullResProgressES) { _fullResProgressES.close(); _fullResProgressES = null; }
        clearStopSweeps();
        // Revert spinners
        const researchBtns = document.querySelectorAll('.day-actions .research');
        researchBtns.forEach(btn => {
           btn.innerHTML = btn.dataset.originalContent || '<span class="material-symbols-outlined">science</span>';
           btn.disabled = false;
        });
        if (err.conflict) {
            showNotification('Already Running', 'Full voyage research is already in progress. Please wait for it to finish.');
        } else {
            showNotification('Error', 'Failed to trigger research.');
        }
    }
}

async function handleResearchAll(confirmFirst = true) {
    if (!currentVoyage) return;
    
    if (confirmFirst) {
        showNotification('Full Research', 'This will trigger research for the entire voyage and all stops. Continue?', [
            {
                label: 'Continue',
                callback: executeResearchAll
            },
            {
                label: 'Cancel',
                type: 'secondary'
            }
        ]);
    } else {
        executeResearchAll();
    }
}

async function checkItineraryFullness(isManualAction = false) {
    if (!currentVoyage) return;
    
    const btnReport = document.getElementById('btn-export-voyage');
    const hasLocalPilotResearch = Array.isArray(voyageRecommendations) && voyageRecommendations.length > 0;

    // If no dates, it can't be full in the itinerary sense
    if (!currentVoyage.start_date || !currentVoyage.end_date) {
        lastKnownItineraryFull = false;
        
        // Hide pilot suggestions — not applicable for undated voyages
        const btnPilot = document.getElementById('btn-pilot-suggestions');
        if (btnPilot) btnPilot.classList.add('hidden');
        
        const btnResearchAll = document.getElementById('btn-research-all');
        if (btnResearchAll) btnResearchAll.classList.add('hidden');

        document.getElementById('btn-voyage-tracks')?.classList.add('hidden');

        if (btnReport) {
            btnReport.classList.toggle('hidden', !hasLocalPilotResearch);
            btnReport.classList.remove('primary');
            btnReport.classList.add('secondary');
        }
        
        return;
    }

    // Calculate expected days
    const start = new Date(currentVoyage.start_date);
    const end = new Date(currentVoyage.end_date);
    const diffTime = Math.abs(end - start);
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1;

    let isFull = false;
    let allResearchDone = false;
    let hasStopOrGuideResearch = false;

    try {
        // Fetch ALL stops for this voyage to be sure (bypass pagination)
        const allStops = (await API.getDays(currentVoyage.id, 1, 1000)) || [];
        const completeStops = allStops.filter(s => !isDayStartOnly(s));
        isFull = completeStops.length >= diffDays;

        const briefings = (await API.getVoyageBriefings(currentVoyage.id)) || [];
        const guide = await API.getVoyageGuide(currentVoyage.id);
        hasStopOrGuideResearch = briefings.length > 0 || guide !== null;

        if (isFull) {
            // Criteria: Briefings for every stop + Global Voyage Guide
            allResearchDone = briefings.length >= allStops.length && guide !== null;
        }
    } catch (e) {
        console.error("Failed to check itinerary/research status", e);
    }

    const oldFull = lastKnownItineraryFull;
    const oldResearch = lastKnownResearchDone;

    lastKnownItineraryFull = isFull;
    lastKnownResearchDone = allResearchDone;

    if (oldFull !== lastKnownItineraryFull || oldResearch !== lastKnownResearchDone) {
        renderItinerary();
    }

    // Toggle visibility of Research All and Tracks buttons
    const btnResearchAll = document.getElementById('btn-research-all');
    if (btnResearchAll) {
        if (currentStops.length > 0) {
            btnResearchAll.classList.remove('hidden');
        } else {
            btnResearchAll.classList.add('hidden');
        }
    }
    document.getElementById('btn-voyage-tracks')?.classList.toggle('hidden', !(currentStops && currentStops.length > 0));

    // Once all stop planning/research is complete, the Voyage Report becomes the
    // primary artifact: remove the Guide control from the toolbar and promote the
    // Report control to the primary button style. Reverts if research is no longer
    // complete (e.g. the itinerary is edited).
    const btnGuide = document.getElementById('btn-view-guide');
    if (btnGuide) btnGuide.classList.toggle('hidden', allResearchDone);
    const tabGuide = document.getElementById('tab-guide');
    if (tabGuide) tabGuide.classList.toggle('hidden', allResearchDone);
    const hasAnyReportData = hasLocalPilotResearch || hasStopOrGuideResearch || allResearchDone;
    if (btnReport) {
        btnReport.classList.toggle('hidden', !hasAnyReportData);
        btnReport.classList.toggle('primary', allResearchDone);
        btnReport.classList.toggle('secondary', !allResearchDone);
    }

    // Pilot Suggestions button is not shown in the dated view — control lives in the sidebar list
    const btnPilot = document.getElementById('btn-pilot-suggestions');
    if (btnPilot) btnPilot.classList.add('hidden');

    // If it just BECAME full OR if this was a manual action filling the last slot, notify user
    // (ONLY if research isn't already done)
    if (isFull && !allResearchDone && (isManualAction || !lastKnownItineraryFull)) {
        showNotification(
            "Itinerary Ready", 
            "Every day of your voyage now has a destination! All research hubs and spots have been cleared. \n\nNext Step: Click the 'Research All' (Globe) icon to gather weather, tides, and local charts for your trip.",
            {
                label: "Start Full Research Now",
                callback: () => handleResearchAll(false)
            }
        );
        clearRecommendations();
        clearPilotCircle();
    }

    lastKnownItineraryFull = isFull;

    // Ensure recommendations are hidden if full
    if (isFull) {
        clearRecommendations();
        clearPilotCircle();
    }
}

async function handlePilotSuggestionsClick() {
    if (!currentVoyage) return;
    
    pilotProgressSteps = [
        { label: 'Starting Local Pilot research…', state: 'active' }
    ];
    isPilotResearching = true;
    renderItinerary();
    
    const btn = document.getElementById('btn-pilot-suggestions');
    const icon = btn.querySelector('.material-symbols-outlined');
    
    try {
        icon.classList.add('spin');
        btn.disabled = true;
        
        // 1. Ensure latest drag state is synced to DB before triggering research
        if (pilotCircle) {
            await syncToBackend(true);
        } else {
            await renderPilotCircle();
        }
        
        // 2. Clear existing recommendations from UI before starting fresh
        voyageRecommendations = [];
        renderRecommendations();

        // Start radar sweep animation — hide drag handles during research
        if (map && pilotCircle) {
            if (radarSweep) radarSweep.stop();
            if (pilotCenterMarker) pilotCenterMarker.map = null;
            if (pilotRadiusMarker) pilotRadiusMarker.map = null;
            const RadarSweepClass = await getRadarSweepClass();
            radarSweep = new RadarSweepClass(map, pilotCircle.getCenter(), pilotCircle.getRadius());
        }


        // 3. Trigger both Local Pilot (Recommendations) and Voyage Guide research
        // Guide research conflict is non-fatal — recommendations still proceed.
        const [recRes] = await Promise.all([
            API.generateRecommendations(currentVoyage.id),
            API.triggerVoyageGuideResearch(currentVoyage.id).catch(e => {
                if (e.conflict) showNotification('Already Running', 'Guide research is already in progress for this voyage.');
                else throw e;
            }),
        ]);

        // Shared completion handler — called from either the done progress event or the poll.
        let pilotDone = false;
        const finishPilotResearch = async () => {
            if (pilotDone) return;
            pilotDone = true;
            clearInterval(_pilotPoll); _pilotPoll = null;
            if (_pilotEventSource) { _pilotEventSource.close(); _pilotEventSource = null; }
            if (_pilotProgressES) { _pilotProgressES.close(); _pilotProgressES = null; }

            isPilotResearching = false;

            // Do a final fetch to ensure we have the full list
            try {
                const res = await API.getRecommendations(currentVoyage.id);
                const recs = ensureRecommendationsArray(res);
                if (recs && recs.length > 0) {
                    voyageRecommendations = recs;
                    renderRecommendations();
                }
            } catch (e) { /* best effort */ }

            renderItinerary();

            if (radarSweep) { radarSweep.stop(); radarSweep = null; }
            if (pilotCenterMarker) pilotCenterMarker.map = map;
            if (pilotRadiusMarker) pilotRadiusMarker.map = map;
            icon.classList.remove('spin');
            btn.disabled = false;

            if (voyageRecommendations.length > 0) {
                showNotification("Research Complete", `We've identified ${voyageRecommendations.length} resource hubs, anchorages, and moorings in your voyage area.`);
                if (map && voyageRecommendations.length > 0) {
                    const { LatLngBounds } = await importLibrary("core");
                    const bounds = new LatLngBounds();
                    voyageRecommendations.forEach(r => bounds.extend({ lat: r.latitude, lng: r.longitude }));
                    if (pilotCircle) bounds.union(pilotCircle.getBounds());
                    map.fitBounds(bounds, { padding: 100, maxZoom: 12 });
                }
            } else {
                showNotification('Incomplete', "The AI research is taking longer than expected. Please try again or check back in a few minutes.");
            }
        };

        // Stream progress events; trigger completion on 'done' or immediate stop on 'error'.
        if (recRes.progress_session_id) {
            _pilotProgressES = API.streamProgress(recRes.progress_session_id, (evt) => {
                if (evt.stage === 'done') {
                    console.log('[progress] done received — finishing pilot research');
                    pushProgressStep(pilotProgressSteps, evt.message || 'Local Pilot complete', true);
                    finishPilotResearch();
                } else if (evt.stage === 'error' || (typeof evt.stage === 'string' && evt.stage.startsWith('error'))) {
                    clearInterval(_pilotPoll); _pilotPoll = null;
                    if (_pilotEventSource) { _pilotEventSource.close(); _pilotEventSource = null; }
                    if (_pilotProgressES) { _pilotProgressES.close(); _pilotProgressES = null; }
                    if (radarSweep) { radarSweep.stop(); radarSweep = null; }
                    isPilotResearching = false;
                    icon.classList.remove('spin');
                    btn.disabled = false;
                    renderItinerary();
                    let title = 'Research Failed';
                    if (evt.stage === 'error_429') title = 'Rate Limit Reached';
                    else if (evt.stage === 'error_503') title = 'Model Busy';
                    showNotification(title, evt.message || 'The Local Pilot agent was unable to complete. Please try again.');
                } else if (evt.message) {
                    pushProgressStep(pilotProgressSteps, evt.message);
                    const card = document.querySelector('#itinerary-list .np-research-card');
                    if (card) {
                        updateStepperInCard(card, pilotProgressSteps);
                    } else if (isPilotResearching) {
                        renderItinerary();
                    }
                }
            });
        }

        const sessionID = recRes.session_id;
        if (sessionID) {
            console.log('[rec-stream] connecting', sessionID);
            _pilotEventSource = new EventSource(`${API_BASE}/voyages/${currentVoyage.id}/recommendations/stream?session_id=${sessionID}`);

            _pilotEventSource.addEventListener('recommendation', (e) => {
                try {
                    const rec = JSON.parse(e.data);
                    console.log('[rec-stream] recommendation', rec.name, rec.type);
                    if (!voyageRecommendations.some(r => r.id === rec.id)) {
                        voyageRecommendations.push(rec);
                        pushProgressStep(pilotProgressSteps, `Charted ${displayLocationName(rec.name)} (${rec.type || 'spot'})`);
                        renderRecommendations();
                        renderItinerary();
                    }
                } catch (err) {
                    console.error('[rec-stream] parse error', err);
                }
            });

            let recRetryCount = 0;
            _pilotEventSource.onerror = (e) => {
                recRetryCount++;
                console.warn(`[rec-stream] stream error (attempt ${recRetryCount})`, e);
                if (recRetryCount > 5 || (_pilotEventSource && _pilotEventSource.readyState === EventSource.CLOSED)) {
                    if (_pilotEventSource) { _pilotEventSource.close(); _pilotEventSource = null; }
                }
            };
        }

        // Poll as a fallback in case the progress stream is unavailable.
        // Completes when the agent is clearly done (10+ results and count stable).
        let attempts = 0;
        let lastCount = 0;
        let stableRounds = 0;
        const maxAttempts = 30; // 5 minutes (10s interval)

        _pilotPoll = setInterval(async () => {
            attempts++;
            try {
                const res = await API.getRecommendations(currentVoyage.id);
                const recs = ensureRecommendationsArray(res);

                if (recs && recs.length > 0) {
                    voyageRecommendations = recs;
                    renderRecommendations();
                    renderItinerary();
                }

                // Stable count for 2 consecutive polls with at least 10 results means agent is done
                if (recs && recs.length >= 10) {
                    if (recs.length === lastCount) {
                        stableRounds++;
                        if (stableRounds >= 2) finishPilotResearch();
                    } else {
                        stableRounds = 0;
                    }
                    lastCount = recs.length;
                }
            } catch (e) {
                console.error("Polling error:", e);
            }

            if (attempts >= maxAttempts) finishPilotResearch();
        }, 10000);

    } catch (err) {
        console.error(err);
        isPilotResearching = false;
        if (radarSweep) { radarSweep.stop(); radarSweep = null; }
        if (pilotCenterMarker) pilotCenterMarker.map = map;
        if (pilotRadiusMarker) pilotRadiusMarker.map = map;
        renderItinerary();
        showNotification('Error', 'Failed to start pilot suggestions');
        icon.classList.remove('spin');
        btn.disabled = false;
    }
}

async function renderRecommendations() {
    try {
        clearRecommendationMarkers();
        if (!map || !currentVoyage) return;

        if (!Array.isArray(voyageRecommendations)) {
            console.error("voyageRecommendations is not an array!", voyageRecommendations);
            return;
        }

        // Only render pilot circle if itinerary is NOT full OR if we have recommendations
        if (!lastKnownItineraryFull || (voyageRecommendations && voyageRecommendations.length > 0)) {
            await renderPilotCircle();
        }

        if (!voyageRecommendations || voyageRecommendations.length === 0) return;

        document.getElementById('btn-export-voyage')?.classList.remove('hidden');

        const { AdvancedMarkerElement } = await importLibrary("marker");

        const recLabels = {
            start_end: 'Start / End Charter Base',
            marina:    'Overnight Marina (Slips)',
            hub:       'Overnight Marina (Slips)',
            anchorage: 'Overnight Anchorage',
            mooring:   'Overnight Mooring',
            fuel:      'Fuel Station',
        };

        const isNonStopPassageWaypoint = (rec) => {
            const name = (rec.name || '').toLowerCase();
            const desc = `${rec.description || ''} ${rec.reasoning || ''}`.toLowerCase();
            if (name.includes('waypoint') || name.includes('channel crossing') || name.includes('shipping lane') || name.includes('traffic separation')) {
                return true;
            }
            if ((desc.includes('open ocean channel') || desc.includes('open-water passage') || desc.includes('shipping channel crossing')) &&
                (desc.includes('2000+ ft') || desc.includes('1000+ ft') || desc.includes('open ocean crossing'))) {
                return true;
            }
            return false;
        };

        const isNonCharterBaseFacility = (rec) => {
            const type = (rec.type || '').toLowerCase();
            if (type.includes('anchor') || type.includes('moor') || type.includes('fuel') || type.includes('launch') || type.includes('yacht club')) {
                return true;
            }
            const name = (rec.name || '').toLowerCase();
            const nonBaseCategoryKeywords = [
                'resort, spa', 'resort & spa', 'island resort', 'beach resort',
                'harbour inn', 'harbor inn', 'beach club', 'shipyard', 'boatworks',
                'marine railway', 'museum', 'state park', 'national park',
                'wildlife refuge', 'nature reserve', 'salt pond', 'inner harbor & pond',
                'mooring field',
            ];
            if (nonBaseCategoryKeywords.some(kw => name.includes(kw))) {
                return true;
            }
            const fullText = `${rec.name || ''} ${rec.description || ''} ${rec.reasoning || ''}`.toLowerCase();
            const hasExplicitCharterBase = ['charter base', 'charter fleet', 'bareboat charter', 'embarkation base', 'charter embarkation'].some(sig => fullText.includes(sig));
            if (!hasExplicitCharterBase && ['island cruising destination', 'out-island', 'uninhabited', 'hurricane hole', 'stopover'].some(sig => fullText.includes(sig))) {
                return true;
            }
            return false;
        };

        const isCharterOrStartBase = (rec) => {
            if (isNonCharterBaseFacility(rec)) {
                return false;
            }

            let sd = null;
            if (rec.stay_details) {
                try {
                    sd = typeof rec.stay_details === 'string' ? JSON.parse(rec.stay_details) : rec.stay_details;
                } catch (_) {}
            }
            if (sd && Array.isArray(sd.charter_companies) && sd.charter_companies.length > 0) {
                return true;
            }
            const role = (rec.voyage_role || '').toLowerCase();
            if (role === 'start_end_base' && sd && sd.is_charter_base) {
                return true;
            }

            const text = `${rec.name || ''} ${rec.description || ''} ${rec.reasoning || ''}`.toLowerCase();
            const charterSignals = [
                'charter base', 'charter fleet', 'bareboat charter',
                'embarkation base', 'charter embarkation', 'homeport for charter',
                'turnaround base',
            ];
            return charterSignals.some(sig => text.includes(sig));
        };

        voyageRecommendations.forEach((rec) => {
            if (typeof rec.latitude !== 'number' || typeof rec.longitude !== 'number' ||
                Number.isNaN(rec.latitude) || Number.isNaN(rec.longitude)) {
                return;
            }
            if (isNonStopPassageWaypoint(rec)) {
                return;
            }
            const type = (rec.type || '').toLowerCase();
            const role = (rec.voyage_role || '').toLowerCase();
            let filterKey;
            if (isCharterOrStartBase(rec)) {
                filterKey = 'start_end';
            } else if (role === 'service_only' || type.includes('fuel') || type.includes('launch')) {
                filterKey = 'fuel';
            } else if (type.includes('anchor')) {
                filterKey = 'anchorage';
            } else if (type.includes('moor')) {
                filterKey = 'mooring';
            } else {
                filterKey = 'marina';
            }

            const accent = filterKey === 'start_end' ? 'coral' : filterKey === 'marina' ? 'amber' : markerAccent(rec.type);
            const iconKey = filterKey === 'start_end' ? 'start_end' : filterKey === 'marina' ? 'marina' : filterKey;
            const pinSize = filterKey === 'start_end' ? 38 : 28;
            const dot = accentDot(accent, pinSize, iconKey);
            if (filterKey === 'start_end') {
                dot.style.boxShadow = '0 0 0 4px rgba(239, 68, 68, 0.35), 0 3px 10px rgba(0,0,0,.45)';
            }

            const displayLabel = role === 'day_stop' && filterKey === 'anchorage'
                ? 'Day Anchorage'
                : role === 'day_stop' && filterKey === 'mooring'
                ? 'Day Mooring'
                : (recLabels[filterKey] || 'Spot');

            const marker = new AdvancedMarkerElement({
                map,
                position: { lat: rec.latitude, lng: rec.longitude },
                content: dot,
                title: `${displayLabel}: ${rec.name}`,
                zIndex: filterKey === 'start_end' ? 30 : 20,
            });

            if (!activeFilters.has(filterKey)) marker.map = null;

            marker.addListener('gmp-click', () => {
                showRecommendationInfoWindow(rec, marker, { accent, label: displayLabel });
            });

            recommendationMarkers.push({ marker, type: filterKey });
        });

        if (recommendationMarkers.length > 0) {
            document.getElementById('pilot-controls').classList.remove('hidden');
        }

    } catch (err) {
        console.error("Error in renderRecommendations:", err);
    }
}

async function showRecommendationInfoWindow(rec, anchor, style) {
    if (activeInfoWindow) activeInfoWindow.close();

    const { InfoWindow } = await importLibrary('maps');
    const references = rec.reference_links ? (typeof rec.reference_links === 'string' ? JSON.parse(rec.reference_links) : rec.reference_links) : [];
    const accentHex = tokenColor(style.accent);
    const inkHex = tokenColor('ink');
    const mutedHex = tokenColor('muted');
    const surfaceHex = tokenColor('surface');

    let resourcesHtml = '';
    if (rec.url || references.length > 0) {
        resourcesHtml = `
            <div style="margin-bottom:12px">
                <p style="margin:0 0 5px;font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:${mutedHex}">Resources</p>
                <div style="display:flex;flex-wrap:wrap;gap:6px">
                    ${rec.url ? `<a href="${rec.url}" target="_blank" style="font-size:13px;color:${accentHex};font-weight:700;text-decoration:none">Website ↗</a>` : ''}
                    ${references.map((url, i) => `<a href="${url}" target="_blank" style="font-size:13px;color:${accentHex};text-decoration:none">Link ${i+1} ↗</a>`).join('')}
                </div>
            </div>`;
    }

    const hasDates = currentVoyage && currentVoyage.start_date && currentVoyage.end_date;
    let addButton = '';
    if (hasDates) {
        const { dayNum, endpoint: activeEndpoint } = resolveActiveTargetDateAndEndpoint();
        const dayPrefix = isDayTrip(currentVoyage) ? '' : `Day ${dayNum} `;
        const startBtnClass = activeEndpoint === 'start' ? 'btn primary' : 'btn secondary';
        const endBtnClass = activeEndpoint === 'end' ? 'btn primary' : 'btn secondary';
        addButton = `
            <div style="display:flex;gap:6px;margin-top:8px">
                <button class="${startBtnClass} p-sm" onclick="addRecommendationToItinerary('${rec.id}', 'start')" style="flex:1;font-size:12px">
                    Set ${dayPrefix}Start
                </button>
                <button class="${endBtnClass} p-sm" onclick="addRecommendationToItinerary('${rec.id}', 'end')" style="flex:1;font-size:12px">
                    Set ${dayPrefix}End
                </button>
            </div>`;
    }

    let stayDetails = {};
    if (rec.stay_details) {
        try {
            stayDetails = typeof rec.stay_details === 'string' ? JSON.parse(rec.stay_details) : rec.stay_details;
        } catch (_) {}
    }
    const roleLabels = {
        start_end_base: 'Start / End Charter Base',
        overnight_stop: 'Overnight Stop',
        day_stop: 'Day Stop',
        service_only: 'Fuel & Service'
    };
    const roleBadgeHtml = rec.voyage_role && roleLabels[rec.voyage_role]
        ? `<span style="display:inline-block;margin-left:6px;padding:2px 6px;border-radius:4px;background:${accentHex}22;color:${accentHex};font-size:10px;font-weight:800;text-transform:uppercase">${roleLabels[rec.voyage_role]}</span>`
        : '';

    const capPills = [];
    if (stayDetails.is_charter_base) capPills.push('Charter Base');
    if (stayDetails.has_transient_slips) capPills.push('Transient Slips');
    if (stayDetails.has_moorings) capPills.push('Moorings');
    if (stayDetails.has_anchorage) capPills.push('Overnight Anchorage');
    if (stayDetails.has_fuel) capPills.push('Fuel');
    const capPillsHtml = capPills.length > 0
        ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin:6px 0">${capPills.map(p => `<span style="font-size:10px;padding:2px 6px;border-radius:999px;border:1px solid ${accentHex}55;color:${inkHex}">${p}</span>`).join('')}</div>`
        : '';
    const stayNotesParts = [];
    if (stayDetails.slip_notes) stayNotesParts.push(stayDetails.slip_notes);
    if (stayDetails.holding_and_depth) stayNotesParts.push(`Holding: ${stayDetails.holding_and_depth}`);
    if (stayDetails.protection) stayNotesParts.push(`Shelter: ${stayDetails.protection}`);
    const stayNotesHtml = stayNotesParts.length > 0
        ? `<p style="margin:4px 0 8px;font-size:12px;color:${mutedHex}">${stayNotesParts.join(' · ')}</p>`
        : '';

    const content = `
        <div style="color:${inkHex};background:${surfaceHex};max-width:280px;font-family:system-ui,sans-serif;padding:4px">
            <b style="font-size:15px;font-weight:700;display:block;margin-bottom:4px">${rec.name}</b>
            <span style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:${accentHex}">${style.label}</span>${roleBadgeHtml}
            ${capPillsHtml}
            <p style="margin:8px 0;font-size:13px;line-height:1.5;color:${mutedHex}">${rec.description || ''}</p>
            ${stayNotesHtml}
            <div style="background:${accentHex}18;border-left:3px solid ${accentHex};padding:8px;border-radius:0 8px 8px 0;margin-bottom:12px;font-size:13px;color:${inkHex};font-style:italic">"${rec.reasoning || ''}"</div>
            ${resourcesHtml}
            ${addButton}
        </div>`;
    
    activeInfoWindow = new InfoWindow({
        content: content,
        position: anchor.position
    });
    activeInfoWindow.open(map, anchor instanceof google.maps.marker.AdvancedMarkerElement ? anchor : null);
}

async function showFacilityInfoWindow(f, anchor, accent) {
    if (activeInfoWindow) activeInfoWindow.close();

    const { InfoWindow } = await importLibrary('maps');
    const accentHex = tokenColor(accent);
    const inkHex = tokenColor('ink');
    const mutedHex = tokenColor('muted');
    const surfaceHex = tokenColor('surface');
    const dangerHex = tokenColor('danger');
    const amberHex = tokenColor('amber');

    const addressHtml = f.address
        ? `<p style="margin:4px 0 8px;font-size:12px;color:${mutedHex}">${f.address}</p>` : '';

    let ratingHtml = '';
    if (f.rating) {
        const stars = Math.round(f.rating);
        const filled = '★'.repeat(stars);
        const empty = '☆'.repeat(5 - stars);
        const count = f.user_rating_count ? ` (${f.user_rating_count.toLocaleString()})` : '';
        ratingHtml = `<p style="margin:4px 0;font-size:13px;color:${mutedHex}">
            <span style="color:${amberHex}">${filled}${empty}</span>
            <span style="margin-left:4px">${f.rating.toFixed(1)}${count}</span>
        </p>`;
    }

    let statusHtml = '';
    if (f.business_status && f.business_status !== 'OPERATIONAL') {
        statusHtml = `<p style="margin:4px 0;font-size:11px;font-weight:700;color:${dangerHex}">${f.business_status.replace(/_/g, ' ')}</p>`;
    }

    const descriptionHtml = f.details?.description
        ? `<p style="margin:8px 0;font-size:13px;line-height:1.5;color:${mutedHex}">${f.details.description}</p>` : '';

    const detailRows = f.details
        ? Object.entries(f.details)
            .filter(([k, v]) => k !== 'description' && v && String(v).toLowerCase() !== 'n/a')
            .map(([k, v]) => `<p style="margin:3px 0;font-size:12px;color:${mutedHex}"><strong style="color:${inkHex}">${k}:</strong> ${v}</p>`)
            .join('') : '';

    const websiteHtml = f.website
        ? `<a href="${f.website}" target="_blank" style="font-size:13px;color:${accentHex};font-weight:700;text-decoration:none;display:block;margin-top:8px">Visit Website ↗</a>` : '';

    const content = `
        <div style="color:${inkHex};background:${surfaceHex};max-width:280px;font-family:system-ui,sans-serif;padding:4px">
            <b style="font-size:15px;font-weight:700;display:block;margin-bottom:2px">${f.name}</b>
            <span style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:${accentHex}">${f.type || 'Facility'}</span>
            ${addressHtml}${ratingHtml}${statusHtml}${descriptionHtml}
            ${detailRows ? `<div style="background:${accentHex}18;padding:8px;border-radius:0 8px 8px 0;border-left:3px solid ${accentHex};margin:8px 0">${detailRows}</div>` : ''}
            ${websiteHtml}
        </div>`;

    activeInfoWindow = new InfoWindow({ content, position: anchor.position });
    activeInfoWindow.open(map, anchor);
}

function clearPilotCircle() {
    if (pilotCircle) { pilotCircle.setMap(null); pilotCircle = null; }
    if (pilotCenterMarker) { pilotCenterMarker.map = null; pilotCenterMarker = null; }
    if (pilotRadiusMarker) { pilotRadiusMarker.map = null; pilotRadiusMarker = null; }
}

function clearRecommendationMarkers() {
    recommendationMarkers.forEach(({ marker }) => marker.map = null);
    recommendationMarkers = [];
    document.getElementById('pilot-controls').classList.add('hidden');
}

function clearRecommendations() {
    clearRecommendationMarkers();
    // Tear down any in-flight pilot research streams/polls
    if (_pilotEventSource) { _pilotEventSource.close(); _pilotEventSource = null; }
    if (_pilotProgressES) { _pilotProgressES.close(); _pilotProgressES = null; }
    if (_pilotPoll) { clearInterval(_pilotPoll); _pilotPoll = null; }
}

async function renderPilotCircle() {
    if (!map || !currentVoyage) return;
    if (pilotCircle) return; // Already rendered; avoid destroying an active drag handle
    if (pilotCenterMarker) pilotCenterMarker.map = null;
    if (pilotRadiusMarker) pilotRadiusMarker.map = null;

    const isDefaultSahara = Number.isFinite(currentVoyage.latitude) && Number.isFinite(currentVoyage.longitude) &&
        Math.abs(currentVoyage.latitude - 20) < 1e-4 && Math.abs(currentVoyage.longitude - 0) < 1e-4;

    if (!Number.isFinite(currentVoyage.latitude) || !Number.isFinite(currentVoyage.longitude) || isDefaultSahara) {
        const geocodeQuery = (currentVoyage.location_name || currentVoyage.title || '').trim();
        if (geocodeQuery) {
            try {
                const { Geocoder } = await importLibrary("geocoding");
                const geocoder = new Geocoder();
                const res = await geocoder.geocode({ address: geocodeQuery });
                if (res.results && res.results.length > 0) {
                    const loc = res.results[0].geometry.location;
                    currentVoyage.latitude = loc.lat();
                    currentVoyage.longitude = loc.lng();
                    if (!currentVoyage.location_name) {
                        currentVoyage.location_name = geocodeQuery;
                    }
                    syncToBackend();
                }
            } catch (e) {
                console.warn("Failed to geocode voyage location/title for pilot circle", e);
            }
        }
        if (!Number.isFinite(currentVoyage.latitude) || !Number.isFinite(currentVoyage.longitude)) {
            const fallbackCenter = map.getCenter ? map.getCenter() : null;
            if (fallbackCenter) {
                const cLat = typeof fallbackCenter.lat === 'function' ? fallbackCenter.lat() : fallbackCenter.lat;
                const cLng = typeof fallbackCenter.lng === 'function' ? fallbackCenter.lng() : fallbackCenter.lng;
                if (Number.isFinite(cLat) && Number.isFinite(cLng)) {
                    currentVoyage.latitude = cLat;
                    currentVoyage.longitude = cLng;
                }
            }
        }
        if (!Number.isFinite(currentVoyage.latitude) || !Number.isFinite(currentVoyage.longitude)) {
            return;
        }
    }

    const { Circle } = await importLibrary("maps");
    const { AdvancedMarkerElement, PinElement } = await importLibrary("marker");
    const { spherical } = await importLibrary("geometry");
    
    // 60 nm default = 111120 meters
    const radiusMeters = currentVoyage.search_radius ? currentVoyage.search_radius * 1852 : 111120;
    const center = { lat: currentVoyage.latitude, lng: currentVoyage.longitude };

    // Add Pilot Range Circle — sky-tinted ring
    const skyColor = tokenColor('sky') || '#1A5BCE';
    pilotCircle = new Circle({
        strokeColor: skyColor,
        strokeOpacity: 0.6,
        strokeWeight: 2.5,
        fillColor: skyColor,
        fillOpacity: 0.06,
        map: map,
        center: center,
        radius: radiusMeters,
        clickable: false,
        draggable: false,
        editable: false,
        zIndex: 5
    });

    // Add Center Dot and Label
    const centerContainer = document.createElement('div');
    centerContainer.className = 'pilot-center-container';

    const centerDot = document.createElement('div');
    centerDot.style.cssText = 'width:14px;height:14px;border-radius:50%;background:var(--sky);border:2.5px solid var(--surface);box-shadow:0 2px 6px rgba(0,0,0,.3)';
    centerContainer.appendChild(centerDot);

    const label = document.createElement('div');
    label.className = 'pilot-radius-label';
    centerContainer.appendChild(label);

    pilotCenterMarker = new AdvancedMarkerElement({
        map: map,
        position: center,
        content: centerContainer,
        title: "Research Center",
        gmpDraggable: true,
        zIndex: 10
    });

    // Add Radius Handle (on the East edge)
    const radiusHandleDot = document.createElement('div');
    radiusHandleDot.style.cssText = 'width:12px;height:12px;border-radius:50%;background:var(--surface);border:2.5px solid var(--sky);box-shadow:0 2px 6px rgba(0,0,0,.3);cursor:ew-resize';

    const edgePos = spherical.computeOffset(center, radiusMeters, 90);
    pilotRadiusMarker = new AdvancedMarkerElement({
        map: map,
        position: edgePos,
        content: radiusHandleDot,
        title: "Resize Research Area",
        gmpDraggable: true,
        zIndex: 11
    });

    const updateRadiusDisplay = () => {
        if (!pilotCircle) return;
        const rMeters = pilotCircle.getRadius();
        const rNm = Math.round(rMeters / 1852);
        label.textContent = `${rNm} nm`;
    };

    // Sync Center Marker -> Circle & Radius Marker
    pilotCenterMarker.addListener('drag', (e) => {
        const newCenter = e.latLng;
        const currentRadius = pilotCircle.getRadius();
        pilotCircle.setCenter(newCenter);
        pilotRadiusMarker.position = spherical.computeOffset(newCenter, currentRadius, 90);
        currentVoyage.latitude = newCenter.lat();
        currentVoyage.longitude = newCenter.lng();
        updateRadiusDisplay();
    });

    // Sync Radius Marker -> Circle Radius
    pilotRadiusMarker.addListener('drag', (e) => {
        const c = pilotCircle.getCenter();
        const newRadius = spherical.computeDistanceBetween(c, e.latLng);
        pilotCircle.setRadius(newRadius);
        currentVoyage.search_radius = Math.round(newRadius / 1852);
        updateRadiusDisplay();
    });

    pilotCenterMarker.addListener('dragend', () => syncToBackend());
    pilotRadiusMarker.addListener('dragend', () => syncToBackend());

    updateRadiusDisplay();
}

window.addRecommendationToItinerary = async function(recId, endpoint = null) {
    const rec = voyageRecommendations.find(r => String(r.id) === String(recId));
    if (!rec) return;

    if (!currentVoyage || !currentVoyage.start_date || !currentVoyage.end_date) {
        showNotification('Planning Mode Required', 'Please set voyage dates before adding specific spots to your daily itinerary.');
        return;
    }

    const { targetDate, dayNum, endpoint: autoEndpoint } = resolveActiveTargetDateAndEndpoint();
    if (!targetDate) {
        showNotification('Notice', "No dates available in your voyage!");
        return;
    }

    const mode = endpoint || autoEndpoint;
    const existingStop = currentStops.find(s => s.target_date && s.target_date.startsWith(targetDate));
    const recPrecise = `${rec.name}, ${rec.type || 'Spot'}`;
    let stopData;

    if (mode === 'start') {
        const hasRealEnd = Boolean(existingStop && !isDayStartOnly(existingStop) && getDayEndCoords(existingStop));
        const endCoords = hasRealEnd ? getDayEndCoords(existingStop) : { lat: rec.latitude, lng: rec.longitude };
        const endName = hasRealEnd ? (existingStop.end_location_name || existingStop.location_name || '') : '';
        const endPrecise = hasRealEnd ? (existingStop.end_precise_location || existingStop.precise_location || '') : '';
        stopData = {
            target_date: targetDate + 'T00:00:00Z',
            day_type: existingStop?.day_type || 'landfall',
            start_location_name: rec.name,
            start_precise_location: recPrecise,
            start_latitude: rec.latitude,
            start_longitude: rec.longitude,
            end_location_name: endName,
            end_precise_location: endPrecise,
            end_latitude: endCoords.lat,
            end_longitude: endCoords.lng,
            location_name: endName || rec.name,
            precise_location: endPrecise || recPrecise,
            latitude: endCoords.lat,
            longitude: endCoords.lng,
            search_radius: existingStop?.search_radius || 5,
            search_radius_unit: existingStop?.search_radius_unit || 'nm',
            notes: existingStop?.notes || rec.description || ''
        };
    } else {
        const existingStartCoords = existingStop ? getDayStartCoords(existingStop) : null;
        const chainedStart = !existingStartCoords ? resolveDefaultDayStart(targetDate) : null;
        const startName = existingStartCoords
            ? (existingStop.start_location_name || existingStop.location_name || rec.name)
            : (chainedStart ? chainedStart.start_location_name : rec.name);
        const startPrecise = existingStartCoords
            ? (existingStop.start_precise_location || existingStop.precise_location || recPrecise)
            : (chainedStart ? chainedStart.start_precise_location : recPrecise);
        const startLat = existingStartCoords
            ? existingStartCoords.lat
            : (chainedStart ? chainedStart.start_latitude : rec.latitude);
        const startLng = existingStartCoords
            ? existingStartCoords.lng
            : (chainedStart ? chainedStart.start_longitude : rec.longitude);

        stopData = {
            target_date: targetDate + 'T00:00:00Z',
            day_type: existingStop?.day_type || 'landfall',
            start_location_name: startName,
            start_precise_location: startPrecise,
            start_latitude: startLat,
            start_longitude: startLng,
            end_location_name: rec.name,
            end_precise_location: recPrecise,
            end_latitude: rec.latitude,
            end_longitude: rec.longitude,
            location_name: rec.name,
            precise_location: recPrecise,
            latitude: rec.latitude,
            longitude: rec.longitude,
            search_radius: existingStop?.search_radius || 5,
            search_radius_unit: existingStop?.search_radius_unit || 'nm',
            notes: existingStop?.notes || rec.description || ''
        };
    }

    try {
        if (existingStop) {
            const updated = await API.updateDay(existingStop.id, stopData);
            const idx = currentStops.findIndex(s => s.id === existingStop.id);
            if (idx !== -1) currentStops[idx] = updated;
        } else {
            const created = await API.createDay(currentVoyage.id, stopData);
            currentStops.push(created);
        }

        if (activeInfoWindow) {
            activeInfoWindow.close();
            activeInfoWindow = null;
        }

        const dayLabel = isDayTrip(currentVoyage) ? 'Trip' : `Day ${dayNum}`;
        if (mode === 'start' && isDayStartOnly(stopData)) {
            selectedDate = targetDate;
            selectedDayEndpoint = 'end';
            showNotification(`${dayLabel} Start Set`, `Departure set to ${rec.name}. Now select ${dayLabel}'s End destination.`);
        } else {
            const nextDate = new Date(targetDate + 'T00:00:00Z');
            nextDate.setUTCDate(nextDate.getUTCDate() + 1);
            const nextStr = nextDate.toISOString().split('T')[0];
            const endStr = new Date(currentVoyage.end_date).toISOString().split('T')[0];
            if (nextStr <= endStr) {
                selectedDate = nextStr;
                selectedDayEndpoint = 'end';
            } else {
                selectedDate = targetDate;
                selectedDayEndpoint = 'end';
            }
            showNotification('Success', `Set ${dayLabel} ${mode === 'start' ? 'Start' : 'End'} to ${rec.name}.`);
        }

        renderItinerary();
        await renderMapStops();
        await checkItineraryFullness(true);
    } catch (err) {
        console.error(err);
        showNotification('Error', 'Failed to add recommendation to itinerary');
    }
};

function renderItinerary() {
    const list = document.getElementById('itinerary-list');
    list.innerHTML = '';
    
    if (!currentVoyage.start_date || !currentVoyage.end_date) {
        if (isPilotResearching) {
            const card = document.createElement('div');
            card.className = 'np-research-card';

            const top = document.createElement('div');
            top.className = 'np-research-card__top';
            const spinner = document.createElement('span');
            spinner.className = 'material-symbols-outlined spin np-research-card__icon';
            spinner.textContent = 'explore';
            const lbl = document.createElement('span');
            lbl.className = 'np-research-card__label';
            lbl.textContent = 'Researching area…';
            top.appendChild(spinner);
            top.appendChild(lbl);
            card.appendChild(top);

            const stepsToShow = pilotProgressSteps.length > 0 ? pilotProgressSteps : [
                { label: 'Starting Local Pilot research…', state: 'active' }
            ];
            card.appendChild(Stepper({ steps: stepsToShow }));
            list.appendChild(card);
            return;
        }

        if (voyageRecommendations && voyageRecommendations.length > 0) {
            // Show Discovery Results in Sidebar
            const header = document.createElement('div');
            header.className = 'p-sm border-b text-gray font-xs uppercase tracking-wider';
            header.textContent = 'Recommended Hubs & Spots';
            list.appendChild(header);

            voyageRecommendations.forEach(rec => {
                const accent = markerAccent(rec.type);
                const tl = (rec.type || '').toLowerCase();
                let recIcon = 'location_on';
                if (tl.includes('anchor')) recIcon = 'anchor';
                else if (tl.includes('moor')) recIcon = 'crisis_alert';
                else if (tl.includes('hub') || tl.includes('marina')) recIcon = 'hub';

                const el = document.createElement('div');
                el.className = 'day-item day-item--stacked';
                el.style.setProperty('--accent', `var(--${accent})`);
                el.innerHTML = DOMPurify.sanitize(`
                    <div class="rec-header">
                        <span class="material-symbols-outlined rec-icon">${recIcon}</span>
                        <span class="rec-name">${displayLocationName(rec.name)}</span>
                        <span class="rec-badge">${rec.type || 'Spot'}</span>
                    </div>
                    ${rec.description ? `<p class="rec-description">${rec.description}</p>` : ''}
                    ${rec.reasoning ? `
                        <div class="pilot-reasoning">
                            <p><strong>Pilot's Reasoning:</strong> "${rec.reasoning}"</p>
                        </div>` : ''}
                `);
                el.onclick = () => {
                    if (map) {
                        map.panTo({lat: rec.latitude, lng: rec.longitude});
                        map.setZoom(15);
                    }
                };
                list.appendChild(el);
            });

            const redoContainer = document.createElement('div');
            redoContainer.className = 'p-md text-center';
            redoContainer.innerHTML = '<p class="text-gray mb-md">Results looking stale? <b>Re-run Local Pilot Research</b> to refresh hubs and spots for this area.</p>';
            const redoBtn = document.createElement('button');
            redoBtn.className = 'btn secondary w-full';
            redoBtn.innerHTML = '<span class="material-symbols-outlined icon-align">refresh</span> Re-run Local Pilot Research';
            redoBtn.onclick = () => handlePilotSuggestionsClick();
            redoContainer.appendChild(redoBtn);
            list.appendChild(redoContainer);
            return;
        }

        const container = document.createElement('div');
        container.className = 'p-md text-center';
        container.innerHTML = '<p class="text-gray mb-md">Use <b>Local Pilot Research</b> to explore the area. Set dates when you\'re ready to plan your daily itinerary.</p>';
        
        const btn = document.createElement('button');
        btn.className = 'btn secondary w-full';
        btn.innerHTML = '<span class="material-symbols-outlined icon-align">auto_awesome</span> Run Local Pilot Research';
        btn.onclick = () => handlePilotSuggestionsClick();
        
        container.appendChild(btn);
        list.appendChild(container);
        return;
    }

    if (isPilotResearching) {
        const card = document.createElement('div');
        card.className = 'np-research-card';

        const top = document.createElement('div');
        top.className = 'np-research-card__top';
        const spinner = document.createElement('span');
        spinner.className = 'material-symbols-outlined spin np-research-card__icon';
        spinner.textContent = 'explore';
        const lbl = document.createElement('span');
        lbl.className = 'np-research-card__label';
        lbl.textContent = 'Researching area…';
        top.appendChild(spinner);
        top.appendChild(lbl);
        card.appendChild(top);

        const stepsToShow = pilotProgressSteps.length > 0 ? pilotProgressSteps : [
            { label: 'Starting Local Pilot research…', state: 'active' }
        ];
        card.appendChild(Stepper({ steps: stepsToShow }));
        list.appendChild(card);
    }

    // §5.6 — Research-all in progress card
    if (isResearchAllRunning) {
        const card = document.createElement('div');
        card.className = 'np-research-card';

        const top = document.createElement('div');
        top.className = 'np-research-card__top';
        const spinner = document.createElement('span');
        spinner.className = 'material-symbols-outlined spin np-research-card__icon';
        spinner.textContent = 'travel_explore';
        const lbl = document.createElement('span');
        lbl.className = 'np-research-card__label';
        lbl.textContent = 'Researching all stops…';
        top.appendChild(spinner);
        top.appendChild(lbl);
        card.appendChild(top);

        const stepsToShow = researchAllProgressSteps.length > 0 ? researchAllProgressSteps : [
            { label: 'Starting full voyage research…', state: 'active' }
        ];
        card.appendChild(Stepper({ steps: stepsToShow }));
        list.appendChild(card);
        return;
    }

    // §5.7 — Research complete success banner
    if (lastKnownResearchDone) {
        const banner = document.createElement('div');
        banner.className = 'np-research-banner';

        const bannerTop = document.createElement('div');
        bannerTop.className = 'np-research-banner__top';
        const checkIcon = document.createElement('span');
        checkIcon.className = 'material-symbols-outlined np-research-banner__icon';
        checkIcon.textContent = 'check_circle';
        const bannerText = document.createElement('div');
        bannerText.className = 'np-research-banner__text';
        const bannerTitle = document.createElement('span');
        bannerTitle.className = 'np-research-banner__title';
        bannerTitle.textContent = 'Research complete';
        bannerText.appendChild(bannerTitle);
        bannerTop.appendChild(checkIcon);
        bannerTop.appendChild(bannerText);
        banner.appendChild(bannerTop);

        list.appendChild(banner);
    }

    let currentDate = new Date(currentVoyage.start_date);
    const endDate = new Date(currentVoyage.end_date);
    let dayIndex = 0;

    while (currentDate <= endDate) {
        const dateStr = currentDate.toISOString().split('T')[0];
        const stop = currentStops.find(s => s.target_date.startsWith(dateStr));
        const isSelected = selectedDate === dateStr;
        const accent = VOYAGE_ACCENTS[dayIndex % VOYAGE_ACCENTS.length];
        const dayNum = dayIndex + 1;
        const dateLabel = currentDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

        // Passage points are at-sea transit days with no landfall — render them as a
        // continuous dotted leg with a transit indicator rather than a harbour card.
        const dayType = stop ? (stop.day_type || stop.stop_type || 'landfall') : 'landfall';
        const isPassage = Boolean(stop && dayType === 'passage_point');
        // A day trip has exactly one stop and no "Day N of M" concept — its
        // one card gets a simpler treatment (no day number, no repeated date
        // chip since the trip date is already shown in the itinerary header).
        const isDayTripCard = isDayTrip(currentVoyage);

        const el = document.createElement('div');
        el.className = ['np-stop-card', isSelected && 'np-stop-card--selected', isPassage && 'np-stop-card--passage'].filter(Boolean).join(' ');
        el.style.setProperty('--accent', isPassage ? 'var(--muted)' : `var(--${accent})`);

        // Accent circle — numbered for landfalls, a transit/compass glyph for
        // passages, and a sailing glyph (no number) for a day trip's single stop.
        const num = document.createElement('div');
        num.className = 'np-stop-card__num';
        num.setAttribute('aria-hidden', 'true');
        if (isPassage) {
            const icon = document.createElement('span');
            icon.className = 'material-symbols-outlined';
            icon.textContent = 'explore';
            num.appendChild(icon);
        } else if (isDayTripCard) {
            const icon = document.createElement('span');
            icon.className = 'material-symbols-outlined';
            icon.textContent = 'sailing';
            num.appendChild(icon);
        } else {
            num.textContent = dayNum;
        }
        el.appendChild(num);

        // Middle: header row (date chip on left + action icons on right), full-width title, and uniform S/E chips
        const mid = document.createElement('div');
        mid.className = 'np-stop-card__info';

        const headerRow = document.createElement('div');
        headerRow.className = 'np-stop-card__header';

        if (!isDayTripCard) {
            const dateChip = document.createElement('span');
            dateChip.className = 'np-stop-card__date';
            dateChip.textContent = dateLabel;
            headerRow.appendChild(dateChip);
        } else {
            const spacer = document.createElement('span');
            headerRow.appendChild(spacer);
        }

        if (stop || !isPassage) {
            const actions = document.createElement('div');
            actions.className = 'np-stop-card__actions';

            if (!isPassage) {
                const btnEditDay = document.createElement('button');
                btnEditDay.className = 'btn-icon edit-stop';
                btnEditDay.title = 'Edit Start & End Locations';
                btnEditDay.innerHTML = '<span class="material-symbols-outlined">edit</span>';
                btnEditDay.addEventListener('click', (e) => {
                    e.stopPropagation();
                    openVoyageDayModal(stop, dateStr, dayNum);
                });
                actions.appendChild(btnEditDay);
            }

            if (stop) {
                const btnResearch = document.createElement('button');
                btnResearch.className = 'btn-icon research';
                btnResearch.title = isPassage ? 'Passage weather & tides' : 'Research';
                btnResearch.dataset.stopId = stop.id;
                btnResearch.innerHTML = `<span class="material-symbols-outlined">${isPassage ? 'partly_cloudy_day' : 'science'}</span>`;
                btnResearch.addEventListener('click', (e) => {
                    e.stopPropagation();
                    handleResearchClick(stop, btnResearch);
                });
                actions.appendChild(btnResearch);

                if (!isPassage) {
                    const btnDelete = document.createElement('button');
                    btnDelete.className = 'btn-icon delete-stop';
                    btnDelete.title = 'Delete Stop';
                    btnDelete.innerHTML = '<span class="material-symbols-outlined">delete</span>';
                    btnDelete.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        showNotification('Delete Day', `Remove day ending at ${getDayEndName(stop) || getDayStartName(stop)}?`, [
                            {
                                label: 'Remove',
                                type: 'danger',
                                hideClose: true,
                                callback: async () => {
                                    try {
                                        await API.deleteDay(stop.id);
                                        currentStops = currentStops.filter(s => s.id !== stop.id);
                                        briefingCache.delete(stop.id);
                                        renderItinerary();
                                        renderMapStops();
                                        await checkItineraryFullness(true);
                                    } catch (err) {
                                        console.error(err);
                                        showNotification('Error', 'Failed to delete stop');
                                    }
                                }
                            },
                            {
                                label: 'Cancel',
                                type: 'secondary'
                            }
                        ]);
                    });
                    actions.appendChild(btnDelete);
                }
            }

            headerRow.appendChild(actions);
        }

        mid.appendChild(headerRow);

        const loc = document.createElement('span');
        loc.className = ['np-stop-card__loc', (!stop || isDayStartOnly(stop)) && 'np-stop-card__loc--empty', isPassage && 'np-stop-card__loc--passage'].filter(Boolean).join(' ');
        if (isPassage) {
            loc.textContent = 'At-sea passage';
            mid.appendChild(loc);
        } else {
            const chainedStart = !stop ? resolveDefaultDayStart(dateStr) : null;
            const rawStart = stop ? getDayStartName(stop) : (chainedStart ? displayLocationName(chainedStart.start_location_name) : '');
            const rawEnd = stop ? getDayEndName(stop) : '';
            const startName = rawStart ? rawStart.split(',')[0].trim() : '';
            const endName = rawEnd ? rawEnd.split(',')[0].trim() : '';

            if (startName && endName) {
                loc.textContent = (startName !== endName && !isSameStartAndEnd(stop))
                    ? `${startName} → ${endName}`
                    : endName;
            } else if (startName) {
                loc.textContent = `${startName} → Select destination…`;
            } else if (endName) {
                loc.textContent = endName;
            } else {
                loc.textContent = 'Select start & end…';
            }
            mid.appendChild(loc);

            const endpointsWrap = document.createElement('div');
            endpointsWrap.className = 'np-stop-card__endpoints';

            const activeEndpointForCard = isSelected ? selectedDayEndpoint : null;
            const makeEndpointBtn = (role, labelText, hasValue) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'np-stop-card__endpoint-btn';
                const isRoleActive = activeEndpointForCard === role;
                btn.style.background = isRoleActive ? 'var(--sky)' : 'var(--surface-2, rgba(128,128,128,0.12))';
                btn.style.color = isRoleActive ? '#fff' : (hasValue ? 'var(--ink)' : 'var(--muted)');
                btn.style.border = '1px solid ' + (isRoleActive ? 'var(--sky)' : 'rgba(128,128,128,0.25)');
                btn.title = `Click to select ${role === 'start' ? 'Start' : 'End'} point on map or from recommendations`;
                const badge = document.createElement('strong');
                badge.textContent = role === 'start' ? 'S:' : 'E:';
                const txt = document.createElement('span');
                txt.textContent = labelText;
                btn.appendChild(badge);
                btn.appendChild(txt);
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    selectDate(dateStr, role);
                });
                return btn;
            };

            endpointsWrap.appendChild(makeEndpointBtn('start', startName || 'Select start…', Boolean(startName)));
            endpointsWrap.appendChild(makeEndpointBtn('end', endName || 'Select end…', Boolean(endName)));
            mid.appendChild(endpointsWrap);

            const dayStopovers = stop ? getDayStopovers(stop) : [];
            if (dayStopovers.length > 0) {
                const stopoversWrap = document.createElement('div');
                stopoversWrap.className = 'np-stop-card__stopovers';
                dayStopovers.forEach((sv, svIdx) => {
                    const chip = document.createElement('span');
                    chip.className = 'np-stop-card__stopover-chip';

                    const labelBtn = document.createElement('button');
                    labelBtn.type = 'button';
                    labelBtn.className = 'np-stop-card__stopover-label';
                    labelBtn.title = `Stopover: ${sv.name} (click to view on map or edit)`;
                    const viaTag = document.createElement('strong');
                    viaTag.textContent = 'Via:';
                    const viaName = document.createElement('span');
                    viaName.textContent = (sv.name || 'Stopover').split(',')[0].trim();
                    labelBtn.appendChild(viaTag);
                    labelBtn.appendChild(viaName);
                    labelBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (map && sv.latitude && sv.longitude) {
                            map.panTo({ lat: sv.latitude, lng: sv.longitude });
                            if ((map.getZoom() || 0) < 12) map.setZoom(13);
                        }
                        openVoyageDayModal(stop, dateStr, dayNum);
                    });

                    const removeBtn = document.createElement('button');
                    removeBtn.type = 'button';
                    removeBtn.className = 'np-stop-card__stopover-remove';
                    removeBtn.setAttribute('aria-label', `Remove stopover ${sv.name || ''}`);
                    removeBtn.title = 'Remove stopover';
                    removeBtn.textContent = '×';
                    removeBtn.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        const remaining = dayStopovers.filter((_, idx) => idx !== svIdx);
                        try {
                            const updated = await API.updateDay(stop.id, {
                                ...stop,
                                stopovers: remaining
                            });
                            const sIdx = currentStops.findIndex(s => s.id === stop.id);
                            if (sIdx !== -1) currentStops[sIdx] = updated;
                            renderItinerary();
                            await renderMapStops();
                        } catch (err) {
                            console.error(err);
                            showNotification('Error', 'Failed to remove stopover');
                        }
                    });

                    chip.appendChild(labelBtn);
                    chip.appendChild(removeBtn);
                    stopoversWrap.appendChild(chip);
                });
                mid.appendChild(stopoversWrap);
            }
        }
        el.appendChild(mid);

        if (stop) {
            {

            // Weather + tide chips if briefing is cached (shown for passages too —
            // offshore wind/conditions are exactly what a transit day needs).
            const cached = briefingCache.get(stop.id);
            if (cached) {
                const w = cached.weather_summary || {};
                const chips = document.createElement('div');
                chips.className = 'np-stop-card__chips';
                if (w.condition && w.condition !== 'N/A') {
                    const wChip = document.createElement('span');
                    wChip.className = 'np-stop-card__chip';
                    wChip.style.setProperty('--accent', 'var(--sky)');
                    wChip.textContent = w.condition;
                    chips.appendChild(wChip);
                }
                if (w.wind_speed_kt) {
                    const windChip = document.createElement('span');
                    windChip.className = 'np-stop-card__chip';
                    windChip.style.setProperty('--accent', 'var(--teal)');
                    const deg = directionToDegrees(w.wind_direction);
                    const scale = getWindScale(w.wind_speed_kt) * 0.7;
                    if (w.wind_direction) {
                        const svgWrapper = document.createElement('span');
                        svgWrapper.style.cssText = 'width:14px;height:14px;display:inline-block;vertical-align:middle;margin-right:2px';
                        svgWrapper.innerHTML = getWindArrowSVG(deg, scale);
                        windChip.appendChild(svgWrapper);
                        windChip.appendChild(document.createTextNode(`${w.wind_speed_kt}kt`));
                    } else {
                        windChip.textContent = `💨 ${w.wind_speed_kt}kt`;
                    }
                    chips.appendChild(windChip);
                }
                if (chips.children.length > 0) {
                    mid.appendChild(chips);
                }
            }
            }
        }

        el.addEventListener('click', () => selectDate(dateStr));
        list.appendChild(el);
        dayIndex++;
        
        currentDate.setUTCDate(currentDate.getUTCDate() + 1);
    }

    // Pagination Controls
    const paginationControls = document.createElement('div');
    paginationControls.className = 'flex justify-center align-center gap-md mt-md p-sm';
    
    const prevBtn = document.createElement('button');
    prevBtn.className = 'btn secondary';
    prevBtn.disabled = currentStopPage === 1;
    prevBtn.innerHTML = '<span class="material-symbols-outlined">chevron_left</span>';
    prevBtn.onclick = () => {
        if (currentStopPage > 1) {
            currentStopPage--;
            loadStops();
        }
    };

    const pageLabel = document.createElement('span');
    pageLabel.className = 'text-gray font-sm';
    pageLabel.textContent = `Stops Page ${currentStopPage}`;

    const nextBtn = document.createElement('button');
    nextBtn.className = 'btn secondary';
    nextBtn.disabled = currentStops.length < STOP_PAGE_LIMIT;
    nextBtn.innerHTML = '<span class="material-symbols-outlined">chevron_right</span>';
    nextBtn.onclick = () => {
        currentStopPage++;
        loadStops();
    };

    paginationControls.appendChild(prevBtn);
    paginationControls.appendChild(pageLabel);
    paginationControls.appendChild(nextBtn);

    if (currentStops.length > 0 || currentStopPage > 1) {
        list.appendChild(paginationControls);
    }

    // Research all stops control — always visible at the bottom of the dated itinerary
    const researchAllContainer = document.createElement('div');
    researchAllContainer.className = 'p-md text-center border-t mt-md';
    const researchAllBtn = document.createElement('button');
    researchAllBtn.className = 'btn secondary w-full';
    researchAllBtn.onclick = () => handleResearchAll(true);
    if (lastKnownResearchDone) {
        researchAllContainer.innerHTML = '<p class="text-gray mb-md">Want fresher stop data? <b>Re-run Stop Research</b> to refresh weather, tides, and local charts for every stop.</p>';
        researchAllBtn.innerHTML = '<span class="material-symbols-outlined icon-align">travel_explore</span> Re-run Stop Research';
    } else if (lastKnownItineraryFull) {
        researchAllContainer.innerHTML = '<p class="text-gray mb-md"><b>Itinerary complete!</b> Run stop research to get weather, tides, and pilot info for every stop.</p>';
        researchAllBtn.innerHTML = '<span class="material-symbols-outlined icon-align">travel_explore</span> Run Stop Research';
    } else {
        researchAllContainer.innerHTML = '<p class="text-gray mb-md">Add stops for each day, then run stop research to fetch weather, tides, and local charts.</p>';
        researchAllBtn.innerHTML = '<span class="material-symbols-outlined icon-align">travel_explore</span> Run Stop Research';
        researchAllBtn.disabled = true;
    }
    researchAllContainer.appendChild(researchAllBtn);
    list.appendChild(researchAllContainer);

    // Extend timeline — adds a day to the voyage and recomputes at-sea passage legs.
    const extendContainer = document.createElement('div');
    extendContainer.className = 'p-md text-center';
    const extendBtn = document.createElement('button');
    extendBtn.id = 'btn-extend-timeline';
    extendBtn.className = 'btn secondary w-full';
    extendBtn.type = 'button';
    extendBtn.innerHTML = '<span class="material-symbols-outlined icon-align">explore</span> Add Day to Passage';
    extendBtn.onclick = () => handleExtendTimeline(extendBtn);
    extendContainer.appendChild(extendBtn);
    list.appendChild(extendContainer);

}

// handleExtendTimeline lengthens the current voyage by one day and refreshes the itinerary,
// which surfaces any newly interpolated at-sea passage points.
async function handleExtendTimeline(button) {
    if (!currentVoyage) return;
    const original = button.innerHTML;
    button.disabled = true;
    button.innerHTML = '<span class="material-symbols-outlined spin icon-align">explore</span> Extending…';
    try {
        const result = await API.extendVoyage(currentVoyage.id, { additionalDays: 1 });
        if (result && result.voyage) {
            currentVoyage = result.voyage;
        }
        await loadStops(); // refreshes both the itinerary list and the map
        const added = result && result.passage_points ? result.passage_points : 0;
        showNotification('Timeline extended', added > 0
            ? `Added a day and generated ${added} at-sea passage point${added === 1 ? '' : 's'}.`
            : 'Added a day to the voyage.');
    } catch (err) {
        console.error(err);
        showNotification('Error', 'Failed to extend the timeline.');
    } finally {
        button.disabled = false;
        button.innerHTML = original;
    }
}

async function handleResearchClick(stop, button) {
    const originalContent = button.innerHTML;
    
    try {
        const existing = await API.getBriefing(stop.id);
        if (existing) {
            showBriefing(existing);
            return;
        }

        // Show Modal Immediately with loading state
        const modal = document.getElementById('modal-briefing');
        const content = document.getElementById('briefing-content');
        const modalOverlay = document.getElementById('modal-overlay');

        content.innerHTML = '';
        const loadCard = document.createElement('div');
        loadCard.className = 'np-research-card np-research-card--modal';

        const loadTop = document.createElement('div');
        loadTop.className = 'np-research-card__top';
        const loadSpinner = document.createElement('span');
        loadSpinner.className = 'material-symbols-outlined spin np-research-card__icon';
        loadSpinner.textContent = 'explore';
        const loadLbl = document.createElement('div');
        loadLbl.className = 'np-research-card__meta';
        const loadTitle = document.createElement('span');
        loadTitle.className = 'np-research-card__label';
        loadTitle.textContent = 'Researching stop…';
        const loadSub = document.createElement('span');
        loadSub.className = 'np-research-card__sub';
        loadSub.textContent = 'Checking weather, tides, and local charts';
        loadLbl.appendChild(loadTitle);
        loadLbl.appendChild(loadSub);
        loadTop.appendChild(loadSpinner);
        loadTop.appendChild(loadLbl);
        loadCard.appendChild(loadTop);

        const stopSteps = [
            { label: `Starting research for ${getDayEndName(stop) || 'day'}…`, state: 'active' }
        ];
        loadCard.appendChild(Stepper({ steps: stopSteps }));
        content.appendChild(loadCard);

        modal.classList.remove('hidden');
        modalOverlay.classList.remove('hidden');

        button.innerHTML = '<span class="material-symbols-outlined spin">sync</span>';

        // Trigger
        const resRes = await API.triggerResearch(stop.id);

        // Start radar sweep on this stop's position
        if (map) startStopSweepSequence([stop]);

        let partialBriefing = { day_id: stop.id, stop_id: stop.id };
        // Stream progress updates
        if (resRes.session_id) {
            _stopProgressES = API.streamProgress(resRes.session_id, (evt) => {
                if (evt.stage === 'error_503') {
                    set503Callback((count) => {})(1); // Force a 503 check/notification
                    showNotification('Model Busy', 'Our AI models are currently experiencing high demand. Please try again in a few minutes.');
                    return;
                }
                if (evt && evt.message && !(typeof evt.stage === 'string' && evt.stage.startsWith('error'))) {
                    pushProgressStep(stopSteps, evt.message, evt.stage === 'done');
                    updateStepperInCard(loadCard, stopSteps);
                }
                if (evt && evt.stage === 'partial' && evt.section && evt.data) {
                    if (evt.section === 'weather') partialBriefing.weather_summary = evt.data;
                    else if (evt.section === 'tides') partialBriefing.tides = evt.data;
                    else if (evt.section === 'sun') partialBriefing.sun_phase = evt.data;
                    else if (evt.section === 'facilities') partialBriefing.facilities = evt.data;
                    else if (evt.section === 'pilot_notes') partialBriefing.pilot_notes = evt.data;
                    else if (evt.section === 'alerts') partialBriefing.safety_alerts = evt.data;
                    try {
                        showBriefing(partialBriefing, false, { isPartial: true, progressCard: loadCard });
                    } catch (_) {}
                }
            });
        }

        // Poll
        _stopPoll = setInterval(async () => {
            try {
                const b = await API.getBriefing(stop.id);
                if (b) {
                    clearInterval(_stopPoll); _stopPoll = null;
                    if (_stopProgressES) { _stopProgressES.close(); _stopProgressES = null; }
                    clearStopSweeps();
                    button.innerHTML = originalContent;
                    await loadStops();
                    showBriefing(b);
                }
            } catch (ignore) { /* keep polling */ }
        }, 3000);

    } catch (err) {
        console.error(err);
        clearInterval(_stopPoll); _stopPoll = null;
        if (_stopProgressES) { _stopProgressES.close(); _stopProgressES = null; }
        clearStopSweeps();
        if (err.conflict) {
            showNotification('Already Running', 'Research is already in progress for this stop. Please wait for it to finish.');
            button.innerHTML = originalContent;
        } else {
            button.innerHTML = '<span class="material-symbols-outlined error">error</span>';
            setTimeout(() => button.innerHTML = originalContent, 2000);
        }
    }
}

/**
 * parseTidePoints — shared helper for tide chart functions.
 * Converts tide event data into Chart.js {x, y} points where x is hours
 * relative to midnight of targetDateStr (wall-clock local time).
 * @param {object} tideData - object with an `events` array
 * @param {string} targetDateStr - "YYYY-MM-DD" or ISO string
 * @param {number} [hourMin=-Infinity] - drop points before this hour offset
 * @param {number} [hourMax=Infinity]  - drop points after this hour offset
 */
function parseTidePoints(tideData, targetDateStr, hourMin = -Infinity, hourMax = Infinity) {
    const parseLocal = (s) => {
        if (!s) return new Date(NaN);
        const clean = s.replace('Z', '').replace(' ', 'T');
        const final = clean.length === 10 ? clean + 'T00:00:00' : clean;
        return new Date(final);
    };

    const targetStart = parseLocal(targetDateStr).getTime();
    const points = [];

    (tideData.events || []).forEach(e => {
        const d = parseLocal(e.time);
        if (!isNaN(d.getTime())) {
            const floatHours = (d.getTime() - targetStart) / (1000 * 60 * 60);
            if (floatHours >= hourMin && floatHours <= hourMax) {
                points.push({ x: floatHours, y: e.height_ft });
            }
        }
    });

    points.sort((a, b) => a.x - b.x);
    return points;
}

async function renderTideChart(canvasId, tideData, targetDateStr) {
    if (!tideData || !tideData.events) return;

    const points = parseTidePoints(tideData, targetDateStr);

    const canvasEl = document.getElementById(canvasId);
    if (!canvasEl) return;

    const Chart = await loadChart();
    if (chartInstances.has(canvasId)) { chartInstances.get(canvasId).destroy(); chartInstances.delete(canvasId); }
    const ctx = canvasEl.getContext('2d');

    const cs = getComputedStyle(document.documentElement);
    const appFont = cs.getPropertyValue('--font').trim() || 'Inter, system-ui, sans-serif';
    Chart.defaults.font.family = appFont;
    const tideLine    = cs.getPropertyValue('--chart-tide-line').trim()    || '#0077be';
    const tideFill    = cs.getPropertyValue('--chart-tide-fill').trim()    || 'rgba(0, 119, 190, 0.2)';
    const gridZero    = cs.getPropertyValue('--chart-grid-zero').trim()    || '#333333';
    const gridDefault = cs.getPropertyValue('--chart-grid-default').trim() || 'rgba(0, 0, 0, 0.1)';
    const axisText    = cs.getPropertyValue('--chart-axis-text').trim()    || '#777777';

    chartInstances.set(canvasId, new Chart(ctx, {
        type: 'line',
        data: {
            datasets: [{
                label: 'Tide Height (ft)',
                data: points,
                borderColor: tideLine,
                backgroundColor: tideFill,
                borderWidth: 2,
                tension: 0.4, // Smooth Bezier
                pointRadius: 4,
                pointHoverRadius: 6,
                fill: 'start'
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                border: { display: false },
                tooltip: {
                    callbacks: {
                        title: (context) => {
                            const val = context[0].parsed.x;
                            const hour = Math.floor(val);
                            const m = Math.round((val - hour) * 60);
                            // Handle day overflow for label
                            let label = `${hour.toString().padStart(2,'0')}:${m.toString().padStart(2,'0')}`;
                            if (hour < 0) label += " (Prev Day)";
                            if (hour >= 24) label += " (Next Day)";

                            return `Local Time: ${label}`;
                        }
                    }
                }
            },
            scales: {
                x: {
                    type: 'linear',
                    min: 0,
                    max: 24,
                    title: { display: true, text: 'Hour (Local Time)', color: axisText },
                    ticks: {
                        color: axisText,
                        stepSize: 3,
                        callback: (v) => {
                            if (v < 0 || v > 24) return '';
                            return `${v}:00`;
                        }
                    }
                },
                y: {
                    title: { display: true, text: 'Feet', color: axisText },
                    ticks: { color: axisText },
                    grid: {
                        color: (context) => {
                            if (context.tick.value === 0) {
                                return gridZero;
                            }
                            return gridDefault;
                        },
                        lineWidth: (context) => {
                            if (context.tick.value === 0) {
                                return 2; // Thicker line for zero
                            }
                            return 1;
                        }
                    }
                }
            }
        }
    }));
}

function generateHourlyTimelineHTML(weather, sun = {}) {
    const hw = weather.hourly_wind || [];
    const hwd = weather.hourly_wind_dir || [];
    const hc = weather.hourly_conditions || [];
    const ht = weather.hourly_temp || [];
    const hg = weather.hourly_gusts || [];
    const hp = weather.hourly_precip || [];
    const hwh = weather.hourly_wave_height || [];
    const hwp = weather.hourly_wave_period || [];
    const hwd_deg = weather.hourly_wave_dir || [];

    if (!hw || hw.length === 0) return '';

    const sample = (arr, i, def = undefined) => {
        if (!arr || arr.length === 0) return def;
        if (arr.length === 24) return arr[i] !== undefined ? arr[i] : def;
        const idx = Math.min(Math.floor(i * arr.length / 24), arr.length - 1);
        return arr[idx] !== undefined ? arr[idx] : def;
    };

    // Helper: Parse HH:MM AM/PM into hour (0-23) and minute (0-59)
    const parseSunTime = (s) => {
        if (!s || typeof s !== 'string') return null;
        const parts = s.match(/(\d+):(\d+)\s*(AM|PM)/i);
        if (!parts) return null;
        let hour = parseInt(parts[1]), m = parseInt(parts[2]), ap = parts[3].toUpperCase();
        if (ap === 'PM' && hour < 12) hour += 12;
        if (ap === 'AM' && hour === 12) hour = 0;
        return { hour, min: m, total: hour + m/60, display: s };
    };

    const sunrise = parseSunTime(sun.sunrise);
    const sunset  = parseSunTime(sun.sunset);
    const celestialEvents = [
        sunrise ? { ...sunrise, icon: 'wb_twilight', label: 'Sunrise', type: 'sunrise' } : null,
        sunset ? { ...sunset, icon: 'wb_twilight', label: 'Sunset', type: 'sunset' } : null
    ].filter(Boolean).sort((a,b) => a.total - b.total);

    let nextEventIdx = 0;
    let html = '<div class="np-hourly-track">';

    for (let i = 0; i < 24; i++) {
        const hourLabel = i === 0 ? '12 AM' : i < 12 ? `${i} AM` : i === 12 ? '12 PM' : `${i-12} PM`;
        
        // Determine if it's night
        const isNight = (sunrise && sunset) ? (i < sunrise.total || i > sunset.total) : (i < 6 || i > 18);
        const colClass = 'np-hour-col' + (isNight ? ' np-hour-col--night' : '');

        const rawKt = sample(hw, i, 0);
        const kt = Math.round(rawKt);
        const windDirVal = sample(hwd, i, '');
        const deg = directionToDegrees(windDirVal);
        const scale = getWindScale(kt) * 0.7;
        const strengthClass = kt < 11 ? 'light' : kt < 22 ? 'moderate' : 'strong';
        const condVal = sample(hc, i, 'Clear');
        const tempVal = sample(ht, i, 70);
        const gustVal = sample(hg, i, 0);
        const precipVal = sample(hp, i, 0);
        const waveHVal = sample(hwh, i, 0);
        const wavePVal = sample(hwp, i, 0);
        const waveDirVal = sample(hwd_deg, i, 0);
        
        let waveHTML = '';
        if (waveHVal > 0) {
            const waveDeg = waveDirVal || 0;
            const waveCompass = degreesToCompass(waveDeg);

            waveHTML = `
                <div class="np-hour-wave-visual">
                    <div class="np-wind-forecast__arrow-bg">
                        ${getWindArrowSVG(waveDeg, 0.65, 'np-wind-forecast__arrow-svg')}
                    </div>
                    <div class="np-wind-forecast__circle">
                        <div class="np-wind-forecast__value">${waveHVal.toFixed(1)}</div>
                        <div class="np-wind-forecast__dir">ft</div>
                    </div>
                </div>
                <div class="np-hour-wave-period">${wavePVal ? Math.round(wavePVal) : '-'}s</div>
            `;
        }

        html += `
            <div class="${colClass}">
                <div class="np-hour-time">${hourLabel}</div>
                <span class="material-symbols-outlined np-hour-icon">${getIconForWeather(condVal, isNight)}</span>
                <div class="np-hour-temp">${Math.round(tempVal)}°</div>
                <div class="np-hour-wind-visual np-hour-wind-visual--${strengthClass}">
                    <div class="np-wind-forecast__arrow-bg">
                        ${getWindArrowSVG(deg, scale, 'np-wind-forecast__arrow-svg')}
                    </div>
                    <div class="np-wind-forecast__circle">
                        <div class="np-wind-forecast__value">${kt}</div>
                        ${gustVal ? `<div class="np-hour-wind-gust-inner">${Math.round(gustVal)}</div>` : ''}
                    </div>
                </div>
                <div class="np-hour-wind-dir-label">${windDirVal || '--'}</div>
                <div style="margin-top:auto; display: flex; flex-direction: column; align-items: center; gap: 4px; padding-bottom: 4px;">
                    <div style="height: 64px; display: flex; flex-direction: column; align-items: center; justify-content: center;">
                        ${waveHTML}
                    </div>
                    <div style="height: 20px; display: flex; align-items: center; justify-content: center;">
                        ${precipVal > 0 ? `<div class="np-hour-precip"><span class="material-symbols-outlined">water_drop</span>${precipVal.toFixed(1).replace(/^0/, '')}"</div>` : ''}
                    </div>
                </div>
            </div>
        `;

        // Insert celestial events that happen in this hour AFTER the hour column
        while (nextEventIdx < celestialEvents.length && celestialEvents[nextEventIdx].hour === i) {
            const ev = celestialEvents[nextEventIdx];
            html += `
                <div class="np-hour-col np-hour-col--celestial np-hour-col--${ev.type}">
                    <div class="np-hour-time">${ev.display}</div>
                    <span class="material-symbols-outlined np-hour-icon">${ev.icon}</span>
                    <div class="np-hour-temp" style="font-size:10px">${ev.label}</div>
                </div>
            `;
            nextEventIdx++;
        }
    }

    html += '</div>';
    return html;
}

function renderHourlyTimeline(weather, sun = {}) {
    const html = generateHourlyTimelineHTML(weather, sun);
    if (!html) return null;
    const timeline = document.createElement('div');
    timeline.className = 'np-hourly-timeline';
    timeline.innerHTML = html;
    return timeline;
}

async function showBriefing(briefing, doPushState = true, options = {}) {
    const { isPartial = false, progressCard = null } = options || {};
    // Cache only complete briefings so itinerary cards and re-clicks don't get stuck with partial data
    const bDayId = briefing && (briefing.day_id ?? briefing.stop_id);
    if (!isPartial && bDayId) briefingCache.set(bDayId, briefing);

    if (!isPartial && doPushState && currentVoyage && bDayId) {
        window.history.pushState({}, '', `/voyages/${currentVoyage.id}/days/${bDayId}`);
    }
    const modal = document.getElementById('modal-briefing');
    const content = document.getElementById('briefing-content');
    const btnClose = document.getElementById('btn-close-briefing');
    const btnRedo = document.getElementById('btn-redo-briefing');
    const modalOverlay = document.getElementById('modal-overlay');

    const closeBriefing = () => {
        modal.classList.add('hidden');
        modalOverlay.classList.add('hidden');
        if (currentVoyage) {
            window.history.pushState({}, '', `/voyages/${currentVoyage.id}`);
        }
    };
    btnClose.onclick = closeBriefing;
    modalOverlay.onclick = closeBriefing;

    const isInvalid = (v) => {
        if (!v) return true;
        const sv = String(v).toLowerCase().trim();
        return sv === 'n/a' || sv === 'unknown' || sv === 'not specified';
    };

    const renderReferences = (refs) => {
        if (!refs || refs.length === 0) return '';
        return `<div class="ref-link">
            <strong>Refs:</strong> ${refs.map((r, i) => `<a href="${r}" target="_blank" class="ref-anchor">[${i+1}]</a>`).join('')}
        </div>`;
    };

    // Determine Target Date for Filtering & Charting
    const stop = currentStops.find(s => s.id === (briefing.day_id ?? briefing.stop_id));
    const targetDateFull = stop ? stop.target_date : new Date().toISOString();
    const targetDateYMD = targetDateFull.split('T')[0]; // "YYYY-MM-DD"

    const formatTime = (t) => {
        if (!t) return 'N/A';
        try {
            const d = new Date(t);
            if (isNaN(d.getTime())) return t;
            return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        } catch (e) { return t; }
    };

    // §5.6 Signal briefing sections — built as DOM nodes
    const sections = document.createDocumentFragment();
    if (isPartial && progressCard) {
        sections.appendChild(progressCard);
    }

    const rawWeather = briefing.weather_summary || {};
    const weather = {
        ...rawWeather,
        wind_speed_kt: rawWeather.wind_speed_kt ?? rawWeather.max_wind_kts,
        temp_max_f: rawWeather.temp_max_f ?? rawWeather.max_temp,
        temp_min_f: rawWeather.temp_min_f ?? rawWeather.min_temp,
        wave_height_ft: rawWeather.wave_height_ft ?? rawWeather.wave_height,
        summary: rawWeather.summary || rawWeather.digest || '',
    };
    const sun = briefing.sun_phase || {};
    const hasWeatherSection = !isPartial || Boolean(briefing.weather_summary);
    const hasTidesSection = !isPartial || Boolean(briefing.tides);

    // ── Weather ──────────────────────────────────────────────────────────────
    const weatherSec = document.createElement('div');
    weatherSec.className = 'briefing-section';

    if (hasWeatherSection) {
        const wxHeader = document.createElement('h3');
        wxHeader.className = 'briefing-header-icon';
        wxHeader.innerHTML = `<span class="material-symbols-outlined">${getIconForWeather(weather.condition)}</span> Weather`;
        weatherSec.appendChild(wxHeader);

        const wxTiles = document.createElement('div');
        wxTiles.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));gap:8px;margin-top:8px';

        if (!isInvalid(weather.condition)) {
            wxTiles.appendChild(DataTile({ label: 'Conditions', value: weather.condition, icon: getIconForWeather(weather.condition), accent: 'sky' }));
        }
        if (!isInvalid(weather.wind_direction) || weather.wind_speed_kt) {
            wxTiles.appendChild(DataTile({
                label: 'Wind',
                value: `${weather.wind_speed_kt || 0} kt`,
                sub: isInvalid(weather.wind_direction) ? '' : weather.wind_direction,
                icon: 'air',
                accent: 'sky'
            }));
        }
        if (weather.temp_max_f || weather.temp_min_f) {
            wxTiles.appendChild(DataTile({ label: 'Temp', value: `${Math.round(weather.temp_max_f)}°F`, sub: `Low ${Math.round(weather.temp_min_f)}°F`, icon: 'thermometer', accent: 'amber' }));
        }
        // A day runs between two positions whose sea state can differ, so show
        // each end. On a stationary day the backend sends only start_waves.
        const wavePoints = [];
        if (weather.start_waves) {
            wavePoints.push([weather.end_waves ? 'Waves (start)' : 'Waves', weather.start_waves]);
        }
        if (weather.end_waves) {
            wavePoints.push([weather.start_waves ? 'Waves (end)' : 'Waves', weather.end_waves]);
        }
        if (wavePoints.length) {
            for (const [label, wp] of wavePoints) {
                if (wp.unavailable) {
                    // Outside the wave model's domain. Say so rather than
                    // showing 0 ft, which would read as a flat calm.
                    wxTiles.appendChild(DataTile({
                        label, value: 'No data', sub: 'Outside wave model',
                        icon: 'waves', accent: 'muted'
                    }));
                } else {
                    const waveCompass = degreesToCompass(wp.direction);
                    wxTiles.appendChild(DataTile({
                        label,
                        value: `${(wp.height_ft || 0).toFixed(1)} ft`,
                        sub: `${waveCompass} ${wp.period ? Math.round(wp.period) + 's' : ''}`.trim(),
                        icon: 'waves', accent: 'teal'
                    }));
                }
            }
        } else if (weather.wave_data_unavailable) {
            // Briefing stored before per-endpoint waves existed.
            wxTiles.appendChild(DataTile({
                label: 'Waves',
                value: 'No data',
                sub: 'Outside wave model',
                icon: 'waves',
                accent: 'muted'
            }));
        } else if (weather.wave_height_ft > 0) {
            const waveCompass = degreesToCompass(weather.wave_direction);
            wxTiles.appendChild(DataTile({ 
                label: 'Waves', 
                value: `${weather.wave_height_ft.toFixed(1)} ft`, 
                sub: `${waveCompass} ${weather.wave_period ? Math.round(weather.wave_period) + 's' : ''}`.trim(),
                icon: 'waves', 
                accent: 'teal' 
            }));
        }
        weatherSec.appendChild(wxTiles);

        if (!isInvalid(weather.summary)) {
            const wxSum = document.createElement('p');
            wxSum.style.cssText = 'margin-top:8px;font-size:13px;color:var(--muted);line-height:1.5';
            wxSum.textContent = weather.summary;
            weatherSec.appendChild(wxSum);
        }

        // Replace old wind tiles with the 24h timeline
        const timeline = renderHourlyTimeline(weather, sun);
        if (timeline) {
            weatherSec.appendChild(timeline);
        }

        if (briefing.weather_last_updated) {
            const wxAge = document.createElement('p');
            wxAge.style.cssText = 'margin-top:6px;font-size:11px;color:var(--muted);font-style:italic';
            const updatedAt = new Date(briefing.weather_last_updated);
            wxAge.textContent = `Forecast as of ${updatedAt.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
            weatherSec.appendChild(wxAge);
        }
    }

    // ── Tides (Injected under Weather) ────────────────────────────────────────
    if (hasTidesSection) {
        const rawTides = briefing.tides || {};
        const tides = {
            ...rawTides,
            events: rawTides.events || rawTides.tides || [],
        };
        const allEvents = tides.events || [];
        const displayEvents = allEvents.filter(e => e.time && e.time.startsWith(targetDateYMD));
        const [y, m, d] = targetDateYMD.split('-');
        const displayDateHeader = `${m}/${d}/${y}`;

        const tidesSec = document.createElement('div');
        tidesSec.className = 'briefing-section';
        if (hasWeatherSection) tidesSec.style.marginTop = '16px'; // Add some spacing

        const hasStation = tides.station_name && tides.station_name !== 'No local station' && tides.station_name !== 'Unknown Station';
        const stationLabel = hasStation ? ` — ${tides.station_name}` : '';

        const tidesHeader = document.createElement('h3');
        tidesHeader.className = 'briefing-header-icon';
        tidesHeader.innerHTML = `<span class="material-symbols-outlined">waves</span> Tides${stationLabel} <span class="np-tides-meta">${displayDateHeader}</span>`;
        tidesSec.appendChild(tidesHeader);

        if (displayEvents.length > 0 && stop) {
            const tideCanvasId = `briefingTideChart_${stop.id}`;
            const tideWrap = document.createElement('div');
            tideWrap.style.cssText = 'height:180px;border-radius:var(--radius-tile);overflow:hidden;margin-top:8px';
            const tideCanvas = document.createElement('canvas');
            tideCanvas.id = tideCanvasId;
            tideWrap.appendChild(tideCanvas);
            tidesSec.appendChild(tideWrap);
            requestAnimationFrame(() => renderTideChart(tideCanvasId, tides, targetDateYMD));

            const tbl = document.createElement('table');
            tbl.className = 'briefing-table np-tides-table';
            tbl.style.marginTop = '10px';
            tbl.innerHTML = `<thead><tr>
                <th class="briefing-th">Time</th>
                <th class="briefing-th">Type</th>
                <th class="briefing-th">Height</th>
            </tr></thead>`;
            const tbody = document.createElement('tbody');
            displayEvents.forEach(e => {
                let timeStr = e.time;
                try {
                    const dt = new Date(e.time.replace(' ', 'T'));
                    if (!isNaN(dt.getTime())) {
                        let hour = dt.getHours(), min = String(dt.getMinutes()).padStart(2,'0');
                        const ap = hour >= 12 ? 'pm' : 'am';
                        hour = hour % 12 || 12;
                        timeStr = `${hour}:${min} ${ap}`;
                    }
                } catch (_) {}
                const hVal = e.height_ft ?? e.height ?? 0;
                const tr = document.createElement('tr');
                tr.innerHTML = `<td class="briefing-td">${timeStr}</td><td class="briefing-td">${e.type}</td><td class="briefing-td">${hVal} ft</td>`;
                tbody.appendChild(tr);
            });
            tbl.appendChild(tbody);
            tidesSec.appendChild(tbl);
        } else {
            const noData = document.createElement('p');
            noData.className = 'briefing-no-data';
            const defaultNote = 'Tidal data is not available yet for this region. Official prediction coverage is currently active for US, UK/Ireland, and NZ waters (and becomes available within 7 days of the trip for UK/Ireland).';
            noData.textContent = tides.note || defaultNote;
            tidesSec.appendChild(noData);
        }
        weatherSec.appendChild(tidesSec);
    }

    // ── Safety Lookout (Injected under Tides) ─────────────────────────────────
    const safetyAlerts = briefing.safety_alerts;
    if (Array.isArray(safetyAlerts) && safetyAlerts.length > 0) {
        const box = LookoutBox(safetyAlerts);
        if (box) {
            box.style.marginTop = '16px';
            weatherSec.appendChild(box);
        }
    }

    if (hasWeatherSection || hasTidesSection || (Array.isArray(safetyAlerts) && safetyAlerts.length > 0)) {
        sections.appendChild(weatherSec);
    }

    // ── Sun Phase ─────────────────────────────────────────────────────────────
    if (sun.sunrise || sun.sunset) {
        const sunSec = document.createElement('div');
        sunSec.className = 'briefing-section';

        const sunHeader = document.createElement('h3');
        sunHeader.className = 'briefing-header-icon';
        sunHeader.innerHTML = '<span class="material-symbols-outlined">wb_twilight</span> Sun Phase';
        sunSec.appendChild(sunHeader);

        const sunCard = document.createElement('div');
        sunCard.style.cssText = [
            'display:flex',
            'gap:8px',
            'margin-top:8px',
            'padding:14px',
            'border-radius:var(--radius-tile)',
            'background:linear-gradient(120deg,color-mix(in oklab,var(--amber) 10%,var(--surface)),color-mix(in oklab,var(--violet) 8%,var(--surface)))',
        ].join(';');

        if (sun.sunrise) sunCard.appendChild(DataTile({ label: 'Sunrise', value: formatTime(sun.sunrise), accent: 'amber' }));
        if (sun.sunset)  sunCard.appendChild(DataTile({ label: 'Sunset',  value: formatTime(sun.sunset),  accent: 'violet' }));
        sunSec.appendChild(sunCard);
        sections.appendChild(sunSec);
    }

    // ── Pilotage & Harbor Guidance ────────────────────────────────────────────
    if (briefing.pilot_notes) {
        const pilotBox = PilotNotesBox(briefing.pilot_notes, briefing.safety_alerts);
        if (pilotBox) {
            sections.appendChild(pilotBox);
        }
    }

    // ── Facilities ────────────────────────────────────────────────────────────
    const facilities = briefing.facilities || [];
    if (facilities.length > 0) {
        const facilSec = document.createElement('div');
        facilSec.className = 'briefing-section';

        const facilHeader = document.createElement('h3');
        facilHeader.className = 'briefing-header-icon';
        facilHeader.innerHTML = '<span class="material-symbols-outlined">warehouse</span> Facilities';
        facilSec.appendChild(facilHeader);

        const primaryName = stop ? getDayEndName(stop) : '';
        const { grouped, groups } = groupFacilitiesByStop(facilities, primaryName);

        const renderFacilityItem = (f) => {
            const accent = markerAccent(f.type);
            const tl = (f.type || '').toLowerCase();
            let icon = 'place';
            if (tl.includes('anchor'))      icon = 'anchor';
            else if (tl.includes('marina')) icon = 'storefront';
            else if (tl.includes('moor'))   icon = 'link';
            else if (tl.includes('restaurant')) icon = 'restaurant';
            else if (tl.includes('cafe'))   icon = 'local_cafe';
            else if (tl.includes('bar'))    icon = 'local_bar';
            else if (tl.includes('pharmac')) icon = 'local_pharmacy';
            else if (tl.includes('store') || tl.includes('grocery') || tl.includes('market') || tl.includes('provision')) icon = 'shopping_cart';
            else if (tl.includes('service') || tl.includes('hardware') || tl.includes('chandler') || tl.includes('bank') || tl.includes('atm')) icon = 'handyman';
            else if (tl.includes('fuel'))   icon = 'local_gas_station';

            const li = document.createElement('li');
            li.className = 'facility-item np-facility-briefing-item';
            li.style.setProperty('--accent', `var(--${accent})`);

            const header = document.createElement('div');
            header.className = 'np-facility-briefing-item__header';

            const iconEl = document.createElement('span');
            iconEl.className = 'material-symbols-outlined np-facility-briefing-item__icon';
            iconEl.setAttribute('aria-hidden', 'true');
            iconEl.textContent = icon;

            const nameSpan = document.createElement('span');
            nameSpan.className = 'np-facility-briefing-item__name';
            nameSpan.textContent = f.name;

            const badge = document.createElement('span');
            badge.className = 'np-facility-briefing-item__badge';
            badge.textContent = f.type || 'Facility';

            header.appendChild(iconEl);
            header.appendChild(nameSpan);
            header.appendChild(badge);
            li.appendChild(header);

            const address = f.address || (f.details && typeof f.details === 'object' && f.details.address);
            if (address) {
                const addr = document.createElement('p');
                addr.className = 'np-facility-briefing-item__address';
                addr.textContent = address;
                li.appendChild(addr);
            }

            if (typeof f.details === 'string') {
                const desc = document.createElement('p');
                desc.className = 'np-facility-briefing-item__desc';
                desc.textContent = f.details;
                li.appendChild(desc);
            }

            if (f.details && typeof f.details === 'object') {
                const starHtml = (r) => '★'.repeat(Math.round(r)) + '☆'.repeat(5 - Math.round(r));
                const tiles = document.createElement('div');
                tiles.className = 'np-facility-briefing-item__tiles';

                if (f.rating) {
                    tiles.appendChild(DataTile({ label: 'Rating', value: `${f.rating.toFixed(1)} ${starHtml(f.rating)}`, sub: f.user_rating_count ? `${f.user_rating_count.toLocaleString()} reviews` : '', accent, detail: true, compact: true }));
                }
                if (f.business_status && f.business_status !== 'OPERATIONAL') {
                    const stat = document.createElement('span');
                    stat.className = 'np-facility-briefing-item__status';
                    stat.textContent = f.business_status.replace(/_/g, ' ');
                    tiles.appendChild(stat);
                }
                Object.entries(f.details).forEach(([k, v]) => {
                    if (k === 'address' || !v) return;
                    const sv = String(v).toLowerCase().trim();
                    if (['n/a','','unknown','not specified'].includes(sv)) return;
                    tiles.appendChild(DataTile({ label: k.replace(/_/g,' '), value: String(v), accent, detail: true }));
                });
                if (tiles.children.length > 0) li.appendChild(tiles);
            }

            const website = f.website || (f.details && typeof f.details === 'object' && f.details.website);
            if (website) {
                const link = document.createElement('a');
                link.href = website;
                link.target = '_blank';
                link.rel = 'noopener';
                link.className = 'np-facility-briefing-item__website';
                link.textContent = formatFacilityLinkLabel(website);
                li.appendChild(link);
            }

            if (f.references && f.references.length > 0) {
                const refs = document.createElement('div');
                refs.className = 'ref-link';
                refs.innerHTML = `<strong>Refs:</strong> ${f.references.map((r, i) => `<a href="${r}" target="_blank" class="ref-anchor">[${i+1}]</a>`).join('')}`;
                li.appendChild(refs);
            }

            return li;
        };

        groups.forEach(g => {
            const groupWrap = document.createElement('div');
            groupWrap.className = 'np-facilities-group';
            if (grouped && g.stopName) {
                const groupTitle = document.createElement('h4');
                groupTitle.className = 'np-facilities-group__title';
                const label = document.createElement('span');
                label.textContent = g.stopName;
                groupTitle.appendChild(label);
                if (g.isStopover) {
                    const pill = document.createElement('span');
                    pill.className = 'np-facilities-group__pill';
                    pill.textContent = 'Via Stopover';
                    groupTitle.appendChild(pill);
                }
                groupWrap.appendChild(groupTitle);
            }
            const facilList = document.createElement('ul');
            facilList.className = 'facility-list';
            g.facilities.forEach(f => facilList.appendChild(renderFacilityItem(f)));
            groupWrap.appendChild(facilList);
            facilSec.appendChild(groupWrap);
        });

        sections.appendChild(facilSec);
    }

    // ── Render into modal ─────────────────────────────────────────────────────
    content.innerHTML = '';
    content.appendChild(sections);

    // Redo Handler
    if (btnRedo) {
        btnRedo.onclick = () => redoBriefing(briefing, btnRedo);
    }

    // Safety Audit Handler
    const btnLookout = document.getElementById('btn-lookout');
    if (btnLookout) {
        btnLookout.onclick = () => runLookoutAudit(briefing, btnLookout);
    }

    // Show Modal
    modal.classList.remove('hidden');
    modalOverlay.classList.remove('hidden');

    const hide = () => {
        modal.classList.add('hidden');
        modalOverlay.classList.add('hidden');
    };

    btnClose.onclick = hide;
    modalOverlay.onclick = hide;
}

async function redoBriefing(oldBriefing, btn) {
    const content = document.getElementById('briefing-content');
    content.innerHTML = '';
    const redoCard = document.createElement('div');
    redoCard.className = 'np-research-card np-research-card--modal';
    const redoTop = document.createElement('div');
    redoTop.className = 'np-research-card__top';
    const redoSpinner = document.createElement('span');
    redoSpinner.className = 'material-symbols-outlined spin np-research-card__icon';
    redoSpinner.textContent = 'explore';
    const redoLbl = document.createElement('span');
    redoLbl.className = 'np-research-card__label';
    redoLbl.textContent = 'Re-researching stop…';
    redoTop.appendChild(redoSpinner);
    redoTop.appendChild(redoLbl);
    redoCard.appendChild(redoTop);
    const redoSteps = [
        { label: 'Starting stop re-research…', state: 'active' }
    ];
    redoCard.appendChild(Stepper({ steps: redoSteps }));
    content.appendChild(redoCard);
    btn.disabled = true;

    try {
        const bDayId = oldBriefing.day_id ?? oldBriefing.stop_id;
        const redoRes = await API.triggerResearch(bDayId);

        let partialBriefing = { day_id: bDayId, stop_id: bDayId };
        let redoProgressES = null;
        if (redoRes && redoRes.session_id) {
            redoProgressES = API.streamProgress(redoRes.session_id, (evt) => {
                if (evt.stage === 'error_503') {
                    set503Callback((count) => {})(1); // Force a 503 check/notification
                    showNotification('Model Busy', 'Our AI models are currently experiencing high demand. Please try again in a few minutes.');
                    return;
                }
                if (evt && evt.message && !(typeof evt.stage === 'string' && evt.stage.startsWith('error'))) {
                    pushProgressStep(redoSteps, evt.message, evt.stage === 'done');
                    updateStepperInCard(redoCard, redoSteps);
                }
                if (evt && evt.stage === 'partial' && evt.section && evt.data) {
                    if (evt.section === 'weather') partialBriefing.weather_summary = evt.data;
                    else if (evt.section === 'tides') partialBriefing.tides = evt.data;
                    else if (evt.section === 'sun') partialBriefing.sun_phase = evt.data;
                    else if (evt.section === 'facilities') partialBriefing.facilities = evt.data;
                    else if (evt.section === 'pilot_notes') partialBriefing.pilot_notes = evt.data;
                    else if (evt.section === 'alerts') partialBriefing.safety_alerts = evt.data;
                    try {
                        showBriefing(partialBriefing, false, { isPartial: true, progressCard: redoCard });
                    } catch (_) {}
                }
            });
            _stopProgressES = redoProgressES;
        }

        const oldTime = new Date(oldBriefing.created_at).getTime();
        const startTime = Date.now();
        const TIMEOUT_MS = 300000; // 5 minutes

        // Poll
        const poll = setInterval(async () => {
            if (Date.now() - startTime > TIMEOUT_MS) {
                clearInterval(poll);
                if (redoProgressES) { redoProgressES.close(); redoProgressES = null; }
                content.innerHTML = '<div class="error-state"><p><strong>Research timed out.</strong></p><p>The agent is taking too long or encountered an error.</p></div>';
                btn.disabled = false;
                return;
            }

            try {
                const b = await API.getBriefing(oldBriefing.day_id ?? oldBriefing.stop_id);
                if (b) {
                    const newTime = new Date(b.created_at).getTime();
                    // Wait for newer timestamp
                    if (newTime > oldTime) {
                        clearInterval(poll);
                        if (redoProgressES) { redoProgressES.close(); redoProgressES = null; }
                        btn.disabled = false;
                        await loadStops();
                        showBriefing(b); // Re-render with new data
                    }
                }
            } catch (ignore) { }
        }, 3000);
    } catch (err) {
        console.error(err);
        btn.disabled = false;
        if (err.conflict) {
            content.innerHTML = '<div class="np-conflict-notice"><span class="material-symbols-outlined">sync</span><p>Research is already in progress for this stop. The briefing will update automatically when it completes.</p></div>';
        } else {
            content.innerHTML = '<div class="error-state error-text"><p>Failed to redo research.</p></div>';
        }
    }
}


async function runVoyageLookout(voyage, sortedStops, reportContent, btn) {
    const originalHTML = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="material-symbols-outlined spin" aria-hidden="true">cloud_download</span>';

    // Update weather for all stops first so the safety audit uses fresh data.
    try {
        await API.updateVoyageWeather(voyage.id);
    } catch (e) {
        // Non-fatal — proceed with the audit even if weather update fails.
        console.warn('Weather update failed before safety audit:', e);
    }

    btn.innerHTML = '<span class="material-symbols-outlined spin" aria-hidden="true">visibility</span>';

    let progressES = null;

    const finish = async () => {
        if (progressES) { progressES.close(); progressES = null; }
        btn.disabled = false;
        btn.innerHTML = originalHTML;
        // Fetch fresh briefings, update cache + sidebar chips, and re-render the report with fresh weather + alerts
        const briefings = await Promise.all(sortedStops.map(s => API.getBriefing(s.id).catch(() => null)));
        briefings.forEach(b => {
            if (b && (b.day_id ?? b.stop_id) != null) {
                briefingCache.set(b.day_id ?? b.stop_id, b);
            }
        });
        renderItinerary();
        const activeFilter = parseReportFilterFromLocation(window.location, false);
        await handleShowReport(false, false, activeFilter);
        const updatedReportContent = document.getElementById('report-content');
        if (updatedReportContent) {
            refreshSafetyAlerts(updatedReportContent, sortedStops, briefings);
        }
    };

    // Safety-net timeout (5 min) in case SSE drops
    const timeout = setTimeout(finish, 300_000);

    try {
        const res = await API.triggerVoyageLookout(voyage.id);

        if (res && res.session_id) {
            progressES = API.streamProgress(res.session_id, async (evt) => {
                if (evt.stage === 'done') {
                    clearTimeout(timeout);
                    await finish();
                } else if (evt.stage === 'error' || (typeof evt.stage === 'string' && evt.stage.startsWith('error'))) {
                    clearTimeout(timeout);
                    if (progressES) { progressES.close(); progressES = null; }
                    btn.disabled = false;
                    btn.innerHTML = originalHTML;
                    let title = 'Safety Audit';
                    if (evt.stage === 'error_429') title = 'Rate Limit Reached';
                    else if (evt.stage === 'error_503') title = 'Model Busy';
                    showNotification(title, evt.message || 'Safety audit encountered an error.');
                }
            });
        } else {
            // No session_id — fall back to a single delayed fetch
            clearTimeout(timeout);
            setTimeout(finish, 10_000);
        }
    } catch (err) {
        clearTimeout(timeout);
        if (progressES) { progressES.close(); progressES = null; }
        btn.disabled = false;
        btn.innerHTML = originalHTML;
        if (err.conflict) {
            showNotification('Safety Audit', 'A safety audit is already in progress for this voyage.');
        } else {
            showNotification('Safety Audit', 'Failed to start safety audit. Please try again.');
        }
    }
}

function refreshSafetyAlerts(reportContent, sortedStops, briefings) {
    // The report-wide Safety Overview block was dropped from the render path:
    // it repeated what the per-stop cards already show. This path used to
    // rebuild it after an audit, putting it straight back. Clear any stale
    // copy, then refresh the alerts inside each day card.
    const existing = reportContent.querySelector('#np-safety-overview');
    if (existing) existing.remove();

    const stopsWithAlerts = sortedStops
        .map((stop, idx) => ({ stop, briefing: briefings.find(br => br && (br.day_id ?? br.stop_id) === stop.id), idx }))
        .filter(({ briefing }) => briefing && Array.isArray(briefing.safety_alerts) && briefing.safety_alerts.length > 0);

    if (stopsWithAlerts.length === 0) {
        showNotification('Safety Audit', 'Safety audit complete. No alerts found.');
        return;
    }

    // Update per-stop alerts in the report
    stopsWithAlerts.forEach(({ stop, briefing, idx }) => {
        const stopSection = reportContent.querySelectorAll('.np-report-stop')[idx];
        if (!stopSection) return;
        const existingBox = stopSection.querySelector('.lookout-box');
        if (existingBox) existingBox.remove();

        const perStopBox = LookoutBox(briefing.safety_alerts);
        if (perStopBox) {
            perStopBox.style.marginTop = '16px';
            const tideChart = stopSection.querySelector('.np-tide-chart-wrap');
            if (tideChart) {
                tideChart.parentNode.insertBefore(perStopBox, tideChart.nextSibling);
            } else {
                // Fallback: insert before weather grid if no tide chart
                const weatherGrid = stopSection.querySelector('.np-weather-grid');
                if (weatherGrid) {
                    stopSection.insertBefore(perStopBox, weatherGrid);
                }
            }
        }
    });
}

async function runLookoutAudit(oldBriefing, btn) {
    btn.disabled = true;
    const originalLabel = btn.innerHTML;
    btn.innerHTML = '<span class="material-symbols-outlined icon-lg icon-align spin" aria-hidden="true">visibility</span> Auditing…';

    try {
        const res = await API.triggerLookoutAudit(oldBriefing.day_id ?? oldBriefing.stop_id);
        const startTime = Date.now();
        const TIMEOUT_MS = 120000;

        const poll = setInterval(async () => {
            if (Date.now() - startTime > TIMEOUT_MS) {
                clearInterval(poll);
                btn.disabled = false;
                btn.innerHTML = originalLabel;
                showNotification('Safety Audit', 'The audit is taking longer than expected. Try again in a moment.');
                return;
            }
            try {
                const b = await API.getBriefing(oldBriefing.day_id ?? oldBriefing.stop_id);
                if (b && b.safety_alerts !== null && b.safety_alerts !== undefined) {
                    clearInterval(poll);
                    btn.disabled = false;
                    btn.innerHTML = originalLabel;
                    briefingCache.set(b.day_id ?? b.stop_id, b);
                    renderItinerary();
                    showBriefing(b, false);
                }
            } catch (ignore) { }
        }, 3000);
    } catch (err) {
        btn.disabled = false;
        btn.innerHTML = originalLabel;
        if (err.noBriefing) {
            showNotification('Safety Audit', 'Run stop research first before running a safety audit.');
        } else if (err.conflict) {
            showNotification('Safety Audit', 'A safety audit is already in progress for this stop.');
        } else {
            showNotification('Safety Audit', 'Failed to start safety audit. Please try again.');
        }
    }
}

function selectDate(dateStr, endpoint = null) {
    if (!currentVoyage || !currentVoyage.start_date || !currentVoyage.end_date) {
        showNotification('Planning Mode Required', 'Please set voyage dates to begin building your daily itinerary.');
        return;
    }

    if (endpoint) {
        selectedDate = dateStr;
        selectedDayEndpoint = endpoint;
    } else if (selectedDate === dateStr) {
        selectedDate = null; // Toggle off
    } else {
        selectedDate = dateStr; // Select new
        selectedDayEndpoint = getDefaultEndpointForDate(dateStr);
    }
    
    renderItinerary(); // Re-render to show selection highlight
    
    // Auto-close menu on mobile
    document.getElementById('app').classList.remove('menu-open');
    
    // Zoom to existing stop if present (only if selected)
    if (selectedDate) {
        const stop = currentStops.find(s => s.target_date.startsWith(selectedDate));
        const pos = selectedDayEndpoint === 'start'
            ? (getDayStartCoords(stop) || getDayEndCoords(stop))
            : (getDayEndCoords(stop) || getDayStartCoords(stop));
        if (pos && map) {
            map.panTo(pos);
            map.setZoom(14);
        }
    }
}

function openVoyageDayModal(stop, dateStr, dayNum = 1) {
    const modal = document.getElementById('modal-voyage-day');
    const form = document.getElementById('form-voyage-day');
    if (!modal || !form) return;

    const pill = document.getElementById('modal-voyage-day-pill');
    const title = document.getElementById('modal-voyage-day-title');
    const dateLabel = dateStr
        ? new Date(dateStr + 'T00:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
        : '';
    if (pill) pill.textContent = `DAY ${dayNum}`;
    if (title) title.textContent = dateLabel ? `Edit Day ${dayNum} (${dateLabel})` : `Edit Day ${dayNum}`;

    document.getElementById('voyage-day-id').value = stop?.id || '';
    document.getElementById('voyage-day-date').value = dateStr || (stop?.target_date ? stop.target_date.split('T')[0] : '');

    const typeSelect = document.getElementById('voyage-day-type');
    if (typeSelect) {
        typeSelect.value = stop?.day_type || stop?.stop_type || (isDayTrip(currentVoyage) ? 'day_trip' : 'landfall');
    }

    const chainedStart = !stop ? resolveDefaultDayStart(dateStr) : null;
    const sCoords = stop ? getDayStartCoords(stop) : (chainedStart ? { lat: chainedStart.start_latitude, lng: chainedStart.start_longitude } : null);
    const eCoords = (stop && !isDayStartOnly(stop)) ? getDayEndCoords(stop) : null;

    document.getElementById('voyage-day-start-name').value = stop ? (stop.start_location_name || '') : (chainedStart?.start_location_name || '');
    document.getElementById('voyage-day-start-precise').value = stop ? (stop.start_precise_location || '') : (chainedStart?.start_precise_location || '');
    document.getElementById('voyage-day-start-lat').value = sCoords ? sCoords.lat : '';
    document.getElementById('voyage-day-start-lng').value = sCoords ? sCoords.lng : '';

    document.getElementById('voyage-day-end-name').value = (stop && !isDayStartOnly(stop)) ? (stop.end_location_name || '') : '';
    document.getElementById('voyage-day-end-precise').value = (stop && !isDayStartOnly(stop)) ? (stop.end_precise_location || '') : '';
    document.getElementById('voyage-day-end-lat').value = eCoords ? eCoords.lat : '';
    document.getElementById('voyage-day-end-lng').value = eCoords ? eCoords.lng : '';

    document.getElementById('voyage-day-notes').value = stop?.notes || '';

    // ── Editable Intermediate Stopovers (Via) ───────────────────────────────
    let draftStopovers = getDayStopovers(stop).map(s => ({ ...s }));
    const stopoversListEl = document.getElementById('voyage-day-stopovers-list');
    const btnAddStopover = document.getElementById('btn-day-add-stopover');
    const btnDetectStopovers = document.getElementById('btn-day-detect-stopovers');

    const geocodeStopoverRow = async (sv, latInput, lngInput) => {
        const addr = (sv.name || '').trim();
        if (!addr) return;
        try {
            const { Geocoder } = await importLibrary('geocoding');
            const geocoder = new Geocoder();
            const res = await geocoder.geocode({ address: addr });
            if (res.results && res.results.length > 0) {
                const loc = res.results[0].geometry.location;
                sv.latitude = loc.lat();
                sv.longitude = loc.lng();
                sv.precise_location = res.results[0].formatted_address || addr;
                if (latInput) latInput.value = sv.latitude;
                if (lngInput) lngInput.value = sv.longitude;
            }
        } catch (_) {}
    };

    const renderDraftStopovers = () => {
        if (!stopoversListEl) return;
        stopoversListEl.innerHTML = '';
        if (draftStopovers.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'np-stopover-editor__empty';
            empty.textContent = 'No intermediate stopovers yet. Add one manually or detect from uploaded tracks.';
            stopoversListEl.appendChild(empty);
            return;
        }
        draftStopovers.forEach((sv, idx) => {
            const row = document.createElement('div');
            row.className = 'np-stopover-editor__row';

            const top = document.createElement('div');
            top.className = 'np-stopover-editor__row-top';

            const nameInput = document.createElement('input');
            nameInput.type = 'text';
            nameInput.className = 'np-stopover-editor__name';
            nameInput.placeholder = 'Cove, mooring, or harbor name (e.g. Ayala Cove)';
            nameInput.value = sv.name || '';
            nameInput.setAttribute('aria-label', `Stopover ${idx + 1} name`);

            const badge = document.createElement('span');
            const isTrackSrc = sv.source === 'track';
            badge.className = `np-stopover-editor__badge${isTrackSrc ? ' np-stopover-editor__badge--track' : ''}`;
            badge.textContent = isTrackSrc ? 'Track' : 'Manual';

            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'btn-icon text-danger';
            removeBtn.title = 'Remove stopover';
            removeBtn.setAttribute('aria-label', `Remove stopover ${sv.name || idx + 1}`);
            removeBtn.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">close</span>';
            removeBtn.onclick = () => {
                draftStopovers.splice(idx, 1);
                renderDraftStopovers();
            };

            top.appendChild(nameInput);
            top.appendChild(badge);
            top.appendChild(removeBtn);

            const coordsRow = document.createElement('div');
            coordsRow.className = 'np-stopover-editor__coords';

            const latInput = document.createElement('input');
            latInput.type = 'number';
            latInput.step = 'any';
            latInput.placeholder = 'Lat';
            latInput.value = sv.latitude ?? '';
            latInput.setAttribute('aria-label', `Stopover ${idx + 1} latitude`);

            const lngInput = document.createElement('input');
            lngInput.type = 'number';
            lngInput.step = 'any';
            lngInput.placeholder = 'Lng';
            lngInput.value = sv.longitude ?? '';
            lngInput.setAttribute('aria-label', `Stopover ${idx + 1} longitude`);

            nameInput.oninput = () => {
                sv.name = nameInput.value;
            };
            nameInput.onchange = () => {
                sv.name = nameInput.value.trim();
                if (!latInput.value || !lngInput.value) {
                    geocodeStopoverRow(sv, latInput, lngInput);
                }
            };
            latInput.oninput = () => {
                const v = parseFloat(latInput.value);
                sv.latitude = Number.isFinite(v) ? v : 0;
            };
            lngInput.oninput = () => {
                const v = parseFloat(lngInput.value);
                sv.longitude = Number.isFinite(v) ? v : 0;
            };

            coordsRow.appendChild(latInput);
            coordsRow.appendChild(lngInput);
            row.appendChild(top);
            row.appendChild(coordsRow);
            stopoversListEl.appendChild(row);
        });
    };
    renderDraftStopovers();

    if (btnAddStopover) {
        btnAddStopover.onclick = () => {
            draftStopovers.push({ name: '', precise_location: '', latitude: '', longitude: '', source: 'manual' });
            renderDraftStopovers();
            const inputs = stopoversListEl?.querySelectorAll('.np-stopover-editor__name');
            if (inputs && inputs.length > 0) inputs[inputs.length - 1].focus();
        };
    }

    if (btnDetectStopovers) {
        btnDetectStopovers.classList.toggle('hidden', !stop?.id);
        btnDetectStopovers.onclick = async () => {
            if (!stop?.id) return;
            const orig = btnDetectStopovers.innerHTML;
            btnDetectStopovers.disabled = true;
            btnDetectStopovers.innerHTML = '<span class="material-symbols-outlined spin icon-align" aria-hidden="true">sync</span> Detecting…';
            try {
                const updated = await API.detectDayStopovers(stop.id);
                const idx = currentStops.findIndex(s => String(s.id) === String(stop.id));
                if (idx !== -1) currentStops[idx] = updated;
                draftStopovers = getDayStopovers(updated).map(s => ({ ...s }));
                renderDraftStopovers();
                renderItinerary();
                await renderMapStops();
                if (draftStopovers.length === 0) {
                    showNotification('No Stopovers Found', 'No intermediate stopovers were detected along the uploaded tracks for this day. You can add one manually with "Add Via".');
                }
            } catch (err) {
                console.error(err);
                showNotification('Error', err.message || 'Failed to detect stopovers from tracks');
            } finally {
                btnDetectStopovers.disabled = false;
                btnDetectStopovers.innerHTML = orig;
            }
        };
    }

    const endGroup = document.getElementById('voyage-day-end-group');
    const syncEndGroupVisibility = () => {
        const isSameLocType = typeSelect && (typeSelect.value === 'day_trip' || typeSelect.value === 'lay_day');
        if (endGroup) endGroup.classList.toggle('hidden', Boolean(isSameLocType));
        const endNameInput = document.getElementById('voyage-day-end-name');
        const endLatInput = document.getElementById('voyage-day-end-lat');
        const endLngInput = document.getElementById('voyage-day-end-lng');
        if (endNameInput) endNameInput.required = !isSameLocType;
        if (endLatInput) endLatInput.required = !isSameLocType;
        if (endLngInput) endLngInput.required = !isSameLocType;
    };
    syncEndGroupVisibility();
    if (typeSelect) {
        typeSelect.onchange = syncEndGroupVisibility;
    }

    const btnCancel = document.getElementById('btn-cancel-voyage-day');
    if (btnCancel) {
        btnCancel.onclick = () => modal.classList.add('hidden');
    }

    const btnCopyPrev = document.getElementById('btn-day-copy-prev');
    if (btnCopyPrev) {
        btnCopyPrev.onclick = () => {
            const prev = resolveDefaultDayStart(dateStr);
            if (!prev) {
                showNotification('No Prior Day', 'There is no previous day with an end location to copy.');
                return;
            }
            document.getElementById('voyage-day-start-name').value = prev.start_location_name || '';
            document.getElementById('voyage-day-start-precise').value = prev.start_precise_location || '';
            document.getElementById('voyage-day-start-lat').value = prev.start_latitude ?? '';
            document.getElementById('voyage-day-start-lng').value = prev.start_longitude ?? '';
        };
    }

    const btnSwap = document.getElementById('btn-day-swap-locs');
    if (btnSwap) {
        btnSwap.onclick = () => {
            const sN = document.getElementById('voyage-day-start-name');
            const sP = document.getElementById('voyage-day-start-precise');
            const sLat = document.getElementById('voyage-day-start-lat');
            const sLng = document.getElementById('voyage-day-start-lng');
            const eN = document.getElementById('voyage-day-end-name');
            const eP = document.getElementById('voyage-day-end-precise');
            const eLat = document.getElementById('voyage-day-end-lat');
            const eLng = document.getElementById('voyage-day-end-lng');
            [sN.value, eN.value] = [eN.value, sN.value];
            [sP.value, eP.value] = [eP.value, sP.value];
            [sLat.value, eLat.value] = [eLat.value, sLat.value];
            [sLng.value, eLng.value] = [eLng.value, sLng.value];
        };
    }

    const geocodeFieldIfNeeded = async (nameId, latId, lngId, preciseId) => {
        const nameEl = document.getElementById(nameId);
        const latEl = document.getElementById(latId);
        const lngEl = document.getElementById(lngId);
        const preciseEl = document.getElementById(preciseId);
        const addr = nameEl?.value?.trim();
        if (!addr) return;
        try {
            const { Geocoder } = await importLibrary('geocoding');
            const geocoder = new Geocoder();
            const res = await geocoder.geocode({ address: addr });
            if (res.results && res.results.length > 0) {
                const loc = res.results[0].geometry.location;
                if (latEl) latEl.value = loc.lat();
                if (lngEl) lngEl.value = loc.lng();
                if (preciseEl) preciseEl.value = res.results[0].formatted_address || addr;
            }
        } catch (_) {}
    };

    const startNameEl = document.getElementById('voyage-day-start-name');
    const endNameEl = document.getElementById('voyage-day-end-name');
    if (startNameEl) {
        startNameEl.onchange = () => geocodeFieldIfNeeded('voyage-day-start-name', 'voyage-day-start-lat', 'voyage-day-start-lng', 'voyage-day-start-precise');
    }
    if (endNameEl) {
        endNameEl.onchange = () => geocodeFieldIfNeeded('voyage-day-end-name', 'voyage-day-end-lat', 'voyage-day-end-lng', 'voyage-day-end-precise');
    }

    form.onsubmit = async (ev) => {
        ev.preventDefault();
        const sLatEl = document.getElementById('voyage-day-start-lat');
        const sLngEl = document.getElementById('voyage-day-start-lng');
        const eLatEl = document.getElementById('voyage-day-end-lat');
        const eLngEl = document.getElementById('voyage-day-end-lng');
        if (!sLatEl.value || !sLngEl.value) {
            await geocodeFieldIfNeeded('voyage-day-start-name', 'voyage-day-start-lat', 'voyage-day-start-lng', 'voyage-day-start-precise');
        }
        const dayTypeVal = typeSelect ? typeSelect.value : 'landfall';
        const isSameLoc = dayTypeVal === 'day_trip' || dayTypeVal === 'lay_day';
        if (!isSameLoc && (!eLatEl.value || !eLngEl.value) && document.getElementById('voyage-day-end-name').value.trim()) {
            await geocodeFieldIfNeeded('voyage-day-end-name', 'voyage-day-end-lat', 'voyage-day-end-lng', 'voyage-day-end-precise');
        }
        const sLat = parseFloat(sLatEl.value);
        const sLng = parseFloat(sLngEl.value);
        const eLat = isSameLoc ? sLat : (parseFloat(eLatEl.value) || sLat);
        const eLng = isSameLoc ? sLng : (parseFloat(eLngEl.value) || sLng);
        const sName = document.getElementById('voyage-day-start-name').value.trim();
        const sPrecise = document.getElementById('voyage-day-start-precise').value.trim() || sName;
        const eName = isSameLoc ? sName : document.getElementById('voyage-day-end-name').value.trim();
        const ePrecise = isSameLoc ? sPrecise : (document.getElementById('voyage-day-end-precise').value.trim() || eName);

        const normalizedStopovers = [];
        for (const sv of draftStopovers) {
            const svName = (sv.name || '').trim();
            let svLat = parseFloat(sv.latitude);
            let svLng = parseFloat(sv.longitude);
            if (svName && (!Number.isFinite(svLat) || !Number.isFinite(svLng))) {
                await geocodeStopoverRow(sv, null, null);
                svLat = parseFloat(sv.latitude);
                svLng = parseFloat(sv.longitude);
            }
            if (!Number.isFinite(svLat) || !Number.isFinite(svLng)) continue;
            if (svLat === 0 && svLng === 0) continue;
            normalizedStopovers.push({
                name: svName || `Stopover (${svLat.toFixed(3)}, ${svLng.toFixed(3)})`,
                precise_location: (sv.precise_location || '').trim(),
                latitude: svLat,
                longitude: svLng,
                source: sv.source || 'manual',
                track_id: sv.track_id || ''
            });
        }

        const payload = {
            target_date: (document.getElementById('voyage-day-date').value || dateStr) + 'T00:00:00Z',
            day_type: dayTypeVal,
            start_location_name: sName,
            start_precise_location: sPrecise,
            start_latitude: sLat,
            start_longitude: sLng,
            end_location_name: eName,
            end_precise_location: ePrecise,
            end_latitude: eLat,
            end_longitude: eLng,
            location_name: eName || sName,
            precise_location: ePrecise || sPrecise,
            latitude: eLat,
            longitude: eLng,
            search_radius: stop?.search_radius || 5,
            search_radius_unit: stop?.search_radius_unit || 'nm',
            stopovers: normalizedStopovers,
            notes: document.getElementById('voyage-day-notes').value || ''
        };

        try {
            const existingId = document.getElementById('voyage-day-id').value;
            if (existingId) {
                const updated = await API.updateDay(Number(existingId), payload);
                const idx = currentStops.findIndex(s => String(s.id) === String(existingId));
                if (idx !== -1) currentStops[idx] = updated;
            } else {
                const created = await API.createDay(currentVoyage.id, payload);
                currentStops.push(created);
            }
            modal.classList.add('hidden');
            renderItinerary();
            await renderMapStops();
            await checkItineraryFullness(true);
        } catch (err) {
            console.error(err);
            showNotification('Error', 'Failed to save voyage day');
        }
    };

    modal.classList.remove('hidden');
}

// ─── Map ──────────────────────────────────────────────────────────────────────

async function initMap() {
  if (!GOOGLE_MAPS_API_KEY) {
    console.error('Google Maps API key is missing. Please set NAVALPLAN_FRONTEND_MAPS_API_KEY environment variable during build.');
    const mapContainer = document.getElementById('map-container');
    if (mapContainer) {
        mapContainer.innerHTML = `
            <div class="flex flex-col items-center justify-center h-full text-center p-xl">
                <span class="material-symbols-outlined icon-xl text-gray mb-md">map</span>
                <h2 class="text-dark">Map Configuration Missing</h2>
                <p class="text-gray max-w-sm">The Google Maps API key is not set. Please configure <code>NAVALPLAN_FRONTEND_MAPS_API_KEY</code> in your environment and rebuild the application.</p>
            </div>
        `;
    }
    return;
  }

  const { Map, InfoWindow, Polyline } = await importLibrary('maps');
  const { Geocoder } = await importLibrary("geocoding");

  const theme = currentTheme();
  const isMidnightMariner = theme === 'midnight-mariner' || theme === 'dark';

  console.log('NavalPlan: Map init — theme:', theme, '| colorScheme:', isMidnightMariner ? 'DARK' : 'LIGHT');

  const mapContainerEl = document.getElementById("map-container");
  const computeMapMinZoom = (el) => {
    const height = (el && el.clientHeight) || window.innerHeight || 800;
    return Math.max(2, Math.ceil(Math.log2(height / 256)));
  };
  const initialMinZoom = computeMapMinZoom(mapContainerEl);

  map = new Map(mapContainerEl, {
    center: { lat: 20, lng: 0 },
    zoom: Math.max(3, initialMinZoom),
    minZoom: initialMinZoom,
    maxZoom: 18,
    restriction: {
      latLngBounds: {
        north: 85,
        south: -85,
        west: -180,
        east: 180,
      },
      strictBounds: true,
    },
    mapTypeId: currentMapTypeId,
    mapId: getValidMapId(isMidnightMariner),
    colorScheme: isMidnightMariner ? 'DARK' : 'LIGHT',
    disableDefaultUI: false,
    mapTypeControl: false,
    streetViewControl: false,
    fullscreenControl: false,
    clickableIcons: false
  });

  window.addEventListener('resize', () => {
    if (!map) return;
    const nextMinZoom = computeMapMinZoom(mapContainerEl);
    if (typeof map.setOptions === 'function') {
      map.setOptions({ minZoom: nextMinZoom });
    }
    if (typeof map.getZoom === 'function' && map.getZoom() < nextMinZoom && typeof map.setZoom === 'function') {
      map.setZoom(nextMinZoom);
    }
  });

  // Spacer pushes Google's top-right controls (map type, fullscreen) below the auth bar
  const mapCtrlSpacer = document.createElement('div');
  mapCtrlSpacer.style.cssText = 'height:72px;width:1px;pointer-events:none';
  map.controls[google.maps.ControlPosition.TOP_RIGHT].push(mapCtrlSpacer);

  // Global Data Layer Styling
  map.data.setStyle((feature) => {
      const type = feature.getProperty('type');

      // If it's a point in the data layer (default), hide it because we use AdvancedMarkers
      if (feature.getGeometry().getType() === 'Point') {
          return { visible: false };
      }
      // 2. Discovery Regions — colors match tier chip accent tokens
      const tier = feature.getProperty('tier');
      if (tier) {
          let token = 'teal';
          if (tier === 'Hidden Gem' || tier === 'Deep Cut')                    token = 'violet';
          else if (tier === 'Classic Locale' || tier === 'Classic Sailing Locale') token = 'sky';
          else if (tier === 'Regional Favorite')                               token = 'amber';
          else if (tier === 'Challenging')                                     token = 'coral';

          const color = tokenColor(token);
          return {
              fillColor: color,
              fillOpacity: 0.5,
              strokeColor: color,
              strokeWeight: 2,
              zIndex: 10
          };
      }

      // Default
      return {
          fillColor: '#4285F4',
          strokeWeight: 1,
          fillOpacity: 0.2
      };
  });

  // Global Data Layer Click Handler
  map.data.addListener('click', (event) => {
      if (event.feature.getProperty('tier')) {
          // Discovery Click
          const props = {
              id: event.feature.getProperty('id'),
              name: event.feature.getProperty('name'),
              tier: event.feature.getProperty('tier'),
              suitability_score: event.feature.getProperty('suitability_score'),
              is_hidden_gem: event.feature.getProperty('is_hidden_gem'),
              summary: event.feature.getProperty('summary'),
              avg_wind_speed_knots: event.feature.getProperty('avg_wind_speed_knots'),
              avg_temp_c: event.feature.getProperty('avg_temp_c'),
              deep_cut_reasoning: event.feature.getProperty('deep_cut_reasoning')
          };
          showRegionBriefing(props, currentDiscoveryMonth);
      }
  });

  console.log('NavalPlan: Map Loaded Successfully');
  map.addListener('click', async (e) => {
      const modalNewVoyage = document.getElementById('modal-new-voyage');
      if (modalNewVoyage && !modalNewVoyage.classList.contains('hidden')) {
          await setVoyageModalTargetCoords(e.latLng.lat(), e.latLng.lng(), { pan: false, geocode: true });
          return;
      }
      if (!currentVoyage) return;

      if (!currentVoyage.start_date || !currentVoyage.end_date) {
          showNotification('Planning Mode Required', 'To add specific stops to your itinerary, please set your voyage dates first.');
          return;
      }

      if (!selectedDate) {
          showNotification('Select a Date', 'Please select a date from the itinerary sidebar before placing a stop on the map.');
          return;
      }
  
      const lat = e.latLng.lat();
      const lng = e.latLng.lng();
      const stop = currentStops.find(s => s.target_date.startsWith(selectedDate));
  
      // Reverse Geocoding
      let locationName = `Location ${lat.toFixed(3)}, ${lng.toFixed(3)}`;
      let preciseLocation = "";
      try {
          ({ locationName, preciseLocation } = await reverseGeocode(e.latLng));
      } catch (err) {
          console.error("Geocoding failed: " + err);
      }
  
      const clickedPoint = {
          location_name: locationName,
          precise_location: preciseLocation,
          latitude: lat,
          longitude: lng,
      };
      const mode = selectedDayEndpoint || getDefaultEndpointForDate(selectedDate);
      let awaitingDayEnd = false;
      let stopData;

      if (mode === 'start') {
          const hasRealEnd = Boolean(stop && !isDayStartOnly(stop) && getDayEndCoords(stop));
          const endCoords = hasRealEnd ? getDayEndCoords(stop) : { lat, lng };
          const endName = hasRealEnd ? (stop.end_location_name || stop.location_name || '') : '';
          const endPrecise = hasRealEnd ? (stop.end_precise_location || stop.precise_location || '') : '';
          awaitingDayEnd = !hasRealEnd;
          stopData = {
              target_date: selectedDate + 'T00:00:00Z',
              day_type: stop?.day_type || 'landfall',
              start_location_name: locationName,
              start_precise_location: preciseLocation,
              start_latitude: lat,
              start_longitude: lng,
              end_location_name: endName,
              end_precise_location: endPrecise,
              end_latitude: endCoords.lat,
              end_longitude: endCoords.lng,
              location_name: endName || locationName,
              precise_location: endPrecise || preciseLocation,
              latitude: endCoords.lat,
              longitude: endCoords.lng,
              search_radius: stop?.search_radius || 5,
              search_radius_unit: stop?.search_radius_unit || 'nm',
              notes: stop?.notes || ''
          };
      } else {
          const existingStartCoords = stop ? getDayStartCoords(stop) : null;
          const chainedStart = !existingStartCoords ? resolveDefaultDayStart(selectedDate) : null;
          const startFields = existingStartCoords
              ? {
                  start_location_name: stop.start_location_name || stop.location_name || locationName,
                  start_precise_location: stop.start_precise_location || stop.precise_location || preciseLocation,
                  start_latitude: existingStartCoords.lat,
                  start_longitude: existingStartCoords.lng,
              }
              : (chainedStart || {
                  start_location_name: clickedPoint.location_name,
                  start_precise_location: clickedPoint.precise_location,
                  start_latitude: clickedPoint.latitude,
                  start_longitude: clickedPoint.longitude,
              });
          stopData = {
              target_date: selectedDate + 'T00:00:00Z',
              day_type: stop?.day_type || 'landfall',
              ...startFields,
              end_location_name: locationName,
              end_precise_location: preciseLocation,
              end_latitude: lat,
              end_longitude: lng,
              location_name: locationName,
              precise_location: preciseLocation,
              latitude: lat,
              longitude: lng,
              search_radius: stop?.search_radius || 5,
              search_radius_unit: stop?.search_radius_unit || 'nm',
              notes: stop?.notes || ''
          };
      }
  
      const doSave = async () => {
          try {
              if (stop) {
                  const updated = await API.updateDay(stop.id, stopData);
                  const idx = currentStops.findIndex(s => s.id === stop.id);
                  currentStops[idx] = updated;
              } else {
                  const created = await API.createDay(currentVoyage.id, stopData);
                  currentStops.push(created);
              }

              if (awaitingDayEnd) {
                  selectedDayEndpoint = 'end';
                  showNotification('Start Point Set', `Departure set to ${displayLocationName(locationName)}. Click the map or a recommendation to set the End destination.`);
              } else if (currentVoyage && selectedDate) {
                  const current = new Date(selectedDate + 'T00:00:00Z');
                  const next = new Date(current);
                  next.setUTCDate(next.getUTCDate() + 1);
                  
                  const nextStr = next.toISOString().split('T')[0];
                  const endStr = new Date(currentVoyage.end_date).toISOString().split('T')[0];

                  if (nextStr <= endStr) {
                      const nextStop = currentStops.find(s => s.target_date.startsWith(nextStr));
                      if (!nextStop || isDayStartOnly(nextStop)) {
                          selectDate(nextStr, 'end');
                      }
                  }
              }
              renderItinerary();
              await renderMapStops();
              await checkItineraryFullness(true);
      } catch (err) {
          console.error(err);
          showNotification('Error', 'Failed to save day');
      }
      };

      const proceedWithSaveOrJoinPrompt = () => {
          const joinCandidate = findNearbyJoinTargetStop(currentStops, lat, lng, selectedDate, 2.0);
          if (joinCandidate && joinCandidate.targetStop) {
              const tStop = joinCandidate.targetStop;
              const tName = displayLocationName(joinCandidate.targetLocationName || getDayEndName(tStop));
              const title = joinCandidate.isStartStop ? 'Join with Start Stop?' : `Join with Stop ${joinCandidate.stopNumber}?`;
              const msg = joinCandidate.isStartStop
                  ? `This point is near Stop 1 (${tName}). Join the start and finish so they share a single map marker and combined facility badge?`
                  : `This point is near Stop ${joinCandidate.stopNumber} (${tName}). Join them at the same location so they share a single map marker and combined facility badge?`;
              showNotification(
                  title,
                  msg,
                  [
                      {
                          label: joinCandidate.isStartStop ? 'Join Start & Finish' : 'Join Stops',
                          type: 'primary',
                          hideClose: true,
                          callback: () => {
                              const joinedLat = joinCandidate.targetLat ?? (tStop.end_latitude ?? tStop.latitude);
                              const joinedLng = joinCandidate.targetLng ?? (tStop.end_longitude ?? tStop.longitude);
                              const joinedName = joinCandidate.targetLocationName || tStop.end_location_name || tStop.location_name;
                              const joinedPrecise = joinCandidate.targetPreciseLocation || tStop.end_precise_location || tStop.precise_location || preciseLocation;
                              stopData.end_latitude = joinedLat;
                              stopData.end_longitude = joinedLng;
                              stopData.end_location_name = joinedName;
                              stopData.end_precise_location = joinedPrecise;
                              stopData.latitude = joinedLat;
                              stopData.longitude = joinedLng;
                              stopData.location_name = joinedName;
                              stopData.precise_location = joinedPrecise;
                              doSave();
                          }
                      },
                      { label: 'Keep Separate', type: 'secondary', hideClose: true, callback: doSave },
                      { label: 'Cancel', type: 'secondary' },
                  ]
              );
          } else {
              doSave();
          }
      };

      const existingEndName = stop ? getDayEndName(stop) : '';
      if (stop && existingEndName && !isSameStartAndEnd(stop)) {
          const existing = existingEndName;
          showNotification(
              'Change Location?',
              `This date is already set to "${existing}". Replace it with the new location?`,
              [
                  { label: 'Replace', type: 'primary', hideClose: true, callback: proceedWithSaveOrJoinPrompt },
                  { label: 'Cancel', type: 'secondary' },
              ]
          );
      } else {
          proceedWithSaveOrJoinPrompt();
      }
    });
  }
  
  async function renderMapStops() {
    try {
        if (!map || !currentVoyage) return;

        // Ensure libraries are loaded
        const [{ AdvancedMarkerElement }, { InfoWindow, Polyline }] = await Promise.all([
            importLibrary("marker"),
            importLibrary("maps")
        ]);

        clearMap({ clearTracks: false });

        // Sort stops by date
        const sortedStops = [...currentStops].sort((a, b) => 
            new Date(a.target_date) - new Date(b.target_date)
        );

        // Draw Check-in Marker if it exists and voyage is within live tracking window
        if (isWithinTrackingWindow(currentVoyage) && currentVoyage.checkin_latitude != null && currentVoyage.checkin_longitude != null) {
        const dot = accentDot('muted', 36);
        
        // Add custom animation layers
        const pulse = document.createElement('div');
        pulse.className = 'np-checkin-marker-pulse';
        dot.appendChild(pulse);

        const ring = document.createElement('div');
        ring.className = 'np-checkin-marker-ring';
        dot.appendChild(ring);

        const icon = document.createElement('span');
        icon.className = 'material-symbols-outlined';
        icon.style.cssText = 'font-size:22px;color:#fff;line-height:1;pointer-events:none;user-select:none;z-index:2';
        icon.textContent = 'my_location';
        dot.appendChild(icon);

        const cMarker = new AdvancedMarkerElement({
            map: map,
            position: { lat: currentVoyage.checkin_latitude, lng: currentVoyage.checkin_longitude },
            content: dot,
            title: 'Last Captain Check-in',
            zIndex: 1000
        });

        cMarker.addListener('gmp-click', () => {
            if (activeInfoWindow) activeInfoWindow.close();
            const date = new Date(currentVoyage.checkin_at).toLocaleString();
            const locName = currentVoyage.checkin_location || 'Position';
            const lat = currentVoyage.checkin_latitude.toFixed(4);
            const lng = currentVoyage.checkin_longitude.toFixed(4);
            const ink = tokenColor('ink');
            const surface = tokenColor('surface');
            const muted = tokenColor('muted');
            activeInfoWindow = new InfoWindow({
                content: `<div style="color:${ink};background:${surface};padding:6px 10px;border-radius:10px;font-family:system-ui,sans-serif;font-size:14px"><b>Captain Check-in: ${locName}</b><br><span style="color:${muted}">${lat}, ${lng} · ${date}</span></div>`
            });
            activeInfoWindow.open(map, cMarker);
        });
        markers.push(cMarker);
    }

        // Add passage point markers first
        sortedStops.forEach((stop) => {
            const endCoords = getDayEndCoords(stop);
            if (!endCoords) return;
            if ((stop.day_type || stop.stop_type) !== 'passage_point') return;

            const dot = accentDot('muted', 20);
            const icon = document.createElement('span');
            icon.className = 'material-symbols-outlined';
            icon.style.cssText = 'font-size:13px;color:#fff;line-height:1;pointer-events:none;user-select:none';
            icon.textContent = 'explore';
            dot.appendChild(icon);

            const pMarker = new AdvancedMarkerElement({
                map: map,
                position: endCoords,
                content: dot,
                title: 'At-sea passage (extrapolated position)',
                zIndex: 50
            });

            pMarker.addListener('gmp-click', () => {
                if (activeInfoWindow) activeInfoWindow.close();
                const ink = tokenColor('ink');
                const surface = tokenColor('surface');
                const date = new Date(stop.target_date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
                activeInfoWindow = new InfoWindow({
                    content: `<div style="color:${ink};background:${surface};padding:6px 10px;border-radius:10px;font-family:system-ui,sans-serif;font-size:14px"><b>At-sea passage</b><br><span style="color:${tokenColor('muted')}">${date} · weather extrapolated from route</span></div>`
                });
                activeInfoWindow.open(map, pMarker);
            });

            markers.push(pMarker);
        });

        // Group co-located landfall stops (e.g. Start & Finish at the same harbor) into a single pin
        const { groups: stopGroups } = groupColocatedStops(sortedStops, VOYAGE_ACCENTS, 2.0);
        sortedStops.forEach((day, idx) => {
            const startPos = getDayStartCoords(day);
            if (!startPos) return;
            const prevDay = idx > 0 ? sortedStops[idx - 1] : null;
            const prevEnd = (prevDay && !isDayStartOnly(prevDay)) ? getDayEndCoords(prevDay) : null;
            const chainedToPrev = prevEnd && (nmBetween(prevEnd, startPos) ?? 999) <= 0.25;
            if (chainedToPrev) return;
            if (!isDayStartOnly(day) && isSameStartAndEnd(day)) return;

            const colocatedWithEndGroup = stopGroups.some(g => {
                const d = nmBetween(g.position, startPos);
                return d != null && d <= 2.0;
            });
            if (!colocatedWithEndGroup) {
                const startLabel = getDayStartName(day) || 'Departure';
                const startPinEl = MapPin({
                    n: 'S',
                    accent: 'teal',
                    label: `Departure: ${startLabel}`
                });
                const startMarker = new AdvancedMarkerElement({
                    map: map,
                    position: startPos,
                    content: startPinEl,
                    title: `Departure: ${startLabel}`,
                    zIndex: 95
                });
                markers.push(startMarker);
            }
        });
        stopGroups.forEach((group) => {
            const items = group.items;
            const primaryStop = group.primaryStop;
            const locLabel = getDayEndName(primaryStop);
            const nums = items.map(it => it.stopNumber);
            const accents = items.map(it => it.accent);
            const pinNums = group.includesTripStart ? ['S', ...nums] : nums;
            const pinAccents = group.includesTripStart ? ['teal', ...accents] : accents;
            const isCombined = pinNums.length > 1;

            const pinEl = isCombined
                ? MapPin({
                    numbers: pinNums,
                    accents: pinAccents,
                    isStartEnd: Boolean(group.includesTripStart),
                    label: group.includesTripStart
                        ? `Start & Stop ${nums.join(' & ')}: ${locLabel}`
                        : `Stops ${nums.join(' & ')}: ${locLabel}`
                })
                : MapPin({
                    accent: accents[0],
                    n: nums[0],
                    label: `Stop ${nums[0]}: ${locLabel}`
                });

            const markerTitle = group.includesTripStart
                ? `${locLabel} (Start & Day ${nums.join(' & ')})`
                : isCombined
                    ? `${locLabel} (Stops ${nums.join(' & ')})`
                    : `${locLabel} (Day ${nums[0]})`;

            const marker = new AdvancedMarkerElement({
                map: map,
                position: group.position,
                content: pinEl,
                title: markerTitle,
                zIndex: isCombined ? 105 : 100
            });

            marker.addListener('gmp-click', () => {
                if (activeInfoWindow) activeInfoWindow.close();
                const ink = tokenColor('ink');
                const surface = tokenColor('surface');
                const muted = tokenColor('muted');
                const summaryParts = [];
                if (group.includesTripStart && group.startStop) {
                    const sDate = group.startStop.target_date
                        ? new Date(group.startStop.target_date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
                        : '';
                    summaryParts.push(sDate ? `Start (${sDate})` : 'Start');
                }
                items.forEach(it => {
                    const dStr = it.stop.target_date
                        ? new Date(it.stop.target_date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
                        : '';
                    summaryParts.push(dStr ? `Stop ${it.stopNumber} (${dStr})` : `Stop ${it.stopNumber}`);
                });
                const stopSummary = summaryParts.join(' · ');
                activeInfoWindow = new InfoWindow({
                    content: `<div style="color:${ink};background:${surface};padding:6px 10px;border-radius:10px;font-family:system-ui,sans-serif;font-size:14px"><b>${locLabel}</b><br><span style="color:${muted}">${stopSummary}</span></div>`
                });
                activeInfoWindow.open(map, marker);
            });

            markers.push(marker);
        });

        // Draw intermediate Via / Stopover pins for each day
        sortedStops.forEach((day, idx) => {
            const stopovers = getDayStopovers(day);
            stopovers.forEach((sv) => {
                if (!sv.latitude && !sv.longitude) return;
                const svLabel = sv.name || 'Stopover';
                const svPos = { lat: sv.latitude, lng: sv.longitude };
                const svPinEl = MapPin({
                    n: 'V',
                    accent: 'amber',
                    label: `Via Stopover: ${svLabel}`
                });
                const svMarker = new AdvancedMarkerElement({
                    map: map,
                    position: svPos,
                    content: svPinEl,
                    title: `Via: ${svLabel}`,
                    zIndex: 98
                });
                svMarker.addListener('gmp-click', () => {
                    if (activeInfoWindow) activeInfoWindow.close();
                    const dStr = day.target_date
                        ? new Date(day.target_date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
                        : '';
                    const sub = dStr ? `Day ${idx + 1} (${dStr}) · Intermediate stopover` : `Day ${idx + 1} · Intermediate stopover`;
                    activeInfoWindow = new InfoWindow({
                        content: `<div class="np-map-infowindow"><strong>Via: ${esc(svLabel)}</strong><div class="np-map-infowindow__sub">${esc(sub)}</div></div>`
                    });
                    activeInfoWindow.open(map, svMarker);
                });
                markers.push(svMarker);
            });
        });

    // Fetch and Draw Facilities — cluster independently per primary stop group AND per stopover anchor
    (async () => {
        for (const group of stopGroups) {
            try {
                const seenPinCoordKeys = new Set();
                const anchorBuckets = [
                    {
                        position: group.position,
                        label: getDayEndName(group.primaryStop),
                        isWidePin: Boolean(group.includesTripStart || group.items.length > 1),
                        titleSuffix: group.items.length > 1 ? ` (Stops ${group.items.map(it => it.stopNumber).join(' & ')})` : '',
                        markers: [],
                        totalCount: 0,
                    }
                ];

                for (const item of group.items) {
                    const dayStopovers = getDayStopovers(item.stop);
                    for (const sv of dayStopovers) {
                        if (!sv.latitude && !sv.longitude) continue;
                        const exists = anchorBuckets.some(ab => {
                            const d = nmBetween(ab.position, { lat: sv.latitude, lng: sv.longitude });
                            return d != null && d <= 0.5;
                        });
                        if (!exists) {
                            anchorBuckets.push({
                                position: { lat: sv.latitude, lng: sv.longitude },
                                label: sv.name || 'Stopover',
                                isWidePin: false,
                                titleSuffix: ' (Via Stopover)',
                                markers: [],
                                totalCount: 0,
                            });
                        }
                    }
                }

                const pickBucketForFacility = (f) => {
                    if (anchorBuckets.length === 1) return anchorBuckets[0];
                    const fPos = { lat: f.latitude, lng: f.longitude };
                    let best = anchorBuckets[0];
                    let bestDist = nmBetween(best.position, fPos) ?? 1e9;
                    for (let i = 1; i < anchorBuckets.length; i++) {
                        const d = nmBetween(anchorBuckets[i].position, fPos) ?? 1e9;
                        if (d < bestDist) {
                            bestDist = d;
                            best = anchorBuckets[i];
                        }
                    }
                    return best;
                };

                for (const item of group.items) {
                    const stop = item.stop;
                    const b = await API.getBriefing(stop.id);
                    if (b && Array.isArray(b.facilities)) {
                        b.facilities.forEach(f => {
                            if (f.latitude && f.longitude) {
                                const bucket = pickBucketForFacility(f);
                                bucket.totalCount++;
                                const type = (f.type || '').toLowerCase();
                                const filterKey = type.includes('anchor') ? 'anchorage'
                                    : (type.includes('marina') || type.includes('yacht') || type.includes('launch') || type.includes('ramp')) ? 'marina'
                                    : type.includes('moor') ? 'mooring'
                                    : type.includes('restaurant') ? 'restaurant'
                                    : type.includes('cafe') ? 'cafe'
                                    : type.includes('bar') ? 'bar'
                                    : type.includes('pharmac') ? 'pharmacy'
                                    : (type.includes('store') || type.includes('grocery') || type.includes('market') || type.includes('provision')) ? 'store'
                                    : (type.includes('service') || type.includes('hardware') || type.includes('chandler') || type.includes('bank') || type.includes('atm')) ? 'services'
                                    : type.includes('fuel') ? 'fuel'
                                    : 'other';

                                // Avoid stacking duplicate individual facility pins when zoomed in
                                const coordKey = `${(f.name || '').toLowerCase().trim()}|${Number(f.latitude).toFixed(4)}|${Number(f.longitude).toFixed(4)}`;
                                if (seenPinCoordKeys.has(coordKey)) {
                                    return;
                                }
                                seenPinCoordKeys.add(coordKey);

                                const accent = markerAccent(f.type);
                                const dot = accentDot(accent, 34, filterKey);

                                const fMarker = new AdvancedMarkerElement({
                                    map: null, // visibility managed by applyFacilityClustering()
                                    position: { lat: f.latitude, lng: f.longitude },
                                    content: dot,
                                    title: f.name,
                                    zIndex: 1
                                });

                                fMarker.addListener('gmp-click', () => {
                                    showFacilityInfoWindow(f, fMarker, accent);
                                });
                                facilityMarkers.push({ marker: fMarker, type: filterKey });
                                bucket.markers.push({ marker: fMarker, type: filterKey });
                            }
                        });
                    }
                }

                for (const bucket of anchorBuckets) {
                    if (bucket.totalCount > 0) {
                        const clusterMarker = new AdvancedMarkerElement({
                            map: null, // visibility managed by applyFacilityClustering()
                            position: bucket.position,
                            content: facilityClusterBubble(bucket.totalCount, bucket.isWidePin),
                            title: `${bucket.totalCount} facilities near ${bucket.label}${bucket.titleSuffix}`,
                            zIndex: 106,
                        });
                        clusterMarker.addListener('gmp-click', () => {
                            map.panTo(bucket.position);
                            map.setZoom(Math.max((map.getZoom() || 0) + 2, FACILITY_CLUSTER_ZOOM));
                        });
                        facilityClusters.push({ position: bucket.position, clusterMarker, markers: bucket.markers });
                    }
                }
            } catch (err) {
                // Ignore errors
            }
        }
        if (facilityMarkers.length > 0) {
            document.getElementById('facility-controls').classList.remove('hidden');
        }
        applyFacilityClustering();
        if (map && !facilityClusterListener) {
            facilityClusterListener = map.addListener('zoom_changed', applyFacilityClustering);
        }
    })();

    // Draw route — dashed marching-ants polyline for legs without a planned route
    await updateRoutePolylines();

    // Ensure tracks remain visible and layer controls are shown
    if (currentTracks && currentTracks.length > 0) {
        if (trackPolylines.length === 0) {
            await renderTrackPolylines();
        }
        updateTrackLayerControls();
    }
    } catch (err) {
        console.error("Error in renderMapStops:", err);
    }
}
  
// Builds a round cluster bubble showing a stop's facility count.
function facilityClusterBubble(count, isWidePin = false) {
    const d = document.createElement('div');
    d.textContent = String(count);
    const offset = isWidePin ? 'translate(34px,-34px)' : 'translate(22px,-20px)';
    d.style.cssText = [
        'width:32px', 'height:32px', 'box-sizing:border-box',
        'border-radius:50%', 'background:var(--ink2)', 'color:#fff',
        'border:2.5px solid var(--surface)', 'box-shadow:0 2px 6px rgba(0,0,0,.3)',
        'font:600 13px/32px system-ui,sans-serif', 'text-align:center',
        'cursor:pointer', 'user-select:none',
        // Shift the bubble up-and-right of its anchor so it clears the stop flag/pill.
        `transform:${offset}`,
    ].join(';');
    return d;
}

// Clusters facility markers around their stops: below FACILITY_CLUSTER_ZOOM a
// single bubble per stop is shown; at/above it the individual markers appear,
// filtered by the active facility type filters.
function applyFacilityClustering() {
    if (!map) return;
    const expanded = (map.getZoom() || 0) >= FACILITY_CLUSTER_ZOOM;
    facilityClusters.forEach((c) => { c.clusterMarker.map = expanded ? null : map; });
    facilityMarkers.forEach(({ marker, type }) => {
        marker.map = (expanded && activeFacilityFilters.has(type)) ? map : null;
    });
}

function clearMap(options = {}) {
    const { clearTracks = true } = options;
    if (activeInfoWindow) activeInfoWindow.close();
    clearVoyageOverviewMarkers();
    markers.forEach(m => m.map = null);
    markers = [];

    routePolylines.forEach(tp => {
        if (tp) tp.setMap(null);
    });
    routePolylines = [];
    if (routePolyline) {
        routePolyline.setMap(null);
        routePolyline = null;
    }

    if (clearTracks) {
        trackPolylines.forEach(tp => {
            if (tp.polyline) tp.polyline.setMap(null);
        });
        trackPolylines = [];
        const trackControls = document.getElementById('track-layer-controls');
        if (trackControls) trackControls.classList.add('hidden');
        const trackHud = document.getElementById('track-hover-hud');
        if (trackHud) trackHud.classList.add('hidden');
    }

    facilityMarkers.forEach(({ marker }) => marker.map = null);
    facilityMarkers = [];
    facilityClusters.forEach(({ clusterMarker }) => { clusterMarker.map = null; });
    facilityClusters = [];
    document.getElementById('facility-controls').classList.add('hidden');

    if (map && map.data) {
        map.data.forEach((feature) => {
            // Sparce recommendation blobs and discovery regions
            const type = feature.getProperty('type');
            if (type !== 'recommendation' && type !== 'discovery') {
                map.data.remove(feature);
            }
        });
    }
}

// ─── GPX Tracks & Debrief Functions ──────────────────────────────────────────

function escapeTrackHtml(str) {
    if (str == null) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function voyageHasOverallPlannedRoute(tracks, stops) {
    if (!tracks || !Array.isArray(tracks) || tracks.length === 0) return false;
    const plannedTracks = tracks.filter(t => t && t.kind === 'planned');
    if (plannedTracks.length === 0) return false;

    if (!stops || stops.length <= 1) {
        return plannedTracks.length > 0;
    }

    // Check if there is a voyage-level planned track (not assigned to a single day)
    // or a planned track whose endpoints span the entire itinerary
    for (const t of plannedTracks) {
        const trackDayId = t.voyage_day_id ?? t.voyage_stop_id;
        if (!trackDayId) {
            return true;
        }

        const rawGeo = t.simplified_geojson || t.geojson;
        if (!rawGeo) continue;
        let geoData = rawGeo;
        if (typeof rawGeo === 'string') {
            try { geoData = JSON.parse(rawGeo); } catch (e) { continue; }
        }
        const coords = geoData?.geometry?.coordinates;
        if (coords && Array.isArray(coords) && coords.length >= 2) {
            const firstPos = getDayStartCoords(stops[0]) || getDayEndCoords(stops[0]);
            const lastPos = getDayEndCoords(stops[stops.length - 1]);
            const startPt = { latitude: coords[0][1], longitude: coords[0][0] };
            const endPt = { latitude: coords[coords.length - 1][1], longitude: coords[coords.length - 1][0] };
            const dStart = firstPos ? nmBetween(firstPos, startPt) : null;
            const dEnd = lastPos ? nmBetween(lastPos, endPt) : null;
            if (dStart !== null && dStart < 15 && dEnd !== null && dEnd < 15 && (nmBetween(firstPos, lastPos) ?? 999) >= 2) {
                return true;
            }
        }
    }

    // Check if every day leg has a matching planned track
    const totalLegs = stops.length;
    let legsWithPlanned = 0;
    for (let i = 0; i < totalLegs; i++) {
        if (hasPlannedRouteForLeg(stops[i], stops[i], i, stops, tracks, true)) {
            legsWithPlanned++;
        }
    }
    return totalLegs > 0 && legsWithPlanned === totalLegs;
}

function hasPlannedRouteForLeg(fromStop, toStop, legIdx, stops, tracks, skipOverallCheck = false) {
    if (!tracks || !Array.isArray(tracks) || tracks.length === 0) return false;
    const plannedTracks = tracks.filter(t => t && t.kind === 'planned');
    if (plannedTracks.length === 0) return false;

    if (!skipOverallCheck && voyageHasOverallPlannedRoute(tracks, stops)) {
        return true;
    }

    const day = (stops && stops[legIdx]) ? stops[legIdx] : toStop;
    const legNum = legIdx + 1;
    const fromCoords = getDayStartCoords(day) || getDayEndCoords(fromStop);
    const toCoords = getDayEndCoords(day);

    for (const t of plannedTracks) {
        // 1. Explicit day ID match
        const trackDayId = t.voyage_day_id ?? t.voyage_stop_id;
        if (trackDayId != null && day && trackDayId === day.id) {
            return true;
        }

        // 2. Name contains Leg X
        if (t.name && new RegExp(`\\bLeg\\s*${legNum}\\b`, 'i').test(t.name)) {
            return true;
        }

        // 3. Proximity: starts near day start (< 10 NM) and ends near day end (< 10 NM)
        const rawGeo = t.simplified_geojson || t.geojson;
        if (rawGeo && fromCoords && toCoords) {
            let geoData = rawGeo;
            if (typeof rawGeo === 'string') {
                try { geoData = JSON.parse(rawGeo); } catch (e) { continue; }
            }
            const coords = geoData?.geometry?.coordinates;
            if (coords && Array.isArray(coords) && coords.length >= 2) {
                const startPt = { latitude: coords[0][1], longitude: coords[0][0] };
                const endPt = { latitude: coords[coords.length - 1][1], longitude: coords[coords.length - 1][0] };
                const dStart = nmBetween(fromCoords, startPt);
                const dEnd = nmBetween(toCoords, endPt);
                if (dStart !== null && dStart < 10 && dEnd !== null && dEnd < 10) {
                    return true;
                }
            }
        }
    }

    // 4. Sequential fallback: if number of planned tracks matches number of days
    if (stops && plannedTracks.length === stops.length && plannedTracks[legIdx]) {
        return true;
    }

    return false;
}

async function updateRoutePolylines() {
    routePolylines.forEach(p => {
        if (p) p.setMap(null);
    });
    routePolylines = [];
    routePolyline = null;

    if (!map || !currentStops || currentStops.length === 0) return;

    const sortedStops = [...currentStops].sort((a, b) =>
        new Date(a.target_date) - new Date(b.target_date)
    );

    // If an overall planned route covers the voyage, suppress all direct lines between stops
    if (voyageHasOverallPlannedRoute(currentTracks, sortedStops)) {
        return;
    }

    const { Polyline } = await importLibrary("maps");
    const routeLineColor = tokenColor('ink') || '#0B1220';
    const { groups: stopGroups, stopPositionMap } = groupColocatedStops(sortedStops, VOYAGE_ACCENTS, 2.0);

    const snapToPinGroup = (pt) => {
        if (!pt) return null;
        for (const g of stopGroups) {
            const d = nmBetween(g.position, pt);
            if (d != null && d <= 2.0) return g.position;
        }
        return pt;
    };

    for (let i = 0; i < sortedStops.length; i++) {
        const day = sortedStops[i];
        if (isDayStartOnly(day) || isSameStartAndEnd(day)) continue;

        const prevDay = i > 0 ? sortedStops[i - 1] : null;
        const rawStart = getDayStartCoords(day) || (prevDay ? getDayEndCoords(prevDay) : null);
        const rawEnd = getDayEndCoords(day);
        if (!rawStart || !rawEnd) continue;

        // Do not draw direct line for legs that have a planned route
        if (hasPlannedRouteForLeg(prevDay || day, day, i, sortedStops, currentTracks)) {
            continue;
        }

        const fromPos = (prevDay && stopPositionMap.get(prevDay.id)) || snapToPinGroup(rawStart);
        const toPos = stopPositionMap.get(day.id) || snapToPinGroup(rawEnd);
        const legCoords = [fromPos, toPos];
        const line = new Polyline({
            path: legCoords,
            geodesic: true,
            strokeColor: routeLineColor,
            strokeOpacity: 0,
            icons: [{
                icon: {
                    path: 'M 0,-1 0,1',
                    strokeOpacity: 0.7,
                    strokeColor: routeLineColor,
                    scale: 2.5
                },
                offset: '0',
                repeat: '12px'
            }],
            map: map
        });
        routePolylines.push(line);
    }
    if (routePolylines.length > 0) {
        routePolyline = routePolylines[0];
    }
}

async function loadAndRenderTracks(voyageId) {
    if (!voyageId) return;
    try {
        currentTracks = await API.listVoyageTracks(voyageId);
        await renderTrackPolylines();
        await updateRoutePolylines();
        updateTrackLayerControls();
    } catch (err) {
        console.warn('Failed to load voyage tracks:', err);
        currentTracks = [];
        await renderTrackPolylines();
        await updateRoutePolylines();
        updateTrackLayerControls();
    }
}

function updateTrackLayerControls() {
    const controls = document.getElementById('track-layer-controls');
    if (!controls) return;
    if (currentTracks && currentTracks.length > 0) {
        controls.classList.remove('hidden');
    } else {
        controls.classList.add('hidden');
    }
}

async function renderTrackPolylines() {
    // Detach and clean up existing track polylines
    trackPolylines.forEach(tp => {
        if (tp.polyline) tp.polyline.setMap(null);
    });
    trackPolylines = [];

    if (!map || !currentTracks || currentTracks.length === 0) return;

    const { Polyline } = await importLibrary("maps");
    const hud = document.getElementById('track-hover-hud');
    const colorMap = assignTrackColors(currentTracks);

    for (const track of currentTracks) {
        const rawGeo = track.simplified_geojson || track.geojson;
        if (!rawGeo) continue;

        let geoData = rawGeo;
        if (typeof rawGeo === 'string') {
            try { geoData = JSON.parse(rawGeo); } catch (e) { continue; }
        }

        const coords = geoData?.geometry?.coordinates;
        if (!coords || !Array.isArray(coords) || coords.length < 2) continue;

        // GeoJSON coordinate order is [longitude, latitude]
        const pathCoords = coords.map(pt => ({ lat: pt[1], lng: pt[0] }));
        const isPlanned = track.kind === 'planned';
        const strokeColor = colorMap.get(track) || (isPlanned ? '#00B4D8' : '#FF6B35');

        let polyline;
        if (isPlanned) {
            polyline = new Polyline({
                path: pathCoords,
                geodesic: true,
                strokeColor,
                strokeOpacity: 0,
                icons: [{
                    icon: { path: 'M 0,-1 0,1', strokeOpacity: 0.9, strokeColor, scale: 3 },
                    offset: '0',
                    repeat: '16px'
                }],
                map: showPlannedTracks ? map : null
            });

            if (hud) {
                polyline.addListener('mousemove', (e) => {
                    const mapDiv = document.getElementById('map-container');
                    if (!mapDiv) return;
                    const rect = mapDiv.getBoundingClientRect();
                    const x = e.domEvent.clientX - rect.left;
                    const y = e.domEvent.clientY - rect.top;
                    hud.style.left = `${x + 12}px`;
                    hud.style.top = `${y + 12}px`;

                    let info = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${escapeTrackHtml(strokeColor)};margin-right:6px;"></span>${escapeTrackHtml(track.name || track.file_name || 'Planned Route')}`;
                    if (track.distance_nm != null) {
                        info += ` | Dist: ${track.distance_nm.toFixed(1)} NM`;
                    }
                    if (track.duration_interval) {
                        info += ` | Est: ${escapeTrackHtml(track.duration_interval)}`;
                    }
                    hud.innerHTML = info;
                    hud.classList.remove('hidden');
                });

                polyline.addListener('mouseout', () => {
                    hud.classList.add('hidden');
                });
            }
        } else {
            polyline = new Polyline({
                path: pathCoords,
                geodesic: true,
                strokeColor,
                strokeOpacity: 0.85,
                strokeWeight: 4,
                map: showRecordedTracks ? map : null
            });

            if (hud) {
                polyline.addListener('mousemove', (e) => {
                    const mapDiv = document.getElementById('map-container');
                    if (!mapDiv) return;
                    const rect = mapDiv.getBoundingClientRect();
                    const x = e.domEvent.clientX - rect.left;
                    const y = e.domEvent.clientY - rect.top;
                    hud.style.left = `${x + 12}px`;
                    hud.style.top = `${y + 12}px`;

                    let info = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${escapeTrackHtml(strokeColor)};margin-right:6px;"></span>${escapeTrackHtml(track.name || 'Recorded Track')}`;
                    if (track.avg_speed_kts != null) {
                        info += ` | Avg: ${track.avg_speed_kts.toFixed(1)} kts`;
                    }
                    if (track.max_speed_kts != null) {
                        info += ` | Max: ${track.max_speed_kts.toFixed(1)} kts`;
                    }
                    if (track.distance_nm != null) {
                        info += ` | Dist: ${track.distance_nm.toFixed(1)} NM`;
                    }
                    hud.innerHTML = info;
                    hud.classList.remove('hidden');
                });

                polyline.addListener('mouseout', () => {
                    hud.classList.add('hidden');
                });
            }
        }

        polyline.addListener('click', () => {
            openTracksModal();
        });

        trackPolylines.push({ id: track.id, kind: track.kind, color: strokeColor, polyline });
    }
}

function toggleTrackLayer(kind) {
    if (kind === 'planned') {
        showPlannedTracks = !showPlannedTracks;
        const btn = document.getElementById('btn-toggle-planned-tracks');
        if (btn) btn.classList.toggle('active', showPlannedTracks);
    } else if (kind === 'recorded') {
        showRecordedTracks = !showRecordedTracks;
        const btn = document.getElementById('btn-toggle-recorded-tracks');
        if (btn) btn.classList.toggle('active', showRecordedTracks);
    }
    trackPolylines.forEach(tp => {
        if (tp.kind === 'planned') {
            tp.polyline.setMap(showPlannedTracks ? map : null);
        } else if (tp.kind === 'recorded') {
            tp.polyline.setMap(showRecordedTracks ? map : null);
        }
    });
}

function openTracksModal() {
    const modal = document.getElementById('modal-tracks');
    const overlay = document.getElementById('modal-overlay');
    if (!modal) return;
    modal.classList.remove('hidden');
    if (overlay) overlay.classList.remove('hidden');
    renderTracksList();
}

function closeTracksModal() {
    const modal = document.getElementById('modal-tracks');
    const overlay = document.getElementById('modal-overlay');
    if (!modal) return;
    modal.classList.add('hidden');
    if (overlay && document.getElementById('modal-new-voyage').classList.contains('hidden') &&
        document.getElementById('modal-briefing').classList.contains('hidden') &&
        document.getElementById('modal-report').classList.contains('hidden') &&
        document.getElementById('modal-guide').classList.contains('hidden')) {
        overlay.classList.add('hidden');
    }
}

function renderTracksList() {
    const container = document.getElementById('tracks-list-container');
    const countBadge = document.getElementById('tracks-count-badge');
    if (!container) return;

    const debriefAllBtn = document.getElementById('btn-debrief-all-tracks');
    const detectStopoversBtn = document.getElementById('btn-detect-track-stopovers');

    if (!currentTracks || currentTracks.length === 0) {
        container.innerHTML = '<p class="font-sm text-gray">No tracks uploaded yet for this voyage.</p>';
        if (countBadge) countBadge.textContent = '0 tracks';
        if (debriefAllBtn) debriefAllBtn.classList.add('hidden');
        if (detectStopoversBtn) detectStopoversBtn.classList.add('hidden');
        renderDebriefCard(null);
        return;
    }

    if (detectStopoversBtn) {
        detectStopoversBtn.classList.remove('hidden');
        detectStopoversBtn.onclick = async () => {
            if (!currentVoyage) return;
            const orig = detectStopoversBtn.innerHTML;
            detectStopoversBtn.disabled = true;
            detectStopoversBtn.innerHTML = '<span class="material-symbols-outlined spin icon-align font-sm" aria-hidden="true">sync</span> Detecting…';
            try {
                const updatedDays = await API.detectVoyageStopovers(currentVoyage.id);
                await loadStops();
                const foundCount = (updatedDays || []).reduce((sum, d) => sum + getDayStopovers(d).length, 0);
                showNotification(
                    foundCount > 0 ? 'Stopovers Detected' : 'No Stopovers Found',
                    foundCount > 0
                        ? `Found ${foundCount} intermediate stopover${foundCount === 1 ? '' : 's'} along your uploaded tracks. Review the Via chips in the itinerary, then click Re-run Stop Research to include them in the report.`
                        : 'No intermediate stopovers were detected along your tracks. You can still add Via stopovers manually from any day\'s Edit modal.'
                );
            } catch (err) {
                showNotification('Error', err.message || 'Failed to detect stopovers from tracks');
            } finally {
                detectStopoversBtn.disabled = false;
                detectStopoversBtn.innerHTML = orig;
            }
        };
    }

    if (countBadge) countBadge.textContent = `${currentTracks.length} track${currentTracks.length === 1 ? '' : 's'}`;
    const plannedTracks = currentTracks.filter(t => t.kind === 'planned');
    const actualTracks = currentTracks.filter(t => t.kind === 'recorded' || t.kind === 'actual' || t.kind !== 'planned');
    const hasPlanned = plannedTracks.length > 0;
    const hasActual = actualTracks.length > 0;
    const hasDebriefable = (hasPlanned && hasActual) || plannedTracks.length >= 2;
    let debriefBtnIcon = 'analytics';
    let debriefBtnLabel = 'Debrief';
    if (!hasActual && plannedTracks.length >= 2) {
        debriefBtnIcon = 'alt_route';
        debriefBtnLabel = 'Compare Plans';
    } else if (hasPlanned && hasActual && plannedTracks.length >= 2) {
        debriefBtnIcon = 'alt_route';
        debriefBtnLabel = 'Debrief & Compare';
    }
    const renderDebriefBtnContent = () => `<span class="material-symbols-outlined icon-align font-sm">${debriefBtnIcon}</span> ${debriefBtnLabel}`;
    if (debriefAllBtn) {
        if (hasDebriefable) {
            debriefAllBtn.innerHTML = renderDebriefBtnContent();
            debriefAllBtn.classList.remove('hidden');
        } else {
            debriefAllBtn.classList.add('hidden');
        }
        debriefAllBtn.onclick = async () => {
            if (!currentVoyage) return;
            debriefAllBtn.disabled = true;
            debriefAllBtn.innerHTML = '<span class="material-symbols-outlined spin font-sm">sync</span> Analyzing...';

            try {
                const res = await API.debriefAllVoyageTracks(currentVoyage.id);
                const debriefList = Array.isArray(res) ? res : (res.debriefs || []);
                debriefList.forEach(deb => {
                    const tr = currentTracks.find(x => x.id === deb.track_id);
                    if (tr) tr.debrief = deb;
                });
                renderDebriefCard(debriefList);
            } catch (err) {
                showNotification('Debrief Error', err.message || 'Failed to debrief tracks');
            } finally {
                debriefAllBtn.disabled = false;
                debriefAllBtn.innerHTML = renderDebriefBtnContent();
            }
        };
    }

    const trackColorMap = assignTrackColors(currentTracks);
    let html = '<div class="flex flex-col gap-sm">';
    currentTracks.forEach((t, idx) => {
        const isPlanned = t.kind === 'planned';
        const badgeClass = isPlanned ? 'track-badge-planned' : 'track-badge-recorded';
        const tColor = trackColorMap.get(t) || trackColorMap.get(idx) || (isPlanned ? '#00B4D8' : '#FF6B35');
        const distStr = t.distance_nm != null ? `${t.distance_nm.toFixed(1)} NM` : '--';
        const durationStr = t.duration_interval || '--';
        const avgSpeedStr = t.avg_speed_kts != null ? `${t.avg_speed_kts.toFixed(1)} kts` : '--';
        const maxSpeedStr = t.max_speed_kts != null ? `${t.max_speed_kts.toFixed(1)} kts` : '--';
        const displayName = t.name || t.file_name || 'Unnamed Track';

        html += `
        <div class="card p-sm border flex flex-col gap-xs track-item" data-track-id="${t.id}">
          <div class="flex justify-between align-center">
            <div class="flex align-center gap-xs track-name-wrap">
              <span class="track-color-swatch" style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${escapeTrackHtml(tColor)};flex-shrink:0;" aria-hidden="true"></span>
              <span class="track-badge ${badgeClass}">${t.kind}</span>
              <strong class="track-name-label" data-track-id="${t.id}">${escapeTrackHtml(displayName)}</strong>
              <input type="text" class="track-name-input hidden" data-track-id="${t.id}" value="${escapeTrackHtml(displayName)}" aria-label="Track Name" />
              <button type="button" class="btn-icon p-xs btn-rename-track" data-track-id="${t.id}" title="Rename Track" aria-label="Rename Track">
                <span class="material-symbols-outlined font-sm">edit</span>
              </button>
            </div>
            <div class="flex gap-xs">
              <button class="btn-icon p-xs text-danger btn-track-delete" data-track-id="${t.id}" title="Delete Track">
                <span class="material-symbols-outlined font-sm">delete</span>
              </button>
            </div>
          </div>
          <div class="font-xs text-gray flex gap-md">
            <span>Distance: <strong>${distStr}</strong></span>
            <span>Duration: <strong>${durationStr}</strong></span>
            ${!isPlanned ? `<span>Avg SOG: <strong>${avgSpeedStr}</strong></span><span>Max SOG: <strong>${maxSpeedStr}</strong></span>` : ''}
          </div>
        </div>
        `;
    });
    html += '</div>';
    container.innerHTML = html;

    // Wire up inline rename controls
    container.querySelectorAll('.track-item').forEach(itemEl => {
        const trackId = itemEl.dataset.trackId;
        const labelEl = itemEl.querySelector('.track-name-label');
        const inputEl = itemEl.querySelector('.track-name-input');
        const renameBtn = itemEl.querySelector('.btn-rename-track');
        if (!labelEl || !inputEl || !renameBtn) return;

        let isSaving = false;
        const startEditing = () => {
            const tr = currentTracks.find(x => String(x.id) === String(trackId));
            inputEl.value = tr ? (tr.name || tr.file_name || 'Unnamed Track') : labelEl.textContent;
            labelEl.classList.add('hidden');
            inputEl.classList.remove('hidden');
            inputEl.focus();
            inputEl.select();
        };

        const cancelEditing = () => {
            inputEl.classList.add('hidden');
            labelEl.classList.remove('hidden');
        };

        const commitRename = async () => {
            if (isSaving || inputEl.classList.contains('hidden')) return;
            const newName = inputEl.value.trim();
            const tr = currentTracks.find(x => String(x.id) === String(trackId));
            const currentName = tr ? (tr.name || tr.file_name || 'Unnamed Track') : labelEl.textContent.trim();
            if (!newName || newName === currentName) {
                cancelEditing();
                return;
            }
            if (!currentVoyage) {
                cancelEditing();
                return;
            }
            isSaving = true;
            inputEl.disabled = true;
            try {
                await API.updateVoyageTrack(currentVoyage.id, trackId, { name: newName });
                if (tr) tr.name = newName;
                renderTracksList();
                await renderTrackPolylines();
                showNotification('Track Updated', `Renamed track to "${newName}".`);
            } catch (err) {
                isSaving = false;
                inputEl.disabled = false;
                cancelEditing();
                showNotification('Rename Error', err.message || 'Failed to rename track');
            }
        };

        renameBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (inputEl.classList.contains('hidden')) {
                startEditing();
            } else {
                commitRename();
            }
        });

        inputEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                commitRename();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                cancelEditing();
            }
        });

        inputEl.addEventListener('blur', () => {
            commitRename();
        });
    });

    // Wire up delete buttons
    container.querySelectorAll('.btn-track-delete').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            const trackId = e.currentTarget.dataset.trackId;
            showNotification('Delete Track', 'Are you sure you want to delete this track?', [
                {
                    label: 'Delete',
                    type: 'danger',
                    hideClose: true,
                    callback: async () => {
                        try {
                            await API.deleteVoyageTrack(currentVoyage.id, trackId);
                            await loadAndRenderTracks(currentVoyage.id);
                            renderTracksList();
                            captureAndUploadMap(currentVoyage.id).catch(err => console.warn('Failed to update report map after track delete', err));
                        } catch (err) {
                            showNotification('Error', err.message || 'Failed to delete track');
                        }
                    }
                },
                { label: 'Cancel' }
            ]);
        });
    });

    // Check if any track has debrief data already (only if debriefable)
    if (hasDebriefable) {
        const tracksWithDebrief = currentTracks.filter(t => t.debrief != null && (t.debrief.planned_track_id || t.debrief.planned_track_name || t.debrief.mode === 'comparison' || (Array.isArray(t.debrief.candidate_tracks) && t.debrief.candidate_tracks.length >= 2)));
        if (tracksWithDebrief.length > 0) {
            renderDebriefCard(tracksWithDebrief.map(t => t.debrief));
        } else {
            renderDebriefCard(null);
        }
    } else {
        renderDebriefCard(null);
    }
}

function renderDebriefCard(debrief) {
    const container = document.getElementById('debrief-container');
    if (!container) return;
    const html = generateDebriefsHTML(
        debrief,
        typeof currentStops !== 'undefined' ? currentStops : null,
        typeof currentTracks !== 'undefined' ? currentTracks : null
    );
    if (!html) {
        container.classList.add('hidden');
        return;
    }

    container.innerHTML = html;
    container.classList.remove('hidden');
}

async function handleTrackUpload(e) {
    e.preventDefault();
    if (!currentVoyage) return;
    const form = e.target;
    const fileInput = document.getElementById('track-file-input');
    const kindSelect = document.getElementById('track-kind-select');
    const autoSplitCheckbox = document.getElementById('track-auto-split');
    const submitBtn = document.getElementById('btn-submit-track-upload');

    if (!fileInput || !fileInput.files || fileInput.files.length === 0) {
        showNotification('File Required', 'Please select a .gpx file to upload.');
        return;
    }

    const file = fileInput.files[0];
    const kind = kindSelect ? kindSelect.value : '';
    const autoSplit = autoSplitCheckbox ? autoSplitCheckbox.checked : true;

    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = '<span class="material-symbols-outlined spin">sync</span> Uploading...';
    }

    try {
        await API.uploadVoyageTrack(currentVoyage.id, file, kind, autoSplit);
        showNotification('Track Uploaded', `Successfully imported ${file.name}`);
        form.reset();
        await loadAndRenderTracks(currentVoyage.id);
        await loadStops();
        renderTracksList();
        await captureAndUploadMap(currentVoyage.id);
    } catch (err) {
        showNotification('Upload Failed', err.message || 'Could not process GPX file');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerHTML = '<span class="material-symbols-outlined icon-align">upload_file</span> Upload &amp; Process Track';
        }
    }
}
  
async function renderMiniTideChart(canvasId, tideData, targetDateStr) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    if (!tideData || !tideData.events) return;

    // Allow a buffer around the day so the line extends to edges
    const points = parseTidePoints(tideData, targetDateStr, -6, 30);

    const Chart = await loadChart();

    const cs = getComputedStyle(document.documentElement);
    const appFont = cs.getPropertyValue('--font').trim() || 'Inter, system-ui, sans-serif';
    Chart.defaults.font.family = appFont;
    const tideLine      = cs.getPropertyValue('--chart-tide-line').trim()       || '#0077be';
    const tideFillMini  = cs.getPropertyValue('--chart-tide-fill-mini').trim()  || 'rgba(0, 119, 190, 0.1)';
    const highLabel     = cs.getPropertyValue('--chart-tide-high-label').trim() || '#d9534f';
    const lowLabel      = cs.getPropertyValue('--chart-tide-low-label').trim()  || '#314c3b';

    const tideLevels = {

          id: 'tideLevels',
  
          afterDraw: (chart) => {
  
              const { ctx, scales: { x, y } } = chart;
  
              const yZero = y.getPixelForValue(0);
  
              
  
              // 1. Draw Zero Line (if within chart area)
  
              if (yZero >= y.top && yZero <= y.bottom) {
  
                  ctx.save();
  
                  ctx.beginPath();
  
                  ctx.setLineDash([2, 2]);
  
                  ctx.strokeStyle = 'rgba(0, 0, 0, 0.3)';
  
                  ctx.lineWidth = 1;
  
                  ctx.moveTo(x.left, yZero);
  
                  ctx.lineTo(x.right, yZero);
  
                  ctx.stroke();
  
                  ctx.restore();
  
              }
  
  
  
              // 2. Find and Label High/Low for the VISIBLE day (0 to 24)
  
              let maxPt = null;
  
              let minPt = null;
  
  
  
              points.forEach(p => {
  
                  if (p.x >= 0 && p.x <= 24) {
  
                      if (!maxPt || p.y > maxPt.y) maxPt = p;
  
                      if (!minPt || p.y < minPt.y) minPt = p;
  
                  }
  
              });
  
  
  
              const drawLabel = (pt, color, baseline) => {
  
                  if (!pt) return;
  
                  const xPos = x.getPixelForValue(pt.x);
  
                  const yPos = y.getPixelForValue(pt.y);
  
  
  
                  // Draw horizontal dash
  
                  ctx.save();
  
                  ctx.beginPath();
  
                  ctx.setLineDash([2, 2]);
  
                  ctx.strokeStyle = color;
  
                  ctx.lineWidth = 1;
  
                  // Short line around the point
  
                  ctx.moveTo(xPos - 10, yPos);
  
                  ctx.lineTo(xPos + 10, yPos);
  
                  ctx.stroke();
  
  
  
                  // Draw Text
  
                  ctx.font = 'bold 9px sans-serif';
  
                  ctx.fillStyle = color;
  
                  ctx.textAlign = 'center';
  
                  ctx.textBaseline = baseline;
  
                  
  
                  // Offset text slightly
  
                  const offset = baseline === 'bottom' ? -4 : 12;
  
                  ctx.fillText(`${pt.y.toFixed(1)}`, xPos, yPos + offset);
  
                  ctx.restore();
  
              };
  
  
  
              // Draw High

              if (maxPt) drawLabel(maxPt, highLabel, 'bottom');

              // Draw Low

              if (minPt) drawLabel(minPt, lowLabel, 'top');
  
          }
  
      };
  
  
  
      if (chartInstances.has(canvasId)) { chartInstances.get(canvasId).destroy(); chartInstances.delete(canvasId); }
      const ctx = canvas.getContext('2d');

      chartInstances.set(canvasId, new Chart(ctx, {
  
          type: 'line',
  
          data: {
  
              datasets: [{

                  data: points,

                  borderColor: tideLine,

                  backgroundColor: tideFillMini,
  
                  borderWidth: 2,
  
                  tension: 0.4,
  
                  pointRadius: 0,
  
                  fill: 'start'
  
              }]
  
          },
  
          options: {
  
              responsive: true,
  
              maintainAspectRatio: false,
  
              plugins: { legend: { display: false }, border: { display: false }, tooltip: { enabled: false } },
  
              scales: {
  
                  x: { type: 'linear', display: false, min: 0, max: 24 },
  
                  y: { 
  
                      display: false,
  
                      grace: '20%' // Add space for labels
  
                  }
  
              },
  
              layout: { padding: { top: 10, bottom: 10, left: 5, right: 5 } },
  
              animation: false
  
          },
  
          plugins: [tideLevels]

      }));

  }

async function captureAndUploadMap(voyageId) {
    if (!currentVoyage) return false;

    // Construct Static Map URL
    const baseUrl = "https://maps.googleapis.com/maps/api/staticmap";
    const size = "600x400";
    const scale = "2";
    const mapType = "roadmap";
    const key = GOOGLE_MAPS_API_KEY;

    let pathParam = "";
    let markersParam = "";

    const sortedStops = [...(currentStops || [])].sort((a, b) =>
        new Date(a.target_date) - new Date(b.target_date)
    );

    if (sortedStops.length > 0) {
        const stopsToDraw = sortedStops.slice(0, 15); // Limit to avoid URL overflow
        const firstStart = getDayStartCoords(stopsToDraw[0]) || getDayEndCoords(stopsToDraw[0]);
        
        // Add Check-in marker if it exists and is within the live tracking window
        if (currentVoyage && isWithinTrackingWindow(currentVoyage) && currentVoyage.checkin_latitude && currentVoyage.checkin_longitude && firstStart) {
            const dist = nmBetween(firstStart, { latitude: currentVoyage.checkin_latitude, longitude: currentVoyage.checkin_longitude });
            if (dist !== null && dist < 500) {
                markersParam += `&markers=color:orange%7Clabel:X%7C${currentVoyage.checkin_latitude},${currentVoyage.checkin_longitude}`;
            }
        }

        // Draw each day's Start -> End leg first so stop markers render on top,
        // omitting direct lines for legs that have a planned GPX route.
        pathParam = "";
        const hasOverallPlanned = voyageHasOverallPlannedRoute(currentTracks, sortedStops);
        if (!hasOverallPlanned) {
            for (let i = 0; i < stopsToDraw.length; i++) {
                const day = stopsToDraw[i];
                if (isDayStartOnly(day) || isSameStartAndEnd(day)) continue;
                const prevDay = i > 0 ? stopsToDraw[i - 1] : null;
                const fromPos = getDayStartCoords(day) || (prevDay ? getDayEndCoords(prevDay) : null);
                const toPos = getDayEndCoords(day);
                if (!fromPos || !toPos) continue;
                if (!hasPlannedRouteForLeg(prevDay || day, day, i, sortedStops, currentTracks)) {
                    pathParam += `&path=color:0x999999ff|weight:1|${fromPos.lat},${fromPos.lng}|${toPos.lat},${toPos.lng}`;
                }
            }
        }

        // Draw planned and recorded GPX track polylines on the static map
        pathParam += buildStaticMapTrackPathsParam(currentTracks);

        const completeDays = stopsToDraw.filter(s => !isDayStartOnly(s) && getDayEndCoords(s));
        const lastEnd = completeDays.length > 0 ? getDayEndCoords(completeDays[completeDays.length - 1]) : null;
        const lastIsNearFirst = Boolean(firstStart && lastEnd && (nmBetween(firstStart, lastEnd) ?? 999) <= 2.0);

        // Add each day's End stop marker first (omitting any that coincide with firstStart so green stays on top),
        // then render the green departure marker at firstStart last so it renders on top.
        for (let i = 0; i < completeDays.length; i++) {
            const endPos = getDayEndCoords(completeDays[i]);
            if (!endPos) continue;
            if (firstStart && (nmBetween(firstStart, endPos) ?? 999) <= 2.0) continue;
            const isFinalNonLoopStop = (i === completeDays.length - 1) && !lastIsNearFirst;
            const color = isFinalNonLoopStop ? 'red' : 'blue';
            markersParam += `&markers=size:small%7Ccolor:${color}%7C${endPos.lat},${endPos.lng}`;
        }
        if (firstStart) {
            markersParam += `&markers=size:small%7Ccolor:green%7C${firstStart.lat},${firstStart.lng}`;
        }
    } else if (currentVoyage.latitude && currentVoyage.longitude) {
        // No stops yet — show the voyage hub fitted to the search radius
        markersParam += `&markers=color:blue%7C${currentVoyage.latitude},${currentVoyage.longitude}`;
    }

    // For voyages with stops, omit center/zoom so Google auto-fits the route.
    // For undated voyages (hub only), compute zoom from search_radius so the
    // map matches the search circle the user sees on the map.
    let centerZoomParam = '';
    if (sortedStops.length === 0 && currentVoyage.latitude && currentVoyage.longitude) {
        const radiusNm = currentVoyage.search_radius || 20;
        const radiusM  = radiusNm * 1852;
        const lat      = currentVoyage.latitude;
        // Google Static Maps: at zoom z the map width in metres is
        // 600px * 156543.03 * cos(lat) / 2^z. We want the diameter to fit.
        const z = Math.log2(600 * 156543.03 * Math.cos(lat * Math.PI / 180) / (radiusM * 2));
        const zoom = Math.max(1, Math.min(14, Math.round(z) - 1)); // -1 for padding
        centerZoomParam = `&center=${lat},${currentVoyage.longitude}&zoom=${zoom}`;
    }

    const url = `${baseUrl}?size=${size}&scale=${scale}&maptype=${mapType}${pathParam}${markersParam}${centerZoomParam}&key=${key}`;

    try {
        const response = await fetch(url);
        if (!response.ok) throw new Error('Failed to fetch static map');
        const blob = await response.blob();
        await API.uploadVoyageMap(voyageId, blob);
        return true;
    } catch (err) {
        console.error('Failed to upload map image', err);
        return false;
    }
}

function populateReportDayPills(sortedStops = [], activeDay = 'all', rootEl = document.getElementById('modal-report')) {
    if (!rootEl) return;
    const pillsContainer = rootEl.querySelector('#report-day-pills') || rootEl.querySelector('.np-report-day-pills');
    const daySelect = rootEl.querySelector('#report-day-select') || rootEl.querySelector('.np-report-day-select');

    const normActive = String(activeDay || 'all');
    let pillsHtml = `<button type="button" class="np-report-day-pill ${normActive === 'all' ? 'active' : ''}" role="tab" aria-selected="${normActive === 'all' ? 'true' : 'false'}" data-day="all">All Days</button>`;
    let optionsHtml = `<option value="all">All Days</option>`;
    sortedStops.forEach((stop, idx) => {
        const dayStr = String(idx + 1);
        const shortLoc = (getDayEndName(stop) || `Day ${dayStr}`).split(',')[0].trim();
        const isSel = normActive === dayStr;
        pillsHtml += `<button type="button" class="np-report-day-pill ${isSel ? 'active' : ''}" role="tab" aria-selected="${isSel ? 'true' : 'false'}" data-day="${dayStr}">Day ${dayStr}: ${esc(shortLoc)}</button>`;
        optionsHtml += `<option value="${dayStr}">Day ${dayStr}: ${esc(shortLoc)}</option>`;
    });
    if (pillsContainer) {
        pillsContainer.innerHTML = DOMPurify.sanitize(pillsHtml, { ADD_ATTR: ['role', 'aria-selected'] });
    }
    if (daySelect) {
        daySelect.innerHTML = DOMPurify.sanitize(optionsHtml);
        daySelect.value = normActive;
    }
}

function setReportFilter(filter = {}, options = {}) {
    const root = options.root || document.getElementById('modal-report') || document.querySelector('[data-report-tab]');
    if (!root) return { tab: 'all', day: 'all' };

    const applied = applyReportFilterToDOM(root, filter);

    // Scroll report container back to top
    const scrollEl = root.querySelector('#report-content') || root.querySelector('.modal-content-scroll') || root;
    if (scrollEl && typeof scrollEl.scrollTo === 'function') {
        scrollEl.scrollTo({ top: 0, behavior: 'instant' });
    } else if (scrollEl) {
        scrollEl.scrollTop = 0;
    }

    // Update URL query params if requested
    if (options.updateHistory && typeof window !== 'undefined' && window.history?.replaceState) {
        const basePath = options.basePath || window.location.pathname.replace(/\/sailing$/, '');
        const qs = buildReportFilterSearch(applied.tab, applied.day);
        window.history.replaceState({}, '', `${basePath}${qs}`);
    }

    // Re-trigger Chart.js resize if a tide canvas becomes visible
    if (['all', 'navigation', 'weather'].includes(applied.tab)) {
        setTimeout(() => {
            if (!ChartLib || typeof ChartLib.getChart !== 'function') return;
            root.querySelectorAll('canvas[id^="reportTideChart_"], canvas[id^="reportMiniTideChart_"]').forEach(canvas => {
                const chart = ChartLib.getChart(canvas);
                if (chart && typeof chart.resize === 'function') {
                    chart.resize();
                }
            });
        }, 20);
    }

    return applied;
}

if (typeof window !== 'undefined') {
    window.setReportFilter = setReportFilter;
}

function wireReportFilterListeners(rootEl, options = {}) {
    if (!rootEl || rootEl.dataset.reportFilterWired === 'true') return;
    rootEl.dataset.reportFilterWired = 'true';

    rootEl.addEventListener('click', (e) => {
        const tabBtn = e.target.closest('[data-tab]');
        if (tabBtn && rootEl.contains(tabBtn)) {
            const tab = tabBtn.getAttribute('data-tab');
            setReportFilter({ tab }, { root: rootEl, updateHistory: true, basePath: options.basePath });
            return;
        }

        const dayPill = e.target.closest('.np-report-day-pill[data-day]');
        if (dayPill && rootEl.contains(dayPill)) {
            const day = dayPill.getAttribute('data-day');
            setReportFilter({ day }, { root: rootEl, updateHistory: true, basePath: options.basePath });
            return;
        }

        const stepBtn = e.target.closest('.np-single-day-banner__btn[data-step-day]');
        if (stepBtn && rootEl.contains(stepBtn) && !stepBtn.disabled) {
            const day = stepBtn.getAttribute('data-step-day');
            setReportFilter({ day }, { root: rootEl, updateHistory: true, basePath: options.basePath });
            return;
        }

        const dayTile = e.target.closest('.np-day-tile[data-day]');
        if (dayTile && rootEl.contains(dayTile)) {
            const day = dayTile.getAttribute('data-day');
            setReportFilter({ day }, { root: rootEl, updateHistory: true, basePath: options.basePath });
        }
    });

    rootEl.addEventListener('change', (e) => {
        if (e.target.matches('#report-category-select, .np-report-category-select')) {
            setReportFilter({ tab: e.target.value }, { root: rootEl, updateHistory: true, basePath: options.basePath });
            return;
        }
        if (e.target.matches('#report-day-select, .np-report-day-select')) {
            setReportFilter({ day: e.target.value }, { root: rootEl, updateHistory: true, basePath: options.basePath });
        }
    });
}

function buildReportFilterBarHTML() {
    return `
        <div class="np-report-filter-bar">
            <div id="report-category-tabs" class="np-report-tabs" role="tablist" aria-label="Report categories">
                <button type="button" class="np-report-tab-btn active" role="tab" aria-selected="true" data-tab="all">
                    <span class="material-symbols-outlined" aria-hidden="true">dashboard</span>
                    <span>All</span>
                </button>
                <button type="button" class="np-report-tab-btn" role="tab" aria-selected="false" data-tab="guide">
                    <span class="material-symbols-outlined" aria-hidden="true">menu_book</span>
                    <span>Destination Guide</span>
                </button>
                <button type="button" class="np-report-tab-btn" role="tab" aria-selected="false" data-tab="navigation">
                    <span class="material-symbols-outlined" aria-hidden="true">explore</span>
                    <span>Navigation</span>
                </button>
                <button type="button" class="np-report-tab-btn" role="tab" aria-selected="false" data-tab="weather">
                    <span class="material-symbols-outlined" aria-hidden="true">air</span>
                    <span>Weather &amp; Tides</span>
                </button>
                <button type="button" class="np-report-tab-btn" role="tab" aria-selected="false" data-tab="amenities">
                    <span class="material-symbols-outlined" aria-hidden="true">storefront</span>
                    <span>Amenities &amp; Shore</span>
                </button>
            </div>
            <div id="report-day-pills" class="np-report-day-pills" role="tablist" aria-label="Report days">
                <button type="button" class="np-report-day-pill active" role="tab" aria-selected="true" data-day="all">All Days</button>
            </div>
            <div class="np-report-mobile-selects">
                <label class="np-report-select-wrap">
                    <span class="np-report-select-label">Section</span>
                    <select id="report-category-select" class="form-select np-report-select" aria-label="Report category">
                        <option value="all">All Sections</option>
                        <option value="guide">Destination Guide</option>
                        <option value="navigation">Navigation</option>
                        <option value="weather">Weather &amp; Tides</option>
                        <option value="amenities">Amenities &amp; Shore</option>
                    </select>
                </label>
                <label class="np-report-select-wrap">
                    <span class="np-report-select-label">Day</span>
                    <select id="report-day-select" class="form-select np-report-select" aria-label="Report day">
                        <option value="all">All Days</option>
                    </select>
                </label>
            </div>
        </div>
    `;
}

    async function handleShowReport(doPushState = true, sailing = false, filterOverride = null) {
        if (!currentVoyage) return;
        const initialFilter = filterOverride || parseReportFilterFromLocation(window.location, sailing);
        if (doPushState) {
            const params = new URLSearchParams();
            if (initialFilter.tab && initialFilter.tab !== 'all') params.set('tab', initialFilter.tab);
            if (initialFilter.day && initialFilter.day !== 'all') params.set('day', initialFilter.day);
            const qs = params.toString();
            const path = `/voyages/${currentVoyage.id}/report${qs ? '?' + qs : ''}`;
            window.history.pushState({}, '', path);
        }

        const btn = document.getElementById("btn-export-voyage");
        const originalContent = btn ? btn.innerHTML : '';
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = "<span class=\"material-symbols-outlined spin\">sync</span>";
        }

        try {
            // 1. Fetch Pilot Report data (Voyage, Guide, Recommendations)
            const pilotReport = await API.getPilotReport(currentVoyage.id);
            let guide = pilotReport.guide;
            let mapURL = pilotReport.map_url;
            const recommendations = pilotReport.recommendations;
            const debriefs = pilotReport.debriefs || [];

            // 2. Check/Capture Map (refresh when stops or tracks are present so current Start/End legs and polylines are rendered)
            if (!mapURL || (currentStops && currentStops.length > 0) || (currentTracks && currentTracks.length > 0)) {
                 const captured = await captureAndUploadMap(currentVoyage.id);
                 if (captured) {
                     mapURL = `/api/v1/voyages/${currentVoyage.id}/map_image?t=${Date.now()}`;
                 }
            }

            // 3. Fetch Stops and Briefings
            const sortedStops = [...currentStops].sort((a, b) =>
                new Date(a.target_date) - new Date(b.target_date)
            );

            const briefingPromises = sortedStops.map(s => API.getBriefing(s.id).catch(() => null));
            const briefings = await Promise.all(briefingPromises);

            // 4. Determine if we should show stop briefings (only if some have been researched)
            const hasBriefings = briefings.some(b => b !== null);

            // 5. Build HTML using consolidated generator
            const html = generateReportHTML(currentVoyage, sortedStops, briefings, guide, recommendations, hasBriefings, mapURL, debriefs);

            // 6. Show Full-Screen Report View (no backdrop overlay required)
            const modal = document.getElementById("modal-report");
            const content = document.getElementById("report-content");
            const modalOverlay = document.getElementById("modal-overlay");
            const reportTitle = document.getElementById("modal-report-title");
            if (reportTitle && currentVoyage.title) {
                reportTitle.textContent = `Voyage Report: ${currentVoyage.title}`;
            }

            const closeReport = () => {
                modal.classList.add('hidden');
                if (modalOverlay) modalOverlay.classList.add('hidden');
                if (currentVoyage) {
                    window.history.pushState({}, '', `/voyages/${currentVoyage.id}`);
                }
            };
            const btnClose = document.getElementById('btn-close-report');
            if (btnClose) btnClose.onclick = closeReport;

            content.innerHTML = DOMPurify.sanitize(html, { ADD_ATTR: ["target"] });
            modal.classList.remove("hidden");
            if (modalOverlay) modalOverlay.classList.add("hidden");

            populateReportDayPills(sortedStops, initialFilter.day, modal);
            wireReportFilterListeners(modal);
            setReportFilter(initialFilter, { root: modal, updateHistory: true });

            // Wire Share button
            const headerControls = modal.querySelector('.np-report-actions') || modal.querySelector('.modal-header-row .flex.gap-sm');
            let btnShare = document.getElementById('btn-share-report');
            if (!btnShare && headerControls) {
                btnShare = document.createElement('button');
                btnShare.id = 'btn-share-report';
                btnShare.className = 'btn-icon icon-xl';
                btnShare.title = 'Share Report';
                btnShare.innerHTML = '<span class="material-symbols-outlined">share</span>';
                headerControls.insertBefore(btnShare, headerControls.firstChild);
            }
            if (btnShare) btnShare.onclick = () => handleShareClick(guide);

            // Wire Safety Audit button
            const btnVoyageLookout = document.getElementById('btn-run-safety-audit') || document.getElementById('btn-voyage-lookout');
            if (btnVoyageLookout) {
                btnVoyageLookout.onclick = () => runVoyageLookout(currentVoyage, sortedStops, content, btnVoyageLookout);
            }

            // 7. Render charts if stop briefings are included
            if (hasBriefings) {
                for (const [idx, stop] of sortedStops.entries()) {
                    const b = briefings[idx];
                    if (b && b.tides && b.tides.events) {
                        await renderTideChart(`reportTideChart_${idx}`, b.tides, stop.target_date);
                        await renderMiniTideChart(`reportMiniTideChart_${idx}`, b.tides, stop.target_date);
                    }
                }
            }

        } catch (err) {
            console.error(err);
            showNotification('Error', "Failed to generate report.");
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = originalContent;
            }
        }
    }
    const handleReportClick = handleShowReport;


// ─── Voyage Guide ─────────────────────────────────────────────────────────────

async function handleGuideClick(voyage, button, doPushState = true) {
    if (doPushState) {
        window.history.pushState({}, '', `/voyages/${voyage.id}/guide`);
    }
    const originalContent = button.innerHTML;
    
    try {
        const resp = await API.getVoyageGuide(voyage.id);
        if (resp && resp.guide && resp.guide.summary) {
            showVoyageGuide(resp, doPushState);
            return;
        }

        // Show Modal Immediately with loading state
        const modal = document.getElementById('modal-guide');
        const content = document.getElementById('guide-content');
        const modalOverlay = document.getElementById('modal-overlay');

        const closeGuide = () => {
            modal.classList.add('hidden');
            modalOverlay.classList.add('hidden');
            if (currentVoyage) {
                window.history.pushState({}, '', `/voyages/${currentVoyage.id}`);
            }
        };
        document.getElementById('btn-close-guide').onclick = closeGuide;
        modalOverlay.onclick = closeGuide;
        
        content.innerHTML = '';
        const guideLoadCard = document.createElement('div');
        guideLoadCard.className = 'np-research-card np-research-card--modal np-research-card--guide';
        const guideLoadTop = document.createElement('div');
        guideLoadTop.className = 'np-research-card__top';
        const guideSpinner = document.createElement('span');
        guideSpinner.className = 'material-symbols-outlined spin np-research-card__icon';
        guideSpinner.textContent = 'travel_explore';
        const guideLbl = document.createElement('div');
        guideLbl.className = 'np-research-card__meta';
        const guideTitleEl = document.createElement('span');
        guideTitleEl.className = 'np-research-card__label';
        guideTitleEl.textContent = 'Building destination guide…';
        const guideSubEl = document.createElement('span');
        guideSubEl.className = 'np-research-card__sub';
        guideSubEl.textContent = 'Gathering local knowledge, seasonal data, and regional hazards';
        guideLbl.appendChild(guideTitleEl);
        guideLbl.appendChild(guideSubEl);
        guideLoadTop.appendChild(guideSpinner);
        guideLoadTop.appendChild(guideLbl);
        guideLoadCard.appendChild(guideLoadTop);
        guideLoadCard.appendChild(Stepper({ steps: [
            { label: 'Researching seasonal conditions', state: 'active' },
            { label: 'Mapping regional hazards', state: 'queued' },
            { label: 'Finding hubs & charter info', state: 'queued' },
            { label: 'Compiling country & culture', state: 'queued' },
        ]}));
        content.appendChild(guideLoadCard);
        modal.classList.remove('hidden');
        modalOverlay.classList.remove('hidden');

        button.innerHTML = '<span class="material-symbols-outlined spin">sync</span>';

        // Trigger
        const guideRes = await API.triggerVoyageGuideResearch(voyage.id);

        // Stream progress updates
        if (guideRes && guideRes.session_id) {
            _guideProgressES = API.streamProgress(guideRes.session_id, (evt) => {
                if (evt.stage === 'error_503') {
                    set503Callback((count) => {})(1); // Force a 503 check/notification
                    showNotification('Model Busy', 'Our AI models are currently experiencing high demand. Please try again in a few minutes.');
                    return;
                }
            });
        }

        // Poll
        _guidePoll = setInterval(async () => {
            try {
                const resp = await API.getVoyageGuide(voyage.id);
                if (resp && resp.guide && resp.guide.summary && resp.guide.summary.length > 0) {
                    clearInterval(_guidePoll); _guidePoll = null;
                    if (_guideProgressES) { _guideProgressES.close(); _guideProgressES = null; }
                    button.innerHTML = originalContent;
                    showVoyageGuide(resp);
                }
            } catch (ignore) { /* keep polling */ }
        }, 3000);

    } catch (err) {
        console.error(err);
        clearInterval(_guidePoll); _guidePoll = null;
        if (_guideProgressES) { _guideProgressES.close(); _guideProgressES = null; }
        if (err.conflict) {
            showNotification('Already Running', 'Guide research is already in progress for this voyage. Please wait for it to finish.');
            button.innerHTML = originalContent;
        } else {
            button.innerHTML = '<span class="material-symbols-outlined error">error</span>';
            setTimeout(() => button.innerHTML = originalContent, 2000);
        }
    }
}

function showVoyageGuide(resp, doPushState = true) {
    const guide = resp.guide;
    const mapURL = resp.map_url;

    const modal = document.getElementById('modal-guide');
    const content = document.getElementById('guide-content');
    const btnRedo = document.getElementById('btn-redo-guide');
    const modalOverlay = document.getElementById('modal-overlay');

    const closeGuide = () => {
        modal.classList.add('hidden');
        modalOverlay.classList.add('hidden');
        if (currentVoyage) {
            window.history.pushState({}, '', `/voyages/${currentVoyage.id}`);
        }
    };
    document.getElementById('btn-close-guide').onclick = closeGuide;
    modalOverlay.onclick = closeGuide;

    // Inject Share/Snapshot controls if not present (create only once, update handler always)
    const headerControls = modal.querySelector('.modal-header-row .flex.gap-sm');
    
    let btnSnapshot = document.getElementById('btn-snapshot-guide');
    if (!btnSnapshot) {
        btnSnapshot = document.createElement('button');
        btnSnapshot.id = 'btn-snapshot-guide';
        btnSnapshot.className = 'btn secondary p-xs font-sm';
        btnSnapshot.title = 'Update Map Snapshot';
        btnSnapshot.innerHTML = '<span class="material-symbols-outlined icon-lg icon-align">camera_alt</span>';
        headerControls.insertBefore(btnSnapshot, headerControls.firstChild);
    }

    // Always update handler to use current guide context
    btnSnapshot.onclick = async () => {
            btnSnapshot.disabled = true;
            const icon = btnSnapshot.querySelector('span');
            icon.classList.add('spin');
            icon.textContent = 'sync';
            
            // We need to briefly hide the modal to capture the map if it's behind
            modal.classList.add('hidden');
            modalOverlay.classList.add('hidden');
            
            // Small delay to allow render
            await new Promise(r => setTimeout(r, 200));

            const success = await captureAndUploadMap(guide.voyage_id);
            
            modal.classList.remove('hidden');
            modalOverlay.classList.remove('hidden');
            
            icon.classList.remove('spin');
            icon.textContent = 'camera_alt';
            btnSnapshot.disabled = false;
            
            if (success) {
                showNotification('Snapshot Saved', 'The map view has been updated for the public report.');
                // Refresh image in modal if present
                const img = document.querySelector('#guide-content .report-map-img');
                if (img) {
                    // Cache bust
                    const src = img.src.split('?')[0];
                    img.src = `${src}?t=${Date.now()}`;
                }
            } else {
                showNotification('Error', 'Failed to capture map. Ensure the map is visible.');
            }
    };

    let html = '';
    // Map Snapshot
    if (mapURL) {
        const sep = mapURL.includes('?') ? '&' : '?';
        const url = `${mapURL}${sep}t=${Date.now()}`;
        html += `<img src="${url}" alt="Voyage Map" class="np-report-map" />`;
    }

    html += generateGuideHTML(guide);

    content.innerHTML = DOMPurify.sanitize(html);

    // Redo Handler
    if (btnRedo) {
        btnRedo.onclick = () => redoGuide(guide, btnRedo);
    }

    modal.classList.remove('hidden');
    modalOverlay.classList.remove('hidden');
}

async function redoGuide(oldGuide, btn) {
    const content = document.getElementById('guide-content');
    content.innerHTML = '';
    const redoGuideCard = document.createElement('div');
    redoGuideCard.className = 'np-research-card np-research-card--modal np-research-card--guide';
    const rt = document.createElement('div');
    rt.className = 'np-research-card__top';
    const rs = document.createElement('span');
    rs.className = 'material-symbols-outlined spin np-research-card__icon';
    rs.textContent = 'travel_explore';
    const rl = document.createElement('span');
    rl.className = 'np-research-card__label';
    rl.textContent = 'Re-researching guide…';
    rt.appendChild(rs); rt.appendChild(rl);
    redoGuideCard.appendChild(rt);
    redoGuideCard.appendChild(Stepper({ steps: [
        { label: 'Researching seasonal conditions', state: 'active' },
        { label: 'Mapping regional hazards', state: 'queued' },
        { label: 'Finding hubs & charter info', state: 'queued' },
        { label: 'Compiling country & culture', state: 'queued' },
    ]}));
    content.appendChild(redoGuideCard);
    btn.disabled = true;

    try {
        const redoGuideRes = await API.triggerVoyageGuideResearch(oldGuide.voyage_id);

        const oldTime = new Date(oldGuide.created_at).getTime();
        const startTime = Date.now();
        const TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes — guide research can take ~60s+

        let poll;
        let redoGuideProgressES = null;
        if (redoGuideRes && redoGuideRes.session_id) {
            redoGuideProgressES = API.streamProgress(redoGuideRes.session_id, (evt) => {
                if (evt.stage === 'error' || (typeof evt.stage === 'string' && evt.stage.startsWith('error'))) {
                    clearInterval(poll);
                    redoGuideProgressES.close();
                    btn.disabled = false;
                    content.innerHTML = `<div class="error-state"><p><strong>Research failed.</strong> ${evt.message || 'The agent was unable to generate a guide.'} The previous guide has been preserved.</p></div>`;
                }
            });
        }

        poll = setInterval(async () => {
            if (Date.now() - startTime > TIMEOUT_MS) {
                clearInterval(poll);
                if (redoGuideProgressES) redoGuideProgressES.close();
                content.innerHTML = '<div class="error-state"><p><strong>Research timed out.</strong></p></div>';
                btn.disabled = false;
                return;
            }
            try {
                const g = await API.getVoyageGuide(oldGuide.voyage_id);
                if (g && g.guide) {
                    const newTime = new Date(g.guide.created_at).getTime();
                    if (newTime > oldTime) {
                        clearInterval(poll);
                        if (redoGuideProgressES) redoGuideProgressES.close();
                        btn.disabled = false;
                        showVoyageGuide(g);
                    }
                }
            } catch (ignore) { }
        }, 3000);
    } catch (err) {
        console.error(err);
        btn.disabled = false;
        if (err.conflict) {
            content.innerHTML = '<div class="np-conflict-notice"><span class="material-symbols-outlined">sync</span><p>Guide research is already in progress for this voyage. The guide will update automatically when it completes.</p></div>';
        }
    }
}


// ─── Discovery Mode ───────────────────────────────────────────────────────────

function setDiscoveryMonth(month, doPushState = true) {
    if (!month || month < 1 || month > 12) return;
    currentDiscoveryMonth = month;
    const squaresContainer = document.getElementById('month-squares');
    if (squaresContainer) {
        squaresContainer.querySelectorAll('.np-month-sq').forEach(b => {
            const active = parseInt(b.dataset.month) === month;
            b.classList.toggle('active', active);
            b.setAttribute('aria-pressed', String(active));
        });
    }
    loadDiscoveryRegions(month);
    if (doPushState) {
        const slug = MONTH_SLUGS[month - 1];
        if (window.location.pathname !== `/discover/${slug}`) {
            window.history.pushState({ mode: 'discovery', month }, '', `/discover/${slug}`);
        }
    }
}

async function toggleDiscoveryMode(active, targetMonth, doPushState = true) {
    currentMode = active ? 'discovery' : 'planner';
    const discoveryControls = document.getElementById('discovery-controls');
    const sidebar = document.getElementById('sidebar');
    
    if (active) {
        discoveryControls.classList.remove('hidden');
        sidebar.classList.add('hidden');

        if (targetMonth && targetMonth >= 1 && targetMonth <= 12) {
            currentDiscoveryMonth = targetMonth;
        } else if (!currentDiscoveryMonth) {
            currentDiscoveryMonth = new Date().getMonth() + 1;
        }

        // Sync month squares to current month
        document.querySelectorAll('#month-squares .np-month-sq').forEach(b => {
            const isActive = parseInt(b.dataset.month) === currentDiscoveryMonth;
            b.classList.toggle('active', isActive);
            b.setAttribute('aria-pressed', String(isActive));
        });

        clearRecommendations();
        clearPilotCircle();
        clearMap(); // Clear existing markers/routes
        loadDiscoveryRegions(currentDiscoveryMonth);
        
        // Zoom out to world view
        if (map) {
             map.panTo({ lat: 20, lng: 0 });
             map.setZoom(3);
        }

        if (doPushState) {
            const slug = MONTH_SLUGS[currentDiscoveryMonth - 1];
            if (window.location.pathname !== `/discover/${slug}`) {
                window.history.pushState({ mode: 'discovery', month: currentDiscoveryMonth }, '', `/discover/${slug}`);
            }
        }

        // Show Intro Modal if first time
        if (!localStorage.getItem('seenDiscoveryIntro')) {
            const introModal = document.getElementById('modal-discovery-intro');
            const overlay = document.getElementById('modal-overlay');
            if (introModal && overlay) {
                introModal.classList.remove('hidden');
                overlay.classList.remove('hidden');
                localStorage.setItem('seenDiscoveryIntro', 'true');
            }
        }
    } else {
        discoveryControls.classList.add('hidden');
        sidebar.classList.remove('hidden');
        
        // Remove discovery layers
        if (map && map.data) {
             map.data.forEach((feature) => {
                map.data.remove(feature);
            });
        }

        if (doPushState) {
            if (currentVoyage) {
                if (window.location.pathname !== `/voyages/${currentVoyage.id}`) {
                    window.history.pushState({ voyageId: currentVoyage.id }, '', `/voyages/${currentVoyage.id}`);
                }
            } else {
                if (window.location.pathname !== '/') {
                    window.history.pushState({}, '', '/');
                }
            }
        }
        
        if (currentVoyage) {
            selectVoyage(currentVoyage, false); // Restore voyage view
        } else {
            showVoyageList(false);
        }
    }
}

async function loadDiscoveryRegions(month) {
    try {
        discoveryRegions = (await API.getDiscoveryRegions(month)) || [];
        renderDiscoveryLayer();
    } catch (err) {
        console.error('Failed to load discovery regions:', err);
    }
}

async function renderDiscoveryLayer() {
    if (!map) return;

    // Clear existing data
    map.data.forEach((feature) => {
        map.data.remove(feature);
    });

    // Convert to GeoJSON
    const geojson = {
        type: 'FeatureCollection',
        features: (discoveryRegions || []).map(r => ({
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: r.geometry.coordinates.map(ring => smoothPolygon(ring, 3))
            },
            properties: {
                type: 'discovery',
                id: r.id,
                name: r.name,
                tier: r.tier,
                suitability_score: r.suitability_score,
                is_hidden_gem: r.is_hidden_gem,
                summary: r.summary,
                avg_wind_speed_knots: r.avg_wind_speed_knots,
                avg_temp_c: r.avg_temp_c,
                deep_cut_reasoning: r.deep_cut_reasoning
            }
        }))
    };

    map.data.addGeoJson(geojson);

    // Hover effect
    map.data.addListener('mouseover', () => {
        map.setOptions({ draggableCursor: 'pointer' });
    });
    map.data.addListener('mouseout', () => {
        map.setOptions({ draggableCursor: '' });
    });
}


async function showRegionBriefing(props, month) {
    const modal = document.getElementById('modal-region-briefing');
    const titleEl = document.getElementById('region-title');
    const content = document.getElementById('region-briefing-content');
    const overlay = document.getElementById('modal-overlay');

    const region = discoveryRegions.find(r => r.id === props.id);

    // Tier → accent + label
    const tierAccent = (tier) => {
        if (tier === 'Hidden Gem' || tier === 'Deep Cut')                    return 'violet';
        if (tier === 'Classic Locale' || tier === 'Classic Sailing Locale')  return 'sky';
        if (tier === 'Regional Favorite')                                    return 'amber';
        if (tier === 'Challenging')                                          return 'coral';
        return 'teal';
    };
    const accent = tierAccent(props.tier);
    const tierLabel = props.tier || (props.is_hidden_gem ? 'Hidden Gem' : 'Standard');

    titleEl.textContent = props.name;
    content.innerHTML = '';

    // ── Two-column header: summary left, chip + score right ───────────────
    const header = document.createElement('div');
    header.className = 'np-region-header';

    const headerLeft = document.createElement('div');
    headerLeft.className = 'np-region-header__left';

    if (props.summary) {
        const summary = document.createElement('p');
        summary.className = 'np-region-summary';
        summary.textContent = props.summary;
        headerLeft.appendChild(summary);
    }

    const headerRight = document.createElement('div');
    headerRight.className = 'np-region-header__right';

    const chip = document.createElement('span');
    chip.className = 'np-region-chip';
    chip.style.setProperty('--accent', `var(--${accent})`);
    chip.textContent = tierLabel;
    headerRight.appendChild(chip);

    const scoreRing = ScoreRing({ score: props.suitability_score || 0, accent, size: 56 });
    const scoreWrap = document.createElement('div');
    scoreWrap.className = 'np-region-score';
    const scoreLabel = document.createElement('span');
    scoreLabel.className = 'np-region-score__label';
    scoreLabel.textContent = 'Suitability';
    scoreWrap.appendChild(scoreRing);
    scoreWrap.appendChild(scoreLabel);
    headerRight.appendChild(scoreWrap);

    header.appendChild(headerLeft);
    header.appendChild(headerRight);
    content.appendChild(header);

    // ── DataTile row: Wind / Temp / Tide ──────────────────────────────────
    const tiles = document.createElement('div');
    tiles.className = 'np-region-tiles';

    const windKt = region?.avg_wind_speed_knots;
    const tempC  = region?.avg_temp_c;
    const tempF  = tempC != null ? Math.round(tempC * 9/5 + 32) : null;

    tiles.appendChild(DataTile({
        label: 'Wind',
        value: windKt != null ? `${windKt} kt` : '—',
        icon: 'air',
        accent: 'sky',
    }));
    tiles.appendChild(DataTile({
        label: 'Avg Temp',
        value: tempF != null ? `${tempF}°F` : '—',
        sub: tempC != null ? `${tempC}°C` : '',
        icon: 'thermometer',
        accent: 'amber',
    }));
    tiles.appendChild(DataTile({
        label: 'Tides',
        value: 'Varies',
        icon: 'water',
        accent: 'teal',
    }));
    content.appendChild(tiles);

    // ── Deep cut reasoning ────────────────────────────────────────────────
    if (region?.deep_cut_reasoning) {
        const dcCard = document.createElement('div');
        dcCard.className = 'np-region-deep-cut';
        dcCard.style.setProperty('--accent', `var(--${accent})`);
        const dcLabel = document.createElement('div');
        dcLabel.className = 'np-region-deep-cut__label';
        dcLabel.textContent = 'The Deep Cut Factor';
        const dcText = document.createElement('p');
        dcText.className = 'np-region-deep-cut__text';
        dcText.textContent = region.deep_cut_reasoning;
        dcCard.appendChild(dcLabel);
        dcCard.appendChild(dcText);
        content.appendChild(dcCard);
    }

    // ── Action buttons ────────────────────────────────────────────────────
    const actions = document.createElement('div');
    actions.className = 'np-region-actions';

    const btnStart = document.createElement('button');
    btnStart.className = 'btn primary';
    btnStart.textContent = 'Start here →';
    btnStart.addEventListener('click', () => {
        hide();

        // Compute polygon centroid from the region's outer ring.
        let centerLat = null, centerLng = null;
        if (region && region.geometry && region.geometry.coordinates && region.geometry.coordinates[0]) {
            const ring = region.geometry.coordinates[0];
            const sumLat = ring.reduce((s, c) => s + c[1], 0);
            const sumLng = ring.reduce((s, c) => s + c[0], 0);
            centerLat = sumLat / ring.length;
            centerLng = sumLng / ring.length;
        }

        // Pan the map to the region center before leaving discovery mode.
        if (map && centerLat !== null) {
            map.panTo({ lat: centerLat, lng: centerLng });
            map.setZoom(7);
        }

        toggleDiscoveryMode(false);

        // Open new voyage modal pre-filled with this region.
        const btnNew = document.getElementById('btn-new-voyage');
        if (btnNew) btnNew.click();

        setTimeout(() => {
            const locInput = document.getElementById('voyage-location-name');
            if (locInput) {
                locInput.value = props.name;
                locInput.dispatchEvent(new Event('input'));
            }
            // Pre-fill coordinates from the centroid.
            if (centerLat !== null) {
                const inputLat = document.getElementById('voyage-lat');
                const inputLng = document.getElementById('voyage-lng');
                const displayCoords = document.getElementById('voyage-coords-display');
                if (inputLat) inputLat.value = centerLat.toFixed(6);
                if (inputLng) inputLng.value = centerLng.toFixed(6);
                if (displayCoords) displayCoords.textContent = `${centerLat.toFixed(4)}, ${centerLng.toFixed(4)}`;
                updateVoyageModalMapPreview();
            }
        }, 100);
    });

    actions.appendChild(btnStart);
    content.appendChild(actions);

    // ── Admin: delete seasonality ─────────────────────────────────────────
    if (currentUser?.is_admin) {
        const adminRow = document.createElement('div');
        adminRow.className = 'np-region-admin';
        const btnDel = document.createElement('button');
        btnDel.className = 'btn secondary';
        btnDel.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">delete</span> Remove for ${new Date(2000, month - 1).toLocaleString('default', { month: 'long' })}`;
        btnDel.addEventListener('click', () => {
            showNotification('Remove Seasonality',
                `Remove ${props.name} from discovery for ${new Date(2000, month - 1).toLocaleString('default', { month: 'long' })}?`,
                [
                    {
                        label: 'Remove', type: 'danger', hideClose: true,
                        callback: async () => {
                            try {
                                await API.deleteDiscoverySeasonality(props.id, month);
                                hide();
                                loadDiscoveryRegions(month);
                            } catch (err) {
                                console.error(err);
                                showNotification('Error', 'Failed to remove region.');
                            }
                        }
                    },
                    { label: 'Cancel', type: 'secondary' }
                ]
            );
        });
        adminRow.appendChild(btnDel);
        content.appendChild(adminRow);
    }

    modal.classList.remove('hidden');
    overlay.classList.remove('hidden');

    const hide = () => {
        modal.classList.add('hidden');
        overlay.classList.add('hidden');
    };

    document.getElementById('btn-close-region-briefing').onclick = hide;
    overlay.onclick = hide;
}

async function initSharedMode(token, sailing = false) {
    document.body.classList.add('shared-view');
    document.documentElement.classList.add('shared-view');
    const app = document.getElementById('app');
    // Clear existing UI
    app.innerHTML = "<div class=\"loading-state\"><span class=\"material-symbols-outlined spin loading-icon\">sync</span><p>Loading Captain's Report...</p></div>";

    try {
        const resp = await API.getPublicVoyageGuide(token);
        renderSharedReport(resp, app, sailing, token);
    } catch (err) {
        console.error(err);
        app.innerHTML = '<div class="error-state text-center p-xl"><h2 class="text-dark">Report Not Found</h2><p>This link may have expired or is invalid.</p></div>';
    }
}

async function handleShareClick(guide) {
    if (!currentVoyage || currentVoyage.id !== guide.voyage_id) {
         showNotification('Error', 'Error: Voyage context lost.');
         return;
    }

    const content = `
        <div class="text-left">
            <h3 class="mt-0">Public Sharing</h3>
            <p class="text-gray mb-md">Share this report with friends and crew.</p>

            <div class="form-group">
                <label class="flex align-center gap-sm" style="cursor:pointer;">
                    <input type="checkbox" id="chk-share-public">
                    <strong>Enable Public Link</strong>
                </label>
            </div>

            <div id="share-link-container" class="hidden mt-md">
                <label>Public Link</label>
                <div class="flex gap-sm">
                    <input type="text" id="share-link-input" readonly value="" class="w-full p-sm border-radius border">
                    <button id="btn-copy-share" class="btn secondary">Copy</button>
                </div>
                <div class="np-qr-wrap">
                    <canvas id="share-qr-canvas"></canvas>
                </div>
            </div>

            <div class="mt-xl text-right">
                <button id="btn-close-share" class="btn primary">Done</button>
            </div>
        </div>
    `;
    
    let shareModal = document.getElementById('modal-share-dynamic');
    if (!shareModal) {
        shareModal = document.createElement('div');
        shareModal.id = 'modal-share-dynamic';
        shareModal.className = 'modal hidden';
        document.body.appendChild(shareModal);
    }
    
    shareModal.innerHTML = DOMPurify.sanitize(content);

    const chk = shareModal.querySelector('#chk-share-public');
    const linkInput = shareModal.querySelector('#share-link-input');
    const linkContainer = shareModal.querySelector('#share-link-container');

    const renderQR = async (url) => {
        const canvas = shareModal.querySelector('#share-qr-canvas');
        if (!canvas) return;
        const QRCode = (await import('qrcode')).default;
        const cs = getComputedStyle(document.documentElement);
        await QRCode.toCanvas(canvas, url, {
            width: 180,
            margin: 2,
            color: {
                dark: cs.getPropertyValue('--ink').trim() || '#000000',
                light: cs.getPropertyValue('--surface').trim() || '#ffffff',
            },
        });
    };

    // Init State
    chk.checked = currentVoyage.is_public;
    if (currentVoyage.is_public) {
        const url = `${window.location.origin}/shared/${currentVoyage.share_token}`;
        linkInput.value = url;
        linkContainer.classList.remove('hidden');
        renderQR(url);
    }
    
    document.getElementById('modal-overlay').classList.remove('hidden');
    shareModal.classList.remove('hidden');
    
    chk.onchange = async () => {
        try {
            if (chk.checked) {
                const res = await API.enableSharing(currentVoyage.id);
                currentVoyage.is_public = true;
                currentVoyage.share_token = res.share_token;

                const url = `${window.location.origin}/shared/${res.share_token}`;
                linkInput.value = url;
                linkContainer.classList.remove('hidden');
                renderQR(url);
            } else {
                await API.disableSharing(currentVoyage.id);
                currentVoyage.is_public = false;
                currentVoyage.share_token = null;
                linkContainer.classList.add('hidden');
            }
        } catch (err) {
            console.error(err);
            showNotification('Error', 'Failed to update sharing settings');
            chk.checked = !chk.checked;
        }
    };
    
    shareModal.querySelector('#btn-copy-share').onclick = () => {
        const btn = shareModal.querySelector('#btn-copy-share');
        const orig = btn.textContent;
        navigator.clipboard.writeText(linkInput.value).then(() => {
            btn.textContent = 'Copied!';
            setTimeout(() => btn.textContent = orig, 2000);
        }).catch(() => {
            // Fallback for browsers without clipboard API
            linkInput.select();
            document.execCommand('copy');
            btn.textContent = 'Copied!';
            setTimeout(() => btn.textContent = orig, 2000);
        });
    };
    
    shareModal.querySelector('#btn-close-share').onclick = () => {
        shareModal.classList.add('hidden');
        if (document.getElementById('modal-guide').classList.contains('hidden') &&
            document.getElementById('modal-report').classList.contains('hidden')) {
             document.getElementById('modal-overlay').classList.add('hidden');
        }
    };
}

// ─── Report & Guide HTML Generators ──────────────────────────────────────────

function generateGuideHTML(guide) {
    const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

    // Helper: Signal section label chip
    const sectionChip = (label, accent = 'coral') =>
        `<div class="np-eyebrow-accent" style="--accent:var(--${accent})">${label}</div>`;

    // Helper: tinted hazard card
    const hazardCard = (title, desc, refs, accent = 'amber', icon = 'warning') => `
        <div class="np-hazard-card" style="--accent:var(--${accent})">
            <div class="np-hazard-card__title"><span class="material-symbols-outlined np-hazard-card__icon">${icon}</span>${title}</div>
            <p class="np-hazard-card__desc">${desc}</p>
            ${refs && refs.length ? renderReferences(refs) : ''}
        </div>`;

    // Overview + Hazards (left col)
    let leftCol = `<div class="np-report-item--non-sailing" data-report-cats="all guide">`;
    leftCol += sectionChip('Overview', 'coral');
    leftCol += `<p class="np-overview-summary">${guide.summary || 'No summary available.'}</p>`;
    leftCol += `</div>`;

    if (guide.hazards && guide.hazards.length > 0) {
        leftCol += `<div class="np-guide-hazards" data-report-cats="all guide">`;
        leftCol += sectionChip('Regional Hazards', 'amber');
        guide.hazards.forEach(h => {
            const t = (h.title || '').toLowerCase();
            const icon = t.includes('reef') ? 'water' : t.includes('current') ? 'cyclone' : t.includes('storm') ? 'thunderstorm' : t.includes('shoal') ? 'anchor' : 'warning';
            const accent = t.includes('current') || t.includes('wind') ? 'sky' : 'amber';
            leftCol += hazardCard(h.title + (h.url ? ` <a href="${h.url}" target="_blank" style="color:var(--sky)">(Info)</a>` : ''), h.description, h.references, accent, icon);
        });
        leftCol += `</div>`;
    }

    if (guide.security_safety && (guide.security_safety.summary || guide.security_safety.crime_report)) {
        leftCol += `<div class="np-report-item--non-sailing" data-report-cats="all guide">`;
        const s = guide.security_safety;
        const riskAccent = (s.risk_level || '').toLowerCase() === 'high' ? 'coral' : (s.risk_level || '').toLowerCase() === 'medium' ? 'amber' : 'teal';
        leftCol += sectionChip('Security & Safety', riskAccent);
        leftCol += hazardCard(
            `Risk: ${s.risk_level || 'Low'}`,
            s.summary || '',
            s.references,
            riskAccent,
            'lock'
        );
        if (s.safety_tips && s.safety_tips.length > 0) {
            leftCol += `<ul class="np-safety-tips">` +
                s.safety_tips.map(t => `<li>${t}</li>`).join('') + `</ul>`;
        }
        leftCol += `</div>`;
    }

    // Major Hubs & Start / End Bases moved to full-width section below the 2-col grid
    let hubsSection = '';
    const startEndRecs = (typeof voyageRecommendations !== 'undefined' && Array.isArray(voyageRecommendations))
        ? voyageRecommendations.filter(r => {
            const t = (r.type || '').toLowerCase();
            if (t.includes('anchor') || t.includes('moor') || t.includes('fuel') || t.includes('launch') || t.includes('yacht club')) return false;
            const n = (r.name || '').toLowerCase();
            const nonBaseCategories = [
                'resort, spa', 'resort & spa', 'island resort', 'beach resort',
                'harbour inn', 'harbor inn', 'beach club', 'shipyard', 'boatworks',
                'marine railway', 'museum', 'state park', 'national park',
                'wildlife refuge', 'nature reserve', 'salt pond', 'inner harbor & pond',
                'mooring field',
            ];
            if (nonBaseCategories.some(kw => n.includes(kw))) return false;
            const text = `${r.name || ''} ${r.description || ''} ${r.reasoning || ''}`.toLowerCase();
            const hasExplicitCharterBase = ['charter base', 'charter fleet', 'bareboat charter', 'embarkation base', 'charter embarkation'].some(sig => text.includes(sig));
            if (!hasExplicitCharterBase && ['island cruising destination', 'out-island', 'uninhabited', 'hurricane hole', 'stopover'].some(sig => text.includes(sig))) {
                return false;
            }
            if (r.stay_details) {
                try {
                    const sd = typeof r.stay_details === 'string' ? JSON.parse(r.stay_details) : r.stay_details;
                    if (sd && Array.isArray(sd.charter_companies) && sd.charter_companies.length > 0) return true;
                    if ((r.voyage_role || '').toLowerCase() === 'start_end_base' && sd && sd.is_charter_base) return true;
                } catch (_) {}
            }
            return ['charter base', 'charter fleet', 'bareboat charter', 'embarkation base', 'charter embarkation', 'homeport for charter', 'turnaround base'].some(sig => text.includes(sig));
        })
        : [];

    if (startEndRecs.length > 0) {
        hubsSection += `<div class="np-report-item--non-sailing" data-report-cats="all guide" style="margin-bottom:20px">`;
        hubsSection += sectionChip('Recommended Start & End Bases (Charter & Turnaround Hubs)', 'coral');
        hubsSection += `<div class="np-hub-grid">`;
        startEndRecs.forEach(r => {
            let sd = {};
            if (r.stay_details) {
                try { sd = typeof r.stay_details === 'string' ? JSON.parse(r.stay_details) : r.stay_details; } catch (_) {}
            }
            const fleets = Array.isArray(sd.charter_companies) && sd.charter_companies.length > 0
                ? `<div style="margin-top:6px;font-size:12px;color:var(--ink)"><strong>Charter Fleets:</strong> ${sd.charter_companies.join(', ')}</div>`
                : '';
            const refs = r.reference_links ? (typeof r.reference_links === 'string' ? JSON.parse(r.reference_links) : r.reference_links) : [];
            hubsSection += `<div class="np-hub-card" style="border-left:3px solid var(--coral)">
                <div class="np-hub-card__name">
                    <span class="material-symbols-outlined" style="font-size:15px;vertical-align:middle;color:var(--coral);margin-right:4px">flag</span>
                    ${r.name}
                    <span style="display:inline-block;margin-left:6px;padding:2px 6px;border-radius:4px;background:rgba(239,68,68,0.12);color:var(--coral);font-size:10px;font-weight:800;text-transform:uppercase">Start / End Base</span>
                    ${r.url ? ` <a href="${r.url}" target="_blank" style="color:var(--sky);font-weight:400">(Website)</a>` : ''}
                </div>
                <p class="np-hub-card__desc">${r.description || ''}</p>
                ${r.reasoning ? `<p class="np-hub-card__desc" style="font-style:italic;opacity:0.85">"${r.reasoning}"</p>` : ''}
                ${fleets}
                ${refs && refs.length ? renderReferences(refs) : ''}
            </div>`;
        });
        hubsSection += `</div></div>`;
    } else if (typeof voyageRecommendations !== 'undefined' && Array.isArray(voyageRecommendations) && voyageRecommendations.length > 0) {
        hubsSection += `<div class="np-report-item--non-sailing" data-report-cats="all guide" style="margin-bottom:20px">`;
        hubsSection += sectionChip('Recommended Start & End Bases (Charter & Turnaround Hubs)', 'coral');
        hubsSection += `<div class="np-hub-card" style="border-left:3px solid var(--coral);display:flex;align-items:flex-start;gap:8px">
            <span class="material-symbols-outlined" style="font-size:18px;color:var(--coral);margin-top:1px">info</span>
            <p class="np-hub-card__desc" style="margin:0"><strong>No charter start/stop bases found within this radius.</strong> Try expanding or moving the search circle to include a nearby charter hub.</p>
        </div></div>`;
    }

    if (guide.hubs && guide.hubs.length > 0) {
        hubsSection += `<div class="np-report-item--non-sailing" data-report-cats="all guide">`;
        hubsSection += sectionChip('Major Hubs & Overnight Marinas', 'amber');
        hubsSection += `<div class="np-hub-grid">`;
        guide.hubs.forEach(h => {
            const isStartBase = h.voyage_role === 'start_end_base';
            const badge = isStartBase
                ? `<span style="display:inline-block;margin-left:6px;padding:2px 6px;border-radius:4px;background:rgba(239,68,68,0.12);color:var(--coral);font-size:10px;font-weight:800;text-transform:uppercase">Start / End Base</span>`
                : '';
            hubsSection += `<div class="np-hub-card"${isStartBase ? ' style="border-left:3px solid var(--coral)"' : ''}>
                <div class="np-hub-card__name">${h.name}${badge}${h.url ? ` <a href="${h.url}" target="_blank" style="color:var(--sky);font-weight:400">(Website)</a>` : ''}</div>
                <p class="np-hub-card__desc">${h.description}</p>
                ${h.references && h.references.length ? renderReferences(h.references) : ''}
            </div>`;
        });
        hubsSection += `</div></div>`;
    }

    if (guide.points_of_interest && guide.points_of_interest.length > 0) {
        leftCol += `<div class="np-report-item--non-sailing" data-report-cats="all guide">`;
        leftCol += sectionChip('Points of Interest', 'violet');
        guide.points_of_interest.forEach(poi => {
            leftCol += `<div class="np-poi-item">
                <div class="np-poi-item__name">${poi.name}${poi.url ? ` <a href="${poi.url}" target="_blank" style="color:var(--sky);font-weight:400">(Website)</a>` : ''}</div>
                <p class="np-poi-item__desc">${poi.description}</p>
                ${poi.references && poi.references.length ? renderReferences(poi.references) : ''}
            </div>`;
        });
        leftCol += `</div>`;
    }

    // Sailing Season + At a Glance (right col)
    let rightCol = '';

    if (guide.sailing_season) {
        const s = guide.sailing_season;
        const bestMonths = s.primary_season_months || [];
        const stormMonths = s.storm_season_months || [];
        rightCol += `<div class="np-report-item--non-sailing" data-report-cats="all guide">`;
        rightCol += sectionChip('Sailing Season', 'teal');
        rightCol += `<div class="np-season-card">`;
        rightCol += `<div class="np-season-month-grid">`;
        MONTHS.forEach((mo, i) => {
            const num = i + 1;
            const isBest = bestMonths.includes(num) || bestMonths.includes(mo) || bestMonths.some(m => String(m).startsWith(mo));
            const isStorm = stormMonths.includes(num) || stormMonths.includes(mo) || stormMonths.some(m => String(m).startsWith(mo));
            const mod = isBest ? 'best' : isStorm ? 'storm' : 'off';
            rightCol += `<div class="np-season-month np-season-month--${mod}">${mo}</div>`;
        });
        rightCol += `</div>`;
        rightCol += `<div class="np-season-legend">
            <span><span class="np-season-legend__dot np-season-legend__dot--best"></span>Best</span>
            <span><span class="np-season-legend__dot np-season-legend__dot--storm"></span>Storm</span>
        </div>`;
        if (s.notes) {
            rightCol += `<p class="np-caption" style="margin-top:8px">${s.notes}</p>`;
        }
        rightCol += `${s.references && s.references.length ? renderReferences(s.references) : ''}</div></div>`;
    }

    // At a glance data tiles
    const glanceTiles = [];
    if (guide.country_info) {
        const c = guide.country_info;
        if (c.name)     glanceTiles.push({ label: 'Country', value: c.name, accent: 'sky' });
        if (c.timezone) glanceTiles.push({ label: 'Timezone', value: c.timezone, accent: 'violet' });
        if (c.languages && c.languages.length) glanceTiles.push({ label: 'Language', value: c.languages[0], accent: 'teal' });
    }
    if (guide.currencies && guide.currencies.length > 0) {
        const cur = guide.currencies[0];
        glanceTiles.push({ label: 'Currency', value: `${cur.symbol || ''} ${cur.code}`.trim(), accent: 'amber' });
    }
    if (glanceTiles.length > 0) {
        rightCol += `<div class="np-report-item--non-sailing" data-report-cats="all guide">`;
        rightCol += sectionChip('At a Glance', 'sky');
        rightCol += `<div class="np-glance-grid">`;
        glanceTiles.forEach(({ label, value, accent }) => {
            rightCol += `<div class="np-glance-tile" style="--accent:var(--${accent})">
                <div class="np-glance-tile__label">${label}</div>
                <div class="np-glance-tile__value">${value}</div>
            </div>`;
        });
        rightCol += `</div></div>`;
    }

    let charterAirportsHTML = '';

    if (guide.charter_info) {
        const c = guide.charter_info;
        charterAirportsHTML += `<div class="np-charter-airports-col np-report-item--non-sailing" data-report-cats="all guide">`;
        charterAirportsHTML += sectionChip('Charter Info', 'amber');
        charterAirportsHTML += `<div class="np-charter-card">
            <div>Available: <strong style="color:var(--ink)">${c.is_charter_destination ? 'Yes ✓' : 'No'}</strong></div>`;
        if (c.companies && c.companies.length > 0) {
            charterAirportsHTML += `<ul class="np-charter-list">` +
                c.companies.map(comp => {
                    if (typeof comp === 'string') return `<li>${comp}</li>`;
                    return `<li>${comp.url ? `<a href="${comp.url}" target="_blank" style="color:var(--sky)">${comp.name}</a>` : comp.name}${comp.references && comp.references.length ? renderReferences(comp.references) : ''}</li>`;
                }).join('') + `</ul>`;
        }
        charterAirportsHTML += `</div></div>`;
    }

    if (guide.airports && guide.airports.length > 0) {
        charterAirportsHTML += `<div class="np-charter-airports-col np-report-item--non-sailing" data-report-cats="all guide">`;
        charterAirportsHTML += sectionChip('Nearest Airports', 'sky');
        guide.airports.forEach(a => {
            const type = a.type ? a.type.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') : '';
            charterAirportsHTML += `<div class="np-airport-row">
                <span class="np-airport-row__icon material-symbols-outlined" aria-hidden="true">local_airport</span>
                <div>
                    <div><span class="np-airport-row__name">${a.name}</span> <span class="np-airport-row__code">(${a.iata_code || 'N/A'})</span></div>
                    <div class="np-airport-row__meta">${type}${a.distance_km ? ` · ${a.distance_km} km` : ''}</div>
                </div>
            </div>`;
        });
        charterAirportsHTML += `</div>`;
    }

    if (charterAirportsHTML) {
        rightCol += `<div class="np-charter-airports-row" data-report-cats="all guide">${charterAirportsHTML}</div>`;
    }

    return `
        <div class="np-guide-grid">
            <div>${leftCol}</div>
            <div>${rightCol}</div>
        </div>
        ${hubsSection}
    `;
}

function alertToHTML(a) {
    const hasTbl = Array.isArray(a.travel_table) && a.travel_table.length > 0;
    const hasDep = hasTbl && a.travel_table.some(r => r.depart_by);
    const tblHTML = hasTbl ? `
        <table class="lookout-travel-table" data-report-cats="all navigation">
            <thead><tr>
                <th>Speed</th><th>Travel time</th>${hasDep ? '<th>Depart by</th>' : ''}
            </tr></thead>
            <tbody>${a.travel_table.map(r => `<tr>
                <td>${esc(String(r.speed_kt))} kt</td>
                <td>${esc(r.travel_time || '')}</td>
                ${hasDep ? `<td>${esc(r.depart_by || '—')}</td>` : ''}
            </tr>`).join('')}</tbody>
        </table>` : '';
    const travelClass = hasTbl ? 'lookout-alert--travel' : `lookout-alert--${esc(a.severity || 'info')}`;
    const alertCats = classifyAlertReportCat(a);
    return `<div class="lookout-alert ${travelClass}" data-alert-cat="${alertCats}" data-report-cats="${alertCats}">
        <span class="material-symbols-outlined lookout-alert__icon" aria-hidden="true">${esc(normalizeLookoutIcon(a.icon))}</span>
        <div class="lookout-alert__text">
            <span class="lookout-alert__msg">${esc(a.message || '')}</span>
            ${tblHTML}
            ${a.action ? `<span class="lookout-alert__action">${esc(a.action)}</span>` : ''}
        </div>
    </div>`;
}

function generateReportHTML(voyage, stops, briefings, guide, recommendations, hasBriefings, mapURL, debriefs = []) {
    const sortedStops = [...stops].sort((a, b) =>
        new Date(a.target_date) - new Date(b.target_date)
    );
    const isInvalidVal = (v) => {
        if (!v) return true;
        return ['n/a','unknown','not specified'].includes(String(v).toLowerCase().trim());
    };
    const fmtSunTime = (t) => {
        if (!t) return null;
        try {
            const d = new Date(t);
            if (isNaN(d.getTime())) return t;
            return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        } catch (e) { return t; }
    };

    let dateDisplay = 'Dates Pending';
    if (voyage.start_date && voyage.end_date) {
        if (isDayTrip(voyage)) {
            dateDisplay = new Date(voyage.start_date).toLocaleDateString(undefined, {timeZone:'UTC',month:'short',day:'numeric',year:'numeric'});
        } else {
            const s = new Date(voyage.start_date).toLocaleDateString(undefined, {timeZone:'UTC',month:'short',day:'numeric'});
            const e = new Date(voyage.end_date).toLocaleDateString(undefined, {timeZone:'UTC',month:'short',day:'numeric',year:'numeric'});
            dateDisplay = `${s} – ${e}`;
        }
    }

    // ── Stat tiles ────────────────────────────────────────────────────────────
    const isDated = !!(voyage.start_date && voyage.end_date);
    const isDayTripVoyage = isDated && isDayTrip(voyage);
    const researchedCount = briefings.filter(b => b !== null).length;
    const dayCount = isDated
        ? Math.round((new Date(voyage.end_date) - new Date(voyage.start_date)) / 86400000) + 1 : '--';
    const avgWind = (() => {
        const speeds = briefings.filter(Boolean).map(b => parseFloat((b.weather_summary || {}).wind_speed_kt || 0)).filter(n => n > 0);
        return speeds.length ? Math.round(speeds.reduce((a,b) => a+b, 0) / speeds.length) + ' kt' : '--';
    })();

    // For undated voyages, count facility types from recommendations instead
    const recList = Array.isArray(recommendations) ? recommendations : [];
    const countType = (keyword) => recList.filter(r => (r.type || '').toLowerCase().includes(keyword)).length;
    const marinaCount    = countType('marina') + countType('yacht') + countType('hub') + countType('chandl') + countType('provision') + countType('repair') + countType('supply');
    const mooringCount   = countType('moor');
    const anchorageCount = countType('anchor');
    const poiCount       = (guide && Array.isArray(guide.points_of_interest)) ? guide.points_of_interest.length : 0;

    const overviewCol = (guide && guide.summary) ? `
        <div class="np-destination-overview np-report-item--non-sailing">
            <span class="np-destination-overview__eyebrow">Destination Overview</span>
            <blockquote class="np-destination-overview__quote">${DOMPurify.sanitize(guide.summary)}</blockquote>
            <span class="np-destination-overview__cta">↓ Full guide below</span>
        </div>` : '';

    const mapImgUrl = mapURL ? `${mapURL}${mapURL.includes('?') ? '&' : '?'}t=${Date.now()}` : '';
    const heroMapCol = mapImgUrl ? `
        <div class="np-report-hero__map">
            <img src="${mapImgUrl}" alt="Voyage Map" class="np-report-map np-report-map--compact" />
        </div>` : '';

    // ── Hero: header + stats (left) / overview or compact map (right) ────────
    let html = `
        <div class="np-report-hero" data-report-cats="all guide navigation weather amenities">
            <div class="np-report-hero__left">
                <div class="np-report-header">
                    <span class="np-report-header__tag">Voyage Report</span>
                    <h1 class="np-report-header__title">${DOMPurify.sanitize(voyage.title)}</h1>
                    <p class="np-report-header__meta">${dateDisplay} · ${DOMPurify.sanitize(displayLocationName(voyage.location_name))}</p>
                </div>
                <div class="np-metric-grid np-report-item--non-sailing">
                    ${isDated ? `
                    <div class="np-metric-tile" style="--accent:var(--sky)">
                        <div class="np-metric-tile__label">Stops</div>
                        <div class="np-metric-tile__value">${sortedStops.length}</div>
                    </div>
                    ${!isDayTripVoyage ? `
                    <div class="np-metric-tile" style="--accent:var(--teal)">
                        <div class="np-metric-tile__label">Days</div>
                        <div class="np-metric-tile__value">${dayCount}</div>
                    </div>` : ''}
                    <div class="np-metric-tile" style="--accent:var(--amber)">
                        <div class="np-metric-tile__label">Avg Wind</div>
                        <div class="np-metric-tile__value">${avgWind}</div>
                    </div>
                    <div class="np-metric-tile" style="--accent:var(--violet)">
                        <div class="np-metric-tile__label">Researched</div>
                        <div class="np-metric-tile__value">${researchedCount}/${sortedStops.length}</div>
                    </div>` : `
                    <div class="np-metric-tile" style="--accent:var(--amber)">
                        <div class="np-metric-tile__label">Marinas & Hubs</div>
                        <div class="np-metric-tile__value">${marinaCount || '—'}</div>
                    </div>
                    <div class="np-metric-tile" style="--accent:var(--violet)">
                        <div class="np-metric-tile__label">Moorings</div>
                        <div class="np-metric-tile__value">${mooringCount || '—'}</div>
                    </div>
                    <div class="np-metric-tile" style="--accent:var(--teal)">
                        <div class="np-metric-tile__label">Anchorages</div>
                        <div class="np-metric-tile__value">${anchorageCount || '—'}</div>
                    </div>
                    <div class="np-metric-tile" style="--accent:var(--green)">
                        <div class="np-metric-tile__label">Points of Interest</div>
                        <div class="np-metric-tile__value">${poiCount || '—'}</div>
                    </div>`}
                </div>
            </div>
            ${overviewCol}
            ${heroMapCol}
        </div>
    `;

    // ── Map Snapshot (Full-width only on All Filters + All Days) ──────────────
    if (mapImgUrl) {
        html += `<img src="${mapImgUrl}" alt="Voyage Map" class="np-report-map np-report-map--full np-report-item--non-sailing" data-report-scope="overview" data-report-cats="all" />`;
    }

    // ── Check-in status ───────────────────────────────────────────────────────
    if (isWithinTrackingWindow(voyage) && voyage.checkin_latitude && voyage.checkin_longitude && voyage.checkin_at) {
        const checkinDate = new Date(voyage.checkin_at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
        const locName = voyage.checkin_location || 'Position';
        const lat = voyage.checkin_latitude.toFixed(4);
        const lng = voyage.checkin_longitude.toFixed(4);
        html += `
            <div class="np-checkin-badge np-report-item--non-sailing" id="np-checkin-badge" data-report-scope="overview" data-report-cats="all navigation">
                <span class="material-symbols-outlined">my_location</span>
                <span><strong>Last Captain Check-in:</strong> ${locName} (${lat}, ${lng}) · ${checkinDate}</span>
                <div class="flex gap-sm align-center" style="margin-left:auto">
                    <a href="https://www.google.com/maps/search/?api=1&query=${voyage.checkin_latitude},${voyage.checkin_longitude}" target="_blank" class="np-checkin-link">View on Google Maps</a>
                </div>
            </div>
        `;
    }

    // ── Day by day grid ───────────────────────────────────────────────────────
    if (hasBriefings) {
        const dayGridClass = sortedStops.length < 5 ? 'np-day-grid np-day-grid--fill' : 'np-day-grid';
        html += `<span class="np-section-label np-day-grid-label" data-report-scope="overview" data-report-cats="all weather">Day by Day</span>`;
        html += `<div class="${dayGridClass}" data-report-scope="overview" data-report-cats="all weather" style="--day-count:${sortedStops.length}">`;
        sortedStops.forEach((stop, idx) => {
            const briefing = briefings.find(br => br && (br.day_id ?? br.stop_id) === stop.id) || {};
            const accent = VOYAGE_ACCENTS[idx % VOYAGE_ACCENTS.length];
            const dateStr = new Date(stop.target_date).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
            const w = briefing.weather_summary || {};
            const sun = briefing.sun_phase || {};
            const temp = (w.temp_max_f && w.temp_min_f) ? `${Math.round(w.temp_max_f)}° / ${Math.round(w.temp_min_f)}°` : '';
            const sunriseStr = fmtSunTime(sun.sunrise);
            const sunsetStr  = fmtSunTime(sun.sunset);
            const canvasId = `reportMiniTideChart_${idx}`;
            const nextStop = sortedStops[idx + 1];
            const distNm = nextStop ? nmBetween(stop, nextStop) : null;
            html += `
                <div class="np-day-tile" data-day="${idx + 1}" style="--accent:var(--${accent})">
                    <div class="np-day-tile__label">Day ${idx+1} · ${dateStr}</div>
                    <div class="np-day-tile__name">${DOMPurify.sanitize(getDayEndName(stop).split(',')[0].trim())}</div>
                    ${w.condition ? `<div class="np-day-tile__meta"><span class="material-symbols-outlined np-day-tile__icon">${getIconForWeather(w.condition)}</span>${w.condition}</div>` : ''}
                    ${temp ? `<div class="np-day-tile__meta"><span class="material-symbols-outlined np-day-tile__icon">thermometer</span>${temp}</div>` : ''}
                    ${w.wind_speed_kt ? `<div class="np-day-tile__meta"><span style="width:14px;height:14px;display:inline-block;vertical-align:middle;margin-right:4px">${getWindArrowSVG(directionToDegrees(w.wind_direction), getWindScale(w.wind_speed_kt) * 0.7)}</span>${w.wind_speed_kt} kt ${w.wind_direction || ''}</div>` : ''}
                    ${sunriseStr ? `<div class="np-day-tile__meta"><span class="material-symbols-outlined np-day-tile__icon">wb_twilight</span>↑ ${sunriseStr}</div>` : ''}
                    ${sunsetStr  ? `<div class="np-day-tile__meta"><span class="material-symbols-outlined np-day-tile__icon">wb_twilight</span>↓ ${sunsetStr}</div>` : ''}
                    ${distNm !== null ? `<div class="np-day-tile__meta"><span class="material-symbols-outlined np-day-tile__icon">sailing</span>${distNm.toFixed(2)} nm to next stop</div>` : '<div class="np-day-tile__meta np-day-tile__meta--placeholder">&nbsp;</div>'}
                    ${briefing.weather_last_updated ? `<div class="np-day-tile__meta" style="font-style:italic;opacity:0.7"><span class="material-symbols-outlined np-day-tile__icon">update</span>${new Date(briefing.weather_last_updated).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</div>` : ''}
                    ${(briefing.tides && Array.isArray(briefing.tides.events) && briefing.tides.events.length > 0) ? `
                    <div class="np-day-tile__chart overview-chart">
                        <canvas id="${canvasId}" data-tide-json='${JSON.stringify(briefing.tides || {}).replace(/'/g, "&apos;")}' data-date="${stop.target_date}"></canvas>
                    </div>` : `
                    <div class="np-day-tile__chart overview-chart">
                        <div class="np-day-tile__no-tide"><span class="material-symbols-outlined" style="font-size:12px;vertical-align:middle;margin-right:2px">info</span>${DOMPurify.sanitize(briefing.tides && briefing.tides.note ? briefing.tides.note : 'Tidal data not available yet for this region')}</div>
                    </div>`}
                </div>`;
        });
        html += `</div>`;
    }

    // ── Full Destination Guide ────────────────────────────────────────────────
    if (guide) {
        html += `
            <div class="np-guide-section np-report-item--non-sailing" data-report-scope="overview" data-report-cats="all guide">
                <span class="np-guide-section__eyebrow">Destination Guide</span>
                ${generateGuideHTML(guide)}
            </div>
        `;
    }

    // ── Recommendations (discovery mode) ─────────────────────────────────────
    if (!hasBriefings && recommendations && recommendations.length > 0) {
        const groups = {
            marina:    { title: 'Resource Hubs & Marinas', accent: 'amber', items: [], cats: 'all guide navigation amenities' },
            anchorage: { title: 'Recommended Anchorages', accent: 'teal',  items: [], cats: 'all guide navigation' },
            mooring:   { title: 'Mooring Fields',          accent: 'violet',items: [], cats: 'all guide navigation' },
            other:     { title: 'Other Recommendations',   accent: 'sky',   items: [], cats: 'all guide amenities' },
        };
        recommendations.forEach(rec => {
            const t = (rec.type || '').toLowerCase();
            if (t.includes('marina') || t.includes('hub')) groups.marina.items.push(rec);
            else if (t.includes('anchor')) groups.anchorage.items.push(rec);
            else if (t.includes('mooring')) groups.mooring.items.push(rec);
            else groups.other.items.push(rec);
        });
        ['marina','anchorage','mooring','other'].forEach(key => {
            const { title, accent, items, cats } = groups[key];
            if (!items.length) return;
            html += `<div class="np-rec-section" data-report-scope="overview" data-report-cats="${cats}">
                <span class="np-eyebrow-accent" style="--accent:var(--${accent})">${title}</span>`;
            items.forEach(rec => {
                const ra = markerAccent(rec.type);
                html += `
                    <div class="np-rec-item" style="--accent:var(--${ra})">
                        <div class="np-rec-item__header">
                            ${DOMPurify.sanitize(rec.name)}
                            <span class="np-rec-item__type">${DOMPurify.sanitize(rec.type || 'Spot')}</span>
                        </div>
                        <p class="np-rec-item__desc">${DOMPurify.sanitize(rec.description)}</p>
                        ${rec.reasoning ? `<p class="np-rec-item__reasoning">"${DOMPurify.sanitize(rec.reasoning)}"</p>` : ''}
                    </div>`;
            });
            html += `</div>`;
        });
    }

    // ── Daily Itinerary sections ──────────────────────────────────────────────
    const allDebriefs = (Array.isArray(debriefs) ? debriefs : []).filter(d => d && (d.planned_track_id || d.planned_track_name || d.mode === 'comparison' || (Array.isArray(d.candidate_tracks) && d.candidate_tracks.length >= 2)));
    const stopDebriefsMap = new Map(); // stopIndex -> [debriefs]
    const assignedDebriefs = new Set();

    if (sortedStops.length > 0) {
        // Pass 1: Leg number in track_name or planned_track_name (e.g., "Leg 1", "Leg 2")
        allDebriefs.forEach(d => {
            if (assignedDebriefs.has(d)) return;
            const nameToTest = `${d.track_name || ''} ${d.planned_track_name || ''}`;
            const match = nameToTest.match(/\bLeg\s*#?\s*(\d+)\b/i);
            if (match) {
                const legNum = parseInt(match[1], 10);
                const sIdx = legNum - 1; // Leg 1 starts at stop 0
                if (sIdx >= 0 && sIdx < sortedStops.length) {
                    if (!stopDebriefsMap.has(sIdx)) stopDebriefsMap.set(sIdx, []);
                    stopDebriefsMap.get(sIdx).push(d);
                    assignedDebriefs.add(d);
                }
            }
        });

        // Pass 2: Starting stop location name in track name (e.g. "Cowes to Newtown" starts at Cowes)
        allDebriefs.forEach(d => {
            if (assignedDebriefs.has(d)) return;
            const nameToTest = `${d.track_name || ''} ${d.planned_track_name || ''}`.toLowerCase();
            for (let i = 0; i < sortedStops.length; i++) {
                const locName = getDayStartName(sortedStops[i]).toLowerCase();
                if (locName && nameToTest.includes(locName)) {
                    if (!stopDebriefsMap.has(i)) stopDebriefsMap.set(i, []);
                    stopDebriefsMap.get(i).push(d);
                    assignedDebriefs.add(d);
                    break;
                }
            }
        });

        // Pass 3: Explicit match by start_day_id / start_stop_id
        allDebriefs.forEach(d => {
            const sId = d.start_day_id ?? d.start_stop_id;
            if (assignedDebriefs.has(d) || sId == null) return;
            let sIdx = sortedStops.findIndex(s => String(s.id) === String(sId));
            if (sIdx >= 0) {
                if (isDayStartOnly(sortedStops[sIdx]) && sIdx === sortedStops.length - 1 && sortedStops.length > 1) {
                    sIdx = sIdx - 1;
                }
                if (!stopDebriefsMap.has(sIdx)) stopDebriefsMap.set(sIdx, []);
                stopDebriefsMap.get(sIdx).push(d);
                assignedDebriefs.add(d);
            }
        });

        // Pass 4: voyage_day_id / voyage_stop_id if set
        allDebriefs.forEach(d => {
            const vId = d.voyage_day_id ?? d.voyage_stop_id;
            if (assignedDebriefs.has(d) || vId == null) return;
            let sIdx = sortedStops.findIndex(s => String(s.id) === String(vId));
            if (sIdx > 0 && isDayStartOnly(sortedStops[sIdx]) && (sIdx === sortedStops.length - 1 || !stopDebriefsMap.has(sIdx - 1))) {
                sIdx = sIdx - 1;
            }
            if (sIdx >= 0 && sIdx < sortedStops.length) {
                if (!stopDebriefsMap.has(sIdx)) stopDebriefsMap.set(sIdx, []);
                stopDebriefsMap.get(sIdx).push(d);
                assignedDebriefs.add(d);
            }
        });

        // Pass 5: Sequential fallback for unassigned debriefs (assigning to starting stops 0, 1, 2...)
        let nextStopIdx = 0;
        allDebriefs.forEach(d => {
            if (assignedDebriefs.has(d)) return;
            while (nextStopIdx < sortedStops.length - 1 && stopDebriefsMap.has(nextStopIdx)) {
                nextStopIdx++;
            }
            const targetIdx = nextStopIdx < sortedStops.length - 1 ? nextStopIdx : Math.min(nextStopIdx, sortedStops.length - 1);
            if (!stopDebriefsMap.has(targetIdx)) stopDebriefsMap.set(targetIdx, []);
            stopDebriefsMap.get(targetIdx).push(d);
            assignedDebriefs.add(d);
            nextStopIdx++;
        });

        sortedStops.forEach((stop, idx) => {
            const b = (briefings && briefings.find(br => br && ((br.day_id ?? br.stop_id) === stop.id || br.id === stop.id))) || {};
            const accent = VOYAGE_ACCENTS[idx % VOYAGE_ACCENTS.length];
            const dateStr = stop.target_date
                ? new Date(stop.target_date).toLocaleDateString(undefined, {timeZone:'UTC', weekday:'long', month:'long', day:'numeric'})
                : '';
            const shortDateStr = stop.target_date
                ? new Date(stop.target_date).toLocaleDateString(undefined, {timeZone:'UTC', weekday:'short', month:'short', day:'numeric'})
                : '';
            const w = b.weather_summary || {};
            const sun = b.sun_phase || {};
            const legNum = idx + 1;
            const stopDebriefs = stopDebriefsMap.get(idx) || [];
            const startShortName = getDayStartName(stop).split(',')[0].trim();
            const endShortName = getDayEndName(stop).split(',')[0].trim();
            const startCoords = getDayStartCoords(stop);
            const endCoords = getDayEndCoords(stop);
            const distNm = (startCoords && endCoords && !isSameStartAndEnd(stop)) ? nmBetween(startCoords, endCoords) : null;
            const legSummary = (startShortName && endShortName && startShortName !== endShortName && !isSameStartAndEnd(stop))
                ? `${esc(startShortName)} → ${esc(endShortName)}${distNm !== null ? ` (${distNm.toFixed(1)} NM)` : ''}`
                : esc(endShortName || startShortName);
            const hasPrev = idx > 0;
            const hasNext = idx < sortedStops.length - 1;
            const dayHeaderTitle = (startShortName && endShortName && startShortName !== endShortName && !isSameStartAndEnd(stop))
                ? `${getDayStartName(stop)} → ${getDayEndName(stop)}`
                : (getDayEndName(stop) || getDayStartName(stop));

            html += `
                <div class="np-report-stop" data-stop-day="${idx + 1}" style="--accent:var(--${accent})">
                    <div class="np-single-day-banner">
                        <div class="np-single-day-banner__info">
                            Day ${idx + 1} of ${sortedStops.length}${shortDateStr ? ` · ${shortDateStr}` : ''}${legSummary ? ` · ${legSummary}` : ''}
                        </div>
                        <div class="np-single-day-banner__actions">
                            <button type="button" class="np-single-day-banner__btn" data-step-day="${idx}" ${hasPrev ? '' : 'disabled'}>← Prev Day</button>
                            <button type="button" class="np-single-day-banner__btn" data-step-day="${idx + 2}" ${hasNext ? '' : 'disabled'}>Next Day →</button>
                        </div>
                    </div>
                    <div class="np-report-stop__header" data-report-cats="all navigation weather amenities">
                        <div class="np-report-stop__number">${idx+1}</div>
                        <div>
                            <div class="np-report-stop__title">${DOMPurify.sanitize(dayHeaderTitle)}</div>
                            ${dateStr ? `<div class="np-report-stop__date">${dateStr}</div>` : ''}
                            ${(() => {
                                const svs = getDayStopovers(stop);
                                if (svs.length === 0) return '';
                                return `<div class="np-report-stopovers">${svs.map(sv => `<span class="np-report-stopover-badge">Via: ${esc(sv.name || 'Stopover')}</span>`).join('')}</div>`;
                            })()}
                        </div>
                    </div>
            `;

            // Weather tiles
            if (!isInvalidVal(w.condition)) {
                html += `<div class="np-weather-grid" data-report-cats="all weather">`;
                if (!isInvalidVal(w.condition)) html += `<div class="np-weather-tile" style="--accent:var(--sky)"><div class="np-weather-tile__label">Conditions</div><div class="np-weather-tile__value">${w.condition}</div></div>`;
                if (w.temp_max_f) html += `<div class="np-weather-tile" style="--accent:var(--amber)"><div class="np-weather-tile__label">Temp</div><div class="np-weather-tile__value">${Math.round(w.temp_max_f)}°F</div></div>`;
                if (w.wind_speed_kt) html += `<div class="np-weather-tile" style="--accent:var(--teal)"><div class="np-weather-tile__label">Wind</div><div class="np-weather-tile__value">${w.wind_speed_kt} kt</div></div>`;
                // Each end of the day is reported separately; a stationary day
                // sends only start_waves unless an intermediate stopover adds end_waves.
                const reportWavePoints = [];
                if (w.start_waves) reportWavePoints.push([w.end_waves ? (w.start_waves.location_name ? `Waves (${esc(w.start_waves.location_name.split(',')[0])})` : 'Waves (start)') : 'Waves', w.start_waves]);
                if (w.end_waves) reportWavePoints.push([w.start_waves ? (w.end_waves.location_name ? `Waves (${esc(w.end_waves.location_name.split(',')[0])})` : 'Waves (end)') : 'Waves', w.end_waves]);
                if (reportWavePoints.length) {
                    for (const [label, wp] of reportWavePoints) {
                        if (wp.unavailable) {
                            html += `<div class="np-weather-tile" style="--accent:var(--muted)"><div class="np-weather-tile__label">${label}</div><div class="np-weather-tile__value">No data</div><div class="np-weather-tile__sub">Outside wave model</div></div>`;
                        } else {
                            const waveCompass = degreesToCompass(wp.direction);
                            const waveSub = `${waveCompass} ${wp.period ? Math.round(wp.period) + 's' : ''}`.trim();
                            html += `<div class="np-weather-tile" style="--accent:var(--teal)"><div class="np-weather-tile__label">${label}</div><div class="np-weather-tile__value">${(wp.height_ft || 0).toFixed(1)} ft</div><div class="np-weather-tile__sub">${waveSub}</div></div>`;
                        }
                    }
                } else if (w.wave_data_unavailable) {
                    html += `<div class="np-weather-tile" style="--accent:var(--muted)"><div class="np-weather-tile__label">Waves</div><div class="np-weather-tile__value">No data</div><div class="np-weather-tile__sub">Outside wave model</div></div>`;
                } else if (w.wave_height_ft) {
                    const waveCompass = degreesToCompass(w.wave_direction);
                    const waveSub = `${waveCompass} ${w.wave_period ? Math.round(w.wave_period) + 's' : ''}`.trim();
                    html += `<div class="np-weather-tile" style="--accent:var(--teal)"><div class="np-weather-tile__label">Waves</div><div class="np-weather-tile__value">${w.wave_height_ft.toFixed(1)} ft</div><div class="np-weather-tile__sub">${waveSub}</div></div>`;
                }
                const sunriseStr = fmtSunTime(sun.sunrise);
                const sunsetStr  = fmtSunTime(sun.sunset);
                if (sunriseStr) html += `<div class="np-weather-tile" style="--accent:var(--amber)"><div class="np-weather-tile__label">Sunrise</div><div class="np-weather-tile__value">${sunriseStr}</div></div>`;
                if (sunsetStr)  html += `<div class="np-weather-tile" style="--accent:var(--violet)"><div class="np-weather-tile__label">Sunset</div><div class="np-weather-tile__value">${sunsetStr}</div></div>`;
                html += `</div>`;

                // Add 24h Hourly Timeline
                const timelineHTML = generateHourlyTimelineHTML(w, sun);
                if (timelineHTML) {
                    html += `<div class="np-hourly-timeline" data-report-cats="all weather">${timelineHTML}</div>`;
                }

                if (b.weather_last_updated) {
                    const updatedAt = new Date(b.weather_last_updated);
                    const label = updatedAt.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
                    html += `<p data-report-cats="all weather" style="margin:4px 0 8px;font-size:11px;color:var(--muted);font-style:italic">Forecast as of ${label}</p>`;
                }
            }

            // Tide chart canvas or availability notice
            if (b.tides && Array.isArray(b.tides.events) && b.tides.events.length > 0) {
                html += `<div class="np-tide-chart-wrap" data-report-cats="all navigation weather"><canvas id="reportTideChart_${idx}"></canvas></div>`;
            } else if (b.tides && b.tides.note) {
                html += `<p class="briefing-no-data" data-report-cats="all navigation weather" style="margin:8px 0;font-size:12px;color:var(--muted);"><span class="material-symbols-outlined" style="font-size:14px;vertical-align:middle;margin-right:4px">info</span>${DOMPurify.sanitize(b.tides.note)}</p>`;
            } else if (b.tides) {
                html += `<p class="briefing-no-data" data-report-cats="all navigation weather" style="margin:8px 0;font-size:12px;color:var(--muted);"><span class="material-symbols-outlined" style="font-size:14px;vertical-align:middle;margin-right:4px">info</span>Tidal data is not available yet for this region.</p>`;
            }

            // Safety alerts (Moved after tides)
            if (Array.isArray(b.safety_alerts) && b.safety_alerts.length > 0) {
                const dedupedSafetyAlerts = deduplicateLookoutAlerts(b.safety_alerts);
                const alertsHtml = dedupedSafetyAlerts.map(alertToHTML).join('');
                html += `<div class="lookout-box" data-report-cats="all navigation weather" style="margin:16px 0">
                    <div class="lookout-header">
                        <span class="material-symbols-outlined" aria-hidden="true">visibility</span>
                        <h3>Safety Lookout</h3>
                    </div>
                    <div class="lookout-alert-list">${alertsHtml}</div>
                </div>`;
            }

            // Pilot Notes / Sailing Directions
            if (b.pilot_notes) {
                const pilotHtml = renderPilotNotesHTML(b.pilot_notes, deduplicateLookoutAlerts(b.safety_alerts));
                if (pilotHtml) {
                    html += `<div class="np-pilot-notes-wrap" data-report-cats="all navigation">${pilotHtml}</div>`;
                }
            }

            const isComparisonDebrief = d => d && (d.mode === 'comparison' || (Array.isArray(d.candidate_tracks) && d.candidate_tracks.length >= 2));
            const stopComparisons = stopDebriefs.filter(isComparisonDebrief);
            const stopActualDebriefs = stopDebriefs.filter(d => d && !isComparisonDebrief(d));

            // Route Comparison & Recommendation (in Navigation section)
            if (stopComparisons.length > 0) {
                stopComparisons.forEach(d => {
                    if (d && typeof d === 'object' && d.start_day_id == null && d.start_stop_id == null && stop.id != null) {
                        d.start_day_id = stop.id;
                        d.start_stop_id = stop.id;
                    }
                });
                const compHtml = generateDebriefsHTML(stopComparisons, sortedStops);
                if (compHtml) {
                    const compTitle = `Route Comparison & Recommendation — Leg ${legNum}`;
                    html += `
                        <div class="np-report-stop-debrief np-report-route-comparison" data-report-cats="all navigation">
                            <span class="np-facilities-header">${compTitle}</span>
                            ${compHtml}
                        </div>
                    `;
                }
            }

            // Facilities
            const firstStop = sortedStops[0];
            const isLastStop = idx === sortedStops.length - 1 && sortedStops.length > 1;
            const isReturnStop = isLastStop && (() => {
                const toRad = d => d * Math.PI / 180;
                const R = 3440.065;
                const dLat = toRad(stop.latitude - firstStop.latitude);
                const dLon = toRad(stop.longitude - firstStop.longitude);
                const a = Math.sin(dLat/2)**2 + Math.cos(toRad(firstStop.latitude)) * Math.cos(toRad(stop.latitude)) * Math.sin(dLon/2)**2;
                return 2 * R * Math.asin(Math.sqrt(a)) < 1;
            })();

            if (isReturnStop) {
                html += `<p class="np-caption" data-report-cats="all navigation amenities" style="font-style:italic">Facilities omitted — return to starting area.</p>`;
            } else if (b.facilities && b.facilities.length > 0) {
                const { grouped: facsGrouped, groups: facGroups } = groupFacilitiesByStop(b.facilities, getDayEndName(stop));
                html += `<div class="np-facilities-wrapper np-report-item--non-sailing" data-report-cats="all navigation amenities">`;
                html += `<span class="np-facilities-header">Facilities</span>`;
                facGroups.forEach(fg => {
                    if (facsGrouped && fg.stopName) {
                        html += `<h4 class="np-facilities-group__title">${esc(fg.stopName)}${fg.isStopover ? ' <span class="np-facilities-group__pill">Via Stopover</span>' : ''}</h4>`;
                    }
                    fg.facilities.forEach(f => {
                        const fa = markerAccent(f.type);
                        const fCats = classifyFacilityReportCats(f.type);
                        const desc = typeof f.details === 'string' ? f.details : (f.details?.description || '');
                        const address = f.address || (typeof f.details === 'object' && f.details?.address) || '';
                        html += `<div class="np-facility-report-card" data-report-cats="${fCats}" data-facility-type="${esc(f.type || 'Facility')}" style="--accent:var(--${fa})">
                            <div class="np-facility-report-card__header">
                                <span class="np-facility-report-card__name">${esc(f.name)}</span>
                                <span class="np-facility-report-card__badge">${esc(f.type || 'Facility')}</span>
                            </div>
                            ${address ? `<p class="np-facility-report-card__address">${esc(address)}</p>` : ''}
                            ${desc ? `<p class="np-facility-report-card__desc">${esc(desc)}</p>` : ''}
                            ${f.rating ? `<p class="np-facility-report-card__rating">${'★'.repeat(Math.round(f.rating))}${'☆'.repeat(5-Math.round(f.rating))} ${f.rating.toFixed(1)}</p>` : ''}
                            ${f.website ? `<a href="${f.website}" target="_blank" rel="noopener noreferrer" class="np-facility-report-card__website">${esc(formatFacilityLinkLabel(f.website))}</a>` : ''}
                            ${renderReferences(f.references)}
                        </div>`;
                    });
                });
                html += `</div>`;
            }

            if (stopActualDebriefs.length > 0) {
                stopActualDebriefs.forEach(d => {
                    if (d && typeof d === 'object' && d.start_day_id == null && d.start_stop_id == null && stop.id != null) {
                        d.start_day_id = stop.id;
                        d.start_stop_id = stop.id;
                    }
                });
                const stopDebriefHtml = generateDebriefsHTML(stopActualDebriefs, sortedStops);
                if (stopDebriefHtml) {
                    const debriefTitle = `Passage Tactical Debrief — Leg ${legNum}`;
                    html += `
                        <div class="np-report-stop-debrief" data-report-cats="all navigation weather">
                            <span class="np-facilities-header">${debriefTitle}</span>
                            ${stopDebriefHtml}
                        </div>
                    `;
                }
            }

            html += `</div>`;
        });
    } else if (allDebriefs.length > 0) {
        const compHtml = generateDebriefsHTML(allDebriefs, sortedStops);
        if (compHtml) {
            html += `
                <div class="np-report-stop-debrief np-report-route-comparison" data-report-cats="all navigation">
                    <span class="np-facilities-header">Route Comparison & Recommendation</span>
                    ${compHtml}
                </div>
            `;
        }
    }

    html += `<footer class="np-report-footer"><p>Generated by NavalPlan</p></footer>`;
    return html;
}

function renderSharedReport(data, container, sailing = false, token = '') {
    const guide = data.guide || {};
    const voyage = data.voyage || {};
    const stops = data.days || data.stops || [];
    const briefings = data.briefings || [];
    const recommendations = data.recommendations || [];
    const debriefs = data.debriefs || [];

    const hasBriefings = briefings.some(b => b !== null);
    const mapURL = data.map_url;
    const sortedStops = [...stops].sort((a, b) => new Date(a.target_date) - new Date(b.target_date));
    const initialFilter = parseReportFilterFromLocation(window.location, sailing);

    const html = generateReportHTML(voyage, stops, briefings, guide, recommendations, hasBriefings, mapURL, debriefs);

    // Create shared report container with header + two-tier filter bar
    const headerHTML = `
        <div class="shared-report-header">
            <div class="shared-report-header__inner">
                <div class="shared-report-header__brand">NavalPlan</div>
                <div class="flex gap-sm align-center">
                    <button id="btn-shared-print" class="btn-icon icon-xl" title="Print Report" aria-label="Print report">
                        <span class="material-symbols-outlined">print</span>
                    </button>
                </div>
            </div>
        </div>
        ${buildReportFilterBarHTML()}
    `;

    // Inject and Render - Wrapped in a container for styling (max-width etc)
    container.setAttribute('data-report-tab', initialFilter.tab);
    container.setAttribute('data-report-day', initialFilter.day);
    container.innerHTML = headerHTML + DOMPurify.sanitize(`<div id="shared-report-body" class="shared-report-content">${html}</div>`, { ADD_ATTR: ['target', 'role', 'aria-selected', 'aria-label'] });

    const btnPrint = container.querySelector('#btn-shared-print');
    if (btnPrint) btnPrint.onclick = () => window.print();

    const basePath = token ? `/shared/${token}` : window.location.pathname.replace(/\/sailing$/, '');
    populateReportDayPills(sortedStops, initialFilter.day, container);
    wireReportFilterListeners(container, { basePath });
    setReportFilter(initialFilter, { root: container, updateHistory: Boolean(token), basePath });

    // ... (Chart rendering logic preserved below) ...
    setTimeout(() => {
        sortedStops.forEach((stop, idx) => {
            const b = briefings.find(br => (br.day_id ?? br.stop_id) === stop.id) || {};
            // Main Chart
            if (b.tides && b.tides.events) {
                renderTideChart(`reportTideChart_${idx}`, b.tides, stop.target_date);
            }
            // Mini Chart
            if (b.tides && b.tides.events) {
                renderMiniTideChart(`reportMiniTideChart_${idx}`, b.tides, stop.target_date);
            }
        });
    }, 100);
}
// ─── Print View ───────────────────────────────────────────────────────────────

async function initPrintMode(voyageId) {
    document.body.classList.add('print-view');
    document.documentElement.classList.add('print-view');
    const initialFilter = parseReportFilterFromLocation(window.location);
    document.body.setAttribute('data-report-tab', initialFilter.tab);
    document.body.setAttribute('data-report-day', initialFilter.day);
    const app = document.getElementById('app');
    app.innerHTML = '<div class="loading-state"><span class="material-symbols-outlined spin loading-icon">sync</span><p>Preparing print view…</p></div>';

    let person;
    try { person = await API.getPerson(); } catch (e) { /* treat as logged out */ }
    if (!person) {
        app.innerHTML = '<div class="error-state text-center p-xl"><h2 class="text-dark">Sign in required</h2><p>Please <a href="/">sign in</a> to view this report.</p></div>';
        return;
    }

    try {
        const [pilotReport, stops] = await Promise.all([
            API.getPilotReport(voyageId),
            API.getDays(voyageId),
        ]);
        const sortedStops = [...stops].sort((a, b) => new Date(a.target_date) - new Date(b.target_date));
        const briefings = await Promise.all(sortedStops.map(s => API.getBriefing(s.id).catch(() => null)));

        renderPrintReport({
            voyage: pilotReport.voyage,
            guide: pilotReport.guide,
            stops,
            briefings,
            recommendations: pilotReport.recommendations,
            map_url: pilotReport.map_url,
            debriefs: pilotReport.debriefs || [],
        }, app);
    } catch (err) {
        console.error(err);
        app.innerHTML = '<div class="error-state text-center p-xl"><h2 class="text-dark">Report Not Found</h2><p>Unable to load this voyage.</p></div>';
    }
}

function renderPrintReport(data, container) {
    const guide = data.guide || {};
    const voyage = data.voyage || {};
    const stops = data.stops || [];
    const briefings = data.briefings || [];
    const recommendations = data.recommendations || [];
    const debriefs = data.debriefs || [];
    const hasBriefings = briefings.some(b => b !== null);
    const mapURL = data.map_url;
    const sortedStops = [...stops].sort((a, b) => new Date(a.target_date) - new Date(b.target_date));
    const initialFilter = parseReportFilterFromLocation(window.location);

    const printBar = `
        <div class="np-print-bar">
            <a href="/voyages/${voyage.id || ''}" class="btn secondary">← Back</a>
            <button class="btn primary" id="btn-print-execute">
                <span class="material-symbols-outlined" style="vertical-align:middle;font-size:18px">print</span>
                Print / Save as PDF
            </button>
        </div>
        ${buildReportFilterBarHTML()}`;

    const html = generateReportHTML(voyage, stops, briefings, guide, recommendations, hasBriefings, mapURL, debriefs);

    container.setAttribute('data-report-tab', initialFilter.tab);
    container.setAttribute('data-report-day', initialFilter.day);
    container.innerHTML = DOMPurify.sanitize(
        `${printBar}<div class="print-report-content">${html}</div>`,
        { ADD_ATTR: ['target', 'role', 'aria-selected', 'aria-label'] }
    );

    const printBtn = container.querySelector('#btn-print-execute') || container.querySelector('.np-print-bar .btn.primary');
    if (printBtn) printBtn.addEventListener('click', () => window.print());

    const basePath = `/voyages/${voyage.id || ''}/print`;
    populateReportDayPills(sortedStops, initialFilter.day, container);
    wireReportFilterListeners(container, { basePath });
    setReportFilter(initialFilter, { root: container, updateHistory: true, basePath });

    // Move metric grid to sit beside the map in a flex row
    const metricGrid = container.querySelector('.np-metric-grid');
    const map = container.querySelector('.np-report-map');
    if (metricGrid && map) {
        const row = document.createElement('div');
        row.className = 'np-print-map-row';
        row.setAttribute('data-report-scope', 'overview');
        row.setAttribute('data-report-cats', 'all navigation weather amenities');
        map.parentNode.insertBefore(row, map);
        row.appendChild(map);
        row.appendChild(metricGrid);
    }

    setTimeout(() => {
        sortedStops.forEach((stop, idx) => {
            const b = briefings.find(br => br && (br.day_id ?? br.stop_id) === stop.id) || {};
            if (b.tides && b.tides.events) {
                renderTideChart(`reportTideChart_${idx}`, b.tides, stop.target_date);
                renderMiniTideChart(`reportMiniTideChart_${idx}`, b.tides, stop.target_date);
            }
        });
    }, 100);
}

// ─── Onboarding ───────────────────────────────────────────────────────────────

function initOnboarding() {
  const hasSeenFirstTrip = localStorage.getItem('seenFirstTrip');
  const modalFirstTrip = document.getElementById('modal-first-trip');
  const btnCloseFirstTrip = document.getElementById('btn-close-first-trip');
  const modalOverlay = document.getElementById('modal-overlay');

  if (!hasSeenFirstTrip && modalFirstTrip) {
      setTimeout(() => {
          modalFirstTrip.classList.remove('hidden');
          modalOverlay.classList.remove('hidden');
      }, 1000);
      
      if (btnCloseFirstTrip) {
          btnCloseFirstTrip.addEventListener('click', () => {
              modalFirstTrip.classList.add('hidden');
              modalOverlay.classList.add('hidden');
              localStorage.setItem('seenFirstTrip', 'true');
          });
      }
  }
}
