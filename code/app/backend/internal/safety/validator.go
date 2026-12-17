// Package safety performs deterministic, numeric maritime-safety threshold
// checks that the lookout LLM previously did by hand. Moving these simple
// arithmetic comparisons into Go makes the lookout audit faster, cheaper, and
// consistent, letting the model focus on qualitative hazard synthesis.
package safety

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"

	"app/internal/model"
)

// Alert mirrors the structured alert objects the lookout agent emits.
type Alert struct {
	Severity string `json:"severity"`
	Category string `json:"category"`
	Message  string `json:"message"`
	Action   string `json:"action"`
	Icon     string `json:"icon"`
}

// RouteSegment represents a single leg or segment of a planned route for
// deterministic adverse-wind / heading evaluation.
type RouteSegment struct {
	Name       string  `json:"name,omitempty"`
	BearingDeg float64 `json:"bearing_deg"`
	DistanceNM float64 `json:"distance_nm,omitempty"`
}

type tideEvent struct {
	HeightFt float64 `json:"height_ft"`
	Type     string  `json:"type"`
	Time     string  `json:"time"`
}

type tideData struct {
	Events []tideEvent `json:"events"`
}

// Thresholds (knots / feet / seconds / inches / degrees), mirroring the lookout safety rules.
const (
	windDangerKt  = 33.0
	windWarningKt = 18.0
	waveDangerFt  = 13.0
	waveWarningFt = 7.0
	// Steep, dangerous seas: tall waves on a short period.
	waveSteepHeightFt   = 10.0
	waveSteepPeriodSecs = 10.0
	tideRangeWarningFt  = 10.0

	precipWarningInHr     = 0.1
	tempDropWarningF      = 15.0
	windShiftWarningDeg   = 90.0
	windShiftMinWindKt    = 10.0
	choppyOppositionMin   = 135.0
	choppyOppositionMax   = 225.0
	choppyMinWindKt       = 15.0
	choppyMinWaveFt       = 3.0
	adverseWindAngleDeg   = 45.0
	adverseWindHeavyKt    = 15.0
	adverseWindModerateKt = 5.0
)

// EvalOptions controls the forecast window considered by deterministic safety checks.
type EvalOptions struct {
	// SingleDay restricts hourly weather and tide checks to the first calendar
	// day (omitting next-day hours from 48-hour forecasts). Set for day trips
	// where the vessel returns to port the same day.
	SingleDay bool
}

// Evaluate runs the deterministic numeric and time-series threshold checks over
// the forecast and returns the alerts they imply. Peak values across the 48h
// hourly forecast are used (falling back to the summary values) so a brief
// spike is not missed. Malformed or empty inputs yield no alerts rather than an error.
func Evaluate(weatherJSON, tidesJSON []byte) []Alert {
	return EvaluateWithOptions(weatherJSON, tidesJSON, EvalOptions{})
}

// EvaluateWithOptions runs the deterministic safety checks with optional window
// constraints such as restricting day trips to the voyage day itself.
func EvaluateWithOptions(weatherJSON, tidesJSON []byte, opts EvalOptions) []Alert {
	var alerts []Alert

	var w model.WeatherSummary
	if len(weatherJSON) > 0 {
		_ = json.Unmarshal(weatherJSON, &w)
	}
	if opts.SingleDay {
		w = TrimWeatherToSingleDay(w)
	}

	// Peak sustained wind (knots). Gusts are excluded: the rule is on wind speed.
	peakWind := w.WindSpeedKt
	peakWindIdx := -1
	for i, v := range w.HourlyWind {
		if v > peakWind || (peakWindIdx < 0 && v >= peakWind && v > 0) {
			peakWind = v
			peakWindIdx = i
		}
	}
	if alert, ok := buildPeakWindAlert(w, peakWind, peakWindIdx); ok {
		alerts = append(alerts, alert)
	}

	// Peak wave height (feet). Skipped entirely where the wave model has no
	// coverage: those readings are absent, not calm, and treating them as 0 ft
	// would silently suppress every sea-state alert for the stop.
	peakWave := w.WaveHeightFt
	peakWaveIdx := -1
	for i, v := range w.HourlyWaveHeight {
		if v > peakWave || (peakWaveIdx < 0 && v >= peakWave && v > 0) {
			peakWave = v
			peakWaveIdx = i
		}
	}
	if !w.WaveDataUnavailable {
		if alert, ok := buildPeakWaveAlert(w, peakWave, peakWaveIdx); ok {
			alerts = append(alerts, alert)
		}
	}

	// Steep seas: tall waves on a short period, checked pairwise by hour then
	// falling back to the summary pair.
	if msg, ok := steepSeas(w); ok {
		alerts = append(alerts, Alert{
			Severity: "danger", Category: "weather", Icon: "waves",
			Message: msg,
			Action:  "Avoid the passage; steep breaking seas risk broaching and knockdown.",
		})
	}

	// Sudden 3-hour deterioration (Safe -> Danger within 3 hours).
	if msg, ok := suddenDeterioration(w); ok {
		alerts = append(alerts, Alert{
			Severity: "danger", Category: "weather", Icon: "trending_up",
			Message: msg,
			Action:  "Monitor barometer and radar closely; reach sheltered harbor before the front arrives.",
		})
	}

	// Precipitation (> 0.1 in/hr or snow).
	if msg, ok := precipitationWarning(w); ok {
		alerts = append(alerts, Alert{
			Severity: "warning", Category: "weather", Icon: "storm",
			Message: msg,
			Action:  "Prepare foul-weather gear, radar/AIS watch, and reduced-visibility navigation.",
		})
	}

	// Wind speed surge (wind speed doubling to >= 16 kts within 6h).
	if msg, ok := windSpeedSurge(w); ok {
		alerts = append(alerts, Alert{
			Severity: "warning", Category: "weather", Icon: "air",
			Message: msg,
			Action:  "Anticipate squalls or frontal passage; reef early before winds build.",
		})
	}

	// Sharp temperature drop (> 15°F).
	if msg, ok := temperatureDrop(w); ok {
		alerts = append(alerts, Alert{
			Severity: "warning", Category: "weather", Icon: "thermostat",
			Message: msg,
			Action:  "Anticipate squalls or frontal passage; reef before the shift arrives.",
		})
	}

	// Wind direction shift (> 90° while wind > 10 kts).
	if msg, ok := windDirectionShift(w); ok {
		alerts = append(alerts, Alert{
			Severity: "warning", Category: "weather", Icon: "air",
			Message: msg,
			Action:  "Avoid lee-shore anchorages and prepare for a major shift in tack or shelter exposure.",
		})
	}

	// Wind vs. wave opposition (diametrically opposed within 45° of 180° when wind > 15 kt and waves >= 3 ft).
	if msg, ok := windWaveOpposition(w); ok {
		alerts = append(alerts, Alert{
			Severity: "warning", Category: "weather", Icon: "waves",
			Message: msg,
			Action:  "Expect steep, confused, choppy seas; reduce sail and adjust course for sea comfort.",
		})
	}

	// Tidal range.
	if r, ok := tidalRange(tidesJSON, opts.SingleDay); ok && r > tideRangeWarningFt {
		alerts = append(alerts, Alert{
			Severity: "warning", Category: "tides", Icon: "water",
			Message: fmt.Sprintf("Tidal range is %.1f ft (exceeds %.0f ft), producing strong tidal streams.", r, tideRangeWarningFt),
			Action:  "Time departures and chokepoint transits for favorable or slack tide.",
		})
	}

	return alerts
}

