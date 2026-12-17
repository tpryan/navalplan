package safety

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"app/internal/model"
)

// alertsBy indexes alerts by severity for convenient assertions.
func sevSet(alerts []Alert) map[string]int {
	m := map[string]int{}
	for _, a := range alerts {
		m[a.Severity]++
	}
	return m
}

func TestEvaluate_HeavyWeather(t *testing.T) {
	// Wind 36 kt (> 33 danger), wave 14 ft (> 13 danger).
	weather := []byte(`{"wind_speed_kt":36,"wave_height_ft":14,"hourly_wind":[30,36,28],"hourly_wave_height":[12,14,10]}`)
	got := Evaluate(weather, nil)
	if len(got) < 2 {
		t.Fatalf("expected at least wind+wave danger alerts, got %d: %+v", len(got), got)
	}
	if sevSet(got)["danger"] < 2 {
		t.Errorf("expected 2 danger alerts (wind+wave), got %+v", got)
	}
}

func TestEvaluate_ModerateWarnings(t *testing.T) {
	// Wind 20 kt (18-33 warning), wave 8 ft (7-13 warning).
	weather := []byte(`{"wind_speed_kt":20,"wave_height_ft":8}`)
	got := Evaluate(weather, nil)
	if sevSet(got)["warning"] != 2 {
		t.Errorf("expected 2 warnings (wind+wave), got %+v", got)
	}
	if sevSet(got)["danger"] != 0 {
		t.Errorf("expected no danger alerts, got %+v", got)
	}
}

func TestEvaluate_Calm(t *testing.T) {
	weather := []byte(`{"wind_speed_kt":8,"wave_height_ft":2}`)
	tides := []byte(`{"events":[{"height_ft":1.0},{"height_ft":4.0}]}`)
	got := Evaluate(weather, tides)
	if len(got) != 0 {
		t.Errorf("expected no alerts for calm conditions, got %+v", got)
	}
}

func TestEvaluate_WaveDataUnavailable(t *testing.T) {
	// A position outside the wave model's domain reports nulls, which decode to
	// zeros. Those zeros must not be read as a flat calm: wave checks are
	// skipped, while wind checks still apply.
	weather := []byte(`{"wind_speed_kt":36,"wave_height_ft":0,"hourly_wave_height":[0,0,0],"wave_data_unavailable":true}`)
	got := Evaluate(weather, nil)
	for _, a := range got {
		if a.Icon == "waves" {
			t.Errorf("expected no sea-state alert without wave coverage, got %+v", a)
		}
	}
	if sevSet(got)["danger"] < 1 {
		t.Errorf("expected the 36 kt wind danger alert to still fire, got %+v", got)
	}
}

func TestEvaluate_WaveDataUnavailableSuppressesSteepSeas(t *testing.T) {
	// Same steep-seas inputs as the case below, but flagged as uncovered: the
	// readings are absent rather than real, so no danger should be raised.
	weather := []byte(`{"wind_speed_kt":10,"hourly_wave_height":[8,11],"hourly_wave_period":[12,9],"wave_data_unavailable":true}`)
	got := Evaluate(weather, nil)
	if sevSet(got)["danger"] != 0 {
		t.Errorf("expected no danger alerts without wave coverage, got %+v", got)
	}
}

func TestEvaluate_SteepSeas(t *testing.T) {
	// Wave height 11 ft on a 9s period -> steep-seas danger (plus wave warning).
	weather := []byte(`{"wind_speed_kt":10,"hourly_wave_height":[8,11],"hourly_wave_period":[12,9]}`)
	got := Evaluate(weather, nil)
	if sevSet(got)["danger"] < 1 {
		t.Errorf("expected a steep-seas danger alert, got %+v", got)
	}
}

func TestEvaluate_TidalRange(t *testing.T) {
	// Range 12.2 ft (> 10 warning).
	tides := []byte(`{"events":[{"height_ft":-0.2,"type":"L"},{"height_ft":12.0,"type":"H"}]}`)
	got := Evaluate(nil, tides)
	if sevSet(got)["warning"] != 1 {
		t.Fatalf("expected 1 tidal-range warning, got %+v", got)
	}
	if got[0].Category != "tides" {
		t.Errorf("expected tides category, got %q", got[0].Category)
	}
}

