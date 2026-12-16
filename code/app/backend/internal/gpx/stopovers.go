package gpx

import (
	"encoding/json"
	"encoding/xml"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"app/internal/model"
)

const (
	stopoverEndpointExclusionNM = 0.5
	stopoverJunctionMaxNM       = 0.5
	stopoverClusterRadiusNM     = 0.5
	stopoverWptProximityNM      = 0.75
	stopoverDwellRadiusNM       = 0.15
	stopoverDwellMinDuration    = 20 * time.Minute
	stopoverTurnMinArmNM        = 0.12
	stopoverTurnTargetArmNM     = 0.25
	stopoverTurnMinAngleDeg     = 135.0
	maxAutoDetectedStopovers    = 4
)

// DetectedStopover describes an intermediate stop inferred from one or more tracks.
type DetectedStopover struct {
	Name       string
	Latitude   float64
	Longitude  float64
	TrackID    string
	Reason     string
	Priority   int
	OrderTrack int
	OrderPoint int
}

// NamedWaypoint holds a named coordinate extracted from GPX XML or GeoJSON metadata.
type NamedWaypoint struct {
	Name       string
	Desc       string
	Latitude   float64
	Longitude  float64
	Standalone bool // true when sourced from top-level <wpt> rather than <rtept>/<trkpt>
}

var (
	genericWaypointNameRe = regexp.MustCompile(`(?i)^(?:wpt?|waypoint|rpt|rtpt?|pt|point|turn|trkpt|route[\s_-]*point|leg|mark|pos|fix|loc|wpn|auto|node|vertex|stop)[\s#_-]*\d*[a-z]?$`)
	pureNumericRe         = regexp.MustCompile(`^[\d\s.,°'"NSEW+-]+$`)
	navaidLabelRe         = regexp.MustCompile(`(?i)^(?:[rg]|rw|gr|fl|iso|oc|q|vq|buoy|daymark|bell|gong|horn|whistle)\s*["']?\d+[a-z]?["']?$`)
	genericTrackTitleRe   = regexp.MustCompile(`(?i)^(?:plan|option|route|track|leg|day|course)[\s#_-]*[a-z0-9]*$`)
)

// IsMeaningfulWaypointName reports whether name looks like a real place name
// rather than an auto-generated waypoint ID, buoy label, or generic start/end tag.
func IsMeaningfulWaypointName(name string) bool {
	trimmed := strings.TrimSpace(name)
	if len(trimmed) < 3 {
		return false
	}
	lower := strings.ToLower(trimmed)
	switch lower {
	case "start", "end", "finish", "home", "departure", "arrival", "origin", "destination", "untitled", "waypoints route":
		return false
	}
	if genericWaypointNameRe.MatchString(trimmed) || pureNumericRe.MatchString(trimmed) || navaidLabelRe.MatchString(trimmed) {
		return false
	}
	return true
}

// ExtractNamedWaypoints parses named <wpt>, <rtept>, and <trkpt> entries from raw GPX XML.
func ExtractNamedWaypoints(rawGPX string) []NamedWaypoint {
	trimmed := strings.TrimSpace(rawGPX)
	if trimmed == "" {
		return nil
	}
	var g GPX
	if err := xml.Unmarshal([]byte(trimmed), &g); err != nil {
		return nil
	}
	var out []NamedWaypoint
	for _, w := range g.Waypoints {
		name := strings.TrimSpace(w.Name)
		if IsMeaningfulWaypointName(name) && (w.Lat != 0 || w.Lon != 0) {
			out = append(out, NamedWaypoint{
				Name:       name,
				Desc:       strings.TrimSpace(w.Desc),
				Latitude:   w.Lat,
				Longitude:  w.Lon,
				Standalone: true,
			})
		}
	}
	for _, r := range g.Routes {
		for _, pt := range r.RoutePoints {
			name := strings.TrimSpace(pt.Name)
			if IsMeaningfulWaypointName(name) && (pt.Lat != 0 || pt.Lon != 0) {
				out = append(out, NamedWaypoint{
					Name:      name,
					Desc:      strings.TrimSpace(pt.Desc),
					Latitude:  pt.Lat,
					Longitude: pt.Lon,
				})
			}
		}
	}
	for _, trk := range g.Tracks {
		for _, seg := range trk.Segments {
			for _, pt := range seg.TrackPoints {
				name := strings.TrimSpace(pt.Name)
				if IsMeaningfulWaypointName(name) && (pt.Lat != 0 || pt.Lon != 0) {
					out = append(out, NamedWaypoint{
						Name:      name,
						Latitude:  pt.Lat,
						Longitude: pt.Lon,
					})
				}
			}
		}
	}
	return out
}