// EvaluateHeadings evaluates direct leg and planned route segment bearings against
// the prevailing forecast wind, producing deterministic navigation heading alerts.
func EvaluateHeadings(weatherJSON []byte, directBearingDeg, directDistNM float64, hasDirectLeg bool, nextStopName string, segments []RouteSegment) []Alert {
	var w model.WeatherSummary
	if len(weatherJSON) > 0 {
		_ = json.Unmarshal(weatherJSON, &w)
	}
	windSpeed := w.WindSpeedKt
	if windSpeed <= 0 && len(w.HourlyWind) > 0 {
		for _, v := range w.HourlyWind {
			if v > windSpeed {
				windSpeed = v
			}
		}
	}
	windDirDeg, ok := cardinalToDegrees(w.WindDirection)
	if !ok && len(w.HourlyWindDir) > 0 {
		for _, d := range w.HourlyWindDir {
			if deg, valid := cardinalToDegrees(d); valid {
				windDirDeg = deg
				ok = true
				break
			}
		}
	}
	if !ok {
		return nil
	}

	var alerts []Alert
	if hasDirectLeg && directDistNM > 0 {
		diff := angularDiff(directBearingDeg, windDirDeg)
		destLabel := nextStopName
		if destLabel == "" {
			destLabel = "next stop"
		}
		if diff <= adverseWindAngleDeg && windSpeed > adverseWindHeavyKt {
			alerts = append(alerts, Alert{
				Severity: "warning", Category: "navigation", Icon: "air",
				Message: fmt.Sprintf("Direct transit course (%.0f°, %.1f NM to %s) faces %.0f kt headwinds from %s (within %.0f° of bow), requiring strenuous upwind beating.", directBearingDeg, directDistNM, destLabel, windSpeed, w.WindDirection, diff),
				Action:  "Allow 25-35%% extra transit time for tacking or motor-sailing into the wind.",
			})
		} else if diff <= adverseWindAngleDeg && windSpeed >= adverseWindModerateKt {
			alerts = append(alerts, Alert{
				Severity: "info", Category: "navigation", Icon: "air",
				Message: fmt.Sprintf("Transit course (%.0f°, %.1f NM to %s) faces moderate %.0f kt headwinds from %s, requiring upwind tacking.", directBearingDeg, directDistNM, destLabel, windSpeed, w.WindDirection),
				Action:  "Plan tacking angles or motor-assisted progress to hold schedule.",
			})
		}
	}

	for idx, seg := range segments {
		diff := angularDiff(seg.BearingDeg, windDirDeg)
		if diff > adverseWindAngleDeg || windSpeed < adverseWindModerateKt {
			continue
		}
		segLabel := seg.Name
		if segLabel == "" {
			segLabel = fmt.Sprintf("Segment %d", idx+1)
		}
		if windSpeed > adverseWindHeavyKt {
			alerts = append(alerts, Alert{
				Severity: "warning", Category: "navigation", Icon: "route",
				Message: fmt.Sprintf("Planned route %s (heading %.0f°) turns directly into %.0f kt headwinds from %s.", segLabel, seg.BearingDeg, windSpeed, w.WindDirection),
				Action:  "Expect slow upwind progress on this leg segment; verify sea room for tacking.",
			})
		} else {
			alerts = append(alerts, Alert{
				Severity: "info", Category: "navigation", Icon: "route",
				Message: fmt.Sprintf("Planned route %s (heading %.0f°) faces moderate %.0f kt headwinds from %s.", segLabel, seg.BearingDeg, windSpeed, w.WindDirection),
				Action:  "Account for tacking angles along this planned route segment.",
			})
		}
	}

	return alerts
}

