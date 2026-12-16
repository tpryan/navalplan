package gpx

import (
	"testing"
	"time"

	"app/internal/model"
)

func strPtr(s string) *string {
	return &s
}

func makeTrackFromPoints(id, name string, pts []Point, rawGPX string) model.VoyageTrack {
	geo := BuildGeoJSON(name, "planned", pts, 0, nil, nil, 0, 0)
	tr := model.VoyageTrack{
		ID:      id,
		Kind:    "planned",
		Name:    name,
		GeoJSON: model.RawJSON(geo),
	}
	if rawGPX != "" {
		tr.RawGPX = strPtr(rawGPX)
	}
	return tr
}

func TestIsMeaningfulWaypointName(t *testing.T) {
	tests := []struct {
		name  string
		input string
		want  bool
	}{
		{"real cove name", "Ayala Cove", true},
		{"harbor with punctuation", "Sam's Anchor Cafe", true},
		{"generic WP", "WP01", false},
		{"generic waypoint", "Waypoint 4", false},
		{"generic route point", "Route point 12", false},
		{"pure digits", "004", false},
		{"green channel buoy", "G 1", false},
		{"red channel buoy", "R 14", false},
		{"start label", "Start", false},
		{"too short", "A1", false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := IsMeaningfulWaypointName(tc.input); got != tc.want {
				t.Errorf("IsMeaningfulWaypointName(%q) = %v, want %v", tc.input, got, tc.want)
			}
		})
	}
}

func TestDetectTrackStopovers(t *testing.T) {
	// Realistic San Francisco Bay coordinates: Brickyard Cove (Richmond) and Ayala Cove (Angel Island).
	richmondDay := &model.VoyageDay{
		ID:                1,
		DayType:           model.DayTypeDayTrip,
		StartLocationName: "Richmond",
		StartLatitude:     37.9070,
		StartLongitude:    -122.3820,
		EndLocationName:   "Richmond",
		EndLatitude:       37.9070,
		EndLongitude:      -122.3820,
	}
	t0 := time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)
	t1 := t0.Add(20 * time.Minute)
	t2 := t0.Add(55 * time.Minute)
	t3 := t0.Add(90 * time.Minute)

	tests := []struct {
		name       string
		tracks     []model.VoyageTrack
		day        *model.VoyageDay
		wantCount  int
		wantName   string
		wantReason string
		wantNear   [2]float64
	}{
		{
			name: "two chained planned tracks meeting at Ayala Cove",
			tracks: []model.VoyageTrack{
				makeTrackFromPoints("t1", "Richmond to Ayala Cove", []Point{
					{Lat: 37.9070, Lng: -122.3820},
					{Lat: 37.8850, Lng: -122.4100},
					{Lat: 37.8722, Lng: -122.4355},
				}, ""),
				makeTrackFromPoints("t2", "Ayala Cove to Richmond", []Point{
					{Lat: 37.8725, Lng: -122.4358},
					{Lat: 37.8520, Lng: -122.4480},
					{Lat: 37.8480, Lng: -122.4100},
					{Lat: 37.9070, Lng: -122.3820},
				}, ""),
			},
			day:        richmondDay,
			wantCount:  1,
			wantName:   "Ayala Cove",
			wantReason: "leg_junction",
			wantNear:   [2]float64{37.8722, -122.4355},
		},
		{
			name: "single unnamed loop track entering Ayala Cove and backing out around Angel Island",
			tracks: []model.VoyageTrack{
				makeTrackFromPoints("t-loop", "Birthday Sail Plan", []Point{
					{Lat: 37.9070, Lng: -122.3820}, // Richmond
					{Lat: 37.8880, Lng: -122.4150}, // Raccoon Strait approach
					{Lat: 37.8760, Lng: -122.4360}, // Mouth of Ayala Cove
					{Lat: 37.8705, Lng: -122.4345}, // Inside Ayala Cove (cusp/reversal)
					{Lat: 37.8765, Lng: -122.4375}, // Exit Ayala Cove back to Raccoon Strait
					{Lat: 37.8620, Lng: -122.4520}, // West of Angel Island (~80 deg sweep)
					{Lat: 37.8490, Lng: -122.4320}, // South of Angel Island (~80 deg sweep)
					{Lat: 37.8550, Lng: -122.4050}, // East of Angel Island (~80 deg sweep)
					{Lat: 37.9070, Lng: -122.3820}, // Back to Richmond
				}, ""),
			},
			day:        richmondDay,
			wantCount:  1,
			wantReason: "turnaround",
			wantNear:   [2]float64{37.8705, -122.4345},
		},
		{
			name: "single route with named GPX waypoint in raw_gpx and generic waypoints ignored",
			tracks: []model.VoyageTrack{
				makeTrackFromPoints("t-gpx", "Bay Loop", []Point{
					{Lat: 37.9070, Lng: -122.3820},
					{Lat: 37.8720, Lng: -122.4350},
					{Lat: 37.8520, Lng: -122.4150},
					{Lat: 37.9070, Lng: -122.3820},
				}, `<gpx version="1.1">
					<wpt lat="37.8722" lon="-122.4355"><name>Ayala Cove</name></wpt>
					<wpt lat="37.7000" lon="-122.6000"><name>Far Away Mark</name></wpt>
					<rte><name>Bay Loop</name>
						<rtept lat="37.9070" lon="-122.3820"><name>Start</name></rtept>
						<rtept lat="37.8720" lon="-122.4350"><name>WP01</name></rtept>
						<rtept lat="37.8520" lon="-122.4150"><name>G 3</name></rtept>
						<rtept lat="37.9070" lon="-122.3820"><name>End</name></rtept>
					</rte>
				</gpx>`),
			},
			day:        richmondDay,
			wantCount:  1,
			wantName:   "Ayala Cove",
			wantReason: "named_waypoint",
			wantNear:   [2]float64{37.8722, -122.4355},
		},
		{
			name: "timestamped dwell pause at anchorage",
			tracks: []model.VoyageTrack{
				makeTrackFromPoints("t-dwell", "Recorded Sail", []Point{
					{Lat: 37.9070, Lng: -122.3820, Time: &t0},
					{Lat: 37.8722, Lng: -122.4355, Time: &t1},
					{Lat: 37.8724, Lng: -122.4353, Time: &t2},
					{Lat: 37.9070, Lng: -122.3820, Time: &t3},
				}, ""),
			},
			day:        richmondDay,
			wantCount:  1,
			wantReason: "dwell",
			wantNear:   [2]float64{37.8723, -122.4354},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := DetectTrackStopovers(tc.tracks, tc.day)
			if len(got) != tc.wantCount {
				t.Fatalf("DetectTrackStopovers() returned %d stopovers (%+v), want %d", len(got), got, tc.wantCount)
			}
			if tc.wantCount == 0 {
				return
			}
			if tc.wantName != "" && got[0].Name != tc.wantName {
				t.Errorf("got Name = %q, want %q", got[0].Name, tc.wantName)
			}
			if tc.wantReason != "" && got[0].Reason != tc.wantReason {
				t.Errorf("got Reason = %q, want %q", got[0].Reason, tc.wantReason)
			}
			dist := CalculateHaversineNM(got[0].Latitude, got[0].Longitude, tc.wantNear[0], tc.wantNear[1])
			if dist > 0.25 {
				t.Errorf("stopover (%.4f, %.4f) is %.2f NM from expected (%.4f, %.4f)", got[0].Latitude, got[0].Longitude, dist, tc.wantNear[0], tc.wantNear[1])
			}
		})
	}
}