func TestEvaluate_EmptyInputs(t *testing.T) {
	if got := Evaluate(nil, nil); len(got) != 0 {
		t.Errorf("expected no alerts for empty inputs, got %+v", got)
	}
	if got := Evaluate([]byte(`not json`), []byte(`also not`)); len(got) != 0 {
		t.Errorf("expected no alerts for malformed inputs, got %+v", got)
	}
}

func TestEvaluate_TimeSeriesAndShifts(t *testing.T) {
	tests := []struct {
		name         string
		weatherJSON  string
		wantSeverity string
		wantSubstr   string
	}{
		{
			name:         "sudden 3h wind deterioration from safe to danger",
			weatherJSON:  `{"wind_speed_kt":12,"hourly_wind":[12,15,35]}`,
			wantSeverity: "danger",
			wantSubstr:   "Sudden severe wind deterioration",
		},
		{
			name:         "heavy precipitation over 0.1 in/hr",
			weatherJSON:  `{"wind_speed_kt":10,"hourly_precip":[0.0,0.25,0.05]}`,
			wantSeverity: "warning",
			wantSubstr:   "Significant precipitation",
		},
		{
			name:         "snow condition forecast",
			weatherJSON:  `{"wind_speed_kt":10,"condition":"Light Snow"}`,
			wantSeverity: "warning",
			wantSubstr:   "Snow is forecast",
		},
		{
			name:         "temperature drop exceeding 15F",
			weatherJSON:  `{"wind_speed_kt":10,"hourly_temp":[72,68,54]}`,
			wantSeverity: "warning",
			wantSubstr:   "temperature drop",
		},
		{
			name:         "wind direction shift over 90 deg above 10 kts",
			weatherJSON:  `{"wind_speed_kt":14,"hourly_wind":[14,15],"hourly_wind_dir":["SW","NE"]}`,
			wantSeverity: "warning",
			wantSubstr:   "Major wind shift",
		},
		{
			name:         "opposing wind and waves choppy seas",
			weatherJSON:  `{"wind_speed_kt":16,"wave_height_ft":4,"hourly_wind":[16],"hourly_wind_dir":["N"],"hourly_wave_height":[4],"hourly_wave_dir":[180]}`,
			wantSeverity: "warning",
			wantSubstr:   "Opposing wind",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			alerts := Evaluate([]byte(tc.weatherJSON), nil)
			found := false
			for _, a := range alerts {
				if a.Severity == tc.wantSeverity && strings.Contains(a.Message, tc.wantSubstr) {
					found = true
					break
				}
			}
			if !found {
				t.Errorf("expected alert with severity=%q containing %q, got %+v", tc.wantSeverity, tc.wantSubstr, alerts)
			}
		})
	}
}

func TestEvaluateHeadings(t *testing.T) {
	weather := []byte(`{"wind_speed_kt":20,"wind_direction":"SW"}`)
	segments := []RouteSegment{
		{Name: "Leg 1 (Channel)", BearingDeg: 135, DistanceNM: 4.0},
		{Name: "Leg 2 (Sound)", BearingDeg: 220, DistanceNM: 8.0},
	}
	alerts := EvaluateHeadings(weather, 225, 12.0, true, "Cuttyhunk", segments)
	if len(alerts) != 2 {
		t.Fatalf("expected 2 heading alerts (direct leg + Leg 2), got %d: %+v", len(alerts), alerts)
	}
	if alerts[0].Severity != "warning" || alerts[0].Category != "navigation" {
		t.Errorf("unexpected direct leg alert: %+v", alerts[0])
	}
	if !strings.Contains(alerts[1].Message, "Leg 2 (Sound)") {
		t.Errorf("expected segment name in alert message, got %q", alerts[1].Message)
	}
}