func buildPeakWindAlert(w model.WeatherSummary, peakWind float64, peakIdx int) (Alert, bool) {
	if peakWind < windWarningKt {
		return Alert{}, false
	}
	isDanger := peakWind > windDangerKt
	dir := strings.TrimSpace(w.WindDirection)
	if peakIdx >= 0 {
		if d := windDirAt(w, peakIdx); d != "" {
			dir = d
		}
	}
	var gust float64
	winStart, winEnd := peakIdx, peakIdx
	if peakIdx >= 0 {
		winStart, winEnd = contiguousSpan(len(w.HourlyWind), peakIdx, func(k int) bool {
			if isDanger {
				return w.HourlyWind[k] > windDangerKt
			}
			return w.HourlyWind[k] >= windWarningKt
		})
		gust = peakGustInRange(w, winStart, winEnd)
	}
	detail := formatPeakWindDetails(dir, gust, peakWind)
	if isDanger {
		msg := fmt.Sprintf("Forecast wind peaks at %.0f knots%s, exceeding the %.0f-knot danger threshold.", peakWind, detail, windDangerKt)
		if peakIdx >= 0 {
			if winStart != winEnd {
				msg = fmt.Sprintf(
					"Forecast wind peaks at %.0f knots%s around %s, exceeding the %.0f-knot danger threshold from %s.",
					peakWind,
					detail,
					formatHour(w, peakIdx),
					windDangerKt,
					formatDashRange(w, winStart, winEnd),
				)
			} else {
				msg = fmt.Sprintf(
					"Forecast wind peaks at %.0f knots%s around %s, exceeding the %.0f-knot danger threshold.",
					peakWind,
					detail,
					formatHour(w, peakIdx),
					windDangerKt,
				)
			}
		}
		return Alert{
			Severity: "danger", Category: "weather", Icon: "storm",
			Message: msg,
			Action:  "Postpone departure and secure the vessel until winds subside.",
		}, true
	}
	msg := fmt.Sprintf("Forecast wind peaks at %.0f knots%s (%.0f-%.0f knot warning range).", peakWind, detail, windWarningKt, windDangerKt)
	if peakIdx >= 0 {
		if winStart != winEnd {
			msg = fmt.Sprintf(
				"Forecast wind peaks at %.0f knots%s around %s, remaining in the %.0f-%.0f knot warning range from %s.",
				peakWind,
				detail,
				formatHour(w, peakIdx),
				windWarningKt,
				windDangerKt,
				formatDashRange(w, winStart, winEnd),
			)
		} else {
			msg = fmt.Sprintf(
				"Forecast wind peaks at %.0f knots%s around %s (%.0f-%.0f knot warning range).",
				peakWind,
				detail,
				formatHour(w, peakIdx),
				windWarningKt,
				windDangerKt,
			)
		}
	}
	return Alert{
		Severity: "warning", Category: "weather", Icon: "air",
		Message: msg,
		Action:  "Reef early and expect a strenuous, uncomfortable passage.",
	}, true
}

func buildPeakWaveAlert(w model.WeatherSummary, peakWave float64, peakIdx int) (Alert, bool) {
	if peakWave < waveWarningFt {
		return Alert{}, false
	}
	isDanger := peakWave > waveDangerFt
	winStart, winEnd := peakIdx, peakIdx
	if peakIdx >= 0 {
		winStart, winEnd = contiguousSpan(len(w.HourlyWaveHeight), peakIdx, func(k int) bool {
			if isDanger {
				return w.HourlyWaveHeight[k] > waveDangerFt
			}
			return w.HourlyWaveHeight[k] >= waveWarningFt
		})
	}
	if isDanger {
		msg := fmt.Sprintf("Forecast wave height peaks at %.0f ft, exceeding the %.0f-ft danger threshold.", peakWave, waveDangerFt)
		if peakIdx >= 0 {
			if winStart != winEnd {
				msg = fmt.Sprintf(
					"Forecast wave height peaks at %.0f ft around %s, exceeding the %.0f-ft danger threshold from %s.",
					peakWave,
					formatHour(w, peakIdx),
					waveDangerFt,
					formatDashRange(w, winStart, winEnd),
				)
			} else {
				msg = fmt.Sprintf(
					"Forecast wave height peaks at %.0f ft around %s, exceeding the %.0f-ft danger threshold.",
					peakWave,
					formatHour(w, peakIdx),
					waveDangerFt,
				)
			}
		}
		return Alert{
			Severity: "danger", Category: "weather", Icon: "waves",
			Message: msg,
			Action:  "Avoid open-water passage until seas moderate.",
		}, true
	}
	msg := fmt.Sprintf("Forecast wave height peaks at %.0f ft (%.0f-%.0f ft warning range).", peakWave, waveWarningFt, waveDangerFt)
	if peakIdx >= 0 {
		if winStart != winEnd {
			msg = fmt.Sprintf(
				"Forecast wave height peaks at %.0f ft around %s, remaining in the %.0f-%.0f ft warning range from %s.",
				peakWave,
				formatHour(w, peakIdx),
				waveWarningFt,
				waveDangerFt,
				formatDashRange(w, winStart, winEnd),
			)
		} else {
			msg = fmt.Sprintf(
				"Forecast wave height peaks at %.0f ft around %s (%.0f-%.0f ft warning range).",
				peakWave,
				formatHour(w, peakIdx),
				waveWarningFt,
				waveDangerFt,
			)
		}
	}
	return Alert{
		Severity: "warning", Category: "weather", Icon: "waves",
		Message: msg,
		Action:  "Expect rough, tiring conditions; stow gear and brief the crew.",
	}, true
}