func TestIsSequentialTrackChain(t *testing.T) {
	richmondDay := &model.VoyageDay{
		StartLatitude:  37.9070,
		StartLongitude: -122.3820,
		EndLatitude:    37.9070,
		EndLongitude:   -122.3820,
	}
	leg1 := makeTrackFromPoints("l1", "Richmond to Ayala Cove", []Point{
		{Lat: 37.9070, Lng: -122.3820},
		{Lat: 37.8722, Lng: -122.4355},
	}, "")
	leg2 := makeTrackFromPoints("l2", "Ayala Cove to Richmond", []Point{
		{Lat: 37.8724, Lng: -122.4356},
		{Lat: 37.9070, Lng: -122.3820},
	}, "")
	altA := makeTrackFromPoints("a1", "Plan A", []Point{
		{Lat: 37.9070, Lng: -122.3820},
		{Lat: 37.8600, Lng: -122.4500},
		{Lat: 37.9070, Lng: -122.3820},
	}, "")
	altB := makeTrackFromPoints("a2", "Plan B", []Point{
		{Lat: 37.9070, Lng: -122.3820},
		{Lat: 37.8500, Lng: -122.4000},
		{Lat: 37.9070, Lng: -122.3820},
	}, "")

	tests := []struct {
		name   string
		tracks []model.VoyageTrack
		want   bool
	}{
		{"chained outbound and return legs", []model.VoyageTrack{leg2, leg1}, true},
		{"parallel alternative loop plans", []model.VoyageTrack{altA, altB}, false},
		{"single track", []model.VoyageTrack{altA}, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := IsSequentialTrackChain(tc.tracks, richmondDay); got != tc.want {
				t.Errorf("IsSequentialTrackChain() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestParseGPX_PreservesRoutePointNames(t *testing.T) {
	raw := `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1">
  <rte>
    <name>Birthday Sail</name>
    <rtept lat="37.9070" lon="-122.3820"><name>Richmond</name></rtept>
    <rtept lat="37.8722" lon="-122.4355"><name>Ayala Cove</name><desc>Lunch mooring</desc></rtept>
    <rtept lat="37.9070" lon="-122.3820"><name>Richmond</name></rtept>
  </rte>
</gpx>`
	tracks, err := ParseGPX([]byte(raw), "planned")
	if err != nil {
		t.Fatalf("ParseGPX error: %v", err)
	}
	if len(tracks) != 1 || len(tracks[0].Points) != 3 {
		t.Fatalf("unexpected tracks: %+v", tracks)
	}
	if tracks[0].Points[1].Name != "Ayala Cove" {
		t.Errorf("Points[1].Name = %q, want %q", tracks[0].Points[1].Name, "Ayala Cove")
	}
	vt := model.VoyageTrack{GeoJSON: model.RawJSON(tracks[0].GeoJSON)}
	roundTrip := ExtractTrackPoints(vt)
	if len(roundTrip) != 3 || roundTrip[1].Name != "Ayala Cove" {
		t.Errorf("ExtractTrackPoints did not preserve waypoint name: %+v", roundTrip)
	}
}