// ExtractTrackPoints parses full navigation points (coordinates, timestamps, names)
// from a VoyageTrack's GeoJSON (falling back to SimplifiedGeoJSON).
func ExtractTrackPoints(tr model.VoyageTrack) []Point {
	raw := tr.GeoJSON
	if len(raw) == 0 {
		raw = tr.SimplifiedGeoJSON
	}
	pts := parseRichGeoJSONPoints(raw)
	if len(pts) == 0 && len(tr.SimplifiedGeoJSON) > 0 && len(tr.GeoJSON) > 0 {
		pts = parseRichGeoJSONPoints(tr.SimplifiedGeoJSON)
	}
	return pts
}

func parseRichGeoJSONPoints(raw []byte) []Point {
	if len(raw) == 0 {
		return nil
	}
	var feat struct {
		Type     string `json:"type"`
		Geometry struct {
			Type        string      `json:"type"`
			Coordinates [][]float64 `json:"coordinates"`
		} `json:"geometry"`
		Properties struct {
			Points []struct {
				Lat  float64 `json:"lat"`
				Lng  float64 `json:"lng"`
				Time string  `json:"time"`
				Name string  `json:"name"`
				Desc string  `json:"desc"`
			} `json:"points"`
		} `json:"properties"`
		Features []struct {
			Geometry struct {
				Type        string      `json:"type"`
				Coordinates [][]float64 `json:"coordinates"`
			} `json:"geometry"`
			Properties struct {
				Points []struct {
					Lat  float64 `json:"lat"`
					Lng  float64 `json:"lng"`
					Time string  `json:"time"`
					Name string  `json:"name"`
					Desc string  `json:"desc"`
				} `json:"points"`
			} `json:"properties"`
		} `json:"features"`
	}
	if err := json.Unmarshal(raw, &feat); err != nil {
		return nil
	}
	if len(feat.Properties.Points) > 0 {
		pts := make([]Point, 0, len(feat.Properties.Points))
		for _, p := range feat.Properties.Points {
			pt := Point{Lat: p.Lat, Lng: p.Lng, Name: strings.TrimSpace(p.Name), Desc: strings.TrimSpace(p.Desc)}
			if p.Time != "" {
				if ts, err := time.Parse(time.RFC3339, strings.TrimSpace(p.Time)); err == nil {
					pt.Time = &ts
				}
			}
			pts = append(pts, pt)
		}
		return pts
	}
	if len(feat.Geometry.Coordinates) > 0 {
		pts := make([]Point, 0, len(feat.Geometry.Coordinates))
		for _, c := range feat.Geometry.Coordinates {
			if len(c) >= 2 {
				pts = append(pts, Point{Lat: c[1], Lng: c[0]})
			}
		}
		return pts
	}
	if len(feat.Features) > 0 {
		var pts []Point
		for _, f := range feat.Features {
			if len(f.Properties.Points) > 0 {
				for _, p := range f.Properties.Points {
					pt := Point{Lat: p.Lat, Lng: p.Lng, Name: strings.TrimSpace(p.Name), Desc: strings.TrimSpace(p.Desc)}
					if p.Time != "" {
						if ts, err := time.Parse(time.RFC3339, strings.TrimSpace(p.Time)); err == nil {
							pt.Time = &ts
						}
					}
					pts = append(pts, pt)
				}
			} else {
				for _, c := range f.Geometry.Coordinates {
					if len(c) >= 2 {
						pts = append(pts, Point{Lat: c[1], Lng: c[0]})
					}
				}
			}
		}
		return pts
	}
	return nil
}

// TrackEndpoints returns the start and end coordinates of a VoyageTrack.
func TrackEndpoints(tr model.VoyageTrack) (startLat, startLng, endLat, endLng float64, ok bool) {
	pts := ExtractTrackPoints(tr)
	if len(pts) < 2 {
		return 0, 0, 0, 0, false
	}
	return pts[0].Lat, pts[0].Lng, pts[len(pts)-1].Lat, pts[len(pts)-1].Lng, true
}

