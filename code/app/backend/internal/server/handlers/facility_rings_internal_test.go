package handlers

import (
	"fmt"
	"testing"

	"app/internal/model"
)

// facsAt returns n facilities due north of (0,0) at distNM nautical miles.
func facsAt(n int, distNM float64) []Facility {
	var out []Facility
	for i := 0; i < n; i++ {
		out = append(out, Facility{Name: "f", Latitude: distNM / 60.0, Longitude: 0})
	}
	return out
}

func TestNearbyFacilities(t *testing.T) {
	tests := []struct {
		name string
		facs []Facility
		max  float64
		want int
	}{
		{"walkable cluster wins over denser cluster farther out",
			append(facsAt(8, 0.4), facsAt(30, 1.8)...), 5, 8},
		{"one nearby place does not hide the rest",
			append(facsAt(1, 0.3), facsAt(10, 2.0)...), 5, 11},
		{"sparse stop shows everything within the stop radius",
			append(facsAt(2, 0.3), facsAt(3, 4.0)...), 5, 5},
		{"nothing beyond the stop radius",
			append(facsAt(3, 1.0), facsAt(20, 8.0)...), 5, 3},
		{"coordless facilities are always kept",
			append(facsAt(8, 0.4), Facility{Name: "no coords"}), 5, 9},
	}
	for _, tc := range tests {
		if got := len(nearbyFacilities(tc.facs, 0, 0, tc.max)); got != tc.want {
			t.Errorf("%s: got %d facilities, want %d", tc.name, got, tc.want)
		}
	}
}

func TestNearbyFacilitiesForAnchors(t *testing.T) {
	anchors := []model.ResearchAnchor{
		{Name: "Richmond", Latitude: 37.9070, Longitude: -122.3820, Role: "destination"},
		{Name: "Ayala Cove", Latitude: 37.8705, Longitude: -122.4345, Role: "stopover"},
	}
	var facs []Facility
	for i := 0; i < 10; i++ {
		facs = append(facs, Facility{
			Name:      fmt.Sprintf("Richmond Spot %d", i+1),
			Type:      "Marina",
			Latitude:  37.9070 + float64(i)*0.0005,
			Longitude: -122.3820,
		})
	}
	facs = append(facs,
		Facility{Name: "Ayala Cove Mooring Field", Type: "Mooring", Latitude: 37.8706, Longitude: -122.4344},
		Facility{Name: "Angel Island Cafe", Type: "Cafe", Latitude: 37.8701, Longitude: -122.4349},
		Facility{Name: "Far Distant Marina", Type: "Marina", Latitude: 37.6000, Longitude: -122.1000},
	)

	kept := nearbyFacilitiesForAnchors(facs, anchors, 5.0)
	if len(kept) != 12 {
		t.Fatalf("got %d facilities, want 12 (10 Richmond + 2 Ayala Cove)", len(kept))
	}
	richmondCount, ayalaCount := 0, 0
	for _, f := range kept {
		switch f.StopName {
		case "Richmond":
			richmondCount++
		case "Ayala Cove":
			ayalaCount++
		}
	}
	if richmondCount != 10 || ayalaCount != 2 {
		t.Errorf("got Richmond=%d, Ayala Cove=%d, want 10 and 2", richmondCount, ayalaCount)
	}
}