func make48hTimestamps() []string {
	out := make([]string, 48)
	for i := 0; i < 24; i++ {
		out[i] = fmt.Sprintf("2026-12-17T%02d:00", i)
	}
	for i := 0; i < 24; i++ {
		out[24+i] = fmt.Sprintf("2026-12-18T%02d:00", i)
	}
	return out
}

func mustMarshalWeather(t *testing.T, w model.WeatherSummary) []byte {
	t.Helper()
	b, err := json.Marshal(w)
	if err != nil {
		t.Fatalf("json.Marshal(WeatherSummary): %v", err)
	}
	return b
}

func TestEvaluate_WindSpeedSurge(t *testing.T) {
	ts48 := make48hTimestamps()

	makeWind := func(n int, fill float64, overrides map[int]float64) []float64 {
		s := make([]float64, n)
		for i := range s {
			s[i] = fill
		}
		for k, v := range overrides {
			s[k] = v
		}
		return s
	}
	makeDir := func(n int, fill string, overrides map[int]string) []string {
		s := make([]string, n)
		for i := range s {
			s[i] = fill
		}
		for k, v := range overrides {
			s[k] = v
		}
		return s
	}

	tests := []struct {
		name     string
		weather  model.WeatherSummary
		wantMsg  string
		wantIcon string
	}{
		{
			name: "same-day surge includes time range, direction shift, and gusts",
			weather: model.WeatherSummary{
				HourlyTime: ts48,
				HourlyWind: makeWind(48, 5, map[int]float64{
					10: 6, 11: 8, 12: 10, 13: 12, 14: 14, 15: 16,
				}),
				HourlyWindDir: makeDir(48, "SE", map[int]string{
					13: "S", 14: "SW", 15: "WNW",
				}),
				HourlyGusts: makeWind(48, 8, map[int]float64{
					14: 20, 15: 24,
				}),
			},
			wantMsg:  "Wind speed more than doubles from 6 to 16 knots between 10:00 and 15:00 (5 hours), shifting SE to WNW with gusts to 24 knots.",
			wantIcon: "air",
		},
		{
			name: "exact double over 1 hour uses singular hour and steady direction",
			weather: model.WeatherSummary{
				HourlyTime: ts48[:24],
				HourlyWind: makeWind(24, 5, map[int]float64{
					14: 8, 15: 16,
				}),
				HourlyWindDir: makeDir(24, "W", nil),
			},
			wantMsg:  "Wind speed doubles from 8 to 16 knots between 14:00 and 15:00 (1 hour), from W.",
			wantIcon: "air",
		},
		{
			name: "flat lead-in hours are trimmed to actual onset",
			weather: model.WeatherSummary{
				HourlyTime: ts48[:24],
				HourlyWind: makeWind(24, 6, map[int]float64{
					11: 10, 12: 16, 13: 16,
				}),
			},
			wantMsg:  "Wind speed more than doubles from 6 to 16 knots between 10:00 and 12:00 (2 hours).",
			wantIcon: "air",
		},
		{
			name: "continues to peak within 6h window rather than stopping at first 16kt hour",
			weather: model.WeatherSummary{
				HourlyTime: ts48[:24],
				HourlyWind: makeWind(24, 5, map[int]float64{
					8: 6, 9: 8, 10: 10, 11: 12, 12: 14, 13: 16, 14: 19,
				}),
			},
			wantMsg:  "Wind speed more than doubles from 6 to 19 knots between 08:00 and 14:00 (6 hours).",
			wantIcon: "air",
		},
		{
			name: "prefers voyage-day surge over next-day surge",
			weather: model.WeatherSummary{
				HourlyTime: ts48,
				HourlyWind: makeWind(48, 5, map[int]float64{
					10: 6, 14: 16,
					30: 6, 34: 22,
				}),
			},
			wantMsg:  "Wind speed more than doubles from 6 to 16 knots between 10:00 and 14:00 (4 hours).",
			wantIcon: "air",
		},
		{
			name: "surge spanning midnight tags next day",
			weather: model.WeatherSummary{
				HourlyTime: ts48,
				HourlyWind: makeWind(48, 5, map[int]float64{
					21: 6, 22: 9, 23: 12, 24: 14, 25: 15, 26: 16,
				}),
			},
			wantMsg:  "Wind speed more than doubles from 6 to 16 knots between 21:00 and 02:00 next day (5 hours).",
			wantIcon: "air",
		},
		{
			name: "next-day-only surge tags next day",
			weather: model.WeatherSummary{
				HourlyTime: ts48,
				HourlyWind: makeWind(48, 5, map[int]float64{
					30: 6, 35: 17,
				}),
			},
			wantMsg:  "Wind speed more than doubles from 6 to 17 knots between 06:00 and 11:00 next day (5 hours).",
			wantIcon: "air",
		},
		{
			name: "legacy weather without hourly_time derives clock range from indices",
			weather: model.WeatherSummary{
				HourlyWind: makeWind(24, 5, map[int]float64{
					10: 6, 15: 16,
				}),
			},
			wantMsg:  "Wind speed more than doubles from 6 to 16 knots between 10:00 and 15:00 (5 hours).",
			wantIcon: "air",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			alerts := Evaluate(mustMarshalWeather(t, tc.weather), nil)
			var matched *Alert
			for i := range alerts {
				if strings.HasPrefix(alerts[i].Message, "Wind speed ") {
					matched = &alerts[i]
					break
				}
			}
			if matched == nil {
				t.Fatalf("expected wind surge alert, got %+v", alerts)
			}
			if matched.Message != tc.wantMsg {
				t.Errorf("message =\n  %q\nwant:\n  %q", matched.Message, tc.wantMsg)
			}
			if matched.Icon != tc.wantIcon {
				t.Errorf("icon = %q, want %q", matched.Icon, tc.wantIcon)
			}
			if matched.Severity != "warning" || matched.Category != "weather" {
				t.Errorf("severity/category = %q/%q, want warning/weather", matched.Severity, matched.Category)
			}
		})
	}
}