// IsSequentialTrackChain reports whether tracks form a sequential chain of legs
// (e.g., Richmond -> Ayala Cove followed by Ayala Cove -> Richmond) rather than
// parallel candidate routes spanning the same Start -> End.
func IsSequentialTrackChain(tracks []model.VoyageTrack, day *model.VoyageDay) bool {
	if len(tracks) < 2 {
		return false
	}
	ordered := OrderTrackChain(tracks, day)
	chainLinks := 0
	for i := 0; i < len(ordered)-1; i++ {
		_, _, endLat, endLng, okA := TrackEndpoints(ordered[i])
		startLat, startLng, _, _, okB := TrackEndpoints(ordered[i+1])
		if !okA || !okB {
			continue
		}
		if CalculateHaversineNM(endLat, endLng, startLat, startLng) <= 1.0 {
			if day == nil || !nearDayEndpoint(endLat, endLng, day, stopoverEndpointExclusionNM) {
				chainLinks++
			}
		}
	}
	return chainLinks > 0 && chainLinks == len(ordered)-1
}

// OrderTrackChain returns tracks ordered into a sequential chain starting closest
// to day.Start when they form a connected path; otherwise it preserves input order.
func OrderTrackChain(tracks []model.VoyageTrack, day *model.VoyageDay) []model.VoyageTrack {
	if len(tracks) < 2 {
		return tracks
	}
	type ep struct {
		sLat, sLng, eLat, eLng float64
		ok                     bool
	}
	eps := make([]ep, len(tracks))
	for i, t := range tracks {
		sLat, sLng, eLat, eLng, ok := TrackEndpoints(t)
		eps[i] = ep{sLat, sLng, eLat, eLng, ok}
	}
	startIdx := 0
	if day != nil && (day.StartLatitude != 0 || day.StartLongitude != 0) {
		bestDist := math.MaxFloat64
		for i, e := range eps {
			if !e.ok {
				continue
			}
			d := CalculateHaversineNM(e.sLat, e.sLng, day.StartLatitude, day.StartLongitude)
			if d < bestDist {
				bestDist = d
				startIdx = i
			}
		}
	}
	used := make([]bool, len(tracks))
	chain := make([]model.VoyageTrack, 0, len(tracks))
	used[startIdx] = true
	chain = append(chain, tracks[startIdx])
	curEndLat, curEndLng, curOK := eps[startIdx].eLat, eps[startIdx].eLng, eps[startIdx].ok
	for len(chain) < len(tracks) && curOK {
		nextIdx := -1
		bestGap := 1.0
		for i, e := range eps {
			if used[i] || !e.ok {
				continue
			}
			gap := CalculateHaversineNM(curEndLat, curEndLng, e.sLat, e.sLng)
			if gap <= bestGap {
				bestGap = gap
				nextIdx = i
			}
		}
		if nextIdx < 0 {
			break
		}
		used[nextIdx] = true
		chain = append(chain, tracks[nextIdx])
		curEndLat, curEndLng, curOK = eps[nextIdx].eLat, eps[nextIdx].eLng, eps[nextIdx].ok
	}
	if len(chain) != len(tracks) {
		return tracks
	}
	return chain
}

