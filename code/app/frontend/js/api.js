import { showNotification } from './notifications.js';

export const API_BASE = '/api/v1';

let error503Count = 0;
let last503Time = 0;
let on503Callback = null;

export function set503Callback(cb) {
  on503Callback = cb;
}

async function apiFetch(url, options = {}) {
  const headers = {
    'X-Requested-With': 'XMLHttpRequest',
    ...options.headers
  };

  const maxRetries = 2;
  let attempt = 0;

  while (attempt <= maxRetries) {
    try {
      const res = await fetch(url, { ...options, headers });
      
      if (res.status === 401) {
        throw new Error('Unauthorized');
      }

      if (res.status === 503 || (res.status === 500 && attempt < maxRetries)) {
        error503Count++;
        last503Time = Date.now();
        
        if (on503Callback) {
            on503Callback(error503Count);
        }

        if (attempt < maxRetries) {
            attempt++;
            const delay = Math.pow(2, attempt) * 1000; // 2s, 4s backoff
            console.warn(`API: 503/500 detected. Retrying in ${delay}ms... (Attempt ${attempt})`);
            await new Promise(r => setTimeout(r, delay));
            continue;
        }
      }

      if (res.status >= 500) {
        showNotification('Server Error', 'The server encountered an error processing your request. Please try again.');
      }

      // Reset count on success if enough time has passed
      if (res.ok && Date.now() - last503Time > 30000) {
        error503Count = 0;
      }

      return res;
    } catch (err) {
      if (err.message === 'Unauthorized') throw err;
      if (attempt >= maxRetries) {
        if (err.name === 'TypeError' || err.message.includes('fetch')) {
          showNotification('Network Error', 'Unable to connect to the server. Please check your connection.');
        }
        throw err;
      }
      
      attempt++;
      await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
}

function normalizeDay(d) {
  if (!d || typeof d !== "object") return d;
  if (d.latitude == null && d.end_latitude != null) d.latitude = d.end_latitude;
  if (d.longitude == null && d.end_longitude != null) d.longitude = d.end_longitude;
  if (!d.location_name && (d.end_location_name || d.start_location_name)) {
    d.location_name = d.end_location_name || d.start_location_name;
  }
  if (!d.precise_location && (d.end_precise_location || d.start_precise_location)) {
    d.precise_location = d.end_precise_location || d.start_precise_location;
  }
  if (!d.stop_type && d.day_type) d.stop_type = d.day_type;
  if (!d.day_type && d.stop_type) d.day_type = d.stop_type;
  d.stopovers = Array.isArray(d.stopovers) ? d.stopovers : [];
  return d;
}

function normalizeBriefing(b) {
  if (!b || typeof b !== "object") return b;
  if (b.day_id == null && b.stop_id != null) b.day_id = b.stop_id;
  if (b.stop_id == null && b.day_id != null) b.stop_id = b.day_id;
  return b;
}

export const API = {
  async getPerson() {
    const res = await apiFetch(`${API_BASE}/person`);
    if (!res.ok) throw new Error('Failed to load person');
    return res.json();
  },

  async updatePerson(person) {
    const res = await apiFetch(`${API_BASE}/person`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(person),
    });
    if (!res.ok) throw new Error('Failed to update person');
    return res.json();
  },

  async getVoyages(page = 1, limit = 20) {
    const res = await apiFetch(`${API_BASE}/voyages?page=${page}&limit=${limit}`);
    if (!res.ok) throw new Error('Failed to load voyages');
    return res.json();
  },

  async getVoyage(id) {
    const res = await apiFetch(`${API_BASE}/voyages/${id}`);
    if (!res.ok) throw new Error('Failed to load voyage');
    return res.json();
  },

  async createVoyage(voyage) {
    const res = await apiFetch(`${API_BASE}/voyages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(voyage),
    });
    if (!res.ok) throw new Error('Failed to create voyage');
    return res.json();
  },

  async updateVoyage(id, voyage) {
    const res = await apiFetch(`${API_BASE}/voyages/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(voyage),
    });
    if (!res.ok) throw new Error('Failed to update voyage');
    return res.json();
  },

  async deleteVoyage(id) {
    const res = await apiFetch(`${API_BASE}/voyages/${id}`, {
      method: 'DELETE',
    });
    if (!res.ok) throw new Error('Failed to delete voyage');
    return res.json();
  },

  // extendVoyage lengthens the timeline (by an explicit end_date or additional_days) and
  // triggers re-computation of at-sea passage points for any multi-day gaps between landfalls.
  async extendVoyage(id, { endDate = null, additionalDays = null } = {}) {
    const body = {};
    if (endDate) body.end_date = endDate;
    if (additionalDays != null) body.additional_days = additionalDays;
    const res = await apiFetch(`${API_BASE}/voyages/${id}/extend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error('Failed to extend voyage');
    return res.json();
  },

  // updateVoyageConfig adjusts the search radius (up to 300) for wide-region ocean transits.
  async updateVoyageConfig(id, { searchRadius = null, searchRadiusUnit = null } = {}) {
    const body = {};
    if (searchRadius != null) body.search_radius = searchRadius;
    if (searchRadiusUnit) body.search_radius_unit = searchRadiusUnit;
    const res = await apiFetch(`${API_BASE}/voyages/${id}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error('Failed to update voyage config');
    return res.json();
  },

  async triggerResearch(dayId) {
    const res = await apiFetch(`${API_BASE}/days/${dayId}/research`, { method: 'POST' });
    if (res.status === 409) { const e = new Error('Research already in progress for this day'); e.conflict = true; throw e; }
    if (!res.ok) throw new Error('Failed to trigger research');
    return res.json();
  },

  async updateVoyageWeather(voyageId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/weather`, { method: 'POST' });
    if (!res.ok) throw new Error('Failed to trigger weather update');
    return res.json();
  },

  async triggerVoyageLookout(voyageId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/lookout`, { method: 'POST' });
    if (res.status === 409) { const e = new Error('Safety audit already in progress'); e.conflict = true; throw e; }
    if (!res.ok) throw new Error('Failed to trigger voyage safety audit');
    return res.json();
  },

  async triggerLookoutAudit(dayId) {
    const res = await apiFetch(`${API_BASE}/days/${dayId}/lookout`, { method: 'POST' });
    if (res.status === 404) { const e = new Error('No briefing found — run research first'); e.noBriefing = true; throw e; }
    if (res.status === 409) { const e = new Error('Safety audit already in progress'); e.conflict = true; throw e; }
    if (!res.ok) throw new Error('Failed to trigger safety audit');
    return res.json();
  },

  async getBriefing(dayId) {
    const res = await apiFetch(`${API_BASE}/days/${dayId}/briefing`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('Failed to get briefing');
    return normalizeBriefing(await res.json());
  },

  async getVoyageBriefings(voyageId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/briefings`);
    if (!res.ok) throw new Error('Failed to get voyage briefings');
    const data = await res.json();
    return (data || []).map(normalizeBriefing);
  },

  async getDays(voyageId, page = 1, limit = 50) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/days?page=${page}&limit=${limit}`);
    if (!res.ok) throw new Error('Failed to load days');
    const data = await res.json();
    return (data || []).map(normalizeDay);
  },

  async createDay(voyageId, day) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/days`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(day),
    });
    if (!res.ok) throw new Error('Failed to create day');
    return normalizeDay(await res.json());
  },

  async updateDay(dayId, day) {
    const res = await apiFetch(`${API_BASE}/days/${dayId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(day),
    });
    if (!res.ok) throw new Error('Failed to update day');
    return normalizeDay(await res.json());
  },

  async deleteDay(dayId) {
    const res = await apiFetch(`${API_BASE}/days/${dayId}`, {
      method: 'DELETE',
    });
    if (!res.ok) throw new Error('Failed to delete day');
    return res.json();
  },

  async detectDayStopovers(dayId) {
    const res = await apiFetch(`${API_BASE}/days/${dayId}/stopover/detect`, {
      method: 'POST',
    });
    if (!res.ok) throw new Error('Failed to detect stopovers from tracks');
    return normalizeDay(await res.json());
  },

  async detectVoyageStopovers(voyageId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/stopover/detect`, {
      method: 'POST',
    });
    if (!res.ok) throw new Error('Failed to detect voyage stopovers from tracks');
    const data = await res.json();
    return (data || []).map(normalizeDay);
  },

  async getPublicDays(token) {
    const res = await apiFetch(`${API_BASE}/public/voyages/${token}/days`);
    if (!res.ok) throw new Error('Failed to load public days');
    const data = await res.json();
    return (data || []).map(normalizeDay);
  },

  async getStops(voyageId, page = 1, limit = 50) {
    return this.getDays(voyageId, page, limit);
  },

  async createStop(voyageId, stop) {
    return this.createDay(voyageId, stop);
  },

  async updateStop(stopId, stop) {
    return this.updateDay(stopId, stop);
  },

  async deleteStop(stopId) {
    return this.deleteDay(stopId);
  },

  async getPublicStops(token) {
    return this.getPublicDays(token);
  },

  async triggerVoyageGuideResearch(voyageId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/research_guide`, { method: 'POST' });
    if (res.status === 409) { const e = new Error('Guide research already in progress for this voyage'); e.conflict = true; throw e; }
    if (!res.ok) throw new Error('Failed to trigger guide research');
    return res.json();
  },

  async triggerFullResearch(voyageId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/research`, { method: 'POST' });
    if (res.status === 409) { const e = new Error('Full voyage research is already in progress'); e.conflict = true; throw e; }
    if (!res.ok) throw new Error('Failed to trigger full research');
    return res.json();
  },

  async getRecommendations(voyageId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/recommendations`);
    if (!res.ok) throw new Error('Failed to load recommendations');
    return res.json();
  },

  async generateRecommendations(voyageId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/recommendations/generate`, { method: 'POST' });
    if (!res.ok) throw new Error('Failed to generate recommendations');
    return res.json();
  },

  async getVoyageGuide(id) {
    const res = await apiFetch(`${API_BASE}/voyages/${id}/guide`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('Failed to get voyage guide');
    return res.json();
  },

  async getPilotReport(id) {
    const res = await apiFetch(`${API_BASE}/voyages/${id}/pilot_report`);
    if (res.status === 404) throw new Error('Voyage not found');
    if (!res.ok) throw new Error('Failed to get pilot report');
    return res.json();
  },

  async getPublicVoyageGuide(token) {
    const res = await apiFetch(`${API_BASE}/public/voyages/${token}/guide`);
    if (!res.ok) throw new Error('Failed to load public guide');
    return res.json();
  },

  async enableSharing(id) {
    const res = await apiFetch(`${API_BASE}/voyages/${id}/share`, { method: 'POST' });
    if (!res.ok) throw new Error('Failed to enable sharing');
    return res.json();
  },

  async postCheckin(id, latitude, longitude, location_name) {
    const res = await apiFetch(`${API_BASE}/voyages/${id}/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ latitude, longitude, location_name }),
    });
    if (!res.ok) throw new Error('Failed to post check-in');
    return true;
  },

  async disableSharing(id) {
    const res = await apiFetch(`${API_BASE}/voyages/${id}/share`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Failed to disable sharing');
    return res.json();
  },

  async uploadVoyageMap(id, imageBlob) {
    const formData = new FormData();
    formData.append('image', imageBlob);
    
    const res = await apiFetch(`${API_BASE}/voyages/${id}/guide/snapshot`, {
      method: 'POST',
      body: formData
    });
    
    if (!res.ok) throw new Error('Failed to upload map image');
    return res.json();
  },

  async logout() {
    await apiFetch('/auth/logout', { method: 'POST' });
  },

  async getDiscoveryRegions(month) {
    const res = await apiFetch(`${API_BASE}/discovery/regions?month=${month}`);
    if (!res.ok) throw new Error('Failed to load discovery regions');
    return res.json();
  },

  async triggerDiscoveryMining(month = 'all') {
    const res = await apiFetch(`${API_BASE}/discovery/mine?month=${encodeURIComponent(month)}`, { method: 'POST' });
    if (!res.ok) throw new Error('Failed to trigger discovery mining');
    return res;
  },

  async pruneDiscoveryRegions(month = 'all') {
    const res = await apiFetch(`${API_BASE}/discovery/prune?month=${encodeURIComponent(month)}`, { method: 'POST' });
    if (!res.ok) throw new Error('Failed to prune discovery regions');
    return res.json();
  },

  async deleteDiscoveryRegions(month = 'all') {
    const res = await apiFetch(`${API_BASE}/discovery/regions?month=${encodeURIComponent(month)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Failed to delete discovery regions');
    return res.json();
  },

  async deleteDiscoverySeasonality(regionID, month) {
    const res = await apiFetch(`${API_BASE}/discovery/regions/${regionID}/months/${month}`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Failed to delete discovery seasonality');
    return res;
  },

    // Admin
    async listAdminUsers(page = 1, limit = 20, view = 'active') {
        const res = await apiFetch(`/api/admin/users?page=${page}&limit=${limit}&view=${encodeURIComponent(view)}`);
        if (!res.ok) throw new Error('Failed to load users');
        return res.json();
    },

    async inviteUser(email, expiresAt = '') {
        const res = await apiFetch('/api/admin/invite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, expires_at: expiresAt })
        });
        if (!res.ok) throw new Error('Failed to invite user');
        return res.json();
    },

    // Invite a comma/newline-separated list of users with one shared expiry.
    // Returns { invited: [...], failed: [...] }.
    async bulkInviteUsers(emails, expiresAt = '') {
        const res = await apiFetch('/api/admin/invite/bulk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ emails, expires_at: expiresAt })
        });
        if (!res.ok) throw new Error('Failed to bulk invite users');
        return res.json();
    },

    async revokeInvitation(email) {
        const res = await apiFetch(`/api/admin/invite/${encodeURIComponent(email)}`, {
            method: 'DELETE'
        });
        if (!res.ok) throw new Error('Failed to revoke invitation');
        return true;
    },

    // Set (or clear, when expiresAt is '') a user's account expiration.
    async setUserExpiration(id, expiresAt = '') {
        const res = await apiFetch(`/api/admin/users/${id}/expiration`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ expires_at: expiresAt })
        });
        if (!res.ok) throw new Error('Failed to update expiration');
        return true;
    },

    streamProgress(sessionID, onProgress) {
    console.log('[progress] connecting', sessionID);
    const es = new EventSource(`${API_BASE}/progress/stream?session_id=${encodeURIComponent(sessionID)}`);
    let retryCount = 0;
    es.addEventListener('progress', (e) => {
      try {
        const evt = JSON.parse(e.data);
        console.log('[progress]', evt.stage, evt.message);
        onProgress(evt);
      } catch (_) { /* ignore parse errors */ }
    });
    es.onerror = (err) => {
      retryCount++;
      console.warn(`[progress] stream error (attempt ${retryCount})`, err);
      if (retryCount > 5 || es.readyState === EventSource.CLOSED) {
        es.close();
      }
    };
    return es;
  },

  async checkHealth() {
        try {
            const res = await fetch('/health');
            if (res.ok) return { ok: true };
            
            const text = await res.text();
            return { ok: false, status: res.status, message: text };
        } catch (e) {
            return { ok: false, status: 0, message: 'Backend Connection Lost' };
        }
    },

  async listVoyageTracks(voyageId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/track`);
    if (!res.ok) throw new Error('Failed to load voyage tracks');
    return res.json();
  },

  async uploadVoyageTrack(voyageId, fileOrFormData, kind = '', autoSplit = true) {
    let body;
    let headers = {};
    if (fileOrFormData instanceof FormData) {
      body = fileOrFormData;
    } else if (fileOrFormData instanceof File || fileOrFormData instanceof Blob) {
      body = new FormData();
      body.append('file', fileOrFormData);
      if (kind) body.append('kind', kind);
      body.append('auto_split', autoSplit ? 'true' : 'false');
    } else {
      body = fileOrFormData;
      headers['Content-Type'] = 'application/gpx+xml';
    }
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/track`, {
      method: 'POST',
      headers,
      body,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to upload track');
    }
    return res.json();
  },

  async uploadDayTrack(voyageId, dayId, fileOrFormData, kind = '') {
    let body;
    let headers = {};
    const qs = kind ? `?kind=${encodeURIComponent(kind)}` : '';
    if (fileOrFormData instanceof FormData) {
      body = fileOrFormData;
    } else if (fileOrFormData instanceof File || fileOrFormData instanceof Blob) {
      body = new FormData();
      body.append('file', fileOrFormData);
      if (kind) body.append('kind', kind);
    } else {
      body = fileOrFormData;
      headers['Content-Type'] = 'application/gpx+xml';
    }
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/days/${dayId}/track${qs}`, {
      method: 'POST',
      headers,
      body,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to upload day track');
    }
    return res.json();
  },

  async uploadStopTrack(voyageId, stopId, fileOrFormData, kind = '') {
    return this.uploadDayTrack(voyageId, stopId, fileOrFormData, kind);
  },

  async deleteVoyageTrack(voyageId, trackId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/track/${trackId}`, {
      method: 'DELETE',
    });
    if (!res.ok) throw new Error('Failed to delete track');
    return true;
  },

  async updateVoyageTrack(voyageId, trackId, { name }) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/track/${trackId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to update track');
    }
    return res.json();
  },

  async debriefVoyageTrack(voyageId, trackId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/track/${trackId}/debrief`, {
      method: 'POST',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to debrief track');
    }
    return res.json();
  },

  async debriefAllVoyageTracks(voyageId) {
    const res = await apiFetch(`${API_BASE}/voyages/${voyageId}/track/debrief`, {
      method: 'POST',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to debrief tracks');
    }
    return res.json();
  },

  async getPublicVoyageTracks(token) {
    const res = await apiFetch(`${API_BASE}/public/voyages/${token}/track`);
    if (!res.ok) throw new Error('Failed to load public voyage tracks');
    return res.json();
  }
};