// steepSeas reports whether any forecast hour (or the summary) pairs a wave
// height above waveSteepHeightFt with a period at or below waveSteepPeriodSecs.
func steepSeas(w model.WeatherSummary) (string, bool) {
	if w.WaveDataUnavailable {
		return "", false
	}
	n := len(w.HourlyWaveHeight)
	if n > len(w.HourlyWavePeriod) {
		n = len(w.HourlyWavePeriod)
	}
	isSteep := func(k int) bool {
		p := w.HourlyWavePeriod[k]
		return w.HourlyWaveHeight[k] > waveSteepHeightFt && p > 0 && p <= waveSteepPeriodSecs
	}
	bestIdx := -1
	for i := 0; i < n; i++ {
		if !isSteep(i) {
			continue
		}
		if bestIdx < 0 ||
			w.HourlyWaveHeight[i] > w.HourlyWaveHeight[bestIdx] ||
			(w.HourlyWaveHeight[i] == w.HourlyWaveHeight[bestIdx] && w.HourlyWavePeriod[i] < w.HourlyWavePeriod[bestIdx]) {
			bestIdx = i
		}
	}
	if bestIdx >= 0 {
		startIdx, endIdx := contiguousSpan(n, bestIdx, isSteep)
		if startIdx != endIdx {
			return fmt.Sprintf(
				"Short wave period (%.0fs, <= %.0fs) with waves up to %.1f ft from %s indicates steep, dangerous seas.",
				w.HourlyWavePeriod[bestIdx],
				waveSteepPeriodSecs,
				w.HourlyWaveHeight[bestIdx],
				formatDashRange(w, startIdx, endIdx),
			), true
		}
		return fmt.Sprintf(
			"Short wave period (%.0fs, <= %.0fs) with %.1f ft waves around %s indicates steep, dangerous seas.",
			w.HourlyWavePeriod[bestIdx],
			waveSteepPeriodSecs,
			w.HourlyWaveHeight[bestIdx],
			formatHour(w, bestIdx),
		), true
	}
	if w.WaveHeightFt > waveSteepHeightFt && w.WavePeriod > 0 && w.WavePeriod <= waveSteepPeriodSecs {
		return fmt.Sprintf(
			"Short wave period (<= %.0fs) with wave height over %.0f ft indicates steep, dangerous seas.",
			waveSteepPeriodSecs,
			waveSteepHeightFt,
		), true
	}
	return "", false
}

// suddenDeterioration checks if wind or wave conditions jump from Safe (<18 kt / <7 ft)
// to Danger (>33 kt / >13 ft) within any 3-hour sliding window.
func suddenDeterioration(w model.WeatherSummary) (string, bool) {
	type jump struct {
		startIdx, endIdx int
		base, peak       float64
		delta            float64
		isDay1           bool
	}
	betterJump := func(a, b jump) bool {
		if a.isDay1 != b.isDay1 {
			return a.isDay1
		}
		if a.delta != b.delta {
			return a.delta > b.delta
		}
		if a.peak != b.peak {
			return a.peak > b.peak
		}
		spanA, spanB := a.endIdx-a.startIdx, b.endIdx-b.startIdx
		if spanA != spanB {
			return spanA < spanB
		}
		return a.startIdx < b.startIdx
	}

	var bestWind jump
	foundWind := false
	for i := 0; i < len(w.HourlyWind); i++ {
		if w.HourlyWind[i] >= windWarningKt {
			continue
		}
		for j := i + 1; j <= i+3 && j < len(w.HourlyWind); j++ {
			if w.HourlyWind[j] <= windDangerKt {
				continue
			}
			cand := jump{
				startIdx: i,
				endIdx:   j,
				base:     w.HourlyWind[i],
				peak:     w.HourlyWind[j],
				delta:    math.Round(w.HourlyWind[j]) - math.Round(w.HourlyWind[i]),
				isDay1:   !isNextDaySlot(w, i),
			}
			if !foundWind || betterJump(cand, bestWind) {
				bestWind = cand
				foundWind = true
			}
		}
	}
	if foundWind {
		return fmt.Sprintf(
			"Sudden severe wind deterioration: winds escalate from %.0f to %.0f knots (safe to danger) between %s (%s)%s.",
			bestWind.base,
			bestWind.peak,
			formatBetweenRange(w, bestWind.startIdx, bestWind.endIdx),
			formatDurationHours(bestWind.endIdx-bestWind.startIdx),
			formatWindRangeDetails(w, bestWind.startIdx, bestWind.endIdx, bestWind.peak),
		), true
	}

	// The wind half above still applies without wave coverage; only the
	// sea-state half depends on readings this position does not have.
	if w.WaveDataUnavailable {
		return "", false
	}
	var bestWave jump
	foundWave := false
	for i := 0; i < len(w.HourlyWaveHeight); i++ {
		if w.HourlyWaveHeight[i] >= waveWarningFt {
			continue
		}
		for j := i + 1; j <= i+3 && j < len(w.HourlyWaveHeight); j++ {
			if w.HourlyWaveHeight[j] <= waveDangerFt {
				continue
			}
			cand := jump{
				startIdx: i,
				endIdx:   j,
				base:     w.HourlyWaveHeight[i],
				peak:     w.HourlyWaveHeight[j],
				delta:    w.HourlyWaveHeight[j] - w.HourlyWaveHeight[i],
				isDay1:   !isNextDaySlot(w, i),
			}
			if !foundWave || betterJump(cand, bestWave) {
				bestWave = cand
				foundWave = true
			}
		}
	}
	if foundWave {
		return fmt.Sprintf(
			"Sudden severe sea-state deterioration: waves build from %.1f ft to %.1f ft (safe to danger) between %s (%s).",
			bestWave.base,
			bestWave.peak,
			formatBetweenRange(w, bestWave.startIdx, bestWave.endIdx),
			formatDurationHours(bestWave.endIdx-bestWave.startIdx),
		), true
	}
	return "", false
}