// DetectTrackStopovers analyzes a day's uploaded tracks to identify intermediate stopovers
// using leg junctions, named GPX waypoints, timestamped dwell pauses, and cove turnaround cusps.
func DetectTrackStopovers(tracks []model.VoyageTrack, day *model.VoyageDay) []DetectedStopover {
	if len(tracks) == 0 || day == nil {
		return nil
	}
	ordered := OrderTrackChain(tracks, day)
	trackPts := make([][]Point, len(ordered))
	for i, tr := range ordered {
		trackPts[i] = ExtractTrackPoints(tr)
	}
	var candidates []DetectedStopover

	// 1. Multi-track leg junctions and off-endpoint track termini.
	for i, tr := range ordered {
		pts := trackPts[i]
		if len(pts) < 2 {
			continue
		}
		first := pts[0]
		last := pts[len(pts)-1]
		if !nearDayEndpoint(last.Lat, last.Lng, day, stopoverEndpointExclusionNM) {
			isJunction := false
			junctionName := ""
			for j, other := range ordered {
				if j == i || len(trackPts[j]) < 2 {
					continue
				}
				oFirst := trackPts[j][0]
				if CalculateHaversineNM(last.Lat, last.Lng, oFirst.Lat, oFirst.Lng) <= stopoverJunctionMaxNM {
					isJunction = true
					if IsMeaningfulWaypointName(oFirst.Name) {
						junctionName = oFirst.Name
					} else if hint := extractDepartureHintFromTrackName(other.Name); hint != "" {
						junctionName = hint
					}
					break
				}
			}
			name := ""
			if IsMeaningfulWaypointName(last.Name) {
				name = last.Name
			} else if hint := extractDestinationHintFromTrackName(tr.Name); hint != "" {
				name = hint
			} else {
				name = junctionName
			}
			priority := 90
			reason := "track_endpoint"
			if isJunction {
				priority = 100
				reason = "leg_junction"
			}
			candidates = append(candidates, DetectedStopover{
				Name:       name,
				Latitude:   last.Lat,
				Longitude:  last.Lng,
				TrackID:    tr.ID,
				Reason:     reason,
				Priority:   priority,
				OrderTrack: i,
				OrderPoint: len(pts) - 1,
			})
		}
		if !nearDayEndpoint(first.Lat, first.Lng, day, stopoverEndpointExclusionNM) {
			name := ""
			if IsMeaningfulWaypointName(first.Name) {
				name = first.Name
			} else if hint := extractDepartureHintFromTrackName(tr.Name); hint != "" {
				name = hint
			}
			candidates = append(candidates, DetectedStopover{
				Name:       name,
				Latitude:   first.Lat,
				Longitude:  first.Lng,
				TrackID:    tr.ID,
				Reason:     "track_endpoint",
				Priority:   85,
				OrderTrack: i,
				OrderPoint: 0,
			})
		}
	}

	// 2. Named waypoints from GeoJSON points and raw GPX XML (<wpt>, <rtept>, <trkpt>).
	for i, tr := range ordered {
		pts := trackPts[i]
		for pIdx, p := range pts {
			if !IsMeaningfulWaypointName(p.Name) || nearDayEndpoint(p.Lat, p.Lng, day, stopoverEndpointExclusionNM) {
				continue
			}
			candidates = append(candidates, DetectedStopover{
				Name:       p.Name,
				Latitude:   p.Lat,
				Longitude:  p.Lng,
				TrackID:    tr.ID,
				Reason:     "named_waypoint",
				Priority:   80,
				OrderTrack: i,
				OrderPoint: pIdx,
			})
		}
		if tr.RawGPX != nil && strings.TrimSpace(*tr.RawGPX) != "" {
			wpts := ExtractNamedWaypoints(*tr.RawGPX)
			for _, w := range wpts {
				if nearDayEndpoint(w.Latitude, w.Longitude, day, stopoverEndpointExclusionNM) {
					continue
				}
				closestIdx, closestDist := closestPointOnTrack(w.Latitude, w.Longitude, pts)
				if w.Standalone && len(pts) > 0 && closestDist > stopoverWptProximityNM {
					continue
				}
				candidates = append(candidates, DetectedStopover{
					Name:       w.Name,
					Latitude:   w.Latitude,
					Longitude:  w.Longitude,
					TrackID:    tr.ID,
					Reason:     "named_waypoint",
					Priority:   80,
					OrderTrack: i,
					OrderPoint: closestIdx,
				})
			}
		}
	}

	// 3. Timestamped dwell pauses along tracks.
	for i, tr := range ordered {
		pts := trackPts[i]
		for _, dw := range detectDwellPauses(pts, day) {
			dw.TrackID = tr.ID
			dw.OrderTrack = i
			candidates = append(candidates, dw)
		}
	}

	// 4. Geometric cove / harbor turnarounds (sharp cul-de-sac reversals >= 135 deg).
	for i, tr := range ordered {
		pts := trackPts[i]
		for _, ta := range detectTurnarounds(pts, day) {
			ta.TrackID = tr.ID
			ta.OrderTrack = i
			candidates = append(candidates, ta)
		}
	}

	return consolidateStopovers(candidates, maxAutoDetectedStopovers)
}

func nearDayEndpoint(lat, lng float64, day *model.VoyageDay, tolNM float64) bool {
	if day == nil {
		return false
	}
	if (day.StartLatitude != 0 || day.StartLongitude != 0) &&
		CalculateHaversineNM(lat, lng, day.StartLatitude, day.StartLongitude) <= tolNM {
		return true
	}
	if (day.EndLatitude != 0 || day.EndLongitude != 0) &&
		CalculateHaversineNM(lat, lng, day.EndLatitude, day.EndLongitude) <= tolNM {
		return true
	}
	return false
}

