package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"

	"app/internal/gpx"
	"app/internal/model"
)

const stopoverDedupNM = 0.35

var plusCodePrefixRe = regexp.MustCompile(`^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,3}\b`)

// reverseGeocodeStopoverFn can be overridden in tests to avoid live Maps API calls.
var reverseGeocodeStopoverFn = reverseGeocodeStopover

func reverseGeocodeStopover(ctx context.Context, lat, lng float64) (string, string, error) {
	apiKey := os.Getenv("NAVALPLAN_BACKEND_MAPS_API_KEY")
	if apiKey == "" {
		return "", "", fmt.Errorf("NAVALPLAN_BACKEND_MAPS_API_KEY not set")
	}
	endpoint := fmt.Sprintf("https://maps.googleapis.com/maps/api/geocode/json?latlng=%.6f,%.6f&key=%s",
		lat, lng, url.QueryEscape(apiKey))
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", "", fmt.Errorf("create reverse geocode request: %w", err)
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", "", fmt.Errorf("execute reverse geocode request: %w", err)
	}
	defer resp.Body.Close()

	var result struct {
		Status  string `json:"status"`
		Results []struct {
			FormattedAddress  string `json:"formatted_address"`
			AddressComponents []struct {
				LongName string   `json:"long_name"`
				Types    []string `json:"types"`
			} `json:"address_components"`
		} `json:"results"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return "", "", fmt.Errorf("decode reverse geocode response: %w", err)
	}
	if result.Status != "OK" || len(result.Results) == 0 {
		return "", "", fmt.Errorf("reverse geocoding failed with status: %s", result.Status)
	}

	preferredTypes := []string{
		"natural_feature",
		"park",
		"point_of_interest",
		"establishment",
		"neighborhood",
		"sublocality_level_1",
		"sublocality",
		"locality",
		"administrative_area_level_2",
	}
	var bestName, precise string
	for _, r := range result.Results {
		if precise == "" && r.FormattedAddress != "" && !plusCodePrefixRe.MatchString(strings.TrimSpace(r.FormattedAddress)) {
			precise = strings.TrimSpace(r.FormattedAddress)
		}
	}
	for _, wantType := range preferredTypes {
		for _, r := range result.Results {
			for _, comp := range r.AddressComponents {
				if hasString(comp.Types, wantType) {
					cand := strings.TrimSpace(comp.LongName)
					if cand != "" && !plusCodePrefixRe.MatchString(cand) {
						bestName = cand
						if precise == "" && r.FormattedAddress != "" {
							precise = strings.TrimSpace(r.FormattedAddress)
						}
						return bestName, precise, nil
					}
				}
			}
		}
	}
	if precise != "" {
		first := strings.TrimSpace(strings.Split(precise, ",")[0])
		if first != "" {
			return first, precise, nil
		}
	}
	return "", "", fmt.Errorf("no usable place name in reverse geocode response")
}

func hasString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

// mergeTrackStopovers merges track-detected stopovers with existing stopovers on a day.
// Manual stopovers are always preserved. When replaceTrack is true, prior track-sourced
// stopovers are replaced with detected ones; when false, new track stopovers are added.
func mergeTrackStopovers(existing model.StopoverList, detected []model.Stopover, replaceTrack bool) (model.StopoverList, bool) {
	result := make(model.StopoverList, 0, len(existing)+len(detected))
	for _, s := range existing {
		if replaceTrack && s.Source == "track" {
			continue
		}
		result = append(result, s)
	}
	for _, det := range detected {
		dup := false
		for i := range result {
			if lookoutHaversineNM(result[i].Latitude, result[i].Longitude, det.Latitude, det.Longitude) <= stopoverDedupNM {
				if result[i].Name == "" && det.Name != "" {
					result[i].Name = det.Name
				}
				if result[i].PreciseLocation == "" && det.PreciseLocation != "" {
					result[i].PreciseLocation = det.PreciseLocation
				}
				dup = true
				break
			}
		}
		if !dup {
			result = append(result, det)
		}
	}
	changed := !stopoverListsEqual(existing, result)
	return result, changed
}

func stopoverListsEqual(a, b model.StopoverList) bool {
	if (a == nil) != (b == nil) {
		return false
	}
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].Name != b[i].Name ||
			a[i].PreciseLocation != b[i].PreciseLocation ||
			a[i].Source != b[i].Source ||
			a[i].TrackID != b[i].TrackID ||
			lookoutHaversineNM(a[i].Latitude, a[i].Longitude, b[i].Latitude, b[i].Longitude) > 0.001 {
			return false
		}
	}
	return true
}

func (h *Handler) detectAndResolveStopoversForDay(ctx context.Context, day *model.VoyageDay, allTracks []model.VoyageTrack, dayPosition, totalDays int) []model.Stopover {
	if day == nil || len(allTracks) == 0 {
		return nil
	}
	dayTracks := matchTracksForDay(day, allTracks, dayPosition, totalDays, true)
	if len(dayTracks) == 0 {
		// Fall back to recorded tracks when no planned tracks exist for the day.
		dayTracks = matchTracksForDay(day, allTracks, dayPosition, totalDays, false)
	}
	if len(dayTracks) == 0 {
		return nil
	}
	detected := gpx.DetectTrackStopovers(dayTracks, day)
	if len(detected) == 0 {
		return nil
	}
	out := make([]model.Stopover, 0, len(detected))
	for _, d := range detected {
		name := strings.TrimSpace(d.Name)
		precise := ""
		if name == "" {
			if revName, revPrecise, err := reverseGeocodeStopoverFn(ctx, d.Latitude, d.Longitude); err == nil && revName != "" {
				name = revName
				precise = revPrecise
			} else {
				name = fmt.Sprintf("Stopover (%.3f, %.3f)", d.Latitude, d.Longitude)
			}
		}
		out = append(out, model.Stopover{
			Name:            name,
			PreciseLocation: precise,
			Latitude:        d.Latitude,
			Longitude:       d.Longitude,
			Source:          "track",
			TrackID:         d.TrackID,
		})
	}
	return out
}

func (h *Handler) syncStopoversForDaysFromTracks(ctx context.Context, voyageID int64, days []model.VoyageDay) {
	if len(days) == 0 {
		return
	}
	hasValidDay := false
	for _, d := range days {
		if d.DayType != model.DayTypePassagePoint &&
			(d.StartLatitude != 0 || d.StartLongitude != 0 || d.EndLatitude != 0 || d.EndLongitude != 0) {
			hasValidDay = true
			break
		}
	}
	if !hasValidDay {
		return
	}
	allTracks, err := h.DB.ListVoyageTracks(ctx, voyageID)
	if err != nil || len(allTracks) == 0 {
		return
	}
	orderedDays := make([]model.VoyageDay, len(days))
	copy(orderedDays, days)
	sort.Slice(orderedDays, func(i, j int) bool {
		return orderedDays[i].TargetDate.Before(orderedDays[j].TargetDate)
	})
	for idx := range orderedDays {
		d := &orderedDays[idx]
		if d.DayType == model.DayTypePassagePoint {
			continue
		}
		detected := h.detectAndResolveStopoversForDay(ctx, d, allTracks, idx+1, len(orderedDays))
		if len(detected) == 0 {
			continue
		}
		merged, changed := mergeTrackStopovers(d.Stopovers, detected, false)
		if !changed {
			continue
		}
		if err := h.DB.UpdateDayStopovers(ctx, d.ID, merged); err != nil {
			slog.WarnContext(ctx, "Failed to persist track-detected stopovers on upload",
				"voyage_id", voyageID, "day_id", d.ID, "error", err)
		}
	}
}

// ensureStopoversForDayResearch auto-detects and persists stopovers from uploaded tracks
// when a day's stopovers have not yet been initialized (day.Stopovers == nil).
// If the user already explicitly edited or cleared stopovers (day.Stopovers != nil),
// their explicit list is respected without resurrecting deleted entries.
func (h *Handler) ensureStopoversForDayResearch(ctx context.Context, day *model.VoyageDay, allTracks []model.VoyageTrack, dayPosition, totalDays int) {
	if day == nil || day.DayType == model.DayTypePassagePoint || day.Stopovers != nil || len(allTracks) == 0 {
		return
	}
	detected := h.detectAndResolveStopoversForDay(ctx, day, allTracks, dayPosition, totalDays)
	if len(detected) == 0 {
		return
	}
	merged, _ := mergeTrackStopovers(nil, detected, true)
	day.Stopovers = merged
	if err := h.DB.UpdateDayStopovers(ctx, day.ID, merged); err != nil {
		slog.WarnContext(ctx, "Failed to save auto-detected stopovers during research",
			"day_id", day.ID, "error", err)
	}
}

// DetectDayStopovers re-detects intermediate stopovers for a single day from uploaded tracks,
// preserving any manual stopovers and persisting the updated list on the day.
func (h *Handler) DetectDayStopovers(w http.ResponseWriter, r *http.Request) {
	day, voyage, _, ok := h.authorizedDay(w, r)
	if !ok {
		return
	}
	allDays, err := h.DB.ListDays(r.Context(), voyage.ID, 0, 0)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to list days")
		return
	}
	sort.Slice(allDays, func(i, j int) bool {
		return allDays[i].TargetDate.Before(allDays[j].TargetDate)
	})
	dayPos := 1
	for i, d := range allDays {
		if d.ID == day.ID {
			dayPos = i + 1
			break
		}
	}
	allTracks, err := h.DB.ListVoyageTracks(r.Context(), voyage.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to list tracks")
		return
	}
	detected := h.detectAndResolveStopoversForDay(r.Context(), day, allTracks, dayPos, len(allDays))
	merged, _ := mergeTrackStopovers(day.Stopovers, detected, true)
	if err := h.DB.UpdateDayStopovers(r.Context(), day.ID, merged); err != nil {
		slog.ErrorContext(r.Context(), "Failed to save detected stopovers", "day_id", day.ID, "error", err)
		writeError(w, http.StatusInternalServerError, "Failed to save stopovers")
		return
	}
	day.Stopovers = merged
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(day)
}

// DetectVoyageStopovers re-detects intermediate stopovers across all days of a voyage from uploaded tracks.
func (h *Handler) DetectVoyageStopovers(w http.ResponseWriter, r *http.Request) {
	voyage, _, ok := h.authorizedVoyage(w, r)
	if !ok {
		return
	}
	days, err := h.DB.ListDays(r.Context(), voyage.ID, 0, 0)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to list days")
		return
	}
	allTracks, err := h.DB.ListVoyageTracks(r.Context(), voyage.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to list tracks")
		return
	}
	sort.Slice(days, func(i, j int) bool {
		return days[i].TargetDate.Before(days[j].TargetDate)
	})
	for i := range days {
		if days[i].DayType == model.DayTypePassagePoint {
			continue
		}
		detected := h.detectAndResolveStopoversForDay(r.Context(), &days[i], allTracks, i+1, len(days))
		merged, changed := mergeTrackStopovers(days[i].Stopovers, detected, true)
		if changed || days[i].Stopovers == nil {
			if err := h.DB.UpdateDayStopovers(r.Context(), days[i].ID, merged); err != nil {
				slog.ErrorContext(r.Context(), "Failed to save voyage day stopovers", "day_id", days[i].ID, "error", err)
				continue
			}
			days[i].Stopovers = merged
		}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(days)
}