// precipitationWarning checks for heavy rain (> 0.1 in/hr) or snow in conditions.
func precipitationWarning(w model.WeatherSummary) (string, bool) {
	isSnow := func(k int) bool {
		cl := strings.ToLower(w.HourlyConditions[k])
		return strings.Contains(cl, "snow") || strings.Contains(cl, "blizzard")
	}
	for i := range w.HourlyConditions {
		if isSnow(i) {
			startIdx, endIdx := contiguousSpan(len(w.HourlyConditions), i, isSnow)
			if startIdx != endIdx {
				return fmt.Sprintf(
					"Snow is forecast from %s, reducing visibility and creating slick decks.",
					formatDashRange(w, startIdx, endIdx),
				), true
			}
			return fmt.Sprintf(
				"Snow is forecast around %s, reducing visibility and creating slick decks.",
				formatHour(w, startIdx),
			), true
		}
	}
	condLower := strings.ToLower(w.Condition + " " + w.Summary)
	if strings.Contains(condLower, "snow") || strings.Contains(condLower, "blizzard") || strings.Contains(condLower, "flurr") {
		return "Snow is forecast, bringing freezing deck hazards and severely reduced visibility.", true
	}
	var maxPrecip float64
	peakIdx := -1
	for i, p := range w.HourlyPrecip {
		if p > maxPrecip {
			maxPrecip = p
			peakIdx = i
		}
	}
	if maxPrecip > precipWarningInHr && peakIdx >= 0 {
		startIdx, endIdx := contiguousSpan(len(w.HourlyPrecip), peakIdx, func(k int) bool {
			return w.HourlyPrecip[k] > precipWarningInHr
		})
		if startIdx != endIdx {
			return fmt.Sprintf(
				"Significant precipitation forecast from %s (peaks at %.2f in/hr around %s, exceeding %.1f in/hr), degrading visibility.",
				formatDashRange(w, startIdx, endIdx),
				maxPrecip,
				formatHour(w, peakIdx),
				precipWarningInHr,
			), true
		}
		return fmt.Sprintf(
			"Significant precipitation forecast around %s (peaks at %.2f in/hr, exceeding %.1f in/hr), degrading visibility.",
			formatHour(w, peakIdx),
			maxPrecip,
			precipWarningInHr,
		), true
	}
	return "", false
}

// windSpeedSurge checks for wind speed doubling (to >= 16 kts) within 6 hours
// from a base of at least 6 kts. Surges starting on the voyage day take
// priority over next-day-only surges, favoring the largest whole-knot increase,
// higher peak, shorter span (trimming flat lead-in/plateau hours), and earliest onset.
func windSpeedSurge(w model.WeatherSummary) (string, bool) {
	type surge struct {
		startIdx, endIdx int
		base, peak       float64
		roundDelta       float64
		roundPeak        float64
		isDay1           bool
	}
	better := func(a, b surge) bool {
		if a.isDay1 != b.isDay1 {
			return a.isDay1
		}
		if a.roundDelta != b.roundDelta {
			return a.roundDelta > b.roundDelta
		}
		if a.roundPeak != b.roundPeak {
			return a.roundPeak > b.roundPeak
		}
		spanA, spanB := a.endIdx-a.startIdx, b.endIdx-b.startIdx
		if spanA != spanB {
			return spanA < spanB
		}
		return a.startIdx < b.startIdx
	}

	var best surge
	found := false
	for i := 0; i < len(w.HourlyWind); i++ {
		base := w.HourlyWind[i]
		if base < 6.0 {
			continue
		}
		for j := i + 1; j <= i+6 && j < len(w.HourlyWind); j++ {
			peak := w.HourlyWind[j]
			if peak < base*2.0 || peak < 16.0 {
				continue
			}
			cand := surge{
				startIdx:   i,
				endIdx:     j,
				base:       base,
				peak:       peak,
				roundDelta: math.Round(peak) - math.Round(base),
				roundPeak:  math.Round(peak),
				isDay1:     !isNextDaySlot(w, i),
			}
			if !found || better(cand, best) {
				best = cand
				found = true
			}
		}
	}
	if !found {
		return "", false
	}
	verb := "doubles"
	if math.Round(best.peak) > math.Round(best.base)*2 {
		verb = "more than doubles"
	}
	return fmt.Sprintf(
		"Wind speed %s from %.0f to %.0f knots between %s (%s)%s.",
		verb,
		best.base,
		best.peak,
		formatBetweenRange(w, best.startIdx, best.endIdx),
		formatDurationHours(best.endIdx-best.startIdx),
		formatWindRangeDetails(w, best.startIdx, best.endIdx, best.peak),
	), true
}

