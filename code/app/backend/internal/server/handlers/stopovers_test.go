package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"app/internal/agent"
	"app/internal/gpx"
	"app/internal/model"
)

type stopoverTrackingStore struct {
	mockResearchAndLookoutStore
	updatedStopovers map[int64]model.StopoverList
	voyage           *model.Voyage
}

func (s *stopoverTrackingStore) GetDay(_ context.Context, id int64) (*model.VoyageDay, error) {
	for i := range s.days {
		if s.days[i].ID == id {
			d := s.days[i]
			return &d, nil
		}
	}
	return nil, fmt.Errorf("day %d not found", id)
}

func (s *stopoverTrackingStore) GetVoyage(_ context.Context, _ int64) (*model.Voyage, error) {
	if s.voyage != nil {
		return s.voyage, nil
	}
	return &model.Voyage{ID: 10, PersonID: 1}, nil
}

func (s *stopoverTrackingStore) UpdateDayStopovers(_ context.Context, dayID int64, stopovers model.StopoverList) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.updatedStopovers == nil {
		s.updatedStopovers = make(map[int64]model.StopoverList)
	}
	s.updatedStopovers[dayID] = stopovers
	return nil
}

func makePlannedGeoTrack(id, name string, coords [][]float64) model.VoyageTrack {
	pts := make([]gpx.Point, len(coords))
	for i, c := range coords {
		pts[i] = gpx.Point{Lat: c[0], Lng: c[1]}
	}
	dist := 0.0
	for i := 0; i < len(pts)-1; i++ {
		dist += gpx.CalculateHaversineNM(pts[i].Lat, pts[i].Lng, pts[i+1].Lat, pts[i+1].Lng)
	}
	geo := gpx.BuildGeoJSON(name, "planned", pts, dist, nil, nil, 0, 0)
	return model.VoyageTrack{
		ID:         id,
		VoyageID:   10,
		Kind:       "planned",
		Name:       name,
		DistanceNM: &dist,
		GeoJSON:    model.RawJSON(geo),
	}
}

func TestMatchTracksForDay_ChainedLegsAndSequentialFormatting(t *testing.T) {
	richmondDay := &model.VoyageDay{
		ID:                301,
		VoyageID:          10,
		DayType:           model.DayTypeDayTrip,
		StartLocationName: "Richmond",
		StartLatitude:     37.9070,
		StartLongitude:    -122.3820,
		EndLocationName:   "Richmond",
		EndLatitude:       37.9070,
		EndLongitude:      -122.3820,
	}
	legOut := makePlannedGeoTrack("leg-out", "Richmond to Ayala Cove", [][]float64{
		{37.9070, -122.3820},
		{37.8850, -122.4100},
		{37.8722, -122.4355},
	})
	legBack := makePlannedGeoTrack("leg-back", "Ayala Cove to Richmond", [][]float64{
		{37.8724, -122.4357},
		{37.8520, -122.4480},
		{37.8480, -122.4100},
		{37.9070, -122.3820},
	})

	matched := matchTracksForDay(richmondDay, []model.VoyageTrack{legBack, legOut}, 1, 1, true)
	if len(matched) != 2 {
		t.Fatalf("expected 2 chained tracks matched, got %d", len(matched))
	}
	if matched[0].ID != "leg-out" || matched[1].ID != "leg-back" {
		t.Errorf("unexpected chain order: [%s, %s]", matched[0].ID, matched[1].ID)
	}
	formatted, totalDist := formatPlannedRoutesForDay(matched, richmondDay, 0)
	if !strings.Contains(formatted, "Sequential Planned Legs") {
		t.Errorf("expected sequential legs header, got: %s", formatted)
	}
	if strings.Contains(formatted, "Candidate Planned Route") {
		t.Errorf("chained legs must not be treated as competing candidate routes: %s", formatted)
	}
	wantDist := *legOut.DistanceNM + *legBack.DistanceNM
	if totalDist < wantDist-0.1 || totalDist > wantDist+0.1 {
		t.Errorf("totalDist = %.2f, want ~%.2f", totalDist, wantDist)
	}
}

