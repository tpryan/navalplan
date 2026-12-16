package model_test

import (
	"encoding/json"
	"testing"

	"app/internal/model"

	"github.com/stretchr/testify/assert"
)

func TestRawJSON_MarshalJSON(t *testing.T) {
	tests := []struct {
		name     string
		input    model.RawJSON
		expected string
	}{
		{
			name:     "nil value",
			input:    nil,
			expected: "null",
		},
		{
			name:     "valid json",
			input:    model.RawJSON(`{"foo":"bar"}`),
			expected: `{"foo":"bar"}`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := tt.input.MarshalJSON()
			assert.NoError(t, err)
			assert.Equal(t, tt.expected, string(got))
		})
	}
}

func TestRawJSON_UnmarshalJSON(t *testing.T) {
	input := []byte(`{"key":"value"}`)
	var r model.RawJSON
	err := r.UnmarshalJSON(input)
	assert.NoError(t, err)
	assert.Equal(t, string(input), string(r))
}

func TestBriefing_JSON(t *testing.T) {
	b := model.Briefing{
		WeatherSummary: model.RawJSON(`{"temp":20}`),
		PilotNotes:     model.RawJSON(`{"overview":"Sheltered harbor with good holding"}`),
	}

	data, err := json.Marshal(b)
	assert.NoError(t, err)
	assert.Contains(t, string(data), `{"temp":20}`)
	assert.Contains(t, string(data), `Sheltered harbor with good holding`)

	var b2 model.Briefing
	err = json.Unmarshal(data, &b2)
	assert.NoError(t, err)
	assert.JSONEq(t, string(b.WeatherSummary), string(b2.WeatherSummary))
	assert.JSONEq(t, string(b.PilotNotes), string(b2.PilotNotes))
}

func TestRawJSON_Value(t *testing.T) {
	t.Run("nil value", func(t *testing.T) {
		var r model.RawJSON
		v, err := r.Value()
		assert.NoError(t, err)
		assert.Nil(t, v)
	})

	t.Run("non-nil value", func(t *testing.T) {
		r := model.RawJSON(`{"foo":"bar"}`)
		v, err := r.Value()
		assert.NoError(t, err)
		assert.Equal(t, `{"foo":"bar"}`, v)
	})
}

func TestRawJSON_Scan(t *testing.T) {
	t.Run("nil value", func(t *testing.T) {
		var r model.RawJSON
		err := r.Scan(nil)
		assert.NoError(t, err)
		assert.Nil(t, r)
	})

	t.Run("bytes value", func(t *testing.T) {
		var r model.RawJSON
		input := []byte(`{"foo":"bar"}`)
		err := r.Scan(input)
		assert.NoError(t, err)
		assert.Equal(t, string(input), string(r))
	})

	t.Run("string value", func(t *testing.T) {
		var r model.RawJSON
		input := `{"foo":"bar"}`
		err := r.Scan(input)
		assert.NoError(t, err)
		assert.Equal(t, input, string(r))
	})

	t.Run("invalid type", func(t *testing.T) {
		var r model.RawJSON
		err := r.Scan(123)
		assert.Error(t, err)
		assert.Equal(t, "type assertion to []byte failed", err.Error())
	})
}

func TestStopoverList_ValueAndScan(t *testing.T) {
	tests := []struct {
		name     string
		input    model.StopoverList
		wantNil  bool
		wantLen  int
		wantName string
	}{
		{name: "nil list persists as NULL", input: nil, wantNil: true},
		{name: "empty non-nil list persists as empty JSON array", input: model.StopoverList{}, wantNil: false, wantLen: 0},
		{
			name: "populated stopovers round-trip",
			input: model.StopoverList{
				{Name: "Ayala Cove", Latitude: 37.8705, Longitude: -122.4345, Source: "track"},
			},
			wantNil:  false,
			wantLen:  1,
			wantName: "Ayala Cove",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			val, err := tc.input.Value()
			assert.NoError(t, err)
			if tc.wantNil {
				assert.Nil(t, val)
			} else {
				assert.NotNil(t, val)
			}
			var scanned model.StopoverList
			assert.NoError(t, scanned.Scan(val))
			if tc.wantNil {
				assert.Nil(t, scanned)
			} else {
				assert.NotNil(t, scanned)
				assert.Len(t, scanned, tc.wantLen)
				if tc.wantName != "" {
					assert.Equal(t, tc.wantName, scanned[0].Name)
				}
			}
		})
	}
}

func TestVoyageDay_ResearchAnchors(t *testing.T) {
	tests := []struct {
		name      string
		day       model.VoyageDay
		wantNames []string
	}{
		{
			name: "primary destination only when no stopovers",
			day: model.VoyageDay{
				StartLocationName: "Richmond",
				StartLatitude:     37.9070,
				StartLongitude:    -122.3820,
				EndLocationName:   "Richmond",
				EndLatitude:       37.9070,
				EndLongitude:      -122.3820,
			},
			wantNames: []string{"Richmond"},
		},
		{
			name: "primary destination plus Ayala Cove stopover",
			day: model.VoyageDay{
				StartLocationName: "Richmond",
				StartLatitude:     37.9070,
				StartLongitude:    -122.3820,
				EndLocationName:   "Richmond",
				EndLatitude:       37.9070,
				EndLongitude:      -122.3820,
				Stopovers: model.StopoverList{
					{Name: "Ayala Cove", Latitude: 37.8705, Longitude: -122.4345, Source: "track"},
				},
			},
			wantNames: []string{"Richmond", "Ayala Cove"},
		},
		{
			name: "stopover colocated with primary destination is deduplicated",
			day: model.VoyageDay{
				EndLocationName: "Richmond",
				EndLatitude:     37.9070,
				EndLongitude:    -122.3820,
				Stopovers: model.StopoverList{
					{Name: "Brickyard Cove", Latitude: 37.9072, Longitude: -122.3822, Source: "track"},
					{Name: "Ayala Cove", Latitude: 37.8705, Longitude: -122.4345, Source: "track"},
				},
			},
			wantNames: []string{"Richmond", "Ayala Cove"},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			anchors := tc.day.ResearchAnchors()
			gotNames := make([]string, len(anchors))
			for i, a := range anchors {
				gotNames[i] = a.Name
			}
			assert.Equal(t, tc.wantNames, gotNames)
		})
	}
}