func closestPointOnTrack(lat, lng float64, pts []Point) (int, float64) {
	if len(pts) == 0 {
		return 0, math.MaxFloat64
	}
	bestIdx := 0
	bestDist := math.MaxFloat64
	for i, p := range pts {
		d := CalculateHaversineNM(lat, lng, p.Lat, p.Lng)
		if d < bestDist {
			bestDist = d
			bestIdx = i
		}
	}
	return bestIdx, bestDist
}

func detectDwellPauses(pts []Point, day *model.VoyageDay) []DetectedStopover {
	if len(pts) < 2 {
		return nil
	}
	var out []DetectedStopover
	i := 0
	for i < len(pts) {
		if pts[i].Time == nil {
			i++
			continue
		}
		j := i + 1
		latSum, lngSum, count := pts[i].Lat, pts[i].Lng, 1
		for j < len(pts) {
			if CalculateHaversineNM(pts[i].Lat, pts[i].Lng, pts[j].Lat, pts[j].Lng) > stopoverDwellRadiusNM {
				break
			}
			latSum += pts[j].Lat
			lngSum += pts[j].Lng
			count++
			j++
		}
		lastIdx := j - 1
		if lastIdx > i && pts[lastIdx].Time != nil {
			dur := pts[lastIdx].Time.Sub(*pts[i].Time)
			if dur >= stopoverDwellMinDuration {
				cLat := latSum / float64(count)
				cLng := lngSum / float64(count)
				if !nearDayEndpoint(cLat, cLng, day, stopoverEndpointExclusionNM) {
					out = append(out, DetectedStopover{
						Latitude:   cLat,
						Longitude:  cLng,
						Reason:     "dwell",
						Priority:   70,
						OrderPoint: (i + lastIdx) / 2,
					})
				}
			}
		}
		if j <= i {
			i++
		} else {
			i = j
		}
	}
	return out
}

func detectTurnarounds(pts []Point, day *model.VoyageDay) []DetectedStopover {
	if len(pts) < 3 {
		return nil
	}
	type turnHit struct {
		idx   int
		angle float64
		lat   float64
		lng   float64
		name  string
	}
	var hits []turnHit
	for i := 1; i < len(pts)-1; i++ {
		if nearDayEndpoint(pts[i].Lat, pts[i].Lng, day, stopoverEndpointExclusionNM) {
			continue
		}
		backPt, backDist, okBack := pointAtTrackDistance(pts, i, -1, stopoverTurnTargetArmNM)
		fwdPt, fwdDist, okFwd := pointAtTrackDistance(pts, i, 1, stopoverTurnTargetArmNM)
		if !okBack || !okFwd || backDist < stopoverTurnMinArmNM || fwdDist < stopoverTurnMinArmNM {
			continue
		}
		bIn := CalculateBearing(backPt.Lat, backPt.Lng, pts[i].Lat, pts[i].Lng)
		bOut := CalculateBearing(pts[i].Lat, pts[i].Lng, fwdPt.Lat, fwdPt.Lng)
		turn := angularDiffDeg(bIn, bOut)
		if turn >= stopoverTurnMinAngleDeg {
			name := ""
			if IsMeaningfulWaypointName(pts[i].Name) {
				name = pts[i].Name
			}
			hits = append(hits, turnHit{
				idx:   i,
				angle: turn,
				lat:   pts[i].Lat,
				lng:   pts[i].Lng,
				name:  name,
			})
		}
	}
	if len(hits) == 0 {
		return nil
	}
	// Group spatially close turnaround vertices and pick the sharpest apex in each cluster.
	var out []DetectedStopover
	clusterBest := hits[0]
	for k := 1; k < len(hits); k++ {
		if CalculateHaversineNM(clusterBest.lat, clusterBest.lng, hits[k].lat, hits[k].lng) <= 0.35 {
			if hits[k].angle > clusterBest.angle {
				if hits[k].name == "" && clusterBest.name != "" {
					hits[k].name = clusterBest.name
				}
				clusterBest = hits[k]
			} else if clusterBest.name == "" && hits[k].name != "" {
				clusterBest.name = hits[k].name
			}
		} else {
			out = append(out, DetectedStopover{
				Name:       clusterBest.name,
				Latitude:   clusterBest.lat,
				Longitude:  clusterBest.lng,
				Reason:     "turnaround",
				Priority:   60,
				OrderPoint: clusterBest.idx,
			})
			clusterBest = hits[k]
		}
	}
	out = append(out, DetectedStopover{
		Name:       clusterBest.name,
		Latitude:   clusterBest.lat,
		Longitude:  clusterBest.lng,
		Reason:     "turnaround",
		Priority:   60,
		OrderPoint: clusterBest.idx,
	})
	return out
}

