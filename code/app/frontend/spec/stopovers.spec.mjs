import { getDayStopovers, groupFacilitiesByStop } from '../js/utils.js';
import { API } from '../js/api.js';

describe('Intermediate Stopovers (Via) helpers & API', () => {
  describe('getDayStopovers', () => {
    it('returns empty array for missing or null stopovers', () => {
      expect(getDayStopovers(null)).toEqual([]);
      expect(getDayStopovers({})).toEqual([]);
      expect(getDayStopovers({ stopovers: null })).toEqual([]);
    });

    it('filters valid coordinate stopovers', () => {
      const day = {
        stopovers: [
          { name: 'Ayala Cove', latitude: 37.8705, longitude: -122.4345, source: 'track' },
          { name: 'Invalid', latitude: null, longitude: -122.4 },
        ],
      };
      const result = getDayStopovers(day);
      expect(result.length).toBe(1);
      expect(result[0].name).toBe('Ayala Cove');
    });
  });

  describe('groupFacilitiesByStop', () => {
    it('keeps legacy single-stop facilities ungrouped', () => {
      const facs = [
        { name: 'Brickyard Cove Marina', type: 'Marina' },
        { name: 'Richmond Yacht Club', type: 'Yacht Club' },
      ];
      const res = groupFacilitiesByStop(facs, 'Richmond');
      expect(res.grouped).toBe(false);
      expect(res.groups.length).toBe(1);
      expect(res.groups[0].facilities.length).toBe(2);
    });

    it('groups multi-anchor facilities with primary stop first and stopovers marked', () => {
      const facs = [
        { name: 'Ayala Cove Mooring Field', type: 'Mooring', stop_name: 'Ayala Cove' },
        { name: 'Brickyard Cove Marina', type: 'Marina', stop_name: 'Richmond' },
        { name: 'Angel Island Cafe', type: 'Cafe', stop_name: 'Ayala Cove' },
        { name: 'Unlabeled Fuel Dock', type: 'Fuel Station' },
      ];
      const res = groupFacilitiesByStop(facs, 'Richmond, CA');
      expect(res.grouped).toBe(true);
      expect(res.groups.length).toBe(2);
      expect(res.groups[0].stopName).toBe('Richmond');
      expect(res.groups[0].isStopover).toBe(false);
      expect(res.groups[0].facilities.map(f => f.name)).toEqual([
        'Brickyard Cove Marina',
        'Unlabeled Fuel Dock',
      ]);
      expect(res.groups[1].stopName).toBe('Ayala Cove');
      expect(res.groups[1].isStopover).toBe(true);
      expect(res.groups[1].facilities.map(f => f.name)).toEqual([
        'Ayala Cove Mooring Field',
        'Angel Island Cafe',
      ]);
    });
  });

  describe('API stopover endpoints & normalization', () => {
    let origFetch;

    beforeEach(() => {
      origFetch = globalThis.fetch;
    });

    afterEach(() => {
      globalThis.fetch = origFetch;
    });

    it('normalizes null stopovers on getDays to an empty array', async () => {
      globalThis.fetch = jasmine.createSpy('fetch').and.returnValue(Promise.resolve({
        ok: true,
        status: 200,
        json: async () => [{ id: 1, end_location_name: 'Richmond', stopovers: null }],
      }));
      const days = await API.getDays(10);
      expect(days[0].stopovers).toEqual([]);
    });

    it('calls POST /api/v1/days/{id}/stopover/detect and normalizes the returned day', async () => {
      globalThis.fetch = jasmine.createSpy('fetch').and.returnValue(Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          id: 501,
          end_location_name: 'Richmond',
          stopovers: [{ name: 'Ayala Cove', latitude: 37.8705, longitude: -122.4345, source: 'track' }],
        }),
      }));
      const day = await API.detectDayStopovers(501);
      expect(globalThis.fetch).toHaveBeenCalledWith(
        '/api/v1/days/501/stopover/detect',
        jasmine.objectContaining({ method: 'POST' })
      );
      expect(day.stopovers.length).toBe(1);
      expect(day.stopovers[0].name).toBe('Ayala Cove');
    });

    it('calls POST /api/v1/voyages/{id}/stopover/detect', async () => {
      globalThis.fetch = jasmine.createSpy('fetch').and.returnValue(Promise.resolve({
        ok: true,
        status: 200,
        json: async () => [{ id: 501, stopovers: [{ name: 'Ayala Cove', latitude: 37.8705, longitude: -122.4345 }] }],
      }));
      const days = await API.detectVoyageStopovers(10);
      expect(globalThis.fetch).toHaveBeenCalledWith(
        '/api/v1/voyages/10/stopover/detect',
        jasmine.objectContaining({ method: 'POST' })
      );
      expect(days.length).toBe(1);
      expect(days[0].stopovers[0].name).toBe('Ayala Cove');
    });
  });
});