func TestMergeTrackStopovers(t *testing.T) {
	tests := []struct {
		name         string
		existing     model.StopoverList
		detected     []model.Stopover
		replaceTrack bool
		wantCount    int
		wantNames    []string
	}{
		{
			name:     "adds detected track stopover when existing is nil",
			existing: nil,
			detected: []model.Stopover{
				{Name: "Ayala Cove", Latitude: 37.8705, Longitude: -122.4345, Source: "track"},
			},
			replaceTrack: false,
			wantCount:    1,
			wantNames:    []string{"Ayala Cove"},
		},
		{
			name: "preserves manual stopover when replacing track stopovers",
			existing: model.StopoverList{
				{Name: "Sausalito Lunch", Latitude: 37.8590, Longitude: -122.4780, Source: "manual"},
				{Name: "Old Track Point", Latitude: 37.8400, Longitude: -122.4200, Source: "track"},
			},
			detected: []model.Stopover{
				{Name: "Ayala Cove", Latitude: 37.8705, Longitude: -122.4345, Source: "track"},
			},
			replaceTrack: true,
			wantCount:    2,
			wantNames:    []string{"Sausalito Lunch", "Ayala Cove"},
		},
		{
			name: "deduplicates nearby stopovers within 0.35 NM",
			existing: model.StopoverList{
				{Name: "Ayala Cove Mooring", Latitude: 37.8705, Longitude: -122.4345, Source: "manual"},
			},
			detected: []model.Stopover{
				{Name: "Ayala Cove", Latitude: 37.8710, Longitude: -122.4348, Source: "track"},
			},
			replaceTrack: true,
			wantCount:    1,
			wantNames:    []string{"Ayala Cove Mooring"},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, _ := mergeTrackStopovers(tc.existing, tc.detected, tc.replaceTrack)
			if len(got) != tc.wantCount {
				t.Fatalf("got %d stopovers (%+v), want %d", len(got), got, tc.wantCount)
			}
			for i, wantName := range tc.wantNames {
				if got[i].Name != wantName {
					t.Errorf("got[%d].Name = %q, want %q", i, got[i].Name, wantName)
				}
			}
		})
	}
}