// pointAtTrackDistance walks along pts from startIdx in direction dir (-1 or +1)
// until reaching targetDistNM, interpolating along the straddling segment so sparse
// and dense routes are measured at the same physical arm length.
func pointAtTrackDistance(pts []Point, startIdx, dir int, targetDistNM float64) (Point, float64, bool) {
	acc := 0.0
	cur := startIdx
	for {
		next := cur + dir
		if next < 0 || next >= len(pts) {
			if acc > 0 {
				return pts[cur], acc, true
			}
			return Point{}, 0, false
		}
		seg := CalculateHaversineNM(pts[cur].Lat, pts[cur].Lng, pts[next].Lat, pts[next].Lng)
		if acc+seg >= targetDistNM && seg > 0 {
			frac := (targetDistNM - acc) / seg
			interp := Point{
				Lat: pts[cur].Lat + frac*(pts[next].Lat-pts[cur].Lat),
				Lng: pts[cur].Lng + frac*(pts[next].Lng-pts[cur].Lng),
			}
			return interp, targetDistNM, true
		}
		acc += seg
		cur = next
	}
}

func consolidateStopovers(candidates []DetectedStopover, maxCount int) []DetectedStopover {
	if len(candidates) == 0 {
		return nil
	}
	// Sort highest priority first so clustering keeps the strongest anchor.
	sorted := make([]DetectedStopover, len(candidates))
	copy(sorted, candidates)
	sort.SliceStable(sorted, func(i, j int) bool {
		if sorted[i].Priority != sorted[j].Priority {
			return sorted[i].Priority > sorted[j].Priority
		}
		if sorted[i].OrderTrack != sorted[j].OrderTrack {
			return sorted[i].OrderTrack < sorted[j].OrderTrack
		}
		return sorted[i].OrderPoint < sorted[j].OrderPoint
	})
	var kept []DetectedStopover
	for _, cand := range sorted {
		merged := false
		for k := range kept {
			if CalculateHaversineNM(kept[k].Latitude, kept[k].Longitude, cand.Latitude, cand.Longitude) <= stopoverClusterRadiusNM {
				if kept[k].Name == "" && cand.Name != "" {
					kept[k].Name = cand.Name
				}
				merged = true
				break
			}
		}
		if !merged {
			kept = append(kept, cand)
		}
	}
	if maxCount > 0 && len(kept) > maxCount {
		kept = kept[:maxCount]
	}
	// Re-sort chronologically along track order.
	sort.SliceStable(kept, func(i, j int) bool {
		if kept[i].OrderTrack != kept[j].OrderTrack {
			return kept[i].OrderTrack < kept[j].OrderTrack
		}
		return kept[i].OrderPoint < kept[j].OrderPoint
	})
	return kept
}

func extractDestinationHintFromTrackName(name string) string {
	trimmed := cleanTrackTitlePrefix(name)
	for _, sep := range []string{" to ", " -> ", " → "} {
		if idx := strings.LastIndex(strings.ToLower(trimmed), sep); idx >= 0 {
			part := strings.TrimSpace(trimmed[idx+len(sep):])
			if isUsableTrackPlaceHint(part) {
				return part
			}
		}
	}
	return ""
}

func extractDepartureHintFromTrackName(name string) string {
	trimmed := cleanTrackTitlePrefix(name)
	for _, sep := range []string{" to ", " -> ", " → "} {
		if idx := strings.Index(strings.ToLower(trimmed), sep); idx > 0 {
			part := strings.TrimSpace(trimmed[:idx])
			if isUsableTrackPlaceHint(part) {
				return part
			}
		}
	}
	return ""
}

func cleanTrackTitlePrefix(name string) string {
	s := strings.TrimSpace(name)
	if idx := strings.Index(s, ":"); idx >= 0 && idx < 24 {
		prefix := strings.TrimSpace(s[:idx])
		if genericTrackTitleRe.MatchString(prefix) {
			s = strings.TrimSpace(s[idx+1:])
		}
	}
	return s
}

func isUsableTrackPlaceHint(s string) bool {
	if !IsMeaningfulWaypointName(s) {
		return false
	}
	return !genericTrackTitleRe.MatchString(strings.TrimSpace(s))
}