// temperatureDrop checks for a temperature drop exceeding 15°F across the
// hourly forecast, reporting the peak-to-trough drop and time range.
func temperatureDrop(w model.WeatherSummary) (string, bool) {
	if len(w.HourlyTemp) <= 1 {
		return "", false
	}
	maxPrior := w.HourlyTemp[0]
	maxPriorIdx := 0
	var maxDrop float64
	var bestStart, bestEnd int
	for i := 1; i < len(w.HourlyTemp); i++ {
		t := w.HourlyTemp[i]
		if drop := maxPrior - t; drop > maxDrop {
			maxDrop = drop
			bestStart = maxPriorIdx
			bestEnd = i
		}
		if t >= maxPrior {
			maxPrior = t
			maxPriorIdx = i
		}
	}
	if maxDrop > tempDropWarningF {
		return fmt.Sprintf(
			"Sharp temperature drop of %.0f°F (%.0f°F to %.0f°F) between %s, signaling a strong frontal passage.",
			maxDrop,
			w.HourlyTemp[bestStart],
			w.HourlyTemp[bestEnd],
			formatBetweenRange(w, bestStart, bestEnd),
		), true
	}
	return "", false
}

// windDirectionShift checks for a >90° wind direction change within a 6-hour window
// when wind speed exceeds 10 knots.
func windDirectionShift(w model.WeatherSummary) (string, bool) {
	n := len(w.HourlyWindDir)
	if n == 0 {
		return "", false
	}
	type shift struct {
		startIdx, endIdx int
		diff             float64
		maxSpd           float64
		isDay1           bool
	}
	better := func(a, b shift) bool {
		if a.isDay1 != b.isDay1 {
			return a.isDay1
		}
		if math.Round(a.maxSpd) != math.Round(b.maxSpd) {
			return math.Round(a.maxSpd) > math.Round(b.maxSpd)
		}
		if a.diff != b.diff {
			return a.diff > b.diff
		}
		spanA, spanB := a.endIdx-a.startIdx, b.endIdx-b.startIdx
		if spanA != spanB {
			return spanA < spanB
		}
		return a.startIdx < b.startIdx
	}

	var best shift
	found := false
	for i := 0; i < n; i++ {
		deg1, ok1 := cardinalToDegrees(w.HourlyWindDir[i])
		if !ok1 {
			continue
		}
		spd1 := w.WindSpeedKt
		if i < len(w.HourlyWind) {
			spd1 = w.HourlyWind[i]
		}
		for j := i + 1; j <= i+6 && j < n; j++ {
			deg2, ok2 := cardinalToDegrees(w.HourlyWindDir[j])
			if !ok2 {
				continue
			}
			spd2 := w.WindSpeedKt
			if j < len(w.HourlyWind) {
				spd2 = w.HourlyWind[j]
			}
			if spd1 <= windShiftMinWindKt && spd2 <= windShiftMinWindKt {
				continue
			}
			diff := angularDiff(deg1, deg2)
			if diff <= windShiftWarningDeg {
				continue
			}
			cand := shift{
				startIdx: i,
				endIdx:   j,
				diff:     diff,
				maxSpd:   math.Max(spd1, spd2),
				isDay1:   !isNextDaySlot(w, i),
			}
			if !found || better(cand, best) {
				best = cand
				found = true
			}
		}
	}
	if !found {
		return "", false
	}
	return fmt.Sprintf(
		"Major wind shift of %.0f° (%s to %s) between %s with winds up to %.0f knots.",
		best.diff,
		strings.TrimSpace(w.HourlyWindDir[best.startIdx]),
		strings.TrimSpace(w.HourlyWindDir[best.endIdx]),
		formatBetweenRange(w, best.startIdx, best.endIdx),
		best.maxSpd,
	), true
}

// windWaveOpposition checks whether wind direction and wave direction are opposed
// (135° to 225° difference) while wind > 15 kts and wave height >= 3 ft.
func windWaveOpposition(w model.WeatherSummary) (string, bool) {
	if w.WaveDataUnavailable {
		return "", false
	}
	n := len(w.HourlyWindDir)
	if len(w.HourlyWaveDir) < n {
		n = len(w.HourlyWaveDir)
	}
	opposingAt := func(i int) (windKt, waveFt float64, ok bool) {
		windDeg, valid := cardinalToDegrees(w.HourlyWindDir[i])
		if !valid {
			return 0, 0, false
		}
		windKt = w.WindSpeedKt
		if i < len(w.HourlyWind) {
			windKt = w.HourlyWind[i]
		}
		waveFt = w.WaveHeightFt
		if i < len(w.HourlyWaveHeight) {
			waveFt = w.HourlyWaveHeight[i]
		}
		if windKt <= choppyMinWindKt || waveFt < choppyMinWaveFt {
			return 0, 0, false
		}
		diff := angularDiff(windDeg, w.HourlyWaveDir[i])
		return windKt, waveFt, diff >= choppyOppositionMin && diff <= choppyOppositionMax
	}

	bestIdx := -1
	var bestWind, bestWave float64
	bestDay1 := false
	for i := 0; i < n; i++ {
		windKt, waveFt, ok := opposingAt(i)
		if !ok {
			continue
		}
		day1 := !isNextDaySlot(w, i)
		if bestIdx < 0 ||
			(day1 && !bestDay1) ||
			(day1 == bestDay1 && (windKt > bestWind || (windKt == bestWind && waveFt > bestWave))) {
			bestIdx = i
			bestWind = windKt
			bestWave = waveFt
			bestDay1 = day1
		}
	}
	if bestIdx >= 0 {
		startIdx, endIdx := contiguousSpan(n, bestIdx, func(k int) bool {
			_, _, ok := opposingAt(k)
			return ok
		})
		timeClause := "around " + formatHour(w, bestIdx)
		if startIdx != endIdx {
			timeClause = "from " + formatDashRange(w, startIdx, endIdx)
		}
		return fmt.Sprintf(
			"Opposing wind (%s at %.0f knots) and wave train (%.0f° at %.1f ft) %s will generate steep, choppy seas.",
			strings.TrimSpace(w.HourlyWindDir[bestIdx]),
			bestWind,
			w.HourlyWaveDir[bestIdx],
			bestWave,
			timeClause,
		), true
	}
	if w.WindSpeedKt > choppyMinWindKt && w.WaveHeightFt >= choppyMinWaveFt && w.WaveDirection > 0 {
		if windDeg, ok := cardinalToDegrees(w.WindDirection); ok {
			diff := angularDiff(windDeg, w.WaveDirection)
			if diff >= choppyOppositionMin && diff <= choppyOppositionMax {
				return fmt.Sprintf("Opposing wind (%s at %.0f knots) and swell direction (%.0f°) will produce steep, choppy seas.", w.WindDirection, w.WindSpeedKt, w.WaveDirection), true
			}
		}
	}
	return "", false
}

