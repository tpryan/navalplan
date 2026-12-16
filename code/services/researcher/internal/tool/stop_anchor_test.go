package tool

import "testing"

func TestAnchorCoords(t *testing.T) {
	// Stop 1 (Sunrise Blvd bridge) vs downtown Fort Lauderdale city centre.
	const stopLat, stopLng = 26.1371, -80.1189
	tests := []struct {
		name             string
		reqLat, reqLng   float64
		wantLat, wantLng float64
		wantOverridden   bool
	}{
		{"city centre is pulled back to the stop", 26.1224, -80.1373, stopLat, stopLng, true},
		{"request at the stop is kept", stopLat, stopLng, stopLat, stopLng, false},
		{"small offset within 1 NM is kept", 26.1400, -80.1200, 26.1400, -80.1200, false},
	}
	for _, tc := range tests {
		lat, lng, over := anchorCoords(tc.reqLat, tc.reqLng, stopLat, stopLng)
		if lat != tc.wantLat || lng != tc.wantLng || over != tc.wantOverridden {
			t.Errorf("%s: got (%v, %v, %v), want (%v, %v, %v)", tc.name, lat, lng, over, tc.wantLat, tc.wantLng, tc.wantOverridden)
		}
	}
}

func TestStopAnchorWithoutState(t *testing.T) {
	if _, _, ok := stopAnchor(nil); ok {
		t.Error("stopAnchor(nil) ok = true, want false")
	}
	// The strict mock panics on State(); stopAnchor must recover and report no anchor.
	if _, _, ok := stopAnchor(newMockContext()); ok {
		t.Error("stopAnchor(strict mock) ok = true, want false")
	}
	req := PlacesRequest{Query: "pharmacy", Latitude: 1, Longitude: 2}
	if got := anchorRequest(newMockContext(), req); got != req {
		t.Errorf("anchorRequest without anchor changed request: %+v", got)
	}
}

func TestAnchorCoordsMulti(t *testing.T) {
	anchors := []anchorPoint{
		{Name: "Richmond", Lat: 37.9070, Lng: -122.3820},
		{Name: "Ayala Cove", Lat: 37.8705, Lng: -122.4345},
	}
	tests := []struct {
		name             string
		reqLat, reqLng   float64
		wantLat, wantLng float64
		wantOverridden   bool
	}{
		{"request at Richmond kept", 37.9070, -122.3820, 37.9070, -122.3820, false},
		{"request at Ayala Cove stopover kept without snapping to Richmond", 37.8710, -122.4350, 37.8710, -122.4350, false},
		{"drift near Angel Island snaps to nearest anchor (Ayala Cove)", 37.8550, -122.4550, 37.8705, -122.4345, true},
		{"drift inland near Richmond snaps to Richmond", 37.9350, -122.3450, 37.9070, -122.3820, true},
		{"zero coordinates snap to primary anchor", 0, 0, 37.9070, -122.3820, true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			lat, lng, over := anchorCoordsMulti(tc.reqLat, tc.reqLng, anchors)
			if lat != tc.wantLat || lng != tc.wantLng || over != tc.wantOverridden {
				t.Errorf("anchorCoordsMulti(%v,%v) = (%v,%v,%v), want (%v,%v,%v)",
					tc.reqLat, tc.reqLng, lat, lng, over, tc.wantLat, tc.wantLng, tc.wantOverridden)
			}
		})
	}
}

func TestStopAnchors_ReadsMultiAnchorSessionState(t *testing.T) {
	ctx, _ := newStatefulMockContext()
	_ = ctx.State().Set(stateDayEndLatitude, 37.9070)
	_ = ctx.State().Set(stateDayEndLongitude, -122.3820)
	_ = ctx.State().Set(stateStopAnchors, []any{
		map[string]any{"name": "Richmond", "latitude": 37.9070, "longitude": -122.3820, "role": "destination"},
		map[string]any{"name": "Ayala Cove", "latitude": 37.8705, "longitude": -122.4345, "role": "stopover"},
	})
	req := PlacesRequest{Query: "mooring", Latitude: 37.8708, Longitude: -122.4342}
	got := anchorRequest(ctx, req)
	if got.Latitude != req.Latitude || got.Longitude != req.Longitude {
		t.Errorf("expected Ayala Cove stopover search to stay un-overridden, got (%v, %v)", got.Latitude, got.Longitude)
	}
}