func TestPerformDayResearch_AutoDetectsTrackStopoverAndMultiAnchorState(t *testing.T) {
	origGeo := reverseGeocodeStopoverFn
	defer func() { reverseGeocodeStopoverFn = origGeo }()
	reverseGeocodeStopoverFn = func(_ context.Context, _, _ float64) (string, string, error) {
		return "Ayala Cove", "Ayala Cove, Angel Island State Park, CA", nil
	}

	loopTrack := makePlannedGeoTrack("trk-loop", "Birthday Sail Plan", [][]float64{
		{37.9070, -122.3820},
		{37.8880, -122.4150},
		{37.8760, -122.4360},
		{37.8705, -122.4345}, // Ayala Cove cusp
		{37.8765, -122.4375},
		{37.8620, -122.4520},
		{37.8490, -122.4320},
		{37.8550, -122.4050},
		{37.9070, -122.3820},
	})

	t.Run("uninitialized stopovers auto-detects Ayala Cove and includes both anchors in session state, prompt, and facilities", func(t *testing.T) {
		day := &model.VoyageDay{
			ID:                401,
			VoyageID:          10,
			DayType:           model.DayTypeDayTrip,
			StartLocationName: "Richmond",
			StartLatitude:     37.9070,
			StartLongitude:    -122.3820,
			EndLocationName:   "Richmond",
			EndLatitude:       37.9070,
			EndLongitude:      -122.3820,
			SearchRadius:      5,
			SearchRadiusUnit:  "nm",
			TargetDate:        time.Date(2026, 12, 19, 0, 0, 0, 0, time.UTC),
			Stopovers:         nil, // uninitialized
		}
		var capturedSessionState map[string]any
		var capturedHarbourPrompt string
		handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if strings.Contains(r.URL.Path, "sessions") {
				if strings.Contains(r.URL.Path, "harbourmaster") && r.Body != nil {
					var body map[string]any
					_ = json.NewDecoder(r.Body).Decode(&body)
					if st, ok := body["state"].(map[string]any); ok {
						capturedSessionState = st
					} else {
						capturedSessionState = body
					}
				}
				w.Write([]byte(`{"name":"session"}`))
				return
			}
			if r.URL.Path == "/api/run" {
				var req struct {
					AppName    string `json:"appName"`
					NewMessage struct {
						Parts []struct {
							Text string `json:"text"`
						} `json:"parts"`
					} `json:"newMessage"`
				}
				_ = json.NewDecoder(r.Body).Decode(&req)
				if req.AppName == "harbourmaster" && len(req.NewMessage.Parts) > 0 {
					capturedHarbourPrompt = req.NewMessage.Parts[0].Text
					harbourResp := `{"weather_summary":{"summary":"Clear"},"sun_phase":{"sunrise":"07:20 AM","sunset":"04:55 PM"},"tides":{"station_name":"Richmond","events":[]},"facilities":[{"name":"Brickyard Cove Marina","type":"Marina","stop_name":"Richmond","latitude":37.9071,"longitude":-122.3821},{"name":"Richmond Yacht Club","type":"Yacht Club","stop_name":"Richmond","latitude":37.9080,"longitude":-122.3830},{"name":"Point Richmond Market","type":"Store","latitude":37.9082,"longitude":-122.3835},{"name":"R4","type":"Restaurant","latitude":37.9084,"longitude":-122.3836},{"name":"R5","type":"Cafe","latitude":37.9086,"longitude":-122.3837},{"name":"R6","type":"Bar","latitude":37.9088,"longitude":-122.3838},{"name":"R7","type":"Store","latitude":37.9090,"longitude":-122.3839},{"name":"R8","type":"Pharmacy","latitude":37.9092,"longitude":-122.3840},{"name":"Ayala Cove Moorings","type":"Mooring","stop_name":"Ayala Cove","latitude":37.8706,"longitude":-122.4344}],"pilot_notes":{"overview":"Richmond to Ayala Cove"}}`
					event := fmt.Sprintf(`[{"content":{"parts":[{"text":%q}],"role":"model"}}]`, harbourResp)
					w.Write([]byte(event))
					return
				}
				w.Write([]byte(`[{"content":{"parts":[{"text":"[]"}],"role":"model"}}]`))
			}
		})
		store := &stopoverTrackingStore{
			mockResearchAndLookoutStore: mockResearchAndLookoutStore{
				days:         []model.VoyageDay{*day},
				voyageTracks: []model.VoyageTrack{loopTrack},
				savedAlerts:  make(map[int64]model.RawJSON),
			},
		}
		client := &http.Client{
			Timeout: 5 * time.Second,
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, r)
				return rec.Result(), nil
			}),
		}
		h := &Handler{
			DB:          store,
			AgentURL:    "http://agent.local",
			AgentClient: client,
			Agent:       &agent.AgentRunner{Client: client, Resolver: &agent.StaticResolver{BaseURL: "http://agent.local"}},
			ResearchSem: make(chan struct{}, 10),
		}
		h.performDayResearchLogic(day, "")

		// 1. Stopover persisted to DB
		savedStopovers := store.updatedStopovers[day.ID]
		if len(savedStopovers) != 1 || savedStopovers[0].Name != "Ayala Cove" {
			t.Fatalf("expected persisted stopover Ayala Cove, got %+v", savedStopovers)
		}
		// 2. Session state carries multi-anchor stop_anchors
		rawAnchors, ok := capturedSessionState["stop_anchors"].([]any)
		if !ok || len(rawAnchors) != 2 {
			t.Fatalf("expected 2 stop_anchors in session state, got %+v", capturedSessionState)
		}
		// 3. Harbourmaster prompt includes Ayala Cove stopover research instructions
		if !strings.Contains(capturedHarbourPrompt, "Intermediate Stopovers planned during this day") || !strings.Contains(capturedHarbourPrompt, "Ayala Cove") {
			t.Errorf("expected harbourmaster prompt to instruct researching Ayala Cove stopover, got: %s", capturedHarbourPrompt)
		}
		// 4. Saved briefing preserves Ayala Cove facility despite 8 Richmond facilities within 1 NM
		if len(store.briefings) != 1 {
			t.Fatalf("expected 1 briefing saved, got %d", len(store.briefings))
		}
		var savedFacs []Facility
		if err := json.Unmarshal(store.briefings[0].Facilities, &savedFacs); err != nil {
			t.Fatalf("unmarshal saved facilities: %v", err)
		}
		foundAyala := false
		for _, f := range savedFacs {
			if f.Name == "Ayala Cove Moorings" && f.StopName == "Ayala Cove" {
				foundAyala = true
			}
		}
		if !foundAyala {
			t.Errorf("expected Ayala Cove Moorings tagged with stop_name 'Ayala Cove' in saved briefing, got %+v", savedFacs)
		}
	})

	t.Run("explicit empty stopovers is respected without resurrecting deleted stopover", func(t *testing.T) {
		day := &model.VoyageDay{
			ID:                402,
			VoyageID:          10,
			DayType:           model.DayTypeDayTrip,
			StartLocationName: "Richmond",
			StartLatitude:     37.9070,
			StartLongitude:    -122.3820,
			EndLocationName:   "Richmond",
			EndLatitude:       37.9070,
			EndLongitude:      -122.3820,
			SearchRadius:      5,
			SearchRadiusUnit:  "nm",
			TargetDate:        time.Date(2026, 12, 19, 0, 0, 0, 0, time.UTC),
			Stopovers:         model.StopoverList{}, // explicitly cleared by user
		}
		store := &stopoverTrackingStore{
			mockResearchAndLookoutStore: mockResearchAndLookoutStore{
				days:         []model.VoyageDay{*day},
				voyageTracks: []model.VoyageTrack{loopTrack},
				savedAlerts:  make(map[int64]model.RawJSON),
			},
		}
		handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if strings.Contains(r.URL.Path, "sessions") {
				w.Write([]byte(`{"name":"session"}`))
				return
			}
			w.Write([]byte(`[{"content":{"parts":[{"text":"{}"}],"role":"model"}}]`))
		})
		client := &http.Client{
			Timeout: 5 * time.Second,
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, r)
				return rec.Result(), nil
			}),
		}
		h := &Handler{
			DB:          store,
			AgentURL:    "http://agent.local",
			AgentClient: client,
			Agent:       &agent.AgentRunner{Client: client, Resolver: &agent.StaticResolver{BaseURL: "http://agent.local"}},
			ResearchSem: make(chan struct{}, 10),
		}
		h.performDayResearchLogic(day, "")
		if len(store.updatedStopovers) != 0 {
			t.Errorf("expected explicit empty stopovers not to be overwritten, got %+v", store.updatedStopovers)
		}
		if len(day.Stopovers) != 0 {
			t.Errorf("expected day.Stopovers to stay empty, got %+v", day.Stopovers)
		}
	})
}