func parseHourlyTimestamp(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{"2006-01-02T15:04", time.RFC3339, "2006-01-02T15:04:05", "2006-01-02 15:04"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// hourSlot resolves a forecast hour index to its 24-hour clock string ("15:00")
// and whether it falls after the first calendar day in the forecast.
func hourSlot(w model.WeatherSummary, idx int) (string, bool) {
	if idx < 0 {
		idx = 0
	}
	if idx < len(w.HourlyTime) {
		if t, ok := parseHourlyTimestamp(w.HourlyTime[idx]); ok {
			clock := t.Format("15:04")
			if base, okBase := parseHourlyTimestamp(w.HourlyTime[0]); okBase {
				return clock, t.Format("2006-01-02") != base.Format("2006-01-02")
			}
			return clock, idx >= 24
		}
	}
	return fmt.Sprintf("%02d:00", idx%24), idx >= 24
}

func isNextDaySlot(w model.WeatherSummary, idx int) bool {
	_, nextDay := hourSlot(w, idx)
	return nextDay
}

func formatHour(w model.WeatherSummary, idx int) string {
	clock, nextDay := hourSlot(w, idx)
	if nextDay {
		return clock + " next day"
	}
	return clock
}

func formatBetweenRange(w model.WeatherSummary, startIdx, endIdx int) string {
	startClock, _ := hourSlot(w, startIdx)
	endClock, endNext := hourSlot(w, endIdx)
	if endNext {
		return fmt.Sprintf("%s and %s next day", startClock, endClock)
	}
	return fmt.Sprintf("%s and %s", startClock, endClock)
}

func formatDashRange(w model.WeatherSummary, startIdx, endIdx int) string {
	if startIdx == endIdx {
		return formatHour(w, startIdx)
	}
	startClock, _ := hourSlot(w, startIdx)
	endClock, endNext := hourSlot(w, endIdx)
	if endNext {
		return fmt.Sprintf("%s–%s next day", startClock, endClock)
	}
	return fmt.Sprintf("%s–%s", startClock, endClock)
}

func formatDurationHours(hours int) string {
	if hours == 1 {
		return "1 hour"
	}
	return fmt.Sprintf("%d hours", hours)
}

func contiguousSpan(n, centerIdx int, pred func(int) bool) (int, int) {
	start, end := centerIdx, centerIdx
	for start > 0 && pred(start-1) {
		start--
	}
	for end+1 < n && pred(end+1) {
		end++
	}
	return start, end
}

func windDirAt(w model.WeatherSummary, idx int) string {
	if idx >= 0 && idx < len(w.HourlyWindDir) {
		return strings.TrimSpace(w.HourlyWindDir[idx])
	}
	return ""
}

func peakGustInRange(w model.WeatherSummary, startIdx, endIdx int) float64 {
	var peak float64
	for k := startIdx; k <= endIdx && k < len(w.HourlyGusts); k++ {
		if w.HourlyGusts[k] > peak {
			peak = w.HourlyGusts[k]
		}
	}
	return peak
}

func formatPeakWindDetails(dir string, gust, peakWind float64) string {
	hasGust := math.Round(gust) > math.Round(peakWind)
	switch {
	case dir != "" && hasGust:
		return fmt.Sprintf(" from %s (gusts to %.0f knots)", dir, gust)
	case dir != "":
		return " from " + dir
	case hasGust:
		return fmt.Sprintf(" (gusts to %.0f knots)", gust)
	default:
		return ""
	}
}

func formatWindRangeDetails(w model.WeatherSummary, startIdx, endIdx int, endWind float64) string {
	dirStart := windDirAt(w, startIdx)
	dirEnd := windDirAt(w, endIdx)
	peakGust := peakGustInRange(w, startIdx, endIdx)
	hasGust := math.Round(peakGust) > math.Round(endWind)
	var dirPart string
	switch {
	case dirStart != "" && dirEnd != "" && !strings.EqualFold(dirStart, dirEnd):
		dirPart = fmt.Sprintf("shifting %s to %s", dirStart, dirEnd)
	case dirEnd != "":
		dirPart = "from " + dirEnd
	case dirStart != "":
		dirPart = "from " + dirStart
	}
	switch {
	case dirPart != "" && hasGust:
		return fmt.Sprintf(", %s with gusts to %.0f knots", dirPart, peakGust)
	case dirPart != "":
		return ", " + dirPart
	case hasGust:
		return fmt.Sprintf(", gusting to %.0f knots", peakGust)
	default:
		return ""
	}
}

func cardinalToDegrees(dir string) (float64, bool) {
	d := strings.ToUpper(strings.TrimSpace(dir))
	if d == "" {
		return 0, false
	}
	cardinals := map[string]float64{
		"N": 0, "NNE": 22.5, "NE": 45, "ENE": 67.5,
		"E": 90, "ESE": 112.5, "SE": 135, "SSE": 157.5,
		"S": 180, "SSW": 202.5, "SW": 225, "WSW": 247.5,
		"W": 270, "WNW": 292.5, "NW": 315, "NNW": 337.5,
	}
	if deg, ok := cardinals[d]; ok {
		return deg, true
	}
	return 0, false
}

func angularDiff(a, b float64) float64 {
	diff := math.Mod(math.Abs(a-b), 360.0)
	if diff > 180.0 {
		diff = 360.0 - diff
	}
	return diff
}

// SingleDayHourLimit returns the number of leading hourly slots belonging to
// the first calendar day of w (handling DST 23h/25h days when HourlyTime is
// populated, or defaulting to 24 hours).
func SingleDayHourLimit(w model.WeatherSummary) int {
	if len(w.HourlyTime) > 0 {
		if base, ok := parseHourlyTimestamp(w.HourlyTime[0]); ok {
			baseDate := base.Format("2006-01-02")
			n := 0
			for n < len(w.HourlyTime) {
				t, valid := parseHourlyTimestamp(w.HourlyTime[n])
				if !valid || t.Format("2006-01-02") != baseDate {
					break
				}
				n++
			}
			if n > 0 {
				return n
			}
		}
	}
	return 24
}

func trimSlice[T any](s []T, limit int) []T {
	if len(s) <= limit {
		return s
	}
	return s[:limit]
}

// TrimWeatherToSingleDay returns a copy of w with all hourly series capped to
// the first calendar day, omitting next-day hours from 48-hour forecasts.
func TrimWeatherToSingleDay(w model.WeatherSummary) model.WeatherSummary {
	limit := SingleDayHourLimit(w)
	w.HourlyTime = trimSlice(w.HourlyTime, limit)
	w.HourlyWind = trimSlice(w.HourlyWind, limit)
	w.HourlyWindDir = trimSlice(w.HourlyWindDir, limit)
	w.HourlyConditions = trimSlice(w.HourlyConditions, limit)
	w.HourlyTemp = trimSlice(w.HourlyTemp, limit)
	w.HourlyGusts = trimSlice(w.HourlyGusts, limit)
	w.HourlyPrecip = trimSlice(w.HourlyPrecip, limit)
	w.HourlyWaveHeight = trimSlice(w.HourlyWaveHeight, limit)
	w.HourlyWavePeriod = trimSlice(w.HourlyWavePeriod, limit)
	w.HourlyWaveDir = trimSlice(w.HourlyWaveDir, limit)
	if w.StartWaves != nil {
		sw := *w.StartWaves
		sw.HourlyHeight = trimSlice(sw.HourlyHeight, limit)
		sw.HourlyPeriod = trimSlice(sw.HourlyPeriod, limit)
		sw.HourlyDir = trimSlice(sw.HourlyDir, limit)
		w.StartWaves = &sw
	}
	if w.EndWaves != nil {
		ew := *w.EndWaves
		ew.HourlyHeight = trimSlice(ew.HourlyHeight, limit)
		ew.HourlyPeriod = trimSlice(ew.HourlyPeriod, limit)
		ew.HourlyDir = trimSlice(ew.HourlyDir, limit)
		w.EndWaves = &ew
	}
	return w
}

func datePrefix(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 10 && s[4] == '-' && s[7] == '-' {
		return s[:10]
	}
	return ""
}

// tidalRange returns the max-minus-min tide-event height, and whether enough
// data was present to compute it. When singleDay is true and events carry date
// timestamps, only events on the first calendar date are included.
func tidalRange(tidesJSON []byte, singleDay bool) (float64, bool) {
	if len(tidesJSON) == 0 {
		return 0, false
	}
	var t tideData
	if err := json.Unmarshal(tidesJSON, &t); err != nil || len(t.Events) == 0 {
		return 0, false
	}
	events := t.Events
	if singleDay {
		var baseDate string
		for _, e := range events {
			if d := datePrefix(e.Time); d != "" {
				baseDate = d
				break
			}
		}
		if baseDate != "" {
			filtered := make([]tideEvent, 0, len(events))
			for _, e := range events {
				d := datePrefix(e.Time)
				if d == "" || d == baseDate {
					filtered = append(filtered, e)
				}
			}
			if len(filtered) > 0 {
				events = filtered
			}
		}
	}
	min, max := events[0].HeightFt, events[0].HeightFt
	for _, e := range events[1:] {
		if e.HeightFt < min {
			min = e.HeightFt
		}
		if e.HeightFt > max {
			max = e.HeightFt
		}
	}
	return max - min, true
}