func TestEvaluate_WindSurgeAndTempDropBothFire(t *testing.T) {
	w := model.WeatherSummary{
		HourlyTime: make48hTimestamps()[:24],
		HourlyWind: func() []float64 {
			s := make([]float64, 24)
			for i := range s {
				s[i] = 6
			}
			s[15] = 17
			return s
		}(),
		HourlyTemp: func() []float64 {
			s := make([]float64, 24)
			for i := range s {
				s[i] = 70
			}
			s[14] = 72
			s[18] = 54
			return s
		}(),
	}

	alerts := Evaluate(mustMarshalWeather(t, w), nil)
	var sawWind, sawTemp bool
	for _, a := range alerts {
		if strings.HasPrefix(a.Message, "Wind speed ") && a.Icon == "air" {
			sawWind = true
		}
		if strings.Contains(a.Message, "Sharp temperature drop of 18°F (72°F to 54°F) between 14:00 and 18:00") && a.Icon == "thermostat" {
			sawTemp = true
		}
	}
	if !sawWind || !sawTemp {
		t.Errorf("expected both wind surge (air) and temp drop (thermostat) alerts, got %+v", alerts)
	}
}

func TestEvaluate_TimeRangesAcrossAlerts(t *testing.T) {
	ts := make48hTimestamps()[:24]
	fillFloats := func(val float64, overrides map[int]float64) []float64 {
		s := make([]float64, 24)
		for i := range s {
			s[i] = val
		}
		for k, v := range overrides {
			s[k] = v
		}
		return s
	}
	fillStrings := func(val string, overrides map[int]string) []string {
		s := make([]string, 24)
		for i := range s {
			s[i] = val
		}
		for k, v := range overrides {
			s[k] = v
		}
		return s
	}

	tests := []struct {
		name         string
		weather      model.WeatherSummary
		wantSeverity string
		wantSubstrs  []string
	}{
		{
			name: "peak wind warning includes peak hour, direction, gusts, and range",
			weather: model.WeatherSummary{
				WindSpeedKt:   22,
				WindDirection: "W",
				HourlyTime:    ts,
				HourlyWind:    fillFloats(10, map[int]float64{13: 18, 14: 20, 15: 22, 16: 19}),
				HourlyWindDir: fillStrings("W", map[int]string{15: "WNW"}),
				HourlyGusts:   fillFloats(14, map[int]float64{15: 29}),
			},
			wantSeverity: "warning",
			wantSubstrs:  []string{"peaks at 22 knots from WNW (gusts to 29 knots) around 15:00", "from 13:00–16:00"},
		},
		{
			name: "sudden 3h wind deterioration includes time range, direction shift, and gusts",
			weather: model.WeatherSummary{
				HourlyTime:    ts,
				HourlyWind:    fillFloats(12, map[int]float64{11: 12, 12: 24, 13: 35}),
				HourlyWindDir: fillStrings("SW", map[int]string{13: "NW"}),
				HourlyGusts:   fillFloats(15, map[int]float64{13: 44}),
			},
			wantSeverity: "danger",
			wantSubstrs:  []string{"Sudden severe wind deterioration", "between 11:00 and 13:00 (2 hours)", "shifting SW to NW with gusts to 44 knots"},
		},
		{
			name: "abrupt wind direction shift trims unchanged lead-in hours",
			weather: model.WeatherSummary{
				HourlyTime:    ts,
				HourlyWind:    fillFloats(12, map[int]float64{11: 14, 13: 15}),
				HourlyWindDir: fillStrings("SW", map[int]string{13: "NE", 14: "NE", 15: "NE"}),
			},
			wantSeverity: "warning",
			wantSubstrs:  []string{"Major wind shift of 180° (SW to NE)", "between 12:00 and 13:00", "up to 15 knots"},
		},
		{
			name: "gradual wind direction shift spans full rotation window",
			weather: model.WeatherSummary{
				HourlyTime:    ts,
				HourlyWind:    fillFloats(12, map[int]float64{11: 14, 12: 14, 13: 15}),
				HourlyWindDir: fillStrings("SW", map[int]string{12: "W", 13: "NE", 14: "NE", 15: "NE"}),
			},
			wantSeverity: "warning",
			wantSubstrs:  []string{"Major wind shift of 180° (SW to NE)", "between 11:00 and 13:00", "up to 15 knots"},
		},
		{
			name: "precipitation warning includes heavy rain window and peak time",
			weather: model.WeatherSummary{
				HourlyTime:   ts,
				HourlyPrecip: fillFloats(0, map[int]float64{14: 0.15, 15: 0.25, 16: 0.12}),
			},
			wantSeverity: "warning",
			wantSubstrs:  []string{"Significant precipitation forecast from 14:00–16:00", "peaks at 0.25 in/hr around 15:00"},
		},
		{
			name: "opposing wind and waves includes time range",
			weather: model.WeatherSummary{
				HourlyTime:       ts,
				HourlyWind:       fillFloats(10, map[int]float64{12: 16, 13: 17, 14: 16}),
				HourlyWindDir:    fillStrings("N", nil),
				HourlyWaveHeight: fillFloats(2, map[int]float64{12: 4, 13: 4.5, 14: 4}),
				HourlyWaveDir:    fillFloats(180, nil),
			},
			wantSeverity: "warning",
			wantSubstrs:  []string{"Opposing wind (N at 17 knots)", "from 12:00–14:00"},
		},
		{
			name: "steep seas includes height, period, and time range",
			weather: model.WeatherSummary{
				HourlyTime:       ts,
				HourlyWaveHeight: fillFloats(4, map[int]float64{8: 11, 9: 12, 10: 11}),
				HourlyWavePeriod: fillFloats(12, map[int]float64{8: 9, 9: 8, 10: 9}),
			},
			wantSeverity: "danger",
			wantSubstrs:  []string{"Short wave period (8s, <= 10s)", "12.0 ft", "from 08:00–10:00"},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			alerts := Evaluate(mustMarshalWeather(t, tc.weather), nil)
			found := false
			for _, a := range alerts {
				if a.Severity != tc.wantSeverity {
					continue
				}
				allMatch := true
				for _, sub := range tc.wantSubstrs {
					if !strings.Contains(a.Message, sub) {
						allMatch = false
						break
					}
				}
				if allMatch {
					found = true
					break
				}
			}
			if !found {
				t.Errorf("expected alert with severity=%q containing %v, got %+v", tc.wantSeverity, tc.wantSubstrs, alerts)
			}
		})
	}
}