func TestDetectDayStopoversHandler(t *testing.T) {
	origGeo := reverseGeocodeStopoverFn
	defer func() { reverseGeocodeStopoverFn = origGeo }()
	reverseGeocodeStopoverFn = func(_ context.Context, _, _ float64) (string, string, error) {
		return "Ayala Cove", "Ayala Cove, CA", nil
	}

	day := model.VoyageDay{
		ID:                501,
		VoyageID:          10,
		DayType:           model.DayTypeDayTrip,
		StartLocationName: "Richmond",
		StartLatitude:     37.9070,
		StartLongitude:    -122.3820,
		EndLocationName:   "Richmond",
		EndLatitude:       37.9070,
		EndLongitude:      -122.3820,
		Stopovers: model.StopoverList{
			{Name: "Manual Spot", Latitude: 37.8590, Longitude: -122.4780, Source: "manual"},
		},
	}
	legOut := makePlannedGeoTrack("leg-1", "Richmond to Ayala Cove", [][]float64{
		{37.9070, -122.3820},
		{37.8722, -122.4355},
	})
	legBack := makePlannedGeoTrack("leg-2", "Ayala Cove to Richmond", [][]float64{
		{37.8724, -122.4357},
		{37.9070, -122.3820},
	})
	store := &stopoverTrackingStore{
		mockResearchAndLookoutStore: mockResearchAndLookoutStore{
			days:         []model.VoyageDay{day},
			voyageTracks: []model.VoyageTrack{legOut, legBack},
		},
		voyage: &model.Voyage{ID: 10, PersonID: 1},
	}
	h := &Handler{DB: store, ResearchSem: make(chan struct{}, 2)}

	req := httptest.NewRequest(http.MethodPost, "/api/v1/days/501/stopover/detect", nil)
	req.SetPathValue("id", "501")
	req = req.WithContext(AddPersonToContext(req.Context(), &model.Person{ID: 1}))
	w := httptest.NewRecorder()
	h.DetectDayStopovers(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("DetectDayStopovers status = %d, want 200; body = %s", w.Code, w.Body.String())
	}
	var updated model.VoyageDay
	if err := json.Unmarshal(w.Body.Bytes(), &updated); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(updated.Stopovers) != 2 {
		t.Fatalf("expected 2 stopovers (manual + Ayala Cove), got %+v", updated.Stopovers)
	}
	if updated.Stopovers[0].Name != "Manual Spot" || updated.Stopovers[1].Name != "Ayala Cove" {
		t.Errorf("unexpected stopovers: %+v", updated.Stopovers)
	}
}

func TestPerformDayResearch_PreservesPrimaryAnchorFacilitiesWhenDropped(t *testing.T) {
	makeDay := func() *model.VoyageDay {
		return &model.VoyageDay{
			ID:                601,
			VoyageID:          10,
			DayType:           model.DayTypeDayTrip,
			StartLocationName: "Richmond",
			StartLatitude:     37.9070,
			StartLongitude:    -122.3820,
			EndLocationName:   "Richmond",
			EndLatitude:       37.9070,
			EndLongitude:      -122.3820,
			SearchRadius:      5,
			SearchRadiusUnit:  "nm",
			TargetDate:        time.Date(2026, 12, 19, 0, 0, 0, 0, time.UTC),
			Stopovers: model.StopoverList{
				{Name: "Ayala Cove", Latitude: 37.8705, Longitude: -122.4345, Source: "track"},
			},
		}
	}

	tests := []struct {
		name               string
		priorBriefing      *model.Briefing
		harbourEvents      string
		standaloneStatus   int
		standaloneResp     string
		wantStandaloneCall bool
		wantRichmondNames  []string
		wantAyalaNames     []string
	}{
		{
			name: "captures facility_discovery FunctionResponse when harbourmaster omits primary stop from final JSON",
			harbourEvents: `[
				{
					"content": {
						"role": "user",
						"parts": [{
							"functionResponse": {
								"name": "facility_discovery",
								"response": {
									"result": "{\"facilities\":[{\"name\":\"Brickyard Cove Marina\",\"type\":\"Marina\",\"latitude\":37.9071,\"longitude\":-122.3821,\"website\":\"https://brickyardcove.example\",\"description\":\"Sheltered marina\"},{\"name\":\"Point Richmond Cafe\",\"type\":\"Cafe\",\"latitude\":37.9260,\"longitude\":-122.3845}]}"
								}
							}
						}]
					}
				},
				{
					"content": {
						"role": "user",
						"parts": [{
							"functionResponse": {
								"name": "facility_discovery",
								"response": {
									"result": "{\"facilities\":[{\"name\":\"Ayala Cove Mooring Field\",\"type\":\"Mooring\",\"latitude\":37.8706,\"longitude\":-122.4344}]}"
								}
							}
						}]
					}
				},
				{
					"content": {
						"role": "model",
						"parts": [{
							"text": "{\"weather_summary\":{\"summary\":\"Clear\"},\"sun_phase\":{\"sunrise\":\"07:20 AM\",\"sunset\":\"04:55 PM\"},\"tides\":{\"station_name\":\"Richmond\",\"events\":[]},\"facilities\":[{\"name\":\"Ayala Cove Mooring Field\",\"type\":\"Mooring\",\"stop_name\":\"Ayala Cove\",\"latitude\":37.8706,\"longitude\":-122.4344}],\"pilot_notes\":{\"overview\":\"Richmond to Ayala Cove\"}}"
						}]
					}
				}
			]`,
			standaloneStatus:   http.StatusOK,
			wantStandaloneCall: false,
			wantRichmondNames:  []string{"Brickyard Cove Marina", "Point Richmond Cafe"},
			wantAyalaNames:     []string{"Ayala Cove Mooring Field"},
		},
		{
			name: "cumulatively merges sequential verified_places StateDelta events without overwriting earlier anchor",
			harbourEvents: `[
				{
					"content": {"role": "model", "parts": [{"functionCall": {"name": "facility_discovery"}}]},
					"actions": {
						"stateDelta": {
							"verified_places": [{"name":"Brickyard Cove Marina","type":"Marina","latitude":37.9071,"longitude":-122.3821,"website_uri":"https://brickyardcove.example"}]
						}
					}
				},
				{
					"content": {"role": "model", "parts": [{"functionCall": {"name": "facility_discovery"}}]},
					"actions": {
						"stateDelta": {
							"verified_places": [{"name":"Ayala Cove Mooring Field","type":"Mooring","latitude":37.8706,"longitude":-122.4344}]
						}
					}
				},
				{
					"content": {
						"role": "model",
						"parts": [{
							"text": "{\"weather_summary\":{\"summary\":\"Clear\"},\"sun_phase\":{\"sunrise\":\"07:20 AM\",\"sunset\":\"04:55 PM\"},\"tides\":{\"station_name\":\"Richmond\",\"events\":[]},\"facilities\":[{\"name\":\"Ayala Cove Mooring Field\",\"type\":\"Mooring\",\"stop_name\":\"Ayala Cove\",\"latitude\":37.8706,\"longitude\":-122.4344}],\"pilot_notes\":{\"overview\":\"Richmond to Ayala Cove\"}}"
						}]
					}
				}
			]`,
			standaloneStatus:   http.StatusOK,
			wantStandaloneCall: false,
			wantRichmondNames:  []string{"Brickyard Cove Marina"},
			wantAyalaNames:     []string{"Ayala Cove Mooring Field"},
		},
		{
			name: "recovers missing primary stop via standalone facility_discovery when harbourmaster only researches stopover",
			harbourEvents: `[
				{
					"content": {
						"role": "model",
						"parts": [{
							"text": "{\"weather_summary\":{\"summary\":\"Clear\"},\"sun_phase\":{\"sunrise\":\"07:20 AM\",\"sunset\":\"04:55 PM\"},\"tides\":{\"station_name\":\"Richmond\",\"events\":[]},\"facilities\":[{\"name\":\"Ayala Cove Mooring Field\",\"type\":\"Mooring\",\"stop_name\":\"Ayala Cove\",\"latitude\":37.8706,\"longitude\":-122.4344}],\"pilot_notes\":{\"overview\":\"Ayala Cove day sail\"}}"
						}]
					}
				}
			]`,
			standaloneStatus:   http.StatusOK,
			standaloneResp:     `{"facilities":[{"name":"Brickyard Cove Marina","type":"Marina","latitude":37.9071,"longitude":-122.3821},{"name":"East Brother Beer Co","type":"Bar","latitude":37.9165,"longitude":-122.3802}]}`,
			wantStandaloneCall: true,
			wantRichmondNames:  []string{"Brickyard Cove Marina", "East Brother Beer Co"},
			wantAyalaNames:     []string{"Ayala Cove Mooring Field"},
		},
		{
			name: "preserves prior briefing Richmond amenities when harbourmaster skips Richmond and standalone facility_discovery is unavailable",
			priorBriefing: &model.Briefing{
				ID:    99,
				DayID: 601,
				Facilities: model.RawJSON([]byte(`[
					{"name":"Brickyard Cove Marina","type":"Marina","latitude":37.9071,"longitude":-122.3821},
					{"name":"Point Richmond Market","type":"Store","latitude":37.9258,"longitude":-122.3850}
				]`)),
			},
			harbourEvents: `[
				{
					"content": {
						"role": "model",
						"parts": [{
							"text": "{\"weather_summary\":{\"summary\":\"Clear\"},\"sun_phase\":{\"sunrise\":\"07:20 AM\",\"sunset\":\"04:55 PM\"},\"tides\":{\"station_name\":\"Richmond\",\"events\":[]},\"facilities\":[{\"name\":\"Ayala Cove Mooring Field\",\"type\":\"Mooring\",\"stop_name\":\"Ayala Cove\",\"latitude\":37.8706,\"longitude\":-122.4344}],\"pilot_notes\":{\"overview\":\"Ayala Cove day sail\"}}"
						}]
					}
				}
			]`,
			standaloneStatus:   http.StatusNotFound,
			wantStandaloneCall: true,
			wantRichmondNames:  []string{"Brickyard Cove Marina", "Point Richmond Market"},
			wantAyalaNames:     []string{"Ayala Cove Mooring Field"},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			day := makeDay()
			standaloneCalled := false
			var standaloneSessionState map[string]any
			var capturedPrompt string

			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if strings.Contains(r.URL.Path, "sessions") {
					if strings.Contains(r.URL.Path, "facility_discovery") {
						standaloneCalled = true
						if r.Body != nil {
							var body map[string]any
							_ = json.NewDecoder(r.Body).Decode(&body)
							if st, ok := body["state"].(map[string]any); ok {
								standaloneSessionState = st
							}
						}
						if tc.standaloneStatus != http.StatusOK {
							w.WriteHeader(tc.standaloneStatus)
							w.Write([]byte(`{"error":"agent not found"}`))
							return
						}
					}
					w.Write([]byte(`{"name":"session"}`))
					return
				}
				if r.URL.Path == "/api/run" {
					var req struct {
						AppName    string `json:"appName"`
						NewMessage struct {
							Parts []struct {
								Text string `json:"text"`
							} `json:"parts"`
						} `json:"newMessage"`
					}
					_ = json.NewDecoder(r.Body).Decode(&req)
					switch req.AppName {
					case "harbourmaster":
						if len(req.NewMessage.Parts) > 0 {
							capturedPrompt = req.NewMessage.Parts[0].Text
						}
						w.Write([]byte(tc.harbourEvents))
					case "facility_discovery":
						standaloneCalled = true
						if tc.standaloneStatus != http.StatusOK {
							w.WriteHeader(tc.standaloneStatus)
							return
						}
						event := fmt.Sprintf(`[{"content":{"parts":[{"text":%q}],"role":"model"}}]`, tc.standaloneResp)
						w.Write([]byte(event))
					default:
						w.Write([]byte(`[{"content":{"parts":[{"text":"[]"}],"role":"model"}}]`))
					}
				}
			})

			store := &stopoverTrackingStore{
				mockResearchAndLookoutStore: mockResearchAndLookoutStore{
					days:        []model.VoyageDay{*day},
					firstBrief:  tc.priorBriefing,
					savedAlerts: make(map[int64]model.RawJSON),
				},
			}
			client := &http.Client{
				Timeout: 5 * time.Second,
				Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					rec := httptest.NewRecorder()
					handler.ServeHTTP(rec, r)
					return rec.Result(), nil
				}),
			}
			h := &Handler{
				DB:          store,
				AgentURL:    "http://agent.local",
				AgentClient: client,
				Agent:       &agent.AgentRunner{Client: client, Resolver: &agent.StaticResolver{BaseURL: "http://agent.local"}},
				ResearchSem: make(chan struct{}, 10),
			}

			h.performDayResearchLogic(day, "")

			if !strings.Contains(capturedPrompt, "Required Facility Discovery Anchors") || !strings.Contains(capturedPrompt, "Primary Harbor: Richmond") {
				t.Errorf("expected balanced multi-anchor prompt naming Primary Harbor: Richmond, got: %s", capturedPrompt)
			}
			if standaloneCalled != tc.wantStandaloneCall {
				t.Errorf("standalone facility_discovery called = %v, want %v", standaloneCalled, tc.wantStandaloneCall)
			}
			if tc.wantStandaloneCall && tc.standaloneStatus == http.StatusOK {
				if lat, _ := standaloneSessionState["stop_latitude"].(float64); lat != 37.9070 {
					t.Errorf("standalone facility_discovery stop_latitude = %v, want 37.9070", standaloneSessionState["stop_latitude"])
				}
			}
			if len(store.briefings) != 1 {
				t.Fatalf("expected 1 saved briefing, got %d", len(store.briefings))
			}
			var savedFacs []Facility
			if err := json.Unmarshal(store.briefings[0].Facilities, &savedFacs); err != nil {
				t.Fatalf("unmarshal saved facilities: %v", err)
			}
			byStop := make(map[string]map[string]bool)
			for _, f := range savedFacs {
				if byStop[f.StopName] == nil {
					byStop[f.StopName] = make(map[string]bool)
				}
				byStop[f.StopName][f.Name] = true
			}
			for _, want := range tc.wantRichmondNames {
				if !byStop["Richmond"][want] {
					t.Errorf("missing Richmond facility %q; saved facilities = %+v", want, savedFacs)
				}
			}
			for _, want := range tc.wantAyalaNames {
				if !byStop["Ayala Cove"][want] {
					t.Errorf("missing Ayala Cove facility %q; saved facilities = %+v", want, savedFacs)
				}
			}
		})
	}
}

func TestNearbyFacilitiesForAnchors_ZeroRadiusDefaultsSafely(t *testing.T) {
	anchors := []model.ResearchAnchor{
		{Name: "Richmond", Latitude: 37.9070, Longitude: -122.3820, Role: "destination"},
		{Name: "Ayala Cove", Latitude: 37.8705, Longitude: -122.4345, Role: "stopover"},
	}
	facs := []Facility{
		{Name: "Brickyard Cove Marina", Type: "Marina", Latitude: 37.9071, Longitude: -122.3821},
		{Name: "Ayala Cove Mooring Field", Type: "Mooring", Latitude: 37.8706, Longitude: -122.4344},
	}
	kept := nearbyFacilitiesForAnchors(facs, anchors, 0)
	if len(kept) != 2 {
		t.Fatalf("got %d facilities with zero radius, want 2: %+v", len(kept), kept)
	}
}