func TestEvaluateWithOptions_SingleDay(t *testing.T) {
	ts48 := make48hTimestamps()
	fill48 := func(val float64, overrides map[int]float64) []float64 {
		s := make([]float64, 48)
		for i := range s {
			s[i] = val
		}
		for k, v := range overrides {
			s[k] = v
		}
		return s
	}

	nextDayOnlyWeather := model.WeatherSummary{
		WindSpeedKt: 10,
		HourlyTime:  ts48,
		HourlyWind: fill48(6, map[int]float64{
			35: 6, 36: 9, 37: 12, 38: 15, 39: 17, 40: 18, 41: 20,
		}),
		HourlyGusts:  fill48(9, map[int]float64{41: 36}),
		HourlyPrecip: fill48(0, map[int]float64{41: 0.22}),
	}
	nextDayTides := []byte(`{"events":[
		{"time":"2026-12-17 06:00","type":"H","height_ft":6.0},
		{"time":"2026-12-17 13:00","type":"L","height_ft":1.0},
		{"time":"2026-12-18 07:00","type":"H","height_ft":12.5}
	]}`)

	sameDayAndNextDayWeather := model.WeatherSummary{
		WindSpeedKt: 16,
		HourlyTime:  ts48,
		HourlyWind: fill48(5, map[int]float64{
			10: 6, 11: 8, 12: 10, 13: 12, 14: 14, 15: 16,
			40: 24,
		}),
		HourlyPrecip: fill48(0, map[int]float64{41: 0.25}),
	}

	midnightSpanWeather := model.WeatherSummary{
		WindSpeedKt: 12,
		HourlyTime:  ts48,
		HourlyWind: fill48(6, map[int]float64{
			21: 6, 22: 9, 23: 12, 24: 14, 25: 15, 26: 16,
		}),
	}

	tests := []struct {
		name         string
		weather      model.WeatherSummary
		tides        []byte
		singleDay    bool
		wantCount    int
		wantSubstr   string
		forbidSubstr string
	}{
		{
			name:       "multi-day includes next-day wind, precip, surge, and tide alerts",
			weather:    nextDayOnlyWeather,
			tides:      nextDayTides,
			singleDay:  false,
			wantCount:  4,
			wantSubstr: "next day",
		},
		{
			name:         "single-day day trip suppresses all next-day-only weather and tide alerts",
			weather:      nextDayOnlyWeather,
			tides:        nextDayTides,
			singleDay:    true,
			wantCount:    0,
			forbidSubstr: "next day",
		},
		{
			name:         "single-day keeps voyage-day surge while dropping next-day peak wind and precip",
			weather:      sameDayAndNextDayWeather,
			singleDay:    true,
			wantCount:    1,
			wantSubstr:   "between 10:00 and 15:00",
			forbidSubstr: "next day",
		},
		{
			name:         "single-day suppresses surge that only reaches doubling threshold after midnight",
			weather:      midnightSpanWeather,
			singleDay:    true,
			wantCount:    0,
			forbidSubstr: "next day",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			alerts := EvaluateWithOptions(mustMarshalWeather(t, tc.weather), tc.tides, EvalOptions{SingleDay: tc.singleDay})
			if len(alerts) != tc.wantCount {
				t.Fatalf("got %d alerts, want %d: %+v", len(alerts), tc.wantCount, alerts)
			}
			var combined strings.Builder
			for _, a := range alerts {
				combined.WriteString(a.Message)
				combined.WriteByte('\n')
			}
			all := combined.String()
			if tc.wantSubstr != "" && !strings.Contains(all, tc.wantSubstr) {
				t.Errorf("expected alerts to contain %q, got %q", tc.wantSubstr, all)
			}
			if tc.forbidSubstr != "" && strings.Contains(all, tc.forbidSubstr) {
				t.Errorf("expected alerts not to contain %q, got %q", tc.forbidSubstr, all)
			}
		})
	}
}
